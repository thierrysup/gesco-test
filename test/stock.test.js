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

// The ledger as older versions left it. Keep both literal: a table made by the current
// code is not rebuilt.
const BEFORE_SALES = `CREATE TABLE stock_movements(
    id INTEGER PRIMARY KEY,
    part_id INTEGER NOT NULL REFERENCES parts(id),
    type TEXT NOT NULL,
    quantity INTEGER NOT NULL,
    order_id INTEGER REFERENCES purchase_orders(id),
    line_id INTEGER REFERENCES purchase_order_lines(id),
    recorded_at TEXT,
    adjustment_id INTEGER UNIQUE REFERENCES stock_adjustments(id),
    CHECK((type = 'RECEPTION' AND quantity > 0
        AND order_id IS NOT NULL AND line_id IS NOT NULL AND adjustment_id IS NULL)
      OR (type = 'AJUSTEMENT' AND quantity <> 0
        AND order_id IS NULL AND line_id IS NULL AND adjustment_id IS NOT NULL)))`;
const BEFORE_ADJUSTMENTS = `CREATE TABLE stock_movements(
    id INTEGER PRIMARY KEY,
    part_id INTEGER NOT NULL REFERENCES parts(id),
    type TEXT NOT NULL,
    quantity INTEGER NOT NULL CHECK(quantity > 0),
    order_id INTEGER NOT NULL REFERENCES purchase_orders(id),
    line_id INTEGER NOT NULL REFERENCES purchase_order_lines(id),
    recorded_at TEXT)`;
const LEDGER_OBJECTS = `CREATE INDEX stock_movements_part ON stock_movements(part_id);
  CREATE TRIGGER stock_movements_no_update BEFORE UPDATE ON stock_movements
    BEGIN SELECT RAISE(ABORT, 'a stock movement is never changed'); END;
  CREATE TRIGGER stock_movements_no_delete BEFORE DELETE ON stock_movements
    BEGIN SELECT RAISE(ABORT, 'a stock movement is never deleted'); END;`;

const movementRows = (dbPath, columns = '*') => all(dbPath, `SELECT ${columns} FROM stock_movements ORDER BY id`);
const ledgerObjects = (dbPath) => all(dbPath, `SELECT type, name, sql FROM sqlite_master
  WHERE tbl_name IN ('stock_movements', 'rebuilt_movements') AND name NOT LIKE 'sqlite_%' ORDER BY name`);

// Parts A (id 1) and B (id 2), one received order line of A, a validated sale 1 with
// lines 1 (A) and 2 (B), a draft sale 2 with line 3, a validated sale 3 without lines,
// returns 1 and 2 on line 1. No movement.
async function salesDatabase() {
  const dbPath = tmpDb();
  await withServer(dbPath, async (api) => {
    await api.addPart('A');
    await api.addPart('B');
    await api.sentOrder(await api.addSupplier(), [partLine('A', 100)]);
  });
  exec(dbPath, `
    INSERT INTO customers VALUES (1, 'Client', '600000000', '600000000', 'Douala');
    INSERT INTO sales VALUES (1, 1, 'VALIDÉE'), (2, 1, 'BROUILLON'), (3, 1, 'VALIDÉE');
    INSERT INTO sale_lines VALUES (1, 1, 1, 5, 450), (2, 1, 2, 3, 450), (3, 2, 1, 1, 450);
    INSERT INTO sale_returns VALUES (1, 1, 2, 'Défaut', '2026-03-01T08:00:00.000Z'),
      (2, 1, 1, 'Erreur', '2026-03-02T08:00:00.000Z');`);
  return dbPath;
}

// The stock module on its own connection: no route records sales or returns yet.
function withStock(dbPath, fn) {
  return withDb(dbPath, (db) => fn(require('../src/stock.js').mount(db, () => {}), db));
}

