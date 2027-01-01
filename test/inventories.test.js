'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createServer } = require('../src/server.js');

function tmpDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'inventories-')), 'i.db');
}
function withDb(dbPath, fn) {
  const db = new DatabaseSync(dbPath);
  try { return fn(db); } finally { db.close(); }
}
const count = (dbPath) =>
  withDb(dbPath, (db) => Number(db.prepare('SELECT COUNT(*) AS n FROM inventories').get().n));

async function withServer(dbPath, fn) {
  const server = createServer({ dbPath });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = async (method, url, body) => {
    // A text body is sent as it is, to send invalid JSON.
    const payload = body === undefined || typeof body === 'string' ? body : JSON.stringify(body);
    const res = await fetch(base + url, { method, body: payload, signal: AbortSignal.timeout(5000) });
    return { status: res.status, body: await res.json(), allow: res.headers.get('allow') };
  };
  try {
    return await fn(request);
  } finally { await new Promise((r) => server.close(r)); }
}

test('R12: an inventory is opened and read back', async () => {
  await withServer(tmpDb(), async (request) => {
    const opened = await request('POST', '/inventories');
    assert.equal(opened.status, 201);
    const { openedAt } = opened.body;
    assert.equal(new Date(openedAt).toISOString(), openedAt);
    assert.deepEqual(opened.body, { id: 1, status: 'OUVERT', openedAt, closedAt: null });
    const read = await request('GET', '/inventories/1');
    assert.equal(read.status, 200);
    assert.deepEqual(read.body, opened.body);
  });
});

test('R12: a second opening answers 409 and stores nothing, also after a restart', async () => {
  const dbPath = tmpDb();
  const assertRefused = async (request) => {
    const res = await request('POST', '/inventories');
    assert.equal(res.status, 409);
    assert.equal(res.body.error, 'an inventory is already open');
    assert.equal(count(dbPath), 1);
  };
  await withServer(dbPath, async (request) => {
    assert.equal((await request('POST', '/inventories')).status, 201);
    await assertRefused(request);
  });
  await withServer(dbPath, assertRefused);
});

test('R12: once the inventory is CLÔTURÉ a new one can be opened', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    assert.equal((await request('POST', '/inventories')).status, 201);
    const closedAt = '2027-01-02T10:00:00.000Z';
    withDb(dbPath, (db) => db.prepare("UPDATE inventories SET status = 'CLÔTURÉ', closed_at = ? WHERE id = 1")
      .run(closedAt));
    const next = await request('POST', '/inventories');
    assert.equal(next.status, 201);
    assert.equal(next.body.id, 2);
    const first = await request('GET', '/inventories/1');
    assert.equal(first.status, 200);
    assert.equal(first.body.status, 'CLÔTURÉ');
    assert.equal(first.body.closedAt, closedAt);
  });
});

test('an unknown or malformed inventory id answers 404', async () => {
  await withServer(tmpDb(), async (request) => {
    for (const id of ['99', '0', 'abc']) {
      const res = await request('GET', `/inventories/${id}`);
      assert.equal(res.status, 404);
      assert.equal(res.body.error, `inventory ${id} not found`);
    }
  });
});

test('a wrong method on the inventory routes answers 405', async () => {
  await withServer(tmpDb(), async (request) => {
    const replace = await request('PUT', '/inventories');
    assert.equal(replace.status, 405);
    assert.equal(replace.allow, 'GET, POST');
    const remove = await request('DELETE', '/inventories/1');
    assert.equal(remove.status, 405);
    assert.equal(remove.allow, 'GET');
  });
});

const lines = (dbPath) => withDb(dbPath, (db) => db.prepare(
  'SELECT inventory_id, part_id, counted_quantity, stock_at_close FROM inventory_lines ORDER BY id')
  .all().map((r) => ({ ...r })));
const line = (inventoryId, partId, quantity) =>
  ({ inventory_id: inventoryId, part_id: partId, counted_quantity: quantity, stock_at_close: null });
