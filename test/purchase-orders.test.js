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
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), []);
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

test('R6: PARTIELLEMENT_REÇUE and REÇUE pass the CHECK and neither send nor cancel leaves them', async () => {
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

// RECEPTION: POST /purchase-orders/:id/receive. A missing route also answers 404,
// so every refusal asserts its exact message, not only its status.
async function receive(url, id, body, status, error, raw) {
  const res = await fetch(`${url}/${id}/receive`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: raw ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(2000),
  });
  const b = await res.json();
  const label = `receive ${id} ${raw ? body : JSON.stringify(body)}: ${JSON.stringify(b)}`;
  assert.equal(res.status, status, label);
  if (error !== undefined) assert.deepEqual(b, { error }, label);
  return b;
}
async function getOrder(url, id) {
  const res = await fetch(`${url}/${id}`);
  assert.equal(res.status, 200);
  return res.json();
}
// A sent order with a line of 10 and a line of 2. f comes from one fixtures() call per server.
async function sentOrder(url, f) {
  const res = await post(url, goodOrder(f));
  assert.equal(res.status, 201);
  return act(url, (await res.json()).id, 'send', 200);
}
const lines = (...pairs) => ({ lines: pairs.map(([lineId, quantity]) => ({ lineId, quantity })) });

test('RECEPTION R1: two receipts of one line add up and the 200 body equals the next GET', async () => {
  const { base, url, stop } = await start(tmpDb());
  try {
    const o = await sentOrder(url, await fixtures(base));
    for (const [quantity, received, remaining] of [[4, 4, 6], [6, 10, 0]]) {
      const b = await receive(url, o.id, lines([o.lines[0].id, quantity]), 200);
      assert.equal(b.lines[0].receivedQuantity, received);
      assert.equal(b.lines[0].remaining, remaining);
      assert.deepEqual(b.lines[1], o.lines[1]);
      assert.deepEqual(await getOrder(url, o.id), b);
    }
  } finally { await stop(); }
});

test('RECEPTION R2: a line left out keeps the order PARTIELLEMENT_REÇUE until it is received', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    const o = await sentOrder(url, await fixtures(base));
    assert.equal((await receive(url, o.id, lines([o.lines[0].id, 10]), 200)).status, 'PARTIELLEMENT_REÇUE');
    assert.equal(statusOf(dbPath, o.id), 'PARTIELLEMENT_REÇUE');
    assert.equal((await receive(url, o.id, lines([o.lines[1].id, 2]), 200)).status, 'REÇUE');
    assert.equal(statusOf(dbPath, o.id), 'REÇUE');
  } finally { await stop(); }
});

test('RECEPTION R2: one receipt of every whole line gives REÇUE', async () => {
  const { base, url, stop } = await start(tmpDb());
  try {
    const o = await sentOrder(url, await fixtures(base));
    const b = await receive(url, o.id, lines([o.lines[0].id, 10], [o.lines[1].id, 2]), 200);
    assert.equal(b.status, 'REÇUE');
    assert.deepEqual(b.lines.map((l) => l.remaining), [0, 0]);
  } finally { await stop(); }
});

test('RECEPTION R3: BROUILLON, ANNULÉE and REÇUE refuse a receipt with 409 and do not change', async () => {
  const { base, url, stop } = await start(tmpDb());
  try {
    const f = await fixtures(base);
    const draft = await (await post(url, goodOrder(f))).json();
    const cancelled = await sentOrder(url, f);
    await act(url, cancelled.id, 'cancel', 200);
    const complete = await sentOrder(url, f);
    await receive(url, complete.id, lines([complete.lines[0].id, 10], [complete.lines[1].id, 2]), 200);
    for (const [o, status] of [[draft, 'BROUILLON'], [cancelled, 'ANNULÉE'], [complete, 'REÇUE']]) {
      const before = await getOrder(url, o.id);
      assert.equal(before.status, status);
      await receive(url, o.id, lines([o.lines[0].id, 1]), 409, `cannot receive a purchase order in status ${status}`);
      assert.deepEqual(await getOrder(url, o.id), before);
    }
  } finally { await stop(); }
});

