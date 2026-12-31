'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createServer } = require('../src/server.js');

// The largest integer the API accepts, and the first one it refuses. Keep them literal.
const MAX = 9007199254740991;
const TOO_LARGE = 9007199254740992;

function tmpDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'reorder-')), 'r.db');
}
function withDb(dbPath, fn) {
  const db = new DatabaseSync(dbPath);
  try { return fn(db); } finally { db.close(); }
}
const all = (dbPath, sql) => withDb(dbPath, (db) => db.prepare(sql).all().map((r) => ({ ...r })));
const exec = (dbPath, sql) => withDb(dbPath, (db) => db.exec(sql));
const rules = (dbPath) => all(dbPath, 'SELECT * FROM reorder_rules ORDER BY part_id');

// The rows of each named table, or of every table of the database.
function dump(dbPath, tables) {
  const names = tables ?? all(dbPath, "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map((r) => r.name);
  return Object.fromEntries(names.map((n) => [n, all(dbPath, `SELECT * FROM ${n} ORDER BY rowid`)]));
}

// body is sent as is when it is a string, so that a test can send invalid JSON.
// The timeout makes a request left unanswered fail instead of hanging.
async function request(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined || typeof body === 'string' ? body : JSON.stringify(body),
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
  const post = (status, url, body) => expectStatus(status, 'POST', base + url, body);
  const api = {
    base,
    addPart: (reference) => post(201, '/parts', { reference, designation: `Pièce ${reference}`, price: 4.5 }),
    addSupplier: async (name) => (await post(201, '/suppliers', {
      name, country: 'CN', currency: 'CNY', contacts: [{ name: 'Li Wei' }], leadTimeDays: 30,
    })).id,
    // A draft, with one line of the part per quantity.
    draft: (supplierId, reference, ...quantities) => post(201, '/purchase-orders', {
      supplierId,
      lines: quantities.map((quantity) => ({ partReference: reference, quantity, price: 2.5 })),
    }),
    async order(supplierId, reference, ...quantities) {
      const o = await api.draft(supplierId, reference, ...quantities);
      return post(200, `/purchase-orders/${o.id}/send`);
    },
    cancel: (id) => post(200, `/purchase-orders/${id}/cancel`),
    receive: (order, quantity, line = 0) =>
      post(200, `/purchase-orders/${order.id}/receive`, { lines: [{ lineId: order.lines[line].id, quantity }] }),
    async stockUp(supplierId, reference, ...quantities) {
      const o = await api.order(supplierId, reference, ...quantities);
      for (const [i, quantity] of quantities.entries()) await api.receive(o, quantity, i);
    },
    declare: (reference, quantity) => post(201, `/parts/${reference}/stock/adjustments`,
      { quantity, reason: 'CASSE', comment: 'Tombées du rayon', author: 'Paul' }),
    approve: (id) => post(200, `/stock-adjustments/${id}/approve`, { author: 'Marie' }),
    stock: async (reference) => (await expectStatus(200, 'GET', `${base}/parts/${reference}/stock`)).quantity,
    ruleUrl: (reference) => `${base}/parts/${reference}/reorder-rule`,
    putRule: (reference, minimum, quantity, supplierId, status = 201) =>
      expectStatus(status, 'PUT', api.ruleUrl(reference), { minimum, quantity, supplierId }),
    rule: (reference) => expectStatus(200, 'GET', api.ruleUrl(reference)),
    proposals: () => expectStatus(200, 'GET', `${base}/reorder-proposals`),
  };
  try {
    return await fn(api);
  } finally { await new Promise((r) => server.close(r)); }
}

// The example of the request: 10 ordered, 2 then 4 received, 3 broken, 5 more ordered.
async function example(api) {
  await api.addPart('A');
  const supplierId = await api.addSupplier('Shenzhen Moto Parts');
  const first = await api.order(supplierId, 'A', 10);
  await api.receive(first, 2);
  await api.receive(first, 4);
  await api.approve((await api.declare('A', -3)).id);
  await api.order(supplierId, 'A', 5);
  return { supplierId, first };
}
const exampleProposal = (supplierId, fields) => [{
  supplierId,
  supplierName: 'Shenzhen Moto Parts',
  parts: [{ reference: 'A', designation: 'Pièce A', stock: 3, onOrder: 9, minimum: 15, proposedQuantity: 20, ...fields }],
}];

test('R1, R2: a rule is created, replaced and read, and a part has one rule', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (api) => {
    await api.addPart('A');
    const s1 = await api.addSupplier('Un');
    const s2 = await api.addSupplier('Deux');
    const first = { reference: 'A', minimum: 15, quantity: 20, supplierId: s1 };
    assert.deepEqual(await api.putRule('A', 15, 20, s1, 201), first);
    assert.deepEqual(await api.rule('A'), first);
    const second = { reference: 'A', minimum: 0, quantity: 1, supplierId: s2 };
    assert.deepEqual(await api.putRule('A', 0, 1, s2, 200), second);
    assert.deepEqual(await api.rule('A'), second);
    assert.equal(rules(dbPath).length, 1);
  });
});

