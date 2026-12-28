'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createServer } = require('../src/server.js');

function tmpDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'stock-')), 's.db');
}
function withDb(dbPath, fn) {
  const db = new DatabaseSync(dbPath);
  try { return fn(db); } finally { db.close(); }
}
const all = (dbPath, sql) => withDb(dbPath, (db) => db.prepare(sql).all().map((r) => ({ ...r })));
const exec = (dbPath, sql) => withDb(dbPath, (db) => db.exec(sql));
const countMovements = (dbPath) => all(dbPath, 'SELECT COUNT(*) AS n FROM stock_movements')[0].n;

// An exception in a request handler leaves the request unanswered: the timeout makes
// the test fail instead of hanging.
async function request(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  return { status: res.status, body: await res.json(), allow: res.headers.get('allow') };
}
async function expectStatus(status, method, url, body) {
  const res = await request(method, url, body);
  assert.equal(res.status, status, `${method} ${url}: ${JSON.stringify(res.body)}`);
  return res.body;
}

// Runs fn on a server over dbPath, with helpers that go through the API.
async function withServer(dbPath, fn) {
  const server = createServer({ dbPath });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const orders = `${base}/purchase-orders`;
  const api = {
    base,
    addPart: (reference) =>
      expectStatus(201, 'POST', `${base}/parts`, { reference, designation: `Pièce ${reference}`, price: 4.5 }),
    addSupplier: () => expectStatus(201, 'POST', `${base}/suppliers`, {
      name: 'Shenzhen Moto Parts', country: 'CN', currency: 'CNY',
      contacts: [{ name: 'Li Wei' }], leadTimeDays: 30,
    }),
    addModel: () => expectStatus(201, 'POST', `${base}/models`, {
      brand: 'Yamaha', model: 'MT-07', displacement: 689, type: 'roadster',
      sold: true, colors: ['rouge'], price: 8999.99, warrantyMonths: 24,
    }),
    draftOrder: (supplier, lines) =>
      expectStatus(201, 'POST', orders, { supplierId: supplier.id, lines }),
    async sentOrder(supplier, lines) {
      const o = await api.draftOrder(supplier, lines);
      return expectStatus(200, 'POST', `${orders}/${o.id}/send`);
    },
    getOrder: (id) => expectStatus(200, 'GET', `${orders}/${id}`),
    // pairs: [lineId, quantity], ...
    receive: (id, pairs, status = 200) => expectStatus(status, 'POST', `${orders}/${id}/receive`, {
      lines: pairs.map(([lineId, quantity]) => ({ lineId, quantity })),
    }),
    stock: (reference) =>
      expectStatus(200, 'GET', `${base}/parts/${encodeURIComponent(reference)}/stock`),
  };
  try {
    return await fn(api);
  } finally { await new Promise((r) => server.close(r)); }
}
const partLine = (partReference, quantity) => ({ partReference, quantity, price: 2.5 });
const modelLine = (model, quantity) => ({ modelId: model.id, color: 'rouge', quantity, price: 5000 });
const lineIds = (order) => order.lines.map((l) => l.id);

function assertUtcDate(date) {
  assert.equal(typeof date, 'string');
  assert.equal(new Date(date).toISOString(), date);
}

test('R1: each receipt adds a RECEPTION movement with its order, its line and its date', async () => {
  await withServer(tmpDb(), async (api) => {
    await api.addPart('A');
    await api.addPart('B');
    const supplier = await api.addSupplier();
    // The received line and order are not the first ones, so a mixed-up id shows.
    await api.sentOrder(supplier, [partLine('B', 1)]);
    const o = await api.sentOrder(supplier, [partLine('B', 1), partLine('A', 10)]);
    const lineId = o.lines[1].id;
    const bounds = [];
    for (const quantity of [4, 6]) {
      const before = Date.now();
      await api.receive(o.id, [[lineId, quantity]]);
      bounds.push([before, Date.now()]);
    }

    const stock = await api.stock('A');
    assert.equal(stock.quantity, 10);
    assert.deepEqual(
      stock.movements.map(({ type, quantity, orderId, lineId: line }) => [type, quantity, orderId, line]),
      [['RECEPTION', 4, o.id, lineId], ['RECEPTION', 6, o.id, lineId]],
    );
    stock.movements.forEach(({ date }, i) => {
      assertUtcDate(date);
      const [before, after] = bounds[i];
      assert.ok(Date.parse(date) >= before && Date.parse(date) <= after, `${date} is the time of receipt ${i}`);
    });
  });
});