test('RECEPTION R4: the remainder + 1 gives 409, exactly the remainder gives 200', async () => {
  const { base, url, stop } = await start(tmpDb());
  try {
    const o = await sentOrder(url, await fixtures(base));
    const line = o.lines[0].id;
    const before = await receive(url, o.id, lines([line, 4]), 200);
    await receive(url, o.id, lines([line, 7]), 409, `lines[0].quantity exceeds the remaining quantity 6 of line ${line}`);
    assert.deepEqual(await getOrder(url, o.id), before);
    assert.equal((await receive(url, o.id, lines([line, 6]), 200)).lines[0].remaining, 0);
  } finally { await stop(); }
});

test('RECEPTION R5: bad bodies give 400 with their message and change nothing', async () => {
  const { base, url, stop } = await start(tmpDb());
  try {
    const f = await fixtures(base);
    const o = await sentOrder(url, f);
    const other = await sentOrder(url, f);
    const line = o.lines[0].id;
    const foreign = other.lines[0].id;
    const NO_LINES = 'a receipt needs at least one line';
    const BAD_QUANTITY = 'lines[0].quantity must be an integer > 0';
    const BAD_LINE_ID = 'lines[0].lineId must be an integer >= 1';
    const cases = [
      [[], 'body must be a JSON object with lines'],
      [null, 'body must be a JSON object with lines'],
      [{}, NO_LINES],
      [{ lines: 'x' }, NO_LINES],
      [{ lines: [] }, NO_LINES],
      [{ lines: [3] }, 'lines[0] must be an object'],
      [{ lines: [{ lineId: line }] }, BAD_QUANTITY],
      [lines([line, 0]), BAD_QUANTITY],
      [lines([line, -1]), BAD_QUANTITY],
      [lines([line, 1.5]), BAD_QUANTITY],
      [lines([line, '2']), BAD_QUANTITY],
      [{ lines: [{ quantity: 1 }] }, BAD_LINE_ID],
      [lines([0, 1]), BAD_LINE_ID],
      [lines([1.5, 1]), BAD_LINE_ID],
      [lines([String(line), 1]), BAD_LINE_ID],
      [lines([foreign, 1]), `line ${foreign} is not a line of purchase order ${o.id}`],
      // 1 + 1 fits the remainder: only the duplicate explains the refusal.
      [lines([line, 1], [line, 1]), `lines[1].lineId ${line} is cited twice`],
    ];
    for (const [body, error] of cases) {
      await receive(url, o.id, body, 400, error);
      assert.deepEqual(await getOrder(url, o.id), o);
    }
    await receive(url, o.id, '{not json', 400, 'body is not valid JSON', true);
    assert.deepEqual(await getOrder(url, o.id), o);
    assert.deepEqual(await getOrder(url, other.id), other);
  } finally { await stop(); }
});

test('RECEPTION R5: an unknown order gives 404, even with a bad body', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    await receive(url, '999', lines([1, 1]), 404, 'purchase order 999 not found');
    await receive(url, '999', {}, 404, 'purchase order 999 not found');
    await receive(url, '999', '{not json', 404, 'purchase order 999 not found', true);
    await receive(url, 'abc', lines([1, 1]), 404, 'purchase order abc not found');
  } finally { await stop(); }
});

test('RECEPTION R5: GET on the receive route gives 405 with Allow: POST', async () => {
  const { base, url, stop } = await start(tmpDb());
  try {
    const o = await sentOrder(url, await fixtures(base));
    const res = await fetch(`${url}/${o.id}/receive`);
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'POST');
    assert.deepEqual(await res.json(), { error: 'method not allowed, use POST' });
  } finally { await stop(); }
});