test('R2: a part without a rule answers 404 and says so', async () => {
  await withServer(tmpDb(), async (api) => {
    await api.addPart('A');
    assert.deepEqual(await expectStatus(404, 'GET', api.ruleUrl('A')), { error: 'part A has no reorder rule' });
  });
});

test('R1, R2: an encoded reference is decoded, and a query string is ignored', async () => {
  await withServer(tmpDb(), async (api) => {
    await api.addPart('FR/É 1');
    const supplierId = await api.addSupplier('Un');
    const url = `${api.ruleUrl(encodeURIComponent('FR/É 1'))}?x=1`;
    const rule = { reference: 'FR/É 1', minimum: 2, quantity: 5, supplierId };
    assert.deepEqual(await expectStatus(201, 'PUT', url, { minimum: 2, quantity: 5, supplierId }), rule);
    assert.deepEqual(await expectStatus(200, 'GET', url), rule);
    const [group] = await expectStatus(200, 'GET', `${api.base}/reorder-proposals?x=1`);
    assert.equal(group.parts[0].reference, 'FR/É 1');
  });
});

test('R1: two rules sent together on a new part give one 201, one 200 and one row', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (api) => {
    await api.addPart('A');
    const supplierId = await api.addSupplier('Un');
    const answers = await Promise.all([1, 2].map((minimum) =>
      request('PUT', api.ruleUrl('A'), { minimum, quantity: 5, supplierId })));
    assert.deepEqual(answers.map((a) => a.status).sort(), [200, 201]);
    assert.equal(rules(dbPath).length, 1);
    const last = answers.find((a) => a.status === 200);
    assert.deepEqual(await api.rule('A'), last.body);
  });
});

test('R3, R4: the example of the request is proposed below 15, and not at 12', async () => {
  await withServer(tmpDb(), async (api) => {
    const { supplierId } = await example(api);
    await api.putRule('A', 15, 20, supplierId);
    assert.deepEqual(await api.proposals(), exampleProposal(supplierId));
    assert.equal(await api.stock('A'), 3);
    await api.putRule('A', 13, 20, supplierId, 200);
    assert.deepEqual(await api.proposals(), exampleProposal(supplierId, { minimum: 13 }));
    await api.putRule('A', 12, 20, supplierId, 200);
    assert.deepEqual(await api.proposals(), []);
  });
});

test('R4: a draft, a cancelled order and a pending adjustment change nothing', async () => {
  await withServer(tmpDb(), async (api) => {
    const { supplierId } = await example(api);
    await api.putRule('A', 15, 20, supplierId);
    const draft = await api.draft(supplierId, 'A', 50);
    assert.deepEqual(await api.proposals(), exampleProposal(supplierId), 'draft');
    await api.cancel(draft.id);
    assert.deepEqual(await api.proposals(), exampleProposal(supplierId), 'cancelled draft');
    await api.cancel((await api.order(supplierId, 'A', 50)).id);
    assert.deepEqual(await api.proposals(), exampleProposal(supplierId), 'cancelled after it was sent');
    await api.declare('A', -2);
    assert.deepEqual(await api.proposals(), exampleProposal(supplierId), 'pending adjustment');
  });
});

test('R4: onOrder adds every line and every supplier, and nothing of a fully received order', async () => {
  await withServer(tmpDb(), async (api) => {
    const { supplierId, first } = await example(api);
    await api.putRule('A', 100, 20, supplierId);
    const other = await api.addSupplier('Autre');
    await api.order(other, 'A', 7, 8);
    assert.deepEqual(await api.proposals(), exampleProposal(supplierId, { onOrder: 24, minimum: 100 }));
    await api.receive(first, 4);
    assert.deepEqual(await api.proposals(), exampleProposal(supplierId, { stock: 7, onOrder: 20, minimum: 100 }));
  });
});

