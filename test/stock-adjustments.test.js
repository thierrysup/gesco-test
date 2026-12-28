'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createServer } = require('../src/server.js');

const MAX = 9007199254740991;

function tmpDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'stock-adjustments-')), 's.db');
}
function withDb(dbPath, fn) {
  const db = new DatabaseSync(dbPath);
  try { return fn(db); } finally { db.close(); }
}
const all = (dbPath, sql) => withDb(dbPath, (db) => db.prepare(sql).all().map((r) => ({ ...r })));
const exec = (dbPath, sql) => withDb(dbPath, (db) => db.exec(sql));
const count = (dbPath, table) => all(dbPath, `SELECT COUNT(*) AS n FROM ${table}`)[0].n;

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
  const api = {
    base,
    addPart: (reference) =>
      expectStatus(201, 'POST', `${base}/parts`, { reference, designation: `Pièce ${reference}`, price: 4.5 }),
    // One sent order, with one line per quantity.
    async order(reference, quantities) {
      const supplier = await expectStatus(201, 'POST', `${base}/suppliers`, {
        name: 'Shenzhen Moto Parts', country: 'CN', currency: 'CNY',
        contacts: [{ name: 'Li Wei' }], leadTimeDays: 30,
      });
      const o = await expectStatus(201, 'POST', `${base}/purchase-orders`, {
        supplierId: supplier.id,
        lines: quantities.map((quantity) => ({ partReference: reference, quantity, price: 2.5 })),
      });
      return expectStatus(200, 'POST', `${base}/purchase-orders/${o.id}/send`);
    },
    receive: (orderId, lineId, quantity) =>
      expectStatus(200, 'POST', `${base}/purchase-orders/${orderId}/receive`, { lines: [{ lineId, quantity }] }),
    // Receives each quantity in turn: one movement each, in this order.
    async stockUp(reference, ...quantities) {
      const o = await api.order(reference, quantities);
      for (const [i, quantity] of quantities.entries()) await api.receive(o.id, o.lines[i].id, quantity);
      return o;
    },
    stock: (reference) => expectStatus(200, 'GET', `${base}/parts/${reference}/stock`),
    list: (reference) => expectStatus(200, 'GET', `${base}/parts/${reference}/stock/adjustments`),
    declare: (reference, quantity, fields, status = 201) =>
      expectStatus(status, 'POST', `${base}/parts/${reference}/stock/adjustments`, declaration({ quantity, ...fields })),
    decide: (id, action, author = 'Marie', status = 200) =>
      expectStatus(status, 'POST', `${base}/stock-adjustments/${id}/${action}`, { author }),
  };
  try {
    return await fn(api);
  } finally { await new Promise((r) => server.close(r)); }
}
const declaration = (fields) =>
  ({ quantity: -3, reason: 'CASSE', comment: 'Tombées du rayon', author: 'Paul', ...fields });

function assertDateBetween(date, before, after) {
  assert.equal(typeof date, 'string');
  assert.equal(new Date(date).toISOString(), date);
  assert.ok(Date.parse(date) >= before && Date.parse(date) <= after, `${date} is the time of the request`);
}

test('R1: a declaration answers the pending adjustment, and the list gives the same body', async () => {
  await withServer(tmpDb(), async (api) => {
    await api.addPart('A');
    const before = Date.now();
    const adjustment = await api.declare('A', -3, { comment: '  Tombées du rayon ', author: ' Paul  ' });
    assertDateBetween(adjustment.createdAt, before, Date.now());
    assert.ok(Number.isInteger(adjustment.id));
    assert.deepEqual(adjustment, {
      id: adjustment.id,
      reference: 'A',
      quantity: -3,
      reason: 'CASSE',
      comment: 'Tombées du rayon',
      author: 'Paul',
      status: 'EN_ATTENTE',
      createdAt: adjustment.createdAt,
      decidedBy: null,
      decidedAt: null,
    });
    assert.deepEqual(await api.list('A'), [adjustment]);
  });
});

