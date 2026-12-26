'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createServer } = require('../src/server.js');

function tmpDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'purchase-orders-')), 'po.db');
}
async function start(dbPath) {
  const server = createServer({ dbPath });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const stop = () => new Promise((r) => server.close(r));
  return { base, url: `${base}/purchase-orders`, stop };
}
const post = (url, body, raw) =>
  fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw ? body : JSON.stringify(body) });
function all(dbPath, sql) {
  const db = new DatabaseSync(dbPath);
  try { return db.prepare(sql).all(); } finally { db.close(); }
}
function exec(dbPath, sql) {
  const db = new DatabaseSync(dbPath);
  try { db.exec(sql); } finally { db.close(); }
}
const countOrders = (p) => Number(all(p, 'SELECT COUNT(*) AS n FROM purchase_orders')[0].n);
const countLines = (p) => Number(all(p, 'SELECT COUNT(*) AS n FROM purchase_order_lines')[0].n);

const supplier = {
  name: 'Shenzhen Moto Parts', country: 'CN', currency: 'CNY',
  contacts: [{ name: 'Li Wei' }], leadTimeDays: 30,
};
const part = { reference: 'FLT-001', designation: 'Filtre à huile', price: 4.5 };
const soldModel = {
  brand: 'Yamaha', model: 'MT-07', displacement: 689, type: 'roadster',
  sold: true, colors: ['rouge', 'noir'], price: 8999.99, warrantyMonths: 24,
};
const unsoldModel = { brand: 'Honda', model: 'CB500F', displacement: 471, type: 'roadster', sold: false };

// Fixtures through the API: one supplier, one part, one sold and one unsold model.
async function fixtures(base) {
  const s = await post(`${base}/suppliers`, supplier);
  assert.equal(s.status, 201);
  const p = await post(`${base}/parts`, part);
  assert.equal(p.status, 201);
  const m = await post(`${base}/models`, soldModel);
  assert.equal(m.status, 201);
  const u = await post(`${base}/models`, unsoldModel);
  assert.equal(u.status, 201);
  return { supplierId: (await s.json()).id, soldId: (await m.json()).id, unsoldId: (await u.json()).id };
}
function goodOrder(f) {
  return {
    supplierId: f.supplierId,
    lines: [
      { partReference: part.reference, quantity: 10, price: 2.5 },
      { modelId: f.soldId, color: 'rouge', quantity: 2, price: 5000 },
    ],
  };
}

// R5 (I5): an order with a part line and a sold-model+color line is created as BROUILLON.
test('R5: POST /purchase-orders with part and sold-model lines returns 201 BROUILLON', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    const f = await fixtures(base);
    const res = await post(url, goodOrder(f));
    assert.equal(res.status, 201);
    const b = await res.json();
    assert.equal(typeof b.id, 'number');
    assert.equal(b.status, 'BROUILLON');
    assert.equal(b.supplierId, f.supplierId);
    assert.equal(b.currency, 'CNY');
    assert.equal(b.lines.length, 2);
    assert.deepEqual(b.lines[0], {
      id: b.lines[0].id, partReference: 'FLT-001', modelId: null, color: null,
      quantityOrdered: 10, receivedQuantity: 0, remaining: 10, price: 2.5,
    });
    assert.deepEqual(b.lines[1], {
      id: b.lines[1].id, partReference: null, modelId: f.soldId, color: 'rouge',
      quantityOrdered: 2, receivedQuantity: 0, remaining: 2, price: 5000,
    });
    assert.equal(countOrders(dbPath), 1);
    const lines = all(dbPath, 'SELECT received_quantity FROM purchase_order_lines');
    assert.deepEqual(lines.map((l) => Number(l.received_quantity)), [0, 0]);
  } finally { await stop(); }
});

test('R5: currency in the body overrides the supplier default', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    const f = await fixtures(base);
    const res = await post(url, { ...goodOrder(f), currency: 'USD' });
    assert.equal(res.status, 201);
    assert.equal((await res.json()).currency, 'USD');
    assert.equal(all(dbPath, 'SELECT currency FROM purchase_orders')[0].currency, 'USD');
  } finally { await stop(); }
});