test('R3: a part never received nor ordered is proposed with minimum 1, not with 0, nor without a rule', async () => {
  await withServer(tmpDb(), async (api) => {
    for (const reference of ['A', 'B', 'C']) await api.addPart(reference);
    const supplierId = await api.addSupplier('Un');
    await api.putRule('A', 1, 4, supplierId);
    await api.putRule('B', 0, 4, supplierId);
    assert.deepEqual(await api.proposals(), [{
      supplierId,
      supplierName: 'Un',
      parts: [{ reference: 'A', designation: 'Pièce A', stock: 0, onOrder: 0, minimum: 1, proposedQuantity: 4 }],
    }]);
  });
});

test('R5: suppliers by id, parts by reference, no empty group, and [] when nothing is to reorder', async () => {
  await withServer(tmpDb(), async (api) => {
    assert.deepEqual(await api.proposals(), []);
    // Parts, names and rules all in the reverse of the expected order.
    for (const reference of ['D', 'C', 'B', 'A']) await api.addPart(reference);
    const s1 = await api.addSupplier('Zoé');
    const s2 = await api.addSupplier('Milieu');
    const s3 = await api.addSupplier('Alpha');
    await api.putRule('A', 1, 10, s3);
    await api.putRule('D', 0, 10, s2);
    await api.putRule('C', 2, 30, s1);
    await api.putRule('B', 3, 20, s1);
    const part = (reference, minimum, proposedQuantity) =>
      ({ reference, designation: `Pièce ${reference}`, stock: 0, onOrder: 0, minimum, proposedQuantity });
    assert.deepEqual(await api.proposals(), [
      { supplierId: s1, supplierName: 'Zoé', parts: [part('B', 3, 20), part('C', 2, 30)] },
      { supplierId: s3, supplierName: 'Alpha', parts: [part('A', 1, 10)] },
    ]);
  });
});

test('R6: reading the proposals changes no row of any table', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (api) => {
    const { supplierId } = await example(api);
    await api.putRule('A', 15, 20, supplierId);
    const before = dump(dbPath);
    assert.equal(before.purchase_orders.length, 2);
    for (let i = 0; i < 2; i++) assert.deepEqual(await api.proposals(), exampleProposal(supplierId));
    assert.deepEqual(dump(dbPath), before);
  });
});

test('R7: an unknown part and a bad encoding answer as the stock route', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (api) => {
    const supplierId = await api.addSupplier('Un');
    for (const [segment, status] of [['NOPE', 404], ['%E0', 400]]) {
      const expected = await request('GET', `${api.base}/parts/${segment}/stock`);
      assert.equal(expected.status, status);
      assert.deepEqual(await request('GET', api.ruleUrl(segment)), expected);
      assert.deepEqual(await request('PUT', api.ruleUrl(segment), { minimum: 1, quantity: 1, supplierId }), expected);
    }
    assert.deepEqual(rules(dbPath), []);
  });
});

test('R7: a refused rule answers 400 or 404, stores nothing and keeps the old rule', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (api) => {
    await api.addPart('A');
    await api.addPart('B');
    const supplierId = await api.addSupplier('Un');
    const old = await api.putRule('A', 15, 20, supplierId);
    const valid = { minimum: 1, quantity: 2, supplierId };
    const atLeast = { minimum: 0, quantity: 1, supplierId: 1 };
    const refused = [
      ['{', 400, 'body is not valid JSON'],
      ...[null, [], 'texte', 3].map((body) =>
        [JSON.stringify(body), 400, 'body must be a JSON object with minimum, quantity, supplierId']),
      [{ ...valid, supplierId: 999 }, 404, 'supplier 999 not found'],
    ];
    for (const [field, least] of Object.entries(atLeast)) {
      for (const value of [undefined, null, '5', 1.5, true, least - 1]) {
        refused.push([{ ...valid, [field]: value }, 400, `${field} must be an integer >= ${least}`]);
      }
      refused.push([{ ...valid, [field]: TOO_LARGE }, 400, `${field} is too large: it must be at most 9007199254740991`]);
    }
    for (const [body, status, error] of refused) {
      for (const reference of ['A', 'B']) {
        assert.deepEqual(await expectStatus(status, 'PUT', api.ruleUrl(reference), body), { error });
      }
      assert.deepEqual(await api.rule('A'), old, JSON.stringify(body));
    }
    assert.equal(rules(dbPath).length, 1);
  });
});