const closeInventory = (dbPath, id) =>
  withDb(dbPath, (db) => db.prepare("UPDATE inventories SET status = 'CLÔTURÉ' WHERE id = ?").run(id));
const countUrl = (id, reference) => `/inventories/${id}/counts/${encodeURIComponent(reference)}`;

async function createPart(request, reference) {
  const res = await request('POST', '/parts', { reference, designation: 'Part', price: 1 });
  assert.equal(res.status, 201);
}
async function openWithParts(request, ...references) {
  for (const reference of references) await createPart(request, reference);
  assert.equal((await request('POST', '/inventories')).status, 201);
}
async function assertCount(request, id, reference, quantity, status) {
  const res = await request('PUT', countUrl(id, reference), { quantity });
  assert.equal(res.status, status);
  assert.deepEqual(res.body, { inventoryId: id, partReference: reference, quantity });
}
async function assertError(request, url, body, status, error) {
  const res = await request('PUT', url, body);
  assert.equal(res.status, status);
  assert.deepEqual(res.body, { error });
}

test('R13: a counted quantity is recorded, then corrected on the same line', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await openWithParts(request, 'A');
    await assertCount(request, 1, 'A', 5, 201);
    await assertCount(request, 1, 'A', 3, 200);
    assert.deepEqual(lines(dbPath), [line(1, 1, 3)]);
  });
});

test('R13: there is one line per inventory and part', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await openWithParts(request, 'A', 'B');
    await assertCount(request, 1, 'A', 5, 201);
    await assertCount(request, 1, 'B', 2, 201);
    closeInventory(dbPath, 1);
    assert.equal((await request('POST', '/inventories')).status, 201);
    await assertCount(request, 2, 'A', 7, 201);
    assert.deepEqual(lines(dbPath), [line(1, 1, 5), line(1, 2, 2), line(2, 1, 7)]);
  });
});

test('R13: 0 is accepted and the reference is URL-decoded', async () => {
  await withServer(tmpDb(), async (request) => {
    await openWithParts(request, 'A', 'FILTRE 10/2');
    await assertCount(request, 1, 'A', 0, 201);
    await assertCount(request, 1, 'FILTRE 10/2', 4, 201);
  });
});

test('R13: a refused quantity, body or reference encoding stores no line', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await openWithParts(request, 'A');
    const url = countUrl(1, 'A');
    const badQuantity = 'quantity must be an integer from 0 to 9007199254740991';
    for (const body of [{ quantity: -1 }, { quantity: 1.5 }, { quantity: '3' }, {},
      { quantity: 9007199254740992 }]) {
      await assertError(request, url, body, 400, badQuantity);
    }
    await assertError(request, url, 'null', 400, 'body must be a JSON object with quantity');
    await assertError(request, url, '{', 400, 'body is not valid JSON');
    await assertError(request, '/inventories/1/counts/%E0%A4%A', { quantity: 1 }, 400,
      'reference is not valid URL encoding');
    assert.deepEqual(lines(dbPath), []);
  });
});

test('R13: counting in an unknown inventory or for an unknown part answers 404', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await openWithParts(request, 'A');
    for (const id of ['99', 'abc']) {
      await assertError(request, countUrl(id, 'A'), { quantity: 1 }, 404, `inventory ${id} not found`);
    }
    await assertError(request, countUrl(1, 'NOPE'), { quantity: 1 }, 404, 'part NOPE not found');
    assert.deepEqual(lines(dbPath), []);
  });
});

test('R13: a CLÔTURÉ inventory answers 409 and keeps its counts', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await openWithParts(request, 'A', 'B');
    await assertCount(request, 1, 'A', 5, 201);
    closeInventory(dbPath, 1);
    for (const reference of ['A', 'B']) {
      await assertError(request, countUrl(1, reference), { quantity: 9 }, 409, 'inventory 1 is not open');
    }
    assert.deepEqual(lines(dbPath), [line(1, 1, 5)]);
  });
});