test('RECEPTION D4: a 400 wins over a 409, whatever the order of the lines', async () => {
  const { base, url, stop } = await start(tmpDb());
  try {
    const f = await fixtures(base);
    const draft = await (await post(url, goodOrder(f))).json();
    await receive(url, draft.id, lines([draft.lines[0].id, 0]), 400, 'lines[0].quantity must be an integer > 0');
    const o = await sentOrder(url, f);
    const foreign = draft.lines[0].id;
    await receive(url, o.id, lines([o.lines[0].id, 11], [foreign, 1]), 400,
      `line ${foreign} is not a line of purchase order ${o.id}`);
  } finally { await stop(); }
});

// The valid line comes first: code that writes line by line would keep it.
test('RECEPTION R6: a refused second line leaves the valid first line unchanged', async () => {
  const { base, url, stop } = await start(tmpDb());
  try {
    const f = await fixtures(base);
    const o = await sentOrder(url, f);
    const foreign = (await sentOrder(url, f)).lines[0].id;
    const [first, second] = o.lines.map((l) => l.id);
    const refusals = [
      [[foreign, 1], 400, `line ${foreign} is not a line of purchase order ${o.id}`],
      [[second, 3], 409, `lines[1].quantity exceeds the remaining quantity 2 of line ${second}`],
    ];
    let before = await getOrder(url, o.id);
    for (const [refused, status, error] of refusals) {
      await receive(url, o.id, lines([first, 1], refused), status, error);
      assert.deepEqual(await getOrder(url, o.id), before);
      const received = before.lines[0].receivedQuantity;
      before = await receive(url, o.id, lines([first, 1]), 200);
      assert.equal(before.lines[0].receivedQuantity, received + 1);
    }
  } finally { await stop(); }
});

// node:sqlite cannot read 10^18 as a number: reading the order throws. So the altered
// order is never read by GET here, and its quantity is never selected.
test('RECEPTION R6: an order that cannot be read gives 500 and stores nothing', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    const f = await fixtures(base);
    const o = await sentOrder(url, f);
    const other = await sentOrder(url, f);
    const [first, second] = o.lines.map((l) => l.id);
    exec(dbPath, `UPDATE purchase_order_lines SET quantity = 1000000000000000000 WHERE id = ${second}`);
    await receive(url, o.id, lines([first, 1]), 500, 'could not store the receipt');
    const row = all(dbPath, `SELECT received_quantity FROM purchase_order_lines WHERE id = ${first}`)[0];
    assert.equal(Number(row.received_quantity), 0);
    assert.equal(statusOf(dbPath, o.id), 'ENVOYÉE');
    await receive(url, other.id, lines([other.lines[0].id, 1]), 200);
  } finally { await stop(); }
});

// The trigger makes the status update fail once the line is written: only a
// rollback puts the quantity back.
test('RECEPTION R6: a failure after the line update rolls the quantity back', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    const o = await sentOrder(url, await fixtures(base));
    const body = lines([o.lines[0].id, 4]);
    exec(dbPath, `CREATE TRIGGER fail_status BEFORE UPDATE OF status ON purchase_orders
      BEGIN SELECT RAISE(ABORT, 'test failure'); END`);
    await receive(url, o.id, body, 500, 'could not store the receipt');
    assert.deepEqual(await getOrder(url, o.id), o);
    exec(dbPath, 'DROP TRIGGER fail_status');
    assert.equal((await receive(url, o.id, body, 200)).lines[0].receivedQuantity, 4);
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

// ENTIERS-MAX: an integer above Number.MAX_SAFE_INTEGER is refused on write, because
// node:sqlite throws when it reads one back. 9007199254740992 is the smallest refused
// value, 9007199254740991 the largest accepted one. Keep them literal.
const TOO_LARGE_INTEGERS = [9007199254740992, 100000000000000000];
// Without the check, the order is stored and the POST is never answered: the timeout
// makes the test fail instead of hanging.
const postInTime = (url, body) =>
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(2000),
  });
function orderWithQuantity(f, i, quantity) {
  const order = goodOrder(f);
  order.lines[i].quantity = quantity;
  return order;
}