// Replaces the ledger by an older one, with receipts, gaps between the ids and, when
// the old table knows them, an adjustment. Returns the old columns and rows.
function oldLedger(dbPath, schema) {
  const adjusted = schema === BEFORE_SALES;
  exec(dbPath, `DROP TABLE stock_movements; ${schema}; ${LEDGER_OBJECTS}
    UPDATE purchase_order_lines SET received_quantity = 11 WHERE id = 1;
    INSERT INTO stock_movements(id, part_id, type, quantity, order_id, line_id, recorded_at)
      VALUES (2, 1, 'RECEPTION', 4, 1, 1, NULL), (7, 1, 'RECEPTION', 7, 1, 1, '2026-01-15T08:30:00.000Z');`);
  if (adjusted) {
    exec(dbPath, `INSERT INTO stock_adjustments VALUES
        (1, 1, -3, 'CASSE', 'Tombées', 'Paul', 'VALIDE', '2026-01-05T08:00:00.000Z', 'Marie', '2026-01-05T09:00:00.000Z');
      INSERT INTO stock_movements VALUES (9, 1, 'AJUSTEMENT', -3, NULL, NULL, '2026-01-05T09:00:00.000Z', 1);`);
  }
  const columns = all(dbPath, 'PRAGMA table_info(stock_movements)').map((c) => c.name).join(', ');
  return { columns, rows: movementRows(dbPath, columns) };
}

for (const [what, schema, quantity] of [
  ['before the sales', BEFORE_SALES, 8],
  ['before the adjustments', BEFORE_ADJUSTMENTS, 11],
]) {
  test(`S11: a ledger from ${what} keeps its movements through two restarts, then accepts a sale`, async () => {
    const dbPath = await salesDatabase();
    const { columns, rows } = oldLedger(dbPath, schema);
    for (let restart = 1; restart <= 2; restart++) {
      const stock = await withServer(dbPath, (api) => api.stock('A'));
      assert.equal(stock.quantity, quantity, `restart ${restart}`);
      assert.deepEqual(movementRows(dbPath, columns), rows, `restart ${restart}`);
      assert.deepEqual(all(dbPath, 'SELECT sale_line_id, return_id FROM stock_movements'),
        rows.map(() => ({ sale_line_id: null, return_id: null })));
      assert.deepEqual(ledgerObjects(dbPath).map((o) => [o.type, o.name]), [
        ['table', 'stock_movements'],
        ['trigger', 'stock_movements_no_delete'],
        ['trigger', 'stock_movements_no_update'],
        ['index', 'stock_movements_part'],
      ]);
    }
    assert.throws(() => exec(dbPath, 'UPDATE stock_movements SET quantity = 1 WHERE id = 2'), /never changed/);
    assert.throws(() => exec(dbPath, 'DELETE FROM stock_movements WHERE id = 2'), /never deleted/);
    withStock(dbPath, (stock) => stock.recordSale(1));
    assert.equal((await withServer(dbPath, (api) => api.stock('A'))).quantity, quantity - 5);
  });
}

test('S11: a failed rebuild of the ledger from before the sales leaves it intact', async () => {
  const dbPath = await salesDatabase();
  oldLedger(dbPath, BEFORE_SALES);
  exec(dbPath, `PRAGMA ignore_check_constraints = ON;
    INSERT INTO stock_movements VALUES (20, 1, 'INCONNU', 1, 1, 1, NULL, NULL);`);
  const before = { rows: movementRows(dbPath), objects: ledgerObjects(dbPath) };
  assert.throws(() => createServer({ dbPath }), /CHECK constraint failed/);
  assert.deepEqual({ rows: movementRows(dbPath), objects: ledgerObjects(dbPath) }, before);
});