test('R13: recording and correcting a count leaves the stock unchanged', async () => {
  const dbPath = tmpDb();
  const movements = () => withDb(dbPath, (db) =>
    Number(db.prepare('SELECT COUNT(*) AS n FROM stock_movements').get().n));
  await withServer(dbPath, async (request) => {
    await openWithParts(request, 'A');
    const declared = await request('POST', '/parts/A/stock/adjustments',
      { quantity: 4, reason: 'AUTRE', comment: 'initial stock', author: 'alice' });
    assert.equal(declared.status, 201);
    const approved = await request('POST', `/stock-adjustments/${declared.body.id}/approve`, { author: 'bob' });
    assert.equal(approved.status, 200);
    const before = await request('GET', '/parts/A/stock');
    assert.equal(before.status, 200);
    assert.equal(movements(), 1);
    await assertCount(request, 1, 'A', 9, 201);
    await assertCount(request, 1, 'A', 1, 200);
    assert.deepEqual((await request('GET', '/parts/A/stock')).body, before.body);
    assert.equal(movements(), 1);
  });
});

test('a wrong method on the count route answers 405', async () => {
  await withServer(tmpDb(), async (request) => {
    const res = await request('GET', countUrl(1, 'A'));
    assert.equal(res.status, 405);
    assert.equal(res.allow, 'PUT');
  });
});

// Changes the stock by an adjustment declared by one person and approved by another.
async function adjustStock(request, reference, quantity) {
  const declared = await request('POST', `/parts/${reference}/stock/adjustments`,
    { quantity, reason: 'AUTRE', comment: 'test stock', author: 'alice' });
  assert.equal(declared.status, 201);
  const approved = await request('POST', `/stock-adjustments/${declared.body.id}/approve`, { author: 'bob' });
  assert.equal(approved.status, 200);
}
async function assertDifferences(request, id, rows) {
  const res = await request('GET', `/inventories/${id}/differences`);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, rows);
}
const row = (reference, stock, counted, difference) => ({ reference, stock, counted, difference });

test('R14: each counted part shows its stock, counted quantity and difference', async () => {
  await withServer(tmpDb(), async (request) => {
    await openWithParts(request, 'C', 'A', 'B', 'UNCOUNTED');
    for (const reference of ['C', 'A', 'B', 'UNCOUNTED']) await adjustStock(request, reference, 5);
    await assertCount(request, 1, 'C', 5, 201);
    await assertCount(request, 1, 'A', 8, 201);
    await assertCount(request, 1, 'B', 2, 201);
    await assertDifferences(request, 1, [row('A', 5, 8, 3), row('B', 5, 2, -3), row('C', 5, 5, 0)]);
  });
});

test('R14: the differences follow the current stock and write none', async () => {
  const dbPath = tmpDb();
  const movements = () => withDb(dbPath, (db) =>
    Number(db.prepare('SELECT COUNT(*) AS n FROM stock_movements').get().n));
  await withServer(dbPath, async (request) => {
    await openWithParts(request, 'A');
    await adjustStock(request, 'A', 4);
    await assertCount(request, 1, 'A', 6, 201);
    await assertDifferences(request, 1, [row('A', 4, 6, 2)]);
    await adjustStock(request, 'A', 7);
    await assertDifferences(request, 1, [row('A', 11, 6, -5)]);
    assert.equal(movements(), 2);
  });
});

test('R14: only the parts counted in the inventory asked for are listed', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await openWithParts(request, 'A', 'B');
    await assertCount(request, 1, 'A', 5, 201);
    closeInventory(dbPath, 1);
    assert.equal((await request('POST', '/inventories')).status, 201);
    await assertCount(request, 2, 'B', 2, 201);
    await assertDifferences(request, 2, [row('B', 0, 2, 2)]);
  });
});