for (const i of [0, 1]) {
  test(`ENTIERS-MAX R1: POST /purchase-orders refuses a too-large quantity on line ${i} only, stores nothing and still answers`, async () => {
    const dbPath = tmpDb();
    const { base, url, stop } = await start(dbPath);
    try {
      const f = await fixtures(base);
      for (const quantity of TOO_LARGE_INTEGERS) {
        const res = await postInTime(url, orderWithQuantity(f, i, quantity));
        assert.equal(res.status, 400, `quantity ${quantity}`);
        assert.deepEqual(await res.json(), {
          error: `lines[${i}].quantity is too large: it must be at most 9007199254740991`,
        });
        assert.equal(countOrders(dbPath), 0);
        assert.equal(countLines(dbPath), 0);
      }
      const next = await postInTime(url, goodOrder(f));
      assert.equal(next.status, 201);
      assert.equal((await getOrder(url, (await next.json()).id)).lines.length, 2);
    } finally { await stop(); }
  });
}

test('ENTIERS-MAX R5: POST /purchase-orders accepts quantity 9007199254740991 and GET returns it', async () => {
  const { base, url, stop } = await start(tmpDb());
  try {
    const f = await fixtures(base);
    const res = await postInTime(url, orderWithQuantity(f, 1, 9007199254740991));
    assert.equal(res.status, 201);
    const got = await fetch(`${url}/${(await res.json()).id}`, { signal: AbortSignal.timeout(2000) });
    assert.equal(got.status, 200);
    assert.deepEqual((await got.json()).lines.map((l) => l.quantityOrdered), [10, 9007199254740991]);
  } finally { await stop(); }
});

test('ENTIERS-MAX R7: other invalid quantities keep their message', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    const f = await fixtures(base);
    for (const quantity of [0, -1, 1.5, 'abc', -100000000000000000]) {
      const res = await postInTime(url, orderWithQuantity(f, 1, quantity));
      assert.equal(res.status, 400, `quantity ${quantity}`);
      assert.deepEqual(await res.json(), { error: 'lines[1].quantity must be an integer > 0' });
    }
    assert.equal(countOrders(dbPath), 0);
  } finally { await stop(); }
});

// SUIVI-COMMANDES: list of all purchase orders.
test('list: GET /purchase-orders on an empty store returns 200 []', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    const res = await fetch(url);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), []);
  } finally { await stop(); }
});

test('list: GET /purchase-orders returns every order by number, each as GET /purchase-orders/:id', async () => {
  const { base, url, stop } = await start(tmpDb());
  try {
    const f = await fixtures(base);
    const ids = [];
    for (let i = 0; i < 3; i++) {
      const res = await post(url, goodOrder(f));
      assert.equal(res.status, 201);
      ids.push((await res.json()).id);
    }
    // The second order is partially received, the two others stay as drafts.
    assert.equal((await fetch(`${url}/${ids[1]}/send`, { method: 'POST' })).status, 200);
    const sent = await (await fetch(`${url}/${ids[1]}`)).json();
    const received = await post(`${url}/${ids[1]}/receive`, { lines: [{ lineId: sent.lines[0].id, quantity: 4 }] });
    assert.equal(received.status, 200);

    const res = await fetch(url);
    assert.equal(res.status, 200);
    const list = await res.json();
    assert.deepEqual(list.map((o) => o.id), ids);
    assert.deepEqual(list.map((o) => o.status), ['BROUILLON', 'PARTIELLEMENT_REÇUE', 'BROUILLON']);
    for (const order of list) {
      assert.deepEqual(order, await (await fetch(`${url}/${order.id}`)).json());
    }
  } finally { await stop(); }
});

test('list: PUT /purchase-orders gives 405 Allow GET, POST and POST still creates', async () => {
  const { base, url, stop } = await start(tmpDb());
  try {
    const f = await fixtures(base);
    const refused = await fetch(url, { method: 'PUT' });
    assert.equal(refused.status, 405);
    assert.equal(refused.headers.get('allow'), 'GET, POST');
    assert.deepEqual(await refused.json(), { error: 'method not allowed, use GET or POST' });
    const created = await post(url, goodOrder(f));
    assert.equal(created.status, 201);
    assert.deepEqual(await (await fetch(url)).json(), [await created.json()]);
  } finally { await stop(); }
});