test('S11: the ledger accepts a sale and returns, and refuses other shapes', async () => {
  const dbPath = await salesDatabase();
  exec(dbPath, `INSERT INTO stock_adjustments VALUES
    (1, 1, -1, 'VOL', 'Disparue', 'Paul', 'VALIDE', '2026-01-05T08:00:00.000Z', 'Marie', '2026-01-05T09:00:00.000Z')`);
  const insert = (fields) => {
    const row = {
      part_id: 1, type: null, quantity: null, order_id: null, line_id: null,
      adjustment_id: null, sale_line_id: null, return_id: null, ...fields,
    };
    withDb(dbPath, (db) => db.prepare(`INSERT INTO stock_movements(${Object.keys(row).join(', ')})
      VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row)));
  };
  const sale = { type: 'VENTE', quantity: -5, sale_line_id: 1 };
  const back = { type: 'RETOUR', quantity: 2, sale_line_id: 1, return_id: 1 };
  const receipt = { type: 'RECEPTION', quantity: 1, order_id: 1, line_id: 1 };
  const adjustment = { type: 'AJUSTEMENT', quantity: -1, adjustment_id: 1 };
  const others = [{ order_id: 1 }, { line_id: 1 }, { adjustment_id: 1 }];
  const refused = [
    { ...sale, quantity: 0 }, { ...sale, quantity: 5 }, { ...sale, sale_line_id: null }, { ...sale, return_id: 1 },
    ...others.map((o) => ({ ...sale, ...o })),
    { ...back, quantity: 0 }, { ...back, quantity: -2 }, { ...back, sale_line_id: null }, { ...back, return_id: null },
    ...others.map((o) => ({ ...back, ...o })),
    { ...receipt, sale_line_id: 1 }, { ...receipt, return_id: 1 },
    { ...adjustment, sale_line_id: 1 }, { ...adjustment, return_id: 1 },
  ];
  for (const fields of refused) {
    assert.throws(() => insert(fields), /CHECK constraint failed/, JSON.stringify(fields));
  }
  insert(sale);
  insert(back);
  insert({ ...back, quantity: 1, return_id: 2 });
  assert.throws(() => insert(back), /UNIQUE constraint failed/);
  assert.equal(countMovements(dbPath), 3);
});

test('S11: recordSale takes out each line of a validated sale, inside the caller\'s transaction', async () => {
  const dbPath = await salesDatabase();
  withStock(dbPath, (stock, db) => {
    for (const saleId of [2, 3, 99]) {
      assert.throws(() => stock.recordSale(saleId), new RegExp(`sale ${saleId}: no stock movement`));
    }
    db.exec('BEGIN');
    stock.recordSale(1);
    db.exec('ROLLBACK');
    assert.equal(countMovements(dbPath), 0);
    const before = Date.now();
    stock.recordSale(1);
    for (const { recorded_at: date } of movementRows(dbPath)) {
      assertUtcDate(date);
      assert.ok(Date.parse(date) >= before && Date.parse(date) <= Date.now(), date);
    }
  });
  assert.deepEqual(movementRows(dbPath, 'part_id, type, quantity, sale_line_id, return_id'), [
    { part_id: 1, type: 'VENTE', quantity: -5, sale_line_id: 1, return_id: null },
    { part_id: 2, type: 'VENTE', quantity: -3, sale_line_id: 2, return_id: null },
  ]);
});

test('S11: recordReturn puts a stored return back once, inside the caller\'s transaction', async () => {
  const dbPath = await salesDatabase();
  withStock(dbPath, (stock, db) => {
    assert.throws(() => stock.recordReturn(99), /sale return 99 not found/);
    db.exec('BEGIN');
    stock.recordReturn(1);
    db.exec('ROLLBACK');
    assert.equal(countMovements(dbPath), 0);
    stock.recordReturn(1);
    assert.throws(() => stock.recordReturn(1), /UNIQUE constraint failed/);
  });
  assert.deepEqual(movementRows(dbPath, 'part_id, type, quantity, sale_line_id, return_id, recorded_at'), [
    { part_id: 1, type: 'RETOUR', quantity: 2, sale_line_id: 1, return_id: 1, recorded_at: '2026-03-01T08:00:00.000Z' },
  ]);
});

// Added one by one as Numbers, these movements give ...989; exactly, ...990.
test('S11: the stock shows sales and returns with their sale, and adds them exactly', async () => {
  const max = 9007199254740991;
  const dbPath = await salesDatabase();
  exec(dbPath, `UPDATE purchase_order_lines SET received_quantity = ${max} WHERE id = 1;
    INSERT INTO stock_movements(part_id, type, quantity, order_id, line_id, recorded_at)
      VALUES (1, 'RECEPTION', ${max - 2}, 1, 1, NULL), (1, 'RECEPTION', 2, 1, 1, NULL),
        (1, 'RECEPTION', 2, 1, 1, NULL);`);
  withStock(dbPath, (stock) => {
    stock.recordSale(1);
    stock.recordReturn(1);
  });
  const body = await withServer(dbPath, (api) => api.stock('A'));
  // max - 2 + 2 + 2 - 5 + 2
  assert.equal(body.quantity, max - 1);
  const [r1, , , sold, returned] = body.movements;
  assert.deepEqual(r1, { id: r1.id, type: 'RECEPTION', quantity: max - 2, orderId: 1, lineId: 1, date: null });
  assert.deepEqual(sold, {
    id: sold.id, type: 'VENTE', quantity: -5, orderId: null, lineId: null, date: sold.date, saleId: 1, saleLineId: 1,
  });
  assert.deepEqual(returned, {
    id: returned.id, type: 'RETOUR', quantity: 2, orderId: null, lineId: null,
    date: '2026-03-01T08:00:00.000Z', saleId: 1, saleLineId: 1,
  });
});

// The ledger as the version before the inventories left it. Keep it literal.
const BEFORE_INVENTORIES = `CREATE TABLE stock_movements(
    id INTEGER PRIMARY KEY,
    part_id INTEGER NOT NULL REFERENCES parts(id),
    type TEXT NOT NULL,
    quantity INTEGER NOT NULL,
    order_id INTEGER REFERENCES purchase_orders(id),
    line_id INTEGER REFERENCES purchase_order_lines(id),
    recorded_at TEXT,
    adjustment_id INTEGER UNIQUE REFERENCES stock_adjustments(id),
    sale_line_id INTEGER REFERENCES sale_lines(id),
    return_id INTEGER UNIQUE REFERENCES sale_returns(id),
    CHECK((type = 'RECEPTION' AND quantity > 0
        AND order_id IS NOT NULL AND line_id IS NOT NULL AND adjustment_id IS NULL
        AND sale_line_id IS NULL AND return_id IS NULL)
      OR (type = 'AJUSTEMENT' AND quantity <> 0
        AND order_id IS NULL AND line_id IS NULL AND adjustment_id IS NOT NULL
        AND sale_line_id IS NULL AND return_id IS NULL)
      OR (type = 'VENTE' AND quantity < 0
        AND order_id IS NULL AND line_id IS NULL AND adjustment_id IS NULL
        AND sale_line_id IS NOT NULL AND return_id IS NULL)
      OR (type = 'RETOUR' AND quantity > 0
        AND order_id IS NULL AND line_id IS NULL AND adjustment_id IS NULL
        AND sale_line_id IS NOT NULL AND return_id IS NOT NULL)))`;
const OLD_LEDGER_COLUMNS = 'id, part_id, type, quantity, order_id, line_id, recorded_at, adjustment_id, '
  + 'sale_line_id, return_id';

// salesDatabase with today's ledger: receipts, an adjustment, a sale and a return, with
// gaps between the ids.
async function currentLedger() {
  const dbPath = await salesDatabase();
  exec(dbPath, `DROP TABLE stock_movements; ${BEFORE_INVENTORIES}; ${LEDGER_OBJECTS}
    UPDATE purchase_order_lines SET received_quantity = 11 WHERE id = 1;
    INSERT INTO stock_adjustments VALUES
      (1, 1, -3, 'CASSE', 'Tombées', 'Paul', 'VALIDE', '2026-01-05T08:00:00.000Z', 'Marie', '2026-01-05T09:00:00.000Z');
    INSERT INTO stock_movements VALUES
      (2, 1, 'RECEPTION', 4, 1, 1, NULL, NULL, NULL, NULL),
      (7, 1, 'RECEPTION', 7, 1, 1, '2026-01-15T08:30:00.000Z', NULL, NULL, NULL),
      (9, 1, 'AJUSTEMENT', -3, NULL, NULL, '2026-01-05T09:00:00.000Z', 1, NULL, NULL),
      (12, 1, 'VENTE', -5, NULL, NULL, '2026-02-01T09:00:00.000Z', NULL, 1, NULL),
      (20, 1, 'RETOUR', 2, NULL, NULL, '2026-03-01T08:00:00.000Z', NULL, 1, 1);`);
  return dbPath;
}
const schemaVersion = (dbPath) => all(dbPath, 'PRAGMA schema_version')[0].schema_version;

test('S15: today\'s ledger is rebuilt once with the same movements and ids', async () => {
  const dbPath = await currentLedger();
  const rows = movementRows(dbPath, OLD_LEDGER_COLUMNS);
  assert.equal(rows.length, 5);
  assert.equal((await withServer(dbPath, (api) => api.stock('A'))).quantity, 5);
  const version = schemaVersion(dbPath);
  assert.equal((await withServer(dbPath, (api) => api.stock('A'))).quantity, 5);
  assert.equal(schemaVersion(dbPath), version, 'the second start rebuilds nothing');
  assert.deepEqual(movementRows(dbPath, OLD_LEDGER_COLUMNS), rows);
  assert.deepEqual(movementRows(dbPath, 'inventory_line_id'), rows.map(() => ({ inventory_line_id: null })));
  assert.deepEqual(ledgerObjects(dbPath).map((o) => [o.type, o.name]), [
    ['table', 'stock_movements'],
    ['trigger', 'stock_movements_no_delete'],
    ['trigger', 'stock_movements_no_update'],
    ['index', 'stock_movements_part'],
  ]);
});

test('S15: a failed rebuild of today\'s ledger leaves it intact', async () => {
  const dbPath = await currentLedger();
  exec(dbPath, `PRAGMA ignore_check_constraints = ON;
    INSERT INTO stock_movements VALUES (30, 1, 'INCONNU', 1, 1, 1, NULL, NULL, NULL, NULL);`);
  const before = { rows: movementRows(dbPath), objects: ledgerObjects(dbPath) };
  assert.throws(() => createServer({ dbPath }), /CHECK constraint failed/);
  assert.deepEqual({ rows: movementRows(dbPath), objects: ledgerObjects(dbPath) }, before);
});

// Inventory 1 is closed: line 1 (part A, counted 3 for 5) and line 2 (part B, counted 4 for 4).
const CLOSED_INVENTORY = `
  INSERT INTO inventories VALUES (1, 'CLÔTURÉ', '2026-04-01T08:00:00.000Z', '2026-04-01T18:00:00.000Z');
  INSERT INTO inventory_lines VALUES (1, 1, 1, 3, 5), (2, 1, 2, 4, 4);`;

test('S15: the ledger accepts an inventory movement, and refuses other shapes', async () => {
  const dbPath = await currentLedger();
  await withServer(dbPath, () => {});
  exec(dbPath, CLOSED_INVENTORY);
  const insert = (fields) => {
    const row = {
      part_id: 1, type: null, quantity: null, order_id: null, line_id: null,
      adjustment_id: null, sale_line_id: null, return_id: null, inventory_line_id: null, ...fields,
    };
    withDb(dbPath, (db) => db.prepare(`INSERT INTO stock_movements(${Object.keys(row).join(', ')})
      VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row)));
  };
  const inventory = { type: 'INVENTAIRE', quantity: -2, inventory_line_id: 1 };
  const refused = [
    { ...inventory, quantity: 0 }, { ...inventory, inventory_line_id: null },
    ...[{ order_id: 1 }, { line_id: 1 }, { adjustment_id: 1 }, { sale_line_id: 1 }, { return_id: 2 }]
      .map((link) => ({ ...inventory, ...link })),
    { type: 'RECEPTION', quantity: 1, order_id: 1, line_id: 1, inventory_line_id: 1 },
    { type: 'AJUSTEMENT', quantity: -1, adjustment_id: 1, inventory_line_id: 1 },
    { type: 'VENTE', quantity: -1, sale_line_id: 1, inventory_line_id: 1 },
    { type: 'RETOUR', quantity: 1, sale_line_id: 1, return_id: 2, inventory_line_id: 1 },
  ];
  for (const fields of refused) {
    assert.throws(() => insert(fields), /CHECK constraint failed/, JSON.stringify(fields));
  }
  insert(inventory);
  insert({ ...inventory, part_id: 2, quantity: 2, inventory_line_id: 2 });
  assert.throws(() => insert(inventory), /UNIQUE constraint failed/);
  assert.equal(countMovements(dbPath), 7);
});