test('R14: an inventory with no count has no differences', async () => {
  await withServer(tmpDb(), async (request) => {
    await openWithParts(request, 'A');
    await adjustStock(request, 'A', 5);
    await assertDifferences(request, 1, []);
  });
});

test('R14: the differences of an unknown or malformed inventory id answer 404', async () => {
  await withServer(tmpDb(), async (request) => {
    for (const id of ['99', '0', 'abc']) {
      const res = await request('GET', `/inventories/${id}/differences`);
      assert.equal(res.status, 404);
      assert.deepEqual(res.body, { error: `inventory ${id} not found` });
    }
  });
});

test('a wrong method on the differences route answers 405', async () => {
  await withServer(tmpDb(), async (request) => {
    const res = await request('POST', '/inventories/1/differences');
    assert.equal(res.status, 405);
    assert.equal(res.allow, 'GET');
  });
});

test('a storage failure on the differences answers 500 and logs the cause', async (t) => {
  const dbPath = tmpDb();
  const logged = t.mock.method(console, 'error', () => {});
  await withServer(dbPath, async (request) => {
    await openWithParts(request, 'A');
    withDb(dbPath, (db) => db.exec('DROP TABLE inventory_lines'));
    const res = await request('GET', '/inventories/1/differences');
    assert.equal(res.status, 500);
    assert.deepEqual(res.body, { error: 'could not read the differences' });
  });
  assert.match(logged.mock.calls[0].arguments[0], /could not read the differences.*no such table/);
});

const movementRows = (dbPath) => withDb(dbPath, (db) => db.prepare(
  'SELECT * FROM stock_movements ORDER BY id').all().map((r) => ({ ...r })));
async function readStock(request, reference) {
  const res = await request('GET', `/parts/${reference}/stock`);
  assert.equal(res.status, 200);
  return res.body;
}
async function closeByRoute(request, id) {
  const res = await request('POST', `/inventories/${id}/close`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
}

test('R15: closing sets the stock of each counted part to the counted quantity', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await openWithParts(request, 'UP', 'DOWN', 'SAME', 'UNCOUNTED');
    for (const reference of ['UP', 'DOWN', 'SAME', 'UNCOUNTED']) await adjustStock(request, reference, 5);
    await assertCount(request, 1, 'UP', 8, 201);
    await assertCount(request, 1, 'DOWN', 2, 201);
    await assertCount(request, 1, 'SAME', 5, 201);
    // Moved between count and close: the difference is the one of the closing.
    await adjustStock(request, 'UP', 1);
    const same = await readStock(request, 'SAME');
    const uncounted = await readStock(request, 'UNCOUNTED');

    const closed = await closeByRoute(request, 1);
    const { openedAt, closedAt } = closed;
    assert.equal(new Date(closedAt).toISOString(), closedAt);
    assert.deepEqual(closed, { id: 1, status: 'CLÔTURÉ', openedAt, closedAt });
    assert.deepEqual((await request('GET', '/inventories/1')).body, closed);

    for (const [reference, counted, quantity] of [['UP', 8, 2], ['DOWN', 2, -3]]) {
      const stock = await readStock(request, reference);
      assert.equal(stock.quantity, counted, reference);
      const movement = stock.movements.at(-1);
      assert.deepEqual(movement, {
        id: movement.id, type: 'INVENTAIRE', quantity, orderId: null, lineId: null, date: closedAt, inventoryId: 1,
      });
    }
    assert.deepEqual(await readStock(request, 'SAME'), same);
    assert.deepEqual(await readStock(request, 'UNCOUNTED'), uncounted);
    assert.deepEqual(lines(dbPath).map((l) => l.stock_at_close), [6, 5, 5]);
  });
});