// The altered order is never read alone: the single read does not catch the failure.
test('list: an unreadable order gives 500, logs the cause and the server still answers', async (t) => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    const f = await fixtures(base);
    const intact = await (await post(url, goodOrder(f))).json();
    const altered = await (await post(url, goodOrder(f))).json();
    // 2^53 + 1: node:sqlite throws when it reads this integer as a number.
    exec(dbPath, `UPDATE purchase_order_lines SET price_cents = 9007199254740993 WHERE id = ${altered.lines[0].id}`);
    const logged = t.mock.method(console, 'error', () => {});
    const res = await fetch(url);
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), { error: 'could not read the purchase orders' });
    assert.equal(logged.mock.callCount(), 1);
    assert.match(logged.mock.calls[0].arguments[0], /^could not read the purchase orders, .*: .*too large/);
    const got = await fetch(`${url}/${intact.id}`);
    assert.equal(got.status, 200);
    assert.deepEqual(await got.json(), intact);
  } finally { await stop(); }
});

// SUIVI-COMMANDES: filter of the list by status. Literal names: they are the contract.
const FIVE_STATUSES = ['BROUILLON', 'ENVOYÉE', 'ANNULÉE', 'PARTIELLEMENT_REÇUE', 'REÇUE'];
const BAD_STATUS = 'status must be one of BROUILLON, ENVOYÉE, ANNULÉE, PARTIELLEMENT_REÇUE, REÇUE';
const byStatus = (url, status) => fetch(`${url}?status=${encodeURIComponent(status)}`);

test('filter: ?status= returns only the orders of each of the five statuses, by number', async () => {
  const { base, url, stop } = await start(tmpDb());
  try {
    const f = await fixtures(base);
    const create = async () => (await (await post(url, goodOrder(f))).json()).id;
    const draft1 = await create();
    const sent = (await sentOrder(url, f)).id;
    const cancelled = await create();
    await act(url, cancelled, 'cancel', 200);
    const partial = await sentOrder(url, f);
    await receive(url, partial.id, lines([partial.lines[0].id, 4]), 200);
    const draft2 = await create();
    const full = await sentOrder(url, f);
    await receive(url, full.id, lines([full.lines[0].id, 10], [full.lines[1].id, 2]), 200);
    const expected = [[draft1, draft2], [sent], [cancelled], [partial.id], [full.id]];
    for (const [i, status] of FIVE_STATUSES.entries()) {
      const res = await byStatus(url, status);
      assert.equal(res.status, 200, status);
      const list = await res.json();
      assert.deepEqual(list.map((o) => o.id), expected[i], status);
      for (const order of list) {
        assert.equal(order.status, status);
        assert.deepEqual(order, await getOrder(url, order.id));
      }
    }
  } finally { await stop(); }
});

test('filter: a status with no order returns 200 []', async () => {
  const { base, url, stop } = await start(tmpDb());
  try {
    const expectEmpty = async (status) => {
      const res = await byStatus(url, status);
      assert.equal(res.status, 200, status);
      assert.deepEqual(await res.json(), [], status);
    };
    for (const status of FIVE_STATUSES) await expectEmpty(status);
    await newOrder(base, url);
    for (const status of FIVE_STATUSES.slice(1)) await expectEmpty(status);
  } finally { await stop(); }
});

test('filter: an unknown, wrong-case or empty status gives 400 listing the five names', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    for (const query of ['status=LIVREE', 'status=brouillon', 'status=ENVOYEE', 'status=', 'status']) {
      const res = await fetch(`${url}?${query}`);
      assert.equal(res.status, 400, query);
      assert.deepEqual(await res.json(), { error: BAD_STATUS }, query);
    }
    // Only a GET with a status is claimed.
    assert.equal((await fetch(`${url}?x=1`)).status, 404);
    assert.equal((await post(`${url}?status=BROUILLON`, {})).status, 404);
  } finally { await stop(); }
});