test('R2: a refused receipt leaves no movement', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (api) => {
    await api.addPart('A');
    const supplier = await api.addSupplier();
    const o = await api.sentOrder(supplier, [partLine('A', 10), partLine('A', 5)]);
    const other = await api.sentOrder(supplier, [partLine('A', 10)]);
    const draft = await api.draftOrder(supplier, [partLine('A', 10)]);
    const [first, second] = lineIds(o);
    await api.receive(o.id, [[first, 3]]);
    const before = await api.stock('A');
    assert.equal(before.quantity, 3);

    const refused = [
      [o.id, [[first, 1], [other.lines[0].id, 1]], 400],
      [o.id, [[first, 1], [second, 6]], 409],
      [draft.id, [[draft.lines[0].id, 1]], 409],
    ];
    for (const [id, pairs, status] of refused) {
      await api.receive(id, pairs, status);
      assert.deepEqual(await api.stock('A'), before);
      assert.equal(countMovements(dbPath), 1);
    }
  });
});

for (const [what, event] of [
  ['the movement insert', 'BEFORE INSERT ON stock_movements'],
  ['the status update', 'BEFORE UPDATE OF status ON purchase_orders'],
]) {
  test(`R3: a failure of ${what} stores neither the receipt nor its movement`, async () => {
    const dbPath = tmpDb();
    await withServer(dbPath, async (api) => {
      await api.addPart('A');
      const o = await api.sentOrder(await api.addSupplier(), [partLine('A', 10)]);
      const receipt = [[o.lines[0].id, 4]];
      exec(dbPath, `CREATE TRIGGER test_failure ${event} BEGIN SELECT RAISE(ABORT, 'test failure'); END`);
      assert.deepEqual(await api.receive(o.id, receipt, 500), { error: 'could not store the receipt' });
      assert.deepEqual(await api.getOrder(o.id), o);
      assert.deepEqual(await api.stock('A'), { reference: 'A', quantity: 0, movements: [] });

      exec(dbPath, 'DROP TRIGGER test_failure');
      assert.equal((await api.receive(o.id, receipt)).lines[0].receivedQuantity, 4);
      const stock = await api.stock('A');
      assert.deepEqual([stock.quantity, stock.movements.length], [4, 1]);
    });
  });
}

test('R4: a part is added up over lines and orders, in the order stored, without the other parts', async () => {
  await withServer(tmpDb(), async (api) => {
    await api.addPart('A');
    await api.addPart('B');
    const supplier = await api.addSupplier();
    const o1 = await api.sentOrder(supplier, [partLine('A', 10), partLine('B', 10), partLine('A', 10)]);
    const o2 = await api.sentOrder(supplier, [partLine('A', 10)]);
    const [a1, b, a2] = lineIds(o1);
    const [a3] = lineIds(o2);
    await api.receive(o2.id, [[a3, 1]]);
    // The lines are cited in another order than in the purchase order.
    await api.receive(o1.id, [[a2, 2], [b, 7], [a1, 4]]);

    const stockA = await api.stock('A');
    const stockB = await api.stock('B');
    const ids = stockA.movements.map((m) => m.id);
    const dates = stockA.movements.map((m) => m.date);
    dates.forEach(assertUtcDate);
    assert.ok(ids[0] < ids[1] && ids[1] < ids[2], `ids ${ids} increase`);
    // deepEqual on the whole body: no missing field, no extra one.
    assert.deepEqual(stockA, {
      reference: 'A',
      quantity: 7,
      movements: [
        { id: ids[0], type: 'RECEPTION', quantity: 1, orderId: o2.id, lineId: a3, date: dates[0] },
        { id: ids[1], type: 'RECEPTION', quantity: 2, orderId: o1.id, lineId: a2, date: dates[1] },
        { id: ids[2], type: 'RECEPTION', quantity: 4, orderId: o1.id, lineId: a1, date: dates[2] },
      ],
    });
    // One receipt has one date, shared by its movements.
    assert.equal(dates[1], dates[2]);
    assert.deepEqual(stockB, {
      reference: 'B',
      quantity: 7,
      movements: [
        { id: stockB.movements[0].id, type: 'RECEPTION', quantity: 7, orderId: o1.id, lineId: b, date: dates[1] },
      ],
    });
  });
});