test('S15: recordInventory stores the differences of a closed inventory, inside the caller\'s transaction', async () => {
  const dbPath = await salesDatabase();
  exec(dbPath, CLOSED_INVENTORY);
  exec(dbPath, `INSERT INTO inventories VALUES (2, 'OUVERT', '2026-05-01T08:00:00.000Z', NULL);
    INSERT INTO inventory_lines VALUES (3, 2, 1, 3, 5);`);
  withStock(dbPath, (stock, db) => {
    for (const id of [2, 99]) {
      assert.throws(() => stock.recordInventory(id), new RegExp(`inventory ${id}: no stock movement`));
    }
    db.exec('UPDATE inventory_lines SET stock_at_close = NULL WHERE id = 2');
    assert.throws(() => stock.recordInventory(1), /inventory 1: no stock movement/);
    db.exec('UPDATE inventory_lines SET stock_at_close = 4 WHERE id = 2');
    assert.equal(countMovements(dbPath), 0);
    db.exec('BEGIN');
    stock.recordInventory(1);
    db.exec('ROLLBACK');
    assert.equal(countMovements(dbPath), 0);
    stock.recordInventory(1);
  });
  assert.deepEqual(movementRows(dbPath, 'part_id, type, quantity, inventory_line_id, recorded_at'), [
    { part_id: 1, type: 'INVENTAIRE', quantity: -2, inventory_line_id: 1, recorded_at: '2026-04-01T18:00:00.000Z' },
  ]);
});