// R5: bad input is refused with 400 and nothing is stored.
test('R5: invalid orders return 400 and store nothing', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    const f = await fixtures(base);
    const pl = (extra) => ({ partReference: part.reference, quantity: 1, price: 1, ...extra });
    const cases = [
      { supplierId: f.supplierId },
      { supplierId: f.supplierId, lines: [] },
      { supplierId: f.supplierId, lines: [pl({ quantity: 0 })] },
      { supplierId: f.supplierId, lines: [pl({ quantity: -1 })] },
      { supplierId: f.supplierId, lines: [pl({ quantity: 1.5 })] },
      { supplierId: f.supplierId, lines: [pl({ price: -1 })] },
      { supplierId: f.supplierId, lines: [pl({ modelId: f.soldId, color: 'rouge' })] },
      { supplierId: f.supplierId, lines: [{ quantity: 1, price: 1 }] },
      { supplierId: f.supplierId, lines: [{ modelId: f.soldId, quantity: 1, price: 1 }] },
      { supplierId: f.supplierId, lines: [{ modelId: f.unsoldId, color: 'rouge', quantity: 1, price: 1 }] },
      { supplierId: f.supplierId, lines: [{ modelId: f.soldId, color: 'bleu', quantity: 1, price: 1 }] },
      { ...goodOrder(f), currency: 'GBP' },
    ];
    for (const body of cases) {
      const res = await post(url, body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(typeof (await res.json()).error, 'string');
    }
    const bad = await post(url, '{not json', true);
    assert.equal(bad.status, 400);
    assert.equal(countOrders(dbPath), 0);
    assert.equal(countLines(dbPath), 0);
  } finally { await stop(); }
});

test('R5: unsold model and unknown color give their own 400 messages', async () => {
  const { base, url, stop } = await start(tmpDb());
  try {
    const f = await fixtures(base);
    let res = await post(url, { supplierId: f.supplierId, lines: [{ modelId: f.unsoldId, color: 'rouge', quantity: 1, price: 1 }] });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, `model ${f.unsoldId} is not sold`);
    res = await post(url, { supplierId: f.supplierId, lines: [{ modelId: f.soldId, color: 'bleu', quantity: 1, price: 1 }] });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, `color bleu is not a color of model ${f.soldId}`);
  } finally { await stop(); }
});

// R5: unknown supplier, part or model gives 404; a valid first line is not kept (atomic).
test('R5: unknown supplier, part or model returns 404 and stores nothing', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    const f = await fixtures(base);
    const cases = [
      [{ ...goodOrder(f), supplierId: 999 }, 'supplier 999 not found'],
      [{ supplierId: f.supplierId, lines: [{ partReference: 'NOPE', quantity: 1, price: 1 }] }, 'part NOPE not found'],
      [{ supplierId: f.supplierId, lines: [{ modelId: 999, color: 'rouge', quantity: 1, price: 1 }] }, 'model 999 not found'],
      [{ supplierId: f.supplierId, lines: [goodOrder(f).lines[0], { partReference: 'NOPE', quantity: 1, price: 1 }] }, 'part NOPE not found'],
    ];
    for (const [body, error] of cases) {
      const res = await post(url, body);
      assert.equal(res.status, 404, JSON.stringify(body));
      assert.equal((await res.json()).error, error);
    }
    assert.equal(countOrders(dbPath), 0);
    assert.equal(countLines(dbPath), 0);
  } finally { await stop(); }
});

// R7 (I7): remaining = ordered − received, computed on read.
test('R7: GET /purchase-orders/:id shows quantityOrdered and remaining = ordered - received', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    const f = await fixtures(base);
    const created = await (await post(url, goodOrder(f))).json();
    let res = await fetch(`${url}/${created.id}`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), created);

    const partLine = created.lines[0].id;
    exec(dbPath, `UPDATE purchase_order_lines SET received_quantity = 4 WHERE id = ${partLine}`);
    res = await fetch(`${url}/${created.id}`);
    assert.equal(res.status, 200);
    const b = await res.json();
    assert.equal(b.lines[0].quantityOrdered, 10);
    assert.equal(b.lines[0].receivedQuantity, 4);
    assert.equal(b.lines[0].remaining, 6);
    assert.deepEqual(b.lines[1], created.lines[1]);
  } finally { await stop(); }
});