// The largest quantity the API accepts. Keep it literal.
test('R4: two received lines of 9007199254740991 still get a 200 answer', async () => {
  const max = 9007199254740991;
  await withServer(tmpDb(), async (api) => {
    await api.addPart('A');
    const o = await api.sentOrder(await api.addSupplier(), [partLine('A', max), partLine('A', max)]);
    await api.receive(o.id, lineIds(o).map((id) => [id, max]));
    const stock = await api.stock('A');
    assert.deepEqual(stock.movements.map((m) => m.quantity), [max, max]);
    assert.equal(stock.quantity, max + max);
  });
});

test('R5: a part never received gives 0 and an empty list', async () => {
  await withServer(tmpDb(), async (api) => {
    await api.addPart('A');
    await api.addPart('B');
    const o = await api.sentOrder(await api.addSupplier(), [partLine('A', 5), partLine('B', 5)]);
    await api.receive(o.id, [[o.lines[1].id, 5]]);
    assert.deepEqual(await api.stock('A'), { reference: 'A', quantity: 0, movements: [] });
  });
});

// The bodies matter: a missing route also answers 404, with 'not found'.
test('R5: the refusals are those of the sheet', async () => {
  await withServer(tmpDb(), async (api) => {
    await api.addPart('A');
    const notAllowed = { status: 405, body: { error: 'method not allowed, use GET' }, allow: 'GET' };
    const cases = [
      ['GET', 'NOPE', { status: 404, body: { error: 'reference NOPE not found' }, allow: null }],
      ['GET', '%E0', { status: 400, body: { error: 'reference is not valid URL encoding' }, allow: null }],
    ];
    for (const segment of ['A', 'NOPE', '%E0']) {
      for (const method of ['POST', 'PUT', 'DELETE']) cases.push([method, segment, notAllowed]);
    }
    for (const [method, segment, expected] of cases) {
      const label = `${method} ${segment}`;
      const answer = await request(method, `${api.base}/parts/${segment}/stock`);
      assert.deepEqual(answer, expected, label);
      assert.deepEqual(answer, await request(method, `${api.base}/parts/${segment}/sheet`), label);
    }
  });
});

test('R5: a query string is ignored and an encoded reference is decoded', async () => {
  const reference = 'A/1 é';
  await withServer(tmpDb(), async (api) => {
    await api.addPart(reference);
    const o = await api.sentOrder(await api.addSupplier(), [partLine(reference, 5)]);
    await api.receive(o.id, [[o.lines[0].id, 3]]);
    const stock = await api.stock(reference);
    assert.deepEqual([stock.reference, stock.quantity, stock.movements.length], [reference, 3, 1]);
    const url = `${api.base}/parts/${encodeURIComponent(reference)}/stock?x=1`;
    assert.deepEqual(await expectStatus(200, 'GET', url), stock);
  });
});