test('R1: every reason is accepted, and a positive quantity too', async () => {
  await withServer(tmpDb(), async (api) => {
    await api.addPart('A');
    for (const reason of ['CASSE', 'VOL', 'PERTE', 'USAGE_INTERNE', 'ERREUR_SAISIE', 'AUTRE']) {
      const { reason: stored, quantity } = await api.declare('A', 2, { reason });
      assert.deepEqual([stored, quantity], [reason, 2]);
    }
  });
});

test('R2: a pending adjustment does not change the stock', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (api) => {
    await api.addPart('A');
    await api.stockUp('A', 10);
    const before = await api.stock('A');
    await api.declare('A', -3);
    assert.equal(before.quantity, 10);
    assert.deepEqual(await api.stock('A'), before);
    assert.equal(count(dbPath, 'stock_movements'), 1);
  });
});

test('R3: another person approves or refuses, and the answer says who and when', async () => {
  await withServer(tmpDb(), async (api) => {
    await api.addPart('A');
    await api.stockUp('A', 10);
    for (const [action, status] of [['approve', 'VALIDE'], ['refuse', 'REFUSE']]) {
      const pending = await api.declare('A', -3);
      const before = Date.now();
      const decided = await api.decide(pending.id, action, ' Marie ');
      assertDateBetween(decided.decidedAt, before, Date.now());
      assert.deepEqual(decided, { ...pending, status, decidedBy: 'Marie', decidedAt: decided.decidedAt });
      assert.deepEqual((await api.list('A')).at(-1), decided);
    }
  });
});

test('R3: the person who declared cannot decide', async () => {
  await withServer(tmpDb(), async (api) => {
    await api.addPart('A');
    await api.stockUp('A', 10);
    const stock = await api.stock('A');
    const paul = await api.declare('A', -3, { author: 'Paul' });
    // The same name with one accented character, then with a combining accent.
    const zoe = await api.declare('A', -3, { author: 'Zo\u00e9' });
    for (const action of ['approve', 'refuse']) {
      for (const [{ id }, author] of [[paul, 'Paul'], [paul, ' PAUL '], [zoe, 'Zoe\u0301']]) {
        const { error } = await api.decide(id, action, author, 409);
        assert.match(error, /another person/);
      }
    }
    assert.deepEqual(await api.list('A'), [paul, zoe]);
    assert.deepEqual(await api.stock('A'), stock);
  });
});

test('R4: an approval adds one movement, a refusal adds none', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (api) => {
    await api.addPart('A');
    await api.stockUp('A', 10);
    const received = await api.stock('A');

    await api.decide((await api.declare('A', -3)).id, 'refuse');
    assert.deepEqual(await api.stock('A'), received);
    assert.equal(count(dbPath, 'stock_movements'), 1);

    const { id, decidedAt } = await api.decide((await api.declare('A', -3)).id, 'approve');
    const stock = await api.stock('A');
    assert.equal(stock.quantity, 7);
    assert.deepEqual(stock.movements.map((m) => [m.type, m.quantity]), [['RECEPTION', 10], ['AJUSTEMENT', -3]]);
    assert.deepEqual([stock.movements[1].adjustmentId, stock.movements[1].date], [id, decidedAt]);
  });
});

const failOn = (dbPath, event) =>
  exec(dbPath, `CREATE TRIGGER test_failure ${event} BEGIN SELECT RAISE(ABORT, 'test failure'); END`);

for (const [what, event] of [
  ['the movement insert', 'BEFORE INSERT ON stock_movements'],
  ['the adjustment update', 'BEFORE UPDATE ON stock_adjustments'],
]) {
  test(`R4: a failure of ${what} stores neither the decision nor its movement`, async () => {
    const dbPath = tmpDb();
    await withServer(dbPath, async (api) => {
      await api.addPart('A');
      await api.stockUp('A', 10);
      const stock = await api.stock('A');
      const pending = await api.declare('A', -3);

      failOn(dbPath, event);
      assert.deepEqual(await api.decide(pending.id, 'approve', 'Marie', 500), { error: 'could not store the decision' });
      assert.deepEqual(await api.list('A'), [pending]);
      assert.deepEqual(await api.stock('A'), stock);

      exec(dbPath, 'DROP TRIGGER test_failure');
      assert.equal((await api.decide(pending.id, 'approve')).status, 'VALIDE');
      const after = await api.stock('A');
      assert.deepEqual([after.quantity, after.movements.length], [7, 2]);
    });
  });
}