test('R7: another method answers 405 with Allow', async () => {
  await withServer(tmpDb(), async (api) => {
    await api.addPart('A');
    for (const method of ['DELETE', 'POST']) {
      assert.deepEqual(await request(method, api.ruleUrl('A')),
        { status: 405, body: { error: 'method not allowed, use GET or PUT' }, allow: 'GET, PUT' });
    }
    for (const method of ['POST', 'PUT']) {
      assert.deepEqual(await request(method, `${api.base}/reorder-proposals`),
        { status: 405, body: { error: 'method not allowed, use GET' }, allow: 'GET' });
    }
  });
});

test('R7: the largest safe integer is accepted for the minimum and the quantity', async () => {
  await withServer(tmpDb(), async (api) => {
    await api.addPart('A');
    const supplierId = await api.addSupplier('Un');
    await api.putRule('A', MAX, MAX, supplierId);
    assert.deepEqual(await api.rule('A'), { reference: 'A', minimum: MAX, quantity: MAX, supplierId });
  });
});

test('R4: at the limit, the stock is exact and a part above 2^53 is not proposed', async () => {
  await withServer(tmpDb(), async (api) => {
    await api.addPart('A');
    await api.addPart('B');
    const supplierId = await api.addSupplier('Un');
    await api.stockUp(supplierId, 'A', MAX - 1);
    await api.stockUp(supplierId, 'B', MAX, 3);
    await api.putRule('A', MAX, 1, supplierId);
    await api.putRule('B', MAX, 1, supplierId);
    const groups = await api.proposals();
    assert.deepEqual(groups.map((g) => g.parts.map((p) => [p.reference, p.stock])), [[['A', MAX - 1]]]);
    assert.equal(groups[0].parts[0].stock, await api.stock('A'));
    assert.ok(await api.stock('B') > MAX);
  });
});

test('R7: a failed write answers 500, keeps the old rule and closes the transaction', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (api) => {
    await api.addPart('A');
    const supplierId = await api.addSupplier('Un');
    const old = await api.putRule('A', 15, 20, supplierId);
    exec(dbPath, `CREATE TRIGGER broken AFTER UPDATE ON reorder_rules
      BEGIN SELECT RAISE(ABORT, 'broken'); END`);
    assert.deepEqual(await api.putRule('A', 1, 2, supplierId, 500), { error: 'could not store the reorder rule' });
    assert.deepEqual(await api.rule('A'), old);
    exec(dbPath, 'DROP TRIGGER broken');
    await api.putRule('A', 1, 2, supplierId, 200);
    assert.equal(rules(dbPath)[0].minimum, 1);
  });
});

test('R7: a failed read answers 500 and leaves the server working', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (api) => {
    await api.addPart('A');
    const supplierId = await api.addSupplier('Un');
    exec(dbPath, 'DROP TABLE reorder_rules');
    assert.deepEqual(await expectStatus(500, 'GET', `${api.base}/reorder-proposals`),
      { error: 'could not read the reorder proposals' });
    assert.deepEqual(await expectStatus(500, 'GET', api.ruleUrl('A')), { error: 'could not read the reorder rule' });
    // Its BEGIN would fail inside a transaction left open.
    await api.draft(supplierId, 'A', 1);
    assert.equal(all(dbPath, 'SELECT id FROM purchase_orders').length, 1);
  });
});