// The current code always records movements, so the state left by an older version is
// built by hand: the table is dropped (with its index and triggers) and the received
// quantities are written by SQL, server stopped.
test('R6, R8: quantities received before the movements existed are counted once, without a date', async () => {
  const dbPath = tmpDb();
  const { o1, o2 } = await withServer(dbPath, async (api) => {
    await api.addPart('A');
    await api.addPart('B');
    const model = await api.addModel();
    const supplier = await api.addSupplier();
    return {
      o1: await api.sentOrder(supplier, [partLine('A', 10), partLine('B', 5), modelLine(model, 2)]),
      o2: await api.sentOrder(supplier, [partLine('A', 3)]),
    };
  });
  const [partial, , modelId] = lineIds(o1);
  const [full] = lineIds(o2);
  exec(dbPath, `DROP TABLE IF EXISTS stock_movements;
    UPDATE purchase_order_lines SET received_quantity = 4 WHERE id = ${partial};
    UPDATE purchase_order_lines SET received_quantity = 2 WHERE id = ${modelId};
    UPDATE purchase_order_lines SET received_quantity = 3 WHERE id = ${full};
    UPDATE purchase_orders SET status = 'PARTIELLEMENT_REÇUE' WHERE id = ${o1.id};
    UPDATE purchase_orders SET status = 'REÇUE' WHERE id = ${o2.id};`);
  assert.deepEqual(all(dbPath, "SELECT name FROM sqlite_master WHERE name LIKE 'stock_movements%'"), []);

  const readStocks = async (api) => [await api.stock('A'), await api.stock('B')];
  const restart = () => withServer(dbPath, readStocks);

  const first = await restart();
  const [stockA, stockB] = first;
  assert.deepEqual(stockA, {
    reference: 'A',
    quantity: 7,
    movements: [
      { id: stockA.movements[0].id, type: 'RECEPTION', quantity: 4, orderId: o1.id, lineId: partial, date: null },
      { id: stockA.movements[1].id, type: 'RECEPTION', quantity: 3, orderId: o2.id, lineId: full, date: null },
    ],
  });
  assert.deepEqual(stockB, { reference: 'B', quantity: 0, movements: [] });
  // The whole table: the model line has no movement.
  assert.equal(countMovements(dbPath), 2);

  assert.deepEqual(await restart(), first);
  assert.deepEqual(await restart(), first);

  const afterReceipt = await withServer(dbPath, async (api) => {
    await api.receive(o1.id, [[partial, 5]]);
    return readStocks(api);
  });
  const { date, id, ...added } = afterReceipt[0].movements[2];
  assertUtcDate(date);
  assert.deepEqual(added, { type: 'RECEPTION', quantity: 5, orderId: o1.id, lineId: partial });
  assert.equal(afterReceipt[0].quantity, 12);
  assert.deepEqual(afterReceipt[0].movements.slice(0, 2), stockA.movements);

  assert.deepEqual(await restart(), afterReceipt);
  assert.equal(countMovements(dbPath), 3);
});

// The messages matter: without the table, both statements would fail too.
test('R7: a stored movement can be neither changed nor deleted', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (api) => {
    await api.addPart('A');
    const o = await api.sentOrder(await api.addSupplier(), [partLine('A', 10)]);
    await api.receive(o.id, [[o.lines[0].id, 4]]);
  });
  const rows = all(dbPath, 'SELECT * FROM stock_movements');
  assert.equal(rows.length, 1);
  assert.throws(() => exec(dbPath, 'UPDATE stock_movements SET quantity = 5'), /a stock movement is never changed/);
  assert.throws(() => exec(dbPath, 'DELETE FROM stock_movements'), /a stock movement is never deleted/);
  assert.deepEqual(all(dbPath, 'SELECT * FROM stock_movements'), rows);
});

test('R8: receiving a model line creates no movement', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (api) => {
    await api.addPart('A');
    const o = await api.sentOrder(await api.addSupplier(), [modelLine(await api.addModel(), 2), partLine('A', 10)]);
    const [model, a] = lineIds(o);
    await api.receive(o.id, [[model, 1], [a, 4]]);
    const rows = () => all(dbPath, 'SELECT line_id, quantity FROM stock_movements');
    assert.deepEqual(rows(), [{ line_id: a, quantity: 4 }]);
    const after = await api.receive(o.id, [[model, 1]]);
    assert.equal(after.lines[0].receivedQuantity, 2);
    assert.deepEqual(rows(), [{ line_id: a, quantity: 4 }]);
  });
});