test('R7: status CHECK accepts the five accented names and refuses others', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    const f = await fixtures(base);
    const { id } = await (await post(url, goodOrder(f))).json();
    for (const s of ['ENVOYÉE', 'ANNULÉE', 'PARTIELLEMENT_REÇUE', 'REÇUE', 'BROUILLON']) {
      exec(dbPath, `UPDATE purchase_orders SET status = '${s}' WHERE id = ${id}`);
    }
    exec(dbPath, `UPDATE purchase_orders SET status = 'REÇUE' WHERE id = ${id}`);
    assert.equal((await (await fetch(`${url}/${id}`)).json()).status, 'REÇUE');
    assert.throws(() => exec(dbPath, `UPDATE purchase_orders SET status = 'RECUE' WHERE id = ${id}`), /CHECK/);
  } finally { await stop(); }
});

test('R7: unknown ids give 404, wrong methods give 405', async () => {
  const { base, url, stop } = await start(tmpDb());
  try {
    await fixtures(base);
    for (const id of ['999', 'abc']) {
      const res = await fetch(`${url}/${id}`);
      assert.equal(res.status, 404);
      assert.equal((await res.json()).error, `purchase order ${id} not found`);
    }
    let res = await fetch(url);
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'POST');
    res = await post(`${url}/1`, {});
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'GET');
  } finally { await stop(); }
});

// R8: existing routes still answer on the same server.
test('R8: POST /parts and GET /parts/:reference still work alongside purchase orders', async () => {
  const { base, url, stop } = await start(tmpDb());
  try {
    const f = await fixtures(base);
    assert.equal((await post(url, goodOrder(f))).status, 201);
    const res = await post(`${base}/parts`, { reference: 'BRK-9', designation: 'Plaquette', price: 12 });
    assert.equal(res.status, 201);
    const got = await fetch(`${base}/parts/BRK-9`);
    assert.equal(got.status, 200);
    assert.equal((await got.json()).reference, 'BRK-9');
  } finally { await stop(); }
});

// R6 (I6): status transitions send and cancel.
const statusOf = (p, id) => all(p, `SELECT status FROM purchase_orders WHERE id = ${id}`)[0].status;
async function newOrder(base, url) {
  const f = await fixtures(base);
  return (await (await post(url, goodOrder(f))).json()).id;
}
async function act(url, id, action, status, error) {
  const res = await fetch(`${url}/${id}/${action}`, { method: 'POST' });
  assert.equal(res.status, status, `${action} ${id}`);
  const b = await res.json();
  if (error !== undefined) assert.equal(b.error, error);
  return b;
}

test('R6: send moves BROUILLON to ENVOYÉE', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    const id = await newOrder(base, url);
    assert.equal(statusOf(dbPath, id), 'BROUILLON');
    const b = await act(url, id, 'send', 200);
    assert.equal(b.status, 'ENVOYÉE');
    assert.equal(b.id, id);
    assert.equal(b.lines.length, 2);
    assert.equal(statusOf(dbPath, id), 'ENVOYÉE');
    assert.equal((await (await fetch(`${url}/${id}`)).json()).status, 'ENVOYÉE');
  } finally { await stop(); }
});

test('R6: cancel moves BROUILLON to ANNULÉE', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    const id = await newOrder(base, url);
    assert.equal((await act(url, id, 'cancel', 200)).status, 'ANNULÉE');
    assert.equal(statusOf(dbPath, id), 'ANNULÉE');
  } finally { await stop(); }
});

test('R6: cancel moves ENVOYÉE to ANNULÉE', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    const id = await newOrder(base, url);
    await act(url, id, 'send', 200);
    assert.equal((await act(url, id, 'cancel', 200)).status, 'ANNULÉE');
    assert.equal(statusOf(dbPath, id), 'ANNULÉE');
  } finally { await stop(); }
});

test('R6: send twice, send after cancel and cancel twice give 409', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    const id = await newOrder(base, url);
    await act(url, id, 'send', 200);
    await act(url, id, 'send', 409, 'cannot send a purchase order in status ENVOYÉE');
    assert.equal(statusOf(dbPath, id), 'ENVOYÉE');
    await act(url, id, 'cancel', 200);
    await act(url, id, 'send', 409, 'cannot send a purchase order in status ANNULÉE');
    assert.equal(statusOf(dbPath, id), 'ANNULÉE');
    await act(url, id, 'cancel', 409, 'cannot cancel a purchase order in status ANNULÉE');
    assert.equal(statusOf(dbPath, id), 'ANNULÉE');
  } finally { await stop(); }
});

