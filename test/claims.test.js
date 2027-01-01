'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createServer } = require('../src/server.js');

function tmpDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'claims-')), 'claims.db');
}
async function start(dbPath) {
  const server = createServer({ dbPath });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const stop = () => new Promise((r) => server.close(r));
  return { base, stop };
}
const post = (url, body, raw) =>
  fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw ? body : JSON.stringify(body) });
function withDb(dbPath, fn) {
  const db = new DatabaseSync(dbPath);
  try { return fn(db); } finally { db.close(); }
}
const countClaims = (p) => withDb(p, (db) => Number(db.prepare('SELECT COUNT(*) AS n FROM claims').get().n));

// Fixtures through the API: one supplier, one part, one purchase order.
async function createOrder(base) {
  const s = await post(`${base}/suppliers`, {
    name: 'Shenzhen Moto Parts', country: 'CN', currency: 'CNY',
    contacts: [{ name: 'Li Wei' }], leadTimeDays: 30,
  });
  assert.equal(s.status, 201);
  const p = await post(`${base}/parts`, { reference: 'FLT-001', designation: 'Filtre à huile', price: 4.5 });
  assert.equal(p.status, 201);
  const o = await post(`${base}/purchase-orders`, {
    supplierId: (await s.json()).id,
    lines: [{ partReference: 'FLT-001', quantity: 10, price: 2.5 }],
  });
  assert.equal(o.status, 201);
  return (await o.json()).id;
}

async function assertAnswer(res, status, body) {
  assert.equal(res.status, status);
  assert.deepEqual(await res.json(), body);
}

test('R16: a claim on an existing order is recorded and read back, also after a restart', async () => {
  const dbPath = tmpDb();
  let server = await start(dbPath);
  try {
    const orderId = await createOrder(server.base);
    const res = await post(`${server.base}/claims`, { purchaseOrderId: orderId, reason: '  Carton abîmé  ' });
    assert.equal(res.status, 201);
    const claim = await res.json();
    assert.deepEqual(claim, {
      id: claim.id, purchaseOrderId: orderId, reason: 'Carton abîmé', status: 'OUVERTE', response: null,
    });
    await assertAnswer(await fetch(`${server.base}/claims/${claim.id}`), 200, claim);
    await server.stop();
    server = await start(dbPath);
    await assertAnswer(await fetch(`${server.base}/claims/${claim.id}`), 200, claim);
  } finally { await server.stop(); }
});

test('R16: a cancelled order accepts claims, each with its own id', async () => {
  const { base, stop } = await start(tmpDb());
  try {
    const orderId = await createOrder(base);
    assert.equal((await post(`${base}/purchase-orders/${orderId}/cancel`, {})).status, 200);
    const first = await post(`${base}/claims`, { purchaseOrderId: orderId, reason: 'Acompte non rendu' });
    const second = await post(`${base}/claims`, { purchaseOrderId: orderId, reason: 'Frais facturés' });
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.notEqual((await first.json()).id, (await second.json()).id);
  } finally { await stop(); }
});

test('R16: a claim on an unknown order answers 404 and stores nothing', async () => {
  const dbPath = tmpDb();
  const { base, stop } = await start(dbPath);
  try {
    const res = await post(`${base}/claims`, { purchaseOrderId: 999, reason: 'Manquant' });
    await assertAnswer(res, 404, { error: 'purchase order 999 not found' });
    assert.equal(countClaims(dbPath), 0);
  } finally { await stop(); }
});

test('R16: an invalid claim answers 400 and stores nothing', async () => {
  const dbPath = tmpDb();
  const { base, stop } = await start(dbPath);
  try {
    const id = await createOrder(base);
    const noReason = 'reason is required (non-empty text)';
    const badId = 'purchaseOrderId must be an integer >= 1';
    const notObject = 'body must be a JSON object with purchaseOrderId, reason';
    const cases = [
      [{ purchaseOrderId: id }, noReason],
      [{ purchaseOrderId: id, reason: '   ' }, noReason],
      [{ purchaseOrderId: id, reason: 12 }, noReason],
      [{ reason: 'x' }, badId],
      [{ purchaseOrderId: String(id), reason: 'x' }, badId],
      [{ purchaseOrderId: 0, reason: 'x' }, badId],
      [{ purchaseOrderId: 1.5, reason: 'x' }, badId],
      [[], notObject],
      [null, notObject],
    ];
    for (const [body, error] of cases) {
      await assertAnswer(await post(`${base}/claims`, body), 400, { error });
    }
    await assertAnswer(await post(`${base}/claims`, '{', true), 400, { error: 'body is not valid JSON' });
    assert.equal(countClaims(dbPath), 0);
  } finally { await stop(); }
});