// The whole schema made by commit 135c1c2, before the reorder rules. Keep it literal:
// a database made by the current code would hide a change to an existing table.
const OLD_SCHEMA = `
CREATE TABLE parts(
    id INTEGER PRIMARY KEY,
    reference TEXT NOT NULL UNIQUE,
    designation TEXT NOT NULL,
    price_cents INTEGER NOT NULL CHECK(price_cents >= 0));
CREATE TABLE models(
    id INTEGER PRIMARY KEY,
    brand TEXT NOT NULL,
    model TEXT NOT NULL,
    displacement INTEGER NOT NULL CHECK(displacement > 0),
    type TEXT NOT NULL,
    sold INTEGER NOT NULL CHECK(sold IN (0,1)),
    serial_required INTEGER NOT NULL CHECK(serial_required IN (0,1)),
    colors_json TEXT,
    price_cents INTEGER CHECK(price_cents >= 0),
    warranty_months INTEGER CHECK(warranty_months > 0));
CREATE TABLE compatibilities(
    id INTEGER PRIMARY KEY,
    part_id INTEGER NOT NULL REFERENCES parts(id),
    model_id INTEGER NOT NULL REFERENCES models(id),
    year_from INTEGER CHECK(year_from IS NULL OR year_from >= 1),
    year_to INTEGER CHECK(year_to IS NULL OR year_to >= 1),
    note TEXT);
CREATE UNIQUE INDEX compatibilities_identity
    ON compatibilities(part_id, model_id, COALESCE(year_from, 0), COALESCE(year_to, 0));
CREATE TABLE part_equivalences(
    id INTEGER PRIMARY KEY,
    part_a_id INTEGER NOT NULL REFERENCES parts(id),
    part_b_id INTEGER NOT NULL REFERENCES parts(id),
    CHECK(part_a_id < part_b_id),
    UNIQUE(part_a_id, part_b_id));
CREATE TABLE part_price_changes(
    id INTEGER PRIMARY KEY,
    part_id INTEGER NOT NULL REFERENCES parts(id),
    old_price_cents INTEGER NOT NULL,
    new_price_cents INTEGER NOT NULL,
    effective_date TEXT NOT NULL,
    author TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(part_id, effective_date));
CREATE TABLE suppliers(
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    country TEXT NOT NULL CHECK(length(country) = 2),
    currency TEXT NOT NULL CHECK(currency IN ('XAF','USD','CNY','EUR','NGN')),
    niu TEXT,
    contacts_json TEXT NOT NULL,
    lead_time_days INTEGER NOT NULL CHECK(lead_time_days >= 0));
CREATE TABLE supplier_part_prices(
    supplier_id INTEGER NOT NULL,
    part_id INTEGER NOT NULL,
    price_cents INTEGER NOT NULL CHECK(price_cents >= 0),
    PRIMARY KEY(supplier_id, part_id));
CREATE TABLE purchase_orders(
    id INTEGER PRIMARY KEY,
    supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
    status TEXT NOT NULL DEFAULT 'BROUILLON' CHECK(status IN ('BROUILLON','ENVOYÉE','ANNULÉE','PARTIELLEMENT_REÇUE','REÇUE')),
    currency TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE purchase_order_lines(
    id INTEGER PRIMARY KEY,
    order_id INTEGER NOT NULL REFERENCES purchase_orders(id),
    part_id INTEGER REFERENCES parts(id),
    model_id INTEGER REFERENCES models(id),
    color TEXT,
    quantity INTEGER NOT NULL CHECK(quantity > 0),
    received_quantity INTEGER NOT NULL DEFAULT 0 CHECK(received_quantity >= 0),
    price_cents INTEGER NOT NULL CHECK(price_cents >= 0),
    CHECK((part_id IS NULL) <> (model_id IS NULL)));
CREATE TABLE stock_adjustments(
      id INTEGER PRIMARY KEY,
      part_id INTEGER NOT NULL REFERENCES parts(id),
      quantity INTEGER NOT NULL CHECK(quantity <> 0),
      reason TEXT NOT NULL,
      comment TEXT NOT NULL,
      author TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('EN_ATTENTE', 'VALIDE', 'REFUSE')),
      created_at TEXT NOT NULL,
      decided_by TEXT,
      decided_at TEXT,
      CHECK((status = 'EN_ATTENTE' AND decided_by IS NULL AND decided_at IS NULL)
        OR (status <> 'EN_ATTENTE' AND decided_by IS NOT NULL AND decided_at IS NOT NULL)));
CREATE INDEX stock_adjustments_part ON stock_adjustments(part_id);
CREATE TABLE stock_movements(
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
        AND order_id IS NULL AND line_id IS NULL AND adjustment_id IS NOT NULL)));
CREATE INDEX stock_movements_part ON stock_movements(part_id);
CREATE TRIGGER stock_movements_no_update BEFORE UPDATE ON stock_movements
      BEGIN SELECT RAISE(ABORT, 'a stock movement is never changed'); END;
CREATE TRIGGER stock_movements_no_delete BEFORE DELETE ON stock_movements
      BEGIN SELECT RAISE(ABORT, 'a stock movement is never deleted'); END;
`;