test('filter: other parameters are ignored and the first status wins', async () => {
  const { base, url, stop } = await start(tmpDb());
  try {
    const id = await newOrder(base, url);
    for (const query of ['status=BROUILLON&x=1', 'x=1&status=BROUILLON', 'status=BROUILLON&status=nope']) {
      const res = await fetch(`${url}?${query}`);
      assert.equal(res.status, 200, query);
      assert.deepEqual((await res.json()).map((o) => o.id), [id], query);
    }
    const res = await fetch(`${url}?status=nope&status=BROUILLON`);
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: BAD_STATUS });
  } finally { await stop(); }
});

// The altered order is never read alone: the single read does not catch the failure.
test('filter: an unreadable order gives 500 only to the lists that include it', async (t) => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    const f = await fixtures(base);
    const sent = await sentOrder(url, f);
    const altered = await (await post(url, goodOrder(f))).json();
    exec(dbPath, `UPDATE purchase_order_lines SET price_cents = 9007199254740993 WHERE id = ${altered.lines[0].id}`);
    t.mock.method(console, 'error', () => {});
    const res = await byStatus(url, 'BROUILLON');
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), { error: 'could not read the purchase orders' });
    const ok = await byStatus(url, 'ENVOYÉE');
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), [sent]);
  } finally { await stop(); }
});

// R6: summary of the orders, total and count of each of the five statuses.
async function expectSummary(url, total, counts) {
  const res = await fetch(`${url}/summary`);
  assert.equal(res.status, 200);
  const byStatusCounts = Object.fromEntries(FIVE_STATUSES.map((s, i) => [s, counts[i]]));
  assert.deepEqual(await res.json(), { total, byStatus: byStatusCounts });
}

test('summary: an empty store gives total 0 and five zeros; only that exact URL, only GET', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    await expectSummary(url, 0, [0, 0, 0, 0, 0]);
    const res = await post(`${url}/summary`, {});
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'GET');
    assert.equal((await fetch(`${url}/summary?x=1`)).status, 404);
  } finally { await stop(); }
});

test('summary: statuses with no order stay at 0 and the single read is unchanged', async () => {
  const { base, url, stop } = await start(tmpDb());
  try {
    const f = await fixtures(base);
    const first = await (await post(url, goodOrder(f))).json();
    for (let i = 0; i < 2; i++) assert.equal((await post(url, goodOrder(f))).status, 201);
    await sentOrder(url, f);
    await expectSummary(url, 4, [3, 1, 0, 0, 0]);
    assert.deepEqual(await getOrder(url, 1), first);
  } finally { await stop(); }
});

test('summary: counts every status after send, cancel and receive', async () => {
  const { base, url, stop } = await start(tmpDb());
  try {
    const f = await fixtures(base);
    const create = async () => (await (await post(url, goodOrder(f))).json()).id;
    await create();
    await sentOrder(url, f);
    await sentOrder(url, f);
    for (let i = 0; i < 3; i++) await act(url, await create(), 'cancel', 200);
    const partial = await sentOrder(url, f);
    await receive(url, partial.id, lines([partial.lines[0].id, 4]), 200);
    for (let i = 0; i < 2; i++) {
      const full = await sentOrder(url, f);
      await receive(url, full.id, lines([full.lines[0].id, 10], [full.lines[1].id, 2]), 200);
    }
    await expectSummary(url, 9, [1, 2, 3, 1, 2]);
  } finally { await stop(); }
});

test('summary: an unreadable store gives 500, logs the cause and the server still answers', async (t) => {
  const dbPath = tmpDb();
  const { url, stop } = await start(dbPath);
  try {
    exec(dbPath, 'ALTER TABLE purchase_orders RENAME TO purchase_orders_gone');
    const logged = t.mock.method(console, 'error', () => {});
    for (let i = 0; i < 2; i++) {
      const res = await fetch(`${url}/summary`);
      assert.equal(res.status, 500);
      assert.deepEqual(await res.json(), { error: 'could not read the purchase order summary' });
    }
    assert.equal(logged.mock.callCount(), 2);
    assert.match(logged.mock.calls[0].arguments[0], /^could not read the purchase order summary, .*no such table/);
  } finally { await stop(); }
});