test('R15: a closed inventory answers 409 to a second close and to a new count', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await openWithParts(request, 'A', 'B');
    await assertCount(request, 1, 'A', 5, 201);
    await closeByRoute(request, 1);
    const before = { lines: lines(dbPath), movements: movementRows(dbPath) };
    const closed = (await request('GET', '/inventories/1')).body;

    const again = await request('POST', '/inventories/1/close');
    assert.equal(again.status, 409);
    assert.deepEqual(again.body, { error: 'inventory 1 is not open' });
    for (const reference of ['A', 'B']) {
      await assertError(request, countUrl(1, reference), { quantity: 9 }, 409, 'inventory 1 is not open');
    }
    assert.deepEqual({ lines: lines(dbPath), movements: movementRows(dbPath) }, before);
    assert.deepEqual((await request('GET', '/inventories/1')).body, closed);
  });
});

test('R15: the differences of a closed inventory stay as they were at closing', async () => {
  await withServer(tmpDb(), async (request) => {
    await openWithParts(request, 'A');
    await adjustStock(request, 'A', 4);
    await assertCount(request, 1, 'A', 6, 201);
    await closeByRoute(request, 1);
    await adjustStock(request, 'A', 7);
    assert.equal((await readStock(request, 'A')).quantity, 13);
    await assertDifferences(request, 1, [row('A', 4, 6, 2)]);
  });
});

test('R15: an inventory with no count closes without movement, then a new one can be opened', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await openWithParts(request, 'A');
    await closeByRoute(request, 1);
    assert.deepEqual(movementRows(dbPath), []);
    assert.equal((await request('POST', '/inventories')).status, 201);
    assert.equal((await closeByRoute(request, 2)).status, 'CLÔTURÉ');
  });
});

test('R15: closing an unknown inventory answers 404, another method 405', async () => {
  await withServer(tmpDb(), async (request) => {
    for (const id of ['99', '0', 'abc']) {
      const res = await request('POST', `/inventories/${id}/close`);
      assert.equal(res.status, 404);
      assert.deepEqual(res.body, { error: `inventory ${id} not found` });
    }
    const res = await request('GET', '/inventories/1/close');
    assert.equal(res.status, 405);
    assert.equal(res.allow, 'POST');
  });
});

test('R15: a failed write leaves the inventory open and the stock unchanged', async (t) => {
  const dbPath = tmpDb();
  const logged = t.mock.method(console, 'error', () => {});
  await withServer(dbPath, async (request) => {
    await openWithParts(request, 'A');
    await adjustStock(request, 'A', 4);
    await assertCount(request, 1, 'A', 9, 201);
    const opened = (await request('GET', '/inventories/1')).body;
    const stock = await readStock(request, 'A');
    withDb(dbPath, (db) => db.exec(`CREATE TRIGGER test_failure BEFORE INSERT ON stock_movements
      BEGIN SELECT RAISE(ABORT, 'test failure'); END`));

    const res = await request('POST', '/inventories/1/close');
    assert.equal(res.status, 500);
    assert.deepEqual(res.body, { error: 'could not close the inventory' });
    assert.deepEqual((await request('GET', '/inventories/1')).body, opened);
    assert.deepEqual(lines(dbPath), [line(1, 1, 9)]);
    assert.deepEqual(await readStock(request, 'A'), stock);

    withDb(dbPath, (db) => db.exec('DROP TRIGGER test_failure'));
    await closeByRoute(request, 1);
    assert.equal((await readStock(request, 'A')).quantity, 9);
  });
  assert.match(logged.mock.calls[0].arguments[0], /could not close the inventory.*test failure/);
});

// A stock above 2^53: approved adjustments and their movements, inserted by SQL.
const addStock = (dbPath, partId, quantities) => withDb(dbPath, (db) => {
  for (const quantity of quantities) {
    const { lastInsertRowid } = db.prepare(`INSERT INTO stock_adjustments(part_id, quantity, reason, comment,
      author, status, created_at, decided_by, decided_at)
      VALUES (?, ?, 'AUTRE', 'test', 'alice', 'VALIDE', 'x', 'bob', 'x')`).run(partId, quantity);
    db.prepare(`INSERT INTO stock_movements(part_id, type, quantity, recorded_at, adjustment_id)
      VALUES (?, 'AJUSTEMENT', ?, 'x', ?)`).run(partId, quantity, lastInsertRowid);
  }
});