// Upgrades a database of the previous version through two server starts. afterSnapshot, if given,
// changes the database once its state is recorded.
async function checkUpgrade(afterSnapshot) {
  const dbPath = tmpDb();
  exec(dbPath, OLD_SCHEMA);
  exec(dbPath, `
    INSERT INTO parts VALUES (1, 'A', 'Pièce A', 450), (2, 'B', 'Pièce B', 900);
    INSERT INTO suppliers VALUES (1, 'Shenzhen Moto Parts', 'CN', 'CNY', NULL, '[{"name":"Li Wei"}]', 30);
    INSERT INTO purchase_orders VALUES (1, 1, 'PARTIELLEMENT_REÇUE', 'CNY', '2026-01-02 08:00:00'),
      (2, 1, 'ENVOYÉE', 'CNY', '2026-01-03 08:00:00');
    INSERT INTO purchase_order_lines VALUES (1, 1, 1, NULL, NULL, 10, 6, 250), (2, 2, 1, NULL, NULL, 5, 0, 250);
    INSERT INTO stock_adjustments VALUES
      (1, 1, -3, 'CASSE', 'Tombées', 'Paul', 'VALIDE', '2026-01-05T08:00:00.000Z', 'Marie', '2026-01-05T09:00:00.000Z'),
      (2, 1, -1, 'VOL', 'Disparue', 'Paul', 'EN_ATTENTE', '2026-01-06T08:00:00.000Z', NULL, NULL);
    INSERT INTO stock_movements VALUES (1, 1, 'RECEPTION', 2, 1, 1, '2026-01-04T08:00:00.000Z', NULL),
      (2, 1, 'RECEPTION', 4, 1, 1, NULL, NULL),
      (3, 1, 'AJUSTEMENT', -3, NULL, NULL, '2026-01-05T09:00:00.000Z', 1);`);
  const tables = Object.keys(dump(dbPath));
  // stock_movements is rebuilt for the sales: its rows are compared on the columns of
  // the previous version, and its own SQL is left out.
  const oldColumns = 'id, part_id, type, quantity, order_id, line_id, recorded_at, adjustment_id';
  const rebuilt = 'stock_movements';
  // Only the objects of the previous version are compared: later versions may add their own.
  // The type is part of the key, as a trigger may share its name with a table.
  const key = ({ type, name }) => `${type} ${name}`;
  const oldObjects = new Set(all(dbPath, 'SELECT type, name FROM sqlite_master').map(key));
  const state = () => ({
    rows: {
      ...dump(dbPath, tables.filter((name) => name !== rebuilt)),
      [rebuilt]: all(dbPath, `SELECT ${oldColumns} FROM ${rebuilt} ORDER BY id`),
    },
    schema: all(dbPath, 'SELECT type, name, sql FROM sqlite_master ORDER BY type, name')
      .filter((object) => oldObjects.has(key(object)))
      .map((object) => (key(object) === `table ${rebuilt}` ? { ...object, sql: null } : object)),
  });
  const before = state();
  afterSnapshot?.(dbPath);
  const rule = { reference: 'A', minimum: 15, quantity: 20, supplierId: 1 };
  await withServer(dbPath, async (api) => {
    assert.deepEqual(state(), before, 'after the first start');
    assert.deepEqual(all(dbPath, `SELECT sale_line_id, return_id FROM ${rebuilt}`),
      Array(before.rows[rebuilt].length).fill({ sale_line_id: null, return_id: null }));
    assert.deepEqual(await api.proposals(), []);
    assert.deepEqual(await api.putRule('A', 15, 20, 1), rule);
  });
  await withServer(dbPath, async (api) => {
    assert.deepEqual(state(), before, 'after the second start');
    assert.deepEqual(await api.rule('A'), rule);
    assert.deepEqual(await api.proposals(), exampleProposal(1));
  });
}

test('R8: a database of the previous version keeps its data and its rules through two restarts', () => checkUpgrade());

test('R8: a table unrelated to the previous version does not fail the schema check', () =>
  checkUpgrade((dbPath) => exec(dbPath, 'CREATE TABLE unrelated(id INTEGER PRIMARY KEY)')));