test('R4: a failure of the declaration stores nothing', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (api) => {
    await api.addPart('A');
    failOn(dbPath, 'AFTER INSERT ON stock_adjustments');
    assert.deepEqual(await api.declare('A', -3, {}, 500), { error: 'could not store the stock adjustment' });
    assert.deepEqual(await api.list('A'), []);
    // The transaction is closed: the next declaration is stored.
    exec(dbPath, 'DROP TRIGGER test_failure');
    await api.declare('A', -3);
  });
});

test('R5: a decided adjustment refuses any other decision', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (api) => {
    await api.addPart('A');
    await api.stockUp('A', 10);
    for (const first of ['approve', 'refuse']) {
      for (const second of ['approve', 'refuse']) {
        const { id } = await api.declare('A', -1);
        await api.decide(id, first);
        const before = [await api.list('A'), await api.stock('A')];
        const { error } = await api.decide(id, second, 'Jeanne', 409);
        assert.match(error, /already decided/);
        assert.deepEqual([await api.list('A'), await api.stock('A')], before);
      }
    }
    assert.equal((await api.stock('A')).quantity, 8);
    assert.equal(count(dbPath, 'stock_movements'), 3);
  });
});

test('R5: two approvals sent together make one movement', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (api) => {
    await api.addPart('A');
    await api.stockUp('A', 10);
    const { id } = await api.declare('A', -3);
    const url = `${api.base}/stock-adjustments/${id}/approve`;
    const answers = await Promise.all(['Marie', 'Jeanne'].map((author) => request('POST', url, { author })));
    assert.deepEqual(answers.map((a) => a.status).sort(), [200, 409]);
    assert.equal((await api.stock('A')).quantity, 7);
    assert.equal(count(dbPath, 'stock_movements'), 2);
  });
});

test('R6: an approval never takes the stock below 0, and the adjustment stays pending', async () => {
  await withServer(tmpDb(), async (api) => {
    await api.addPart('A');
    await api.addPart('B');
    await api.stockUp('A', 10);
    // The stock of another part does not count.
    await api.stockUp('B', 50);
    const first = await api.declare('A', -6);
    const second = await api.declare('A', -6);
    await api.decide(first.id, 'approve');
    const { error } = await api.decide(second.id, 'approve', 'Marie', 409);
    assert.match(error, /below 0/);
    assert.deepEqual((await api.list('A'))[1], second);
    assert.equal((await api.stock('A')).quantity, 4);

    // 4 + 2 - 6: exactly 0 is accepted.
    await api.stockUp('A', 2);
    assert.equal((await api.decide(second.id, 'approve')).status, 'VALIDE');
    assert.equal((await api.stock('A')).quantity, 0);
  });
});

test('R6: an adjustment that would go below 0 can still be refused', async () => {
  await withServer(tmpDb(), async (api) => {
    await api.addPart('A');
    const { id } = await api.declare('A', -6);
    assert.equal((await api.decide(id, 'refuse')).status, 'REFUSE');
  });
});

test('R6: the check is exact above 2^53', async () => {
  await withServer(tmpDb(), async (api) => {
    await api.addPart('A');
    await api.stockUp('A', MAX, 2);
    for (const quantity of [-MAX, -2]) {
      await api.decide((await api.declare('A', quantity)).id, 'approve');
    }
    assert.equal((await api.stock('A')).quantity, 0);
    await api.decide((await api.declare('A', -1)).id, 'approve', 'Marie', 409);
  });
});

test('R7: receipts and adjustments are listed in the order stored, each with its own fields', async () => {
  await withServer(tmpDb(), async (api) => {
    await api.addPart('A');
    const o1 = await api.stockUp('A', 10);
    const { id: adjustmentId, decidedAt } = await api.decide((await api.declare('A', -3)).id, 'approve');
    const o2 = await api.stockUp('A', 5);
    const stock = await api.stock('A');
    const [m1, m2, m3] = stock.movements;
    assert.ok(m1.id < m2.id && m2.id < m3.id);
    assert.deepEqual(stock, {
      reference: 'A',
      quantity: 12,
      movements: [
        { id: m1.id, type: 'RECEPTION', quantity: 10, orderId: o1.id, lineId: o1.lines[0].id, date: m1.date },
        { id: m2.id, type: 'AJUSTEMENT', quantity: -3, orderId: null, lineId: null, date: decidedAt, adjustmentId },
        { id: m3.id, type: 'RECEPTION', quantity: 5, orderId: o2.id, lineId: o2.lines[0].id, date: m3.date },
      ],
    });
  });
});