test('R16: an unknown claim answers 404', async () => {
  const { base, stop } = await start(tmpDb());
  try {
    for (const seg of ['999', 'abc', '0']) {
      await assertAnswer(await fetch(`${base}/claims/${seg}`), 404, { error: `claim ${seg} not found` });
    }
  } finally { await stop(); }
});

test('R16: other methods on the claim routes answer 405', async () => {
  const { base, stop } = await start(tmpDb());
  try {
    const collection = await fetch(`${base}/claims`, { method: 'PUT' });
    assert.equal(collection.status, 405);
    assert.equal(collection.headers.get('allow'), 'GET, POST');
    const item = await post(`${base}/claims/1`, {});
    assert.equal(item.status, 405);
    assert.equal(item.headers.get('allow'), 'GET');
  } finally { await stop(); }
});

test('R16: a database failure answers 500 and is logged', async (t) => {
  const dbPath = tmpDb();
  const { base, stop } = await start(dbPath);
  const log = t.mock.method(console, 'error', () => {});
  try {
    const orderId = await createOrder(base);
    withDb(dbPath, (db) => db.exec(`CREATE TRIGGER refuse_claim BEFORE INSERT ON claims
      BEGIN SELECT RAISE(ABORT, 'refused'); END`));
    const res = await post(`${base}/claims`, { purchaseOrderId: orderId, reason: 'x' });
    await assertAnswer(res, 500, { error: 'could not store the claim' });
    withDb(dbPath, (db) => db.exec('DROP TABLE claims'));
    await assertAnswer(await fetch(`${base}/claims/1`), 500, { error: 'could not read the claim' });
    assert.equal(log.mock.callCount(), 2);
  } finally { await stop(); }
});

// Records three claims through the API and returns them as the single read answers them.
async function createThreeClaims(base) {
  const orderId = await createOrder(base);
  const claims = [];
  for (const reason of ['Carton abîmé', 'Pièce manquante', 'Mauvaise référence']) {
    const res = await post(`${base}/claims`, { purchaseOrderId: orderId, reason });
    assert.equal(res.status, 201);
    claims.push(await (await fetch(`${base}/claims/${(await res.json()).id}`)).json());
  }
  return claims;
}

test('R18: the claims are listed sorted by number, each with the body of the single read', async () => {
  const { base, stop } = await start(tmpDb());
  try {
    await assertAnswer(await fetch(`${base}/claims`), 200, []);
    const claims = await createThreeClaims(base);
    assert.ok(claims[0].id < claims[1].id && claims[1].id < claims[2].id);
    await assertAnswer(await fetch(`${base}/claims`), 200, claims);
    await assertAnswer(await fetch(`${base}/claims?page=2`), 200, claims);
  } finally { await stop(); }
});

test('R18: ?status= keeps only the claims in that status', async () => {
  const dbPath = tmpDb();
  const { base, stop } = await start(dbPath);
  try {
    const [first, middle, last] = await createThreeClaims(base);
    withDb(dbPath, (db) => db.prepare("UPDATE claims SET status = 'CLÔTURÉE', response = ? WHERE id = ?")
      .run('Avoir accordé', middle.id));
    await assertAnswer(await fetch(`${base}/claims?status=OUVERTE`), 200, [first, last]);
    await assertAnswer(await fetch(`${base}/claims?status=CL%C3%94TUR%C3%89E`), 200,
      [{ ...middle, status: 'CLÔTURÉE', response: 'Avoir accordé' }]);
  } finally { await stop(); }
});