test('R6: cancel gives 409 when a line has a received quantity', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    const id = await newOrder(base, url);
    await act(url, id, 'send', 200);
    exec(dbPath, `UPDATE purchase_order_lines SET received_quantity = 1
      WHERE id = (SELECT MIN(id) FROM purchase_order_lines WHERE order_id = ${id})`);
    await act(url, id, 'cancel', 409, 'cannot cancel a purchase order with received quantities');
    assert.equal(statusOf(dbPath, id), 'ENVOYÉE');
    // The guard is the sum of received quantities, not the status (D5).
    exec(dbPath, `UPDATE purchase_orders SET status = 'BROUILLON' WHERE id = ${id}`);
    await act(url, id, 'cancel', 409, 'cannot cancel a purchase order with received quantities');
    assert.equal(statusOf(dbPath, id), 'BROUILLON');
  } finally { await stop(); }
});

test('R6: PARTIELLEMENT_REÇUE and REÇUE pass the CHECK but no route reaches or leaves them', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    const id = await newOrder(base, url);
    exec(dbPath, `UPDATE purchase_orders SET status = 'PARTIELLEMENT_REÇUE' WHERE id = ${id}`);
    await act(url, id, 'send', 409, 'cannot send a purchase order in status PARTIELLEMENT_REÇUE');
    await act(url, id, 'cancel', 409, 'cannot cancel a purchase order in status PARTIELLEMENT_REÇUE');
    exec(dbPath, `UPDATE purchase_orders SET status = 'REÇUE' WHERE id = ${id}`);
    await act(url, id, 'send', 409, 'cannot send a purchase order in status REÇUE');
    await act(url, id, 'cancel', 409, 'cannot cancel a purchase order in status REÇUE');
    assert.equal(statusOf(dbPath, id), 'REÇUE');
    assert.throws(() => exec(dbPath, `UPDATE purchase_orders SET status = 'LIVRÉE' WHERE id = ${id}`), /CHECK/);
  } finally { await stop(); }
});

test('R6: transitions on unknown ids give 404, wrong methods give 405', async () => {
  const { base, url, stop } = await start(tmpDb());
  try {
    const id = await newOrder(base, url);
    await act(url, '999', 'send', 404, 'purchase order 999 not found');
    await act(url, 'abc', 'cancel', 404, 'purchase order abc not found');
    for (const action of ['send', 'cancel']) {
      const res = await fetch(`${url}/${id}/${action}`);
      assert.equal(res.status, 405);
      assert.equal(res.headers.get('allow'), 'POST');
    }
    assert.equal((await fetch(`${url}/${id}/other`, { method: 'POST' })).status, 404);
  } finally { await stop(); }
});

// PRIX-MAX-2: a price whose cents are not a safe integer is refused on write.
// 90071992547409.92 is the smallest unsafe price (2^53 cents), 90071992547409.91 the
// largest safe one (Number.MAX_SAFE_INTEGER cents). Keep them literal.
const TOO_LARGE = [1000000000000000, 90071992547409.92];
const TOO_LARGE_ERROR = 'price is too large: its value in cents must be a safe integer';

// Without the check, the order is committed, then reading it back throws and the
// POST is never answered: the timeout makes the test fail instead of hanging.
test('PRIX-MAX-2 R2: POST /purchase-orders refuses a too-large line price with 400 and stores nothing', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    const f = await fixtures(base);
    for (const i of [0, 1]) {
      for (const price of TOO_LARGE) {
        const order = goodOrder(f);
        order.lines[i].price = price;
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(order),
          signal: AbortSignal.timeout(2000),
        });
        assert.equal(res.status, 400, `line ${i}, price ${price}`);
        assert.deepEqual(await res.json(), { error: `lines[${i}].${TOO_LARGE_ERROR}` });
        assert.equal(countOrders(dbPath), 0);
        assert.equal(countLines(dbPath), 0);
      }
    }
  } finally { await stop(); }
});

test('PRIX-MAX-2 R4: POST /purchase-orders accepts the largest safe price and GET returns it', async () => {
  const { base, url, stop } = await start(tmpDb());
  try {
    const f = await fixtures(base);
    const order = goodOrder(f);
    order.lines[1].price = 90071992547409.91;
    const res = await post(url, order);
    assert.equal(res.status, 201);
    const got = await fetch(`${url}/${(await res.json()).id}`);
    assert.equal(got.status, 200);
    assert.deepEqual((await got.json()).lines.map((l) => l.price), [2.5, 90071992547409.91]);
  } finally { await stop(); }
});