test('R15: a difference too large to store answers 409 and writes nothing', async () => {
  const dbPath = tmpDb();
  const max = Number.MAX_SAFE_INTEGER;
  await withServer(dbPath, async (request) => {
    await openWithParts(request, 'A', 'B');
    addStock(dbPath, 1, [3]);
    addStock(dbPath, 2, [max, 2]);
    await assertCount(request, 1, 'A', 1, 201);
    await assertCount(request, 1, 'B', 0, 201);
    const before = movementRows(dbPath);

    const res = await request('POST', '/inventories/1/close');
    assert.equal(res.status, 409);
    assert.deepEqual(res.body, { error: 'inventory 1: the difference for part B is too large to store' });
    assert.equal((await request('GET', '/inventories/1')).body.status, 'OUVERT');
    assert.deepEqual(lines(dbPath), [line(1, 1, 1), line(1, 2, 0)]);
    assert.deepEqual(movementRows(dbPath), before);

    // The same stock can be brought down to the largest count.
    await assertCount(request, 1, 'B', max, 200);
    await closeByRoute(request, 1);
    assert.equal((await readStock(request, 'B')).quantity, max);
    const differences = await request('GET', '/inventories/1/differences');
    assert.equal(differences.status, 200);
    assert.equal(differences.body[1].difference, -2);
  });
});

async function assertList(request, url, ids) {
  const res = await request('GET', url);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.map((i) => i.id), ids);
  for (const inventory of res.body) {
    assert.deepEqual(inventory, (await request('GET', `/inventories/${inventory.id}`)).body);
  }
}

test('R1: an empty base lists no inventory', async () => {
  await withServer(tmpDb(), async (request) => {
    const res = await request('GET', '/inventories');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, []);
  });
});

test('R1: every inventory is listed by number, as the single read gives it', async () => {
  await withServer(tmpDb(), async (request) => {
    assert.equal((await request('POST', '/inventories')).status, 201);
    await closeByRoute(request, 1);
    // A query does not change the opening.
    assert.equal((await request('POST', '/inventories?status=X')).status, 201);
    await assertList(request, '/inventories', [1, 2]);
  });
});

test('R2: ?status= keeps only that status', async () => {
  await withServer(tmpDb(), async (request) => {
    for (const id of [1, 2]) {
      assert.equal((await request('POST', '/inventories')).status, 201);
      await closeByRoute(request, id);
    }
    assert.equal((await request('POST', '/inventories')).status, 201);
    await assertList(request, '/inventories?status=OUVERT', [3]);
    await assertList(request, '/inventories?status=CL%C3%94TUR%C3%89', [1, 2]);
    await assertList(request, '/inventories?other=1&status=OUVERT', [3]);
    await assertList(request, '/inventories?other=1', [1, 2, 3]);
  });
});

test('R2: an empty or unknown status answers 400', async () => {
  await withServer(tmpDb(), async (request) => {
    for (const status of ['', 'X', 'ouvert']) {
      const res = await request('GET', `/inventories?status=${status}`);
      assert.equal(res.status, 400);
      assert.deepEqual(res.body, { error: 'status must be one of OUVERT, CLÔTURÉ' });
    }
  });
});

test('a storage failure on the list answers 500 and logs the cause', async (t) => {
  const dbPath = tmpDb();
  const logged = t.mock.method(console, 'error', () => {});
  await withServer(dbPath, async (request) => {
    // The lines refer to the inventories: they are dropped first.
    withDb(dbPath, (db) => db.exec('DROP TABLE inventory_lines; DROP TABLE inventories'));
    const res = await request('GET', '/inventories');
    assert.equal(res.status, 500);
    assert.deepEqual(res.body, { error: 'could not list the inventories' });
  });
  assert.match(logged.mock.calls[0].arguments[0], /could not list the inventories.*no such table/);
});