test('R18: an unknown status answers 400', async () => {
  const { base, stop } = await start(tmpDb());
  try {
    for (const status of ['FERMEE', 'ouverte', '']) {
      await assertAnswer(await fetch(`${base}/claims?status=${status}`), 400,
        { error: 'status must be one of OUVERTE, CLÔTURÉE' });
    }
  } finally { await stop(); }
});

test('R18: a database failure on the list answers 500 and is logged', async (t) => {
  const dbPath = tmpDb();
  const { base, stop } = await start(dbPath);
  const log = t.mock.method(console, 'error', () => {});
  try {
    withDb(dbPath, (db) => db.exec('DROP TABLE claims'));
    await assertAnswer(await fetch(`${base}/claims`), 500, { error: 'could not list the claims' });
    assert.equal(log.mock.callCount(), 1);
  } finally { await stop(); }
});

// An open claim on a fresh order, through the API.
async function createClaim(base, orderId) {
  const res = await post(`${base}/claims`, { purchaseOrderId: orderId, reason: 'Carton abîmé' });
  assert.equal(res.status, 201);
  return res.json();
}

test('R17: an open claim is closed with its response, also after a restart', async () => {
  const dbPath = tmpDb();
  let server = await start(dbPath);
  try {
    const orderId = await createOrder(server.base);
    const claim = await createClaim(server.base, orderId);
    const other = await createClaim(server.base, orderId);
    const closed = { ...claim, status: 'CLÔTURÉE', response: 'Avoir émis' };
    const res = await post(`${server.base}/claims/${claim.id}/close`, { response: '  Avoir émis  ' });
    await assertAnswer(res, 200, closed);
    await assertAnswer(await fetch(`${server.base}/claims/${claim.id}`), 200, closed);
    await assertAnswer(await fetch(`${server.base}/claims/${other.id}`), 200, other);
    await server.stop();
    server = await start(dbPath);
    await assertAnswer(await fetch(`${server.base}/claims/${claim.id}`), 200, closed);
  } finally { await server.stop(); }
});

test('R17: closing a closed claim answers 409 and keeps the first response', async () => {
  const { base, stop } = await start(tmpDb());
  try {
    const claim = await createClaim(base, await createOrder(base));
    assert.equal((await post(`${base}/claims/${claim.id}/close`, { response: 'Avoir émis' })).status, 200);
    const again = await post(`${base}/claims/${claim.id}/close`, { response: 'Refusé' });
    await assertAnswer(again, 409, { error: 'cannot close a claim in status CLÔTURÉE' });
    await assertAnswer(await fetch(`${base}/claims/${claim.id}`), 200,
      { ...claim, status: 'CLÔTURÉE', response: 'Avoir émis' });
  } finally { await stop(); }
});

test('R17: a closing without a response answers 400 and leaves the claim open', async () => {
  const { base, stop } = await start(tmpDb());
  try {
    const claim = await createClaim(base, await createOrder(base));
    const url = `${base}/claims/${claim.id}/close`;
    const error = 'response is required (non-empty text)';
    for (const body of [{}, { response: '' }, { response: '   ' }, { response: null }, { response: 12 }, [], null, 'x']) {
      await assertAnswer(await post(url, body), 400, { error });
    }
    await assertAnswer(await post(url, '{', true), 400, { error: 'body is not valid JSON' });
    await assertAnswer(await fetch(`${base}/claims/${claim.id}`), 200, claim);
  } finally { await stop(); }
});

test('R17: closing an unknown claim answers 404 and closes nothing', async () => {
  const { base, stop } = await start(tmpDb());
  try {
    const claim = await createClaim(base, await createOrder(base));
    assert.equal(claim.id, 1);
    for (const seg of ['999', 'abc', '0', '01']) {
      await assertAnswer(await post(`${base}/claims/${seg}/close`, { response: 'x' }), 404,
        { error: `claim ${seg} not found` });
    }
    await assertAnswer(await fetch(`${base}/claims/1`), 200, claim);
  } finally { await stop(); }
});

test('R17: another method on the closing route answers 405', async () => {
  const { base, stop } = await start(tmpDb());
  try {
    const res = await fetch(`${base}/claims/1/close`);
    assert.equal(res.headers.get('allow'), 'POST');
    await assertAnswer(res, 405, { error: 'method not allowed, use POST' });
  } finally { await stop(); }
});