test('R8: the list follows the declarations, without the other parts', async () => {
  await withServer(tmpDb(), async (api) => {
    for (const reference of ['A', 'B', 'C']) await api.addPart(reference);
    await api.stockUp('A', 10);
    const first = await api.declare('A', -1);
    const other = await api.declare('B', 4);
    const second = await api.declare('A', -2);
    const secondDecided = await api.decide(second.id, 'approve');
    const firstDecided = await api.decide(first.id, 'refuse');
    assert.deepEqual(await api.list('A'), [firstDecided, secondDecided]);
    assert.deepEqual(await api.list('B'), [other]);
    assert.deepEqual(await api.list('C'), []);
    const url = `${api.base}/parts/A/stock/adjustments?x=1`;
    assert.deepEqual(await expectStatus(200, 'GET', url), [firstDecided, secondDecided]);
  });
});

// The bodies matter: a missing route also answers 404, with 'not found'.
test('R9: an unknown part or a badly encoded reference answers as the stock does', async () => {
  await withServer(tmpDb(), async (api) => {
    for (const [segment, status] of [['NOPE', 404], ['%E0', 400]]) {
      const expected = await request('GET', `${api.base}/parts/${segment}/stock`);
      assert.equal(expected.status, status);
      const url = `${api.base}/parts/${segment}/stock/adjustments`;
      assert.deepEqual(await request('GET', url), expected);
      assert.deepEqual(await request('POST', url, declaration()), expected);
    }
  });
});

test('R9: an encoded reference is decoded', async () => {
  await withServer(tmpDb(), async (api) => {
    await api.addPart('A/1 é');
    const segment = encodeURIComponent('A/1 é');
    const adjustment = await api.declare(segment, -3);
    assert.equal(adjustment.reference, 'A/1 é');
    assert.deepEqual(await api.list(segment), [adjustment]);
  });
});

test('R9: an invalid declaration answers 400 and stores nothing', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (api) => {
    await api.addPart('A');
    const url = `${api.base}/parts/A/stock/adjustments`;
    const cases = [
      ['{', /not valid JSON/],
      ['[]', /JSON object/],
      ['null', /JSON object/],
      ...[0, 1.5, '1', 9007199254740992, null, undefined].map((quantity) => [declaration({ quantity }), /^quantity/]),
      ...['casse', 'INCONNU', ['CASSE'], undefined].map((reason) => [declaration({ reason }), /^reason/]),
      ...['', '   ', 'x'.repeat(501), 5, undefined].map((comment) => [declaration({ comment }), /^comment/]),
      ...['', '   ', 5, undefined].map((author) => [declaration({ author }), /^author/]),
    ];
    for (const [body, message] of cases) {
      assert.match((await expectStatus(400, 'POST', url, body)).error, message, JSON.stringify(body));
    }
    assert.equal(count(dbPath, 'stock_adjustments'), 0);

    // 500 characters as a person counts them; the outer spaces are not kept.
    for (const comment of ['x'.repeat(500), '🔧'.repeat(500)]) {
      assert.equal((await api.declare('A', -3, { comment: ` ${comment} ` })).comment, comment);
    }
  });
});

test('R9: a decision refuses an unknown adjustment and an invalid author', async () => {
  await withServer(tmpDb(), async (api) => {
    await api.addPart('A');
    await api.stockUp('A', 10);
    const pending = await api.declare('A', -3);
    for (const action of ['approve', 'refuse']) {
      for (const id of ['999', '0', 'abc']) {
        assert.deepEqual(await api.decide(id, action, 'Marie', 404), { error: `stock adjustment ${id} not found` });
      }
      const url = `${api.base}/stock-adjustments/${pending.id}/${action}`;
      for (const [body, message] of [
        ['{', /not valid JSON/], ['null', /JSON object/], [{}, /^author/], [{ author: '  ' }, /^author/],
      ]) {
        assert.match((await expectStatus(400, 'POST', url, body)).error, message);
      }
    }
    assert.deepEqual(await api.list('A'), [pending]);
  });
});