test('R17: a database failure while closing answers 500, is logged and leaves the claim open', async (t) => {
  const dbPath = tmpDb();
  const { base, stop } = await start(dbPath);
  const log = t.mock.method(console, 'error', () => {});
  try {
    const claim = await createClaim(base, await createOrder(base));
    withDb(dbPath, (db) => db.exec(`CREATE TRIGGER refuse_close BEFORE UPDATE ON claims
      BEGIN SELECT RAISE(ABORT, 'refused'); END`));
    const res = await post(`${base}/claims/${claim.id}/close`, { response: 'x' });
    await assertAnswer(res, 500, { error: 'could not close the claim' });
    assert.equal(log.mock.callCount(), 1);
    await assertAnswer(await fetch(`${base}/claims/${claim.id}`), 200, claim);
  } finally { await stop(); }
});

// Fixtures through the API, for the summary: several suppliers and their orders.
async function createSupplier(base, name) {
  const res = await post(`${base}/suppliers`, {
    name, country: 'CN', currency: 'CNY', contacts: [{ name: 'Li Wei' }], leadTimeDays: 30,
  });
  assert.equal(res.status, 201);
  return (await res.json()).id;
}
async function orderFrom(base, supplierId) {
  const res = await post(`${base}/purchase-orders`, {
    supplierId, lines: [{ partReference: 'FLT-001', quantity: 10, price: 2.5 }],
  });
  assert.equal(res.status, 201);
  return (await res.json()).id;
}
async function claimOn(base, purchaseOrderId) {
  const res = await post(`${base}/claims`, { purchaseOrderId, reason: 'Manquant' });
  assert.equal(res.status, 201);
  return (await res.json()).id;
}

test('R19: the summary counts the claims of every supplier, open and closed, zeros included', async () => {
  const dbPath = tmpDb();
  const { base, stop } = await start(dbPath);
  try {
    const part = await post(`${base}/parts`, { reference: 'FLT-001', designation: 'Filtre à huile', price: 4.5 });
    assert.equal(part.status, 201);
    const claimed = await createSupplier(base, 'Shenzhen Moto Parts');
    const unclaimed = await createSupplier(base, 'Osaka Rider Supply');
    const unordered = await createSupplier(base, 'Milano Ricambi');
    const first = await orderFrom(base, claimed);
    const second = await orderFrom(base, claimed);
    await orderFrom(base, unclaimed);
    const closed = await claimOn(base, first);
    await claimOn(base, first);
    await claimOn(base, second);
    withDb(dbPath, (db) => db.prepare("UPDATE claims SET status = 'CLÔTURÉE' WHERE id = ?").run(closed));
    await assertAnswer(await fetch(`${base}/claims/summary`), 200, [
      { supplierId: claimed, name: 'Shenzhen Moto Parts', claims: 3 },
      { supplierId: unclaimed, name: 'Osaka Rider Supply', claims: 0 },
      { supplierId: unordered, name: 'Milano Ricambi', claims: 0 },
    ]);
  } finally { await stop(); }
});

test('R19: the summary with no supplier is an empty list', async () => {
  const { base, stop } = await start(tmpDb());
  try {
    await assertAnswer(await fetch(`${base}/claims/summary`), 200, []);
  } finally { await stop(); }
});

test('R19: the summary route accepts GET only', async () => {
  const { base, stop } = await start(tmpDb());
  try {
    assert.equal((await fetch(`${base}/claims/summary`)).status, 200);
    const res = await post(`${base}/claims/summary`, {});
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'GET');
  } finally { await stop(); }
});

test('R19: a database failure on the summary answers 500 and is logged', async (t) => {
  const dbPath = tmpDb();
  const { base, stop } = await start(dbPath);
  const log = t.mock.method(console, 'error', () => {});
  try {
    withDb(dbPath, (db) => db.exec('DROP TABLE claims'));
    await assertAnswer(await fetch(`${base}/claims/summary`), 500, { error: 'could not read the claims summary' });
    assert.equal(log.mock.callCount(), 1);
  } finally { await stop(); }
});

// Supplier A has two purchase orders, B one and C none. The part is created once.
async function createSupplierOrders(base) {
  const part = await post(`${base}/parts`, { reference: 'FLT-001', designation: 'Filtre à huile', price: 4.5 });
  assert.equal(part.status, 201);
  const a = await createSupplier(base, 'Shenzhen Moto Parts');
  const b = await createSupplier(base, 'Osaka Rider Supply');
  const c = await createSupplier(base, 'Milano Ricambi');
  const a1 = await orderFrom(base, a);
  const b1 = await orderFrom(base, b);
  const a2 = await orderFrom(base, a);
  return { a, b, c, a1, a2, b1 };
}

test('R5: the claims of a supplier are only its own, by number, open and closed, as in the single read', async () => {
  const { base, stop } = await start(tmpDb());
  try {
    const { a, b, a1, a2, b1 } = await createSupplierOrders(base);
    // The later order of A is claimed first, so that order number and claim number disagree.
    const first = await claimOn(base, a2);
    const other = await claimOn(base, b1);
    const second = await claimOn(base, a1);
    const otherClosed = await claimOn(base, b1);
    const third = await claimOn(base, a2);
    for (const id of [second, otherClosed]) {
      assert.equal((await post(`${base}/claims/${id}/close`, { response: 'Avoir émis' })).status, 200);
    }
    const single = async (id) => (await fetch(`${base}/claims/${id}`)).json();
    await assertAnswer(await fetch(`${base}/suppliers/${a}/claims`), 200,
      [await single(first), await single(second), await single(third)]);
    await assertAnswer(await fetch(`${base}/suppliers/${b}/claims`), 200,
      [await single(other), await single(otherClosed)]);
  } finally { await stop(); }
});

test('R5: a supplier with no claim gets an empty list, and a query string is accepted', async () => {
  const { base, stop } = await start(tmpDb());
  try {
    const { a, c, a1 } = await createSupplierOrders(base);
    const id = await claimOn(base, a1);
    await assertAnswer(await fetch(`${base}/suppliers/${c}/claims`), 200, []);
    const claim = await (await fetch(`${base}/claims/${id}`)).json();
    await assertAnswer(await fetch(`${base}/suppliers/${a}/claims?x=1`), 200, [claim]);
  } finally { await stop(); }
});

test('R6: the claims of an unknown or non-numeric supplier answer 404 naming it', async () => {
  const { base, stop } = await start(tmpDb());
  try {
    for (const seg of ['999', 'abc']) {
      await assertAnswer(await fetch(`${base}/suppliers/${seg}/claims`), 404, { error: `supplier ${seg} not found` });
    }
  } finally { await stop(); }
});

test('R7: the claims of a supplier accept GET only, other unknown sub-paths stay not found', async () => {
  const { base, stop } = await start(tmpDb());
  try {
    const id = await createSupplier(base, 'Shenzhen Moto Parts');
    for (const url of [`${base}/suppliers/${id}/claims`, `${base}/suppliers/${id}/claims?x=1`]) {
      const res = await post(url, {});
      assert.equal(res.status, 405);
      assert.equal(res.headers.get('allow'), 'GET');
    }
    await assertAnswer(await fetch(`${base}/suppliers/${id}/other`), 404, { error: 'not found' });
    await assertAnswer(await fetch(`${base}/suppliers/${id}/claims/other`), 404, { error: 'not found' });
  } finally { await stop(); }
});

test('R5: a database failure on the claims of a supplier answers 500 and is logged', async (t) => {
  const dbPath = tmpDb();
  const { base, stop } = await start(dbPath);
  const log = t.mock.method(console, 'error', () => {});
  try {
    const id = await createSupplier(base, 'Shenzhen Moto Parts');
    withDb(dbPath, (db) => db.exec('DROP TABLE claims'));
    await assertAnswer(await fetch(`${base}/suppliers/${id}/claims`), 500,
      { error: 'could not list the claims of the supplier' });
    assert.equal(log.mock.callCount(), 1);
    assert.match(log.mock.calls[0].arguments[0], /no such table: .*claims/);
  } finally { await stop(); }
});