test('R9: another method answers 405 with the methods allowed', async () => {
  await withServer(tmpDb(), async (api) => {
    await api.addPart('A');
    const { id } = await api.declare('A', -3);
    const collection = { status: 405, body: { error: 'method not allowed, use GET or POST' }, allow: 'GET, POST' };
    for (const reference of ['A', 'NOPE']) {
      for (const method of ['PUT', 'DELETE']) {
        assert.deepEqual(await request(method, `${api.base}/parts/${reference}/stock/adjustments`), collection);
      }
    }
    const decision = { status: 405, body: { error: 'method not allowed, use POST' }, allow: 'POST' };
    for (const action of ['approve', 'refuse']) {
      for (const method of ['GET', 'PUT', 'DELETE']) {
        assert.deepEqual(await request(method, `${api.base}/stock-adjustments/${id}/${action}`), decision);
      }
    }
  });
});

// The schema of the version before the adjustments, copied from src/stock.js at
// commit 1f578dd. Keep it literal: a table made by the current code is not rebuilt.
const OLD_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS stock_movements(
    id INTEGER PRIMARY KEY,
    part_id INTEGER NOT NULL REFERENCES parts(id),
    type TEXT NOT NULL,
    quantity INTEGER NOT NULL CHECK(quantity > 0),
    order_id INTEGER NOT NULL REFERENCES purchase_orders(id),
    line_id INTEGER NOT NULL REFERENCES purchase_order_lines(id),
    recorded_at TEXT)`,
  'CREATE INDEX IF NOT EXISTS stock_movements_part ON stock_movements(part_id)',
  `CREATE TRIGGER IF NOT EXISTS stock_movements_no_update BEFORE UPDATE ON stock_movements
    BEGIN SELECT RAISE(ABORT, 'a stock movement is never changed'); END`,
  `CREATE TRIGGER IF NOT EXISTS stock_movements_no_delete BEFORE DELETE ON stock_movements
    BEGIN SELECT RAISE(ABORT, 'a stock movement is never deleted'); END`,
];
const OLD_COLUMNS = 'id, part_id, type, quantity, order_id, line_id, recorded_at';
const movementRows = (dbPath) => all(dbPath, `SELECT ${OLD_COLUMNS} FROM stock_movements ORDER BY id`);
const movementObjects = (dbPath) => all(dbPath, `SELECT type, name, sql FROM sqlite_master
  WHERE tbl_name IN ('stock_movements', 'rebuilt_movements') AND name NOT LIKE 'sqlite_%' ORDER BY name`);

// A database as the previous version left it: part A with receipts, some undated,
// and gaps between the ids. Returns the open order, its line, and the rows.
async function oldDatabase(dbPath) {
  const { part, order } = await withServer(dbPath, async (api) => ({
    part: await api.addPart('A'),
    order: await api.order('A', [10, 20]),
  }));
  const [l1, l2] = order.lines.map((l) => l.id);
  const row = (id, quantity, line, date) => ({
    id, part_id: part.id, type: 'RECEPTION', quantity, order_id: order.id, line_id: line, recorded_at: date,
  });
  const rows = [
    row(2, 4, l1, null),
    row(5, 7, l2, null),
    row(6, 6, l1, '2026-01-15T08:30:00.000Z'),
    row(11, 3, l2, '2026-02-01T10:00:00.000Z'),
  ];
  withDb(dbPath, (db) => {
    db.exec('DROP TABLE stock_movements');
    db.exec('DROP TABLE IF EXISTS stock_adjustments');
    for (const sql of OLD_SCHEMA) db.exec(sql);
    const insert = db.prepare(`INSERT INTO stock_movements(${OLD_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?)`);
    for (const r of rows) insert.run(...Object.values(r));
    const setReceived = db.prepare('UPDATE purchase_order_lines SET received_quantity = ? WHERE id = ?');
    setReceived.run(10, l1);
    setReceived.run(10, l2);
    db.prepare("UPDATE purchase_orders SET status = 'PARTIELLEMENT_REÇUE' WHERE id = ?").run(order.id);
  });
  assert.deepEqual(movementRows(dbPath), rows);
  return { order, lineId: l2, rows };
}

test('R10: a database of the previous version keeps its movements, then accepts an adjustment', async () => {
  const dbPath = tmpDb();
  const { order, lineId, rows } = await oldDatabase(dbPath);
  const oldStock = {
    reference: 'A',
    quantity: 20,
    movements: rows.map((r) => ({
      id: r.id, type: 'RECEPTION', quantity: r.quantity, orderId: order.id, lineId: r.line_id, date: r.recorded_at,
    })),
  };
  for (let restart = 1; restart <= 2; restart++) {
    assert.deepEqual(await withServer(dbPath, (api) => api.stock('A')), oldStock, `restart ${restart}`);
    assert.deepEqual(movementRows(dbPath), rows, `restart ${restart}`);
    assert.deepEqual(movementObjects(dbPath).map((o) => [o.type, o.name]), [
      ['table', 'stock_movements'],
      ['trigger', 'stock_movements_no_delete'],
      ['trigger', 'stock_movements_no_update'],
      ['index', 'stock_movements_part'],
    ]);
  }

  const after = await withServer(dbPath, async (api) => {
    await api.decide((await api.declare('A', -3)).id, 'approve');
    await api.receive(order.id, lineId, 5);
    return { stock: await api.stock('A'), adjustments: await api.list('A') };
  });
  assert.equal(after.stock.quantity, 22);
  assert.deepEqual(after.stock.movements.slice(0, 4), oldStock.movements);
  assert.deepEqual(after.stock.movements.slice(4).map((m) => [m.type, m.quantity]), [['AJUSTEMENT', -3], ['RECEPTION', 5]]);

  const stored = movementRows(dbPath);
  assert.equal(stored.length, 6);
  const again = await withServer(dbPath, async (api) => ({ stock: await api.stock('A'), adjustments: await api.list('A') }));
  assert.deepEqual(again, after);
  assert.deepEqual(movementRows(dbPath), stored);

  // An old receipt, then the new adjustment.
  for (const id of [2, after.stock.movements[4].id]) {
    assert.throws(() => exec(dbPath, `UPDATE stock_movements SET quantity = 1 WHERE id = ${id}`),
      /a stock movement is never changed/);
    assert.throws(() => exec(dbPath, `DELETE FROM stock_movements WHERE id = ${id}`),
      /a stock movement is never deleted/);
  }
  assert.deepEqual(movementRows(dbPath), stored);
});

test('R10: a failed rebuild stops the start and leaves the old table intact', async () => {
  const dbPath = tmpDb();
  const { rows } = await oldDatabase(dbPath);
  // A type that the previous version never wrote: the new table refuses it.
  exec(dbPath, `INSERT INTO stock_movements(${OLD_COLUMNS})
    SELECT 20, part_id, 'INCONNU', 1, order_id, line_id, NULL FROM stock_movements WHERE id = 2`);
  const before = { rows: movementRows(dbPath), objects: movementObjects(dbPath) };
  assert.equal(before.rows.length, rows.length + 1);
  assert.throws(() => createServer({ dbPath }), /CHECK constraint failed/);
  assert.deepEqual({ rows: movementRows(dbPath), objects: movementObjects(dbPath) }, before);
});

// Added one by one as Numbers, 2 + 9007199254740991 + 1 gives ...992; exactly, ...994.
test('R11: a part without an approved adjustment keeps its total above 2^53', async () => {
  await withServer(tmpDb(), async (api) => {
    await api.addPart('A');
    await api.stockUp('A', 2, MAX, 1);
    const stock = await api.stock('A');
    assert.equal(stock.quantity, 9007199254740992);
    const { id } = await api.declare('A', -4);
    assert.deepEqual(await api.stock('A'), stock);
    await api.decide(id, 'refuse');
    assert.deepEqual(await api.stock('A'), stock);

    await api.decide((await api.declare('A', -4)).id, 'approve');
    assert.equal((await api.stock('A')).quantity, 9007199254740990);
  });
});
