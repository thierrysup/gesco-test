'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createServer } = require('../src/server.js');

function tmpDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'reservations-')), 'r.db');
}
function withDb(dbPath, fn) {
  const db = new DatabaseSync(dbPath);
  try { return fn(db); } finally { db.close(); }
}
const rows = (dbPath) => withDb(dbPath, (db) => db
  .prepare('SELECT customer_id, part_id, quantity, status FROM reservations ORDER BY id').all()
  .map((r) => ({ ...r })));

// Runs fn on a server over dbPath. A string body is sent as is, to send invalid JSON.
async function withServer(dbPath, fn) {
  const server = createServer({ dbPath });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = async (method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined || typeof body === 'string' ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    return { status: res.status, body: await res.json(), allow: res.headers.get('allow') };
  };
  try {
    return await fn(request);
  } finally { await new Promise((r) => server.close(r)); }
}

// A part, with the given quantity in stock through an approved adjustment.
async function addPart(request, reference, quantity) {
  const part = await request('POST', '/parts', { reference, designation: 'Filter', price: 10 });
  assert.equal(part.status, 201);
  if (quantity === 0) return;
  const declared = await request('POST', `/parts/${reference}/stock/adjustments`,
    { quantity, reason: 'AUTRE', comment: 'opening stock', author: 'Awa' });
  assert.equal(declared.status, 201);
  const approved = await request('POST', `/stock-adjustments/${declared.body.id}/approve`, { author: 'Bello' });
  assert.equal(approved.status, 200);
}

// A server with customer 1 and part P1 holding 10.
async function withStock(fn) {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    const customer = await request('POST', '/customers', { name: 'Awa', phone: '699123456', city: 'Douala' });
    assert.equal(customer.status, 201);
    await addPart(request, 'P1', 10);
    const reserve = (quantity, partReference = 'P1', customerId = 1) =>
      request('POST', '/reservations', { customerId, partReference, quantity });
    await fn({ request, reserve, dbPath });
  });
}

const refusal = 'not enough available quantity of part P1 to reserve';

test('R8: a reservation up to the stock is stored', async () => {
  await withStock(async ({ reserve, dbPath }) => {
    const res = await reserve(10, '  P1 ');
    assert.equal(res.status, 201);
    assert.deepEqual(res.body, { id: 1, customerId: 1, partReference: 'P1', quantity: 10, status: 'ACTIVE' });
    assert.deepEqual(rows(dbPath), [{ customer_id: 1, part_id: 1, quantity: 10, status: 'ACTIVE' }]);
  });
});

test('R8: a second reservation is limited to the stock minus the active reservations', async () => {
  await withStock(async ({ reserve, dbPath }) => {
    assert.equal((await reserve(4)).status, 201);
    const over = await reserve(7);
    assert.equal(over.status, 409);
    assert.equal(over.body.error, `${refusal} 7`);
    assert.equal(rows(dbPath).length, 1);
    assert.equal((await reserve(6)).status, 201);
    const more = await reserve(1);
    assert.equal(more.status, 409);
    assert.equal(more.body.error, `${refusal} 1`);
    assert.deepEqual(rows(dbPath).map((r) => r.quantity), [4, 6]);
  });
});

test('R8: a part with no stock cannot be reserved', async () => {
  await withStock(async ({ request, reserve, dbPath }) => {
    await addPart(request, 'P2', 0);
    const res = await reserve(1, 'P2');
    assert.equal(res.status, 409);
    assert.equal(res.body.error, 'not enough available quantity of part P2 to reserve 1');
    assert.deepEqual(rows(dbPath), []);
  });
});

test('R8: a reservation of another part does not count', async () => {
  await withStock(async ({ request, reserve }) => {
    await addPart(request, 'P2', 5);
    assert.equal((await reserve(5, 'P2')).status, 201);
    assert.equal((await reserve(10)).status, 201);
  });
});

test('R8: a cancelled reservation does not count', async () => {
  await withStock(async ({ reserve, dbPath }) => {
    assert.equal((await reserve(10)).status, 201);
    assert.equal((await reserve(1)).status, 409);
    withDb(dbPath, (db) => db.exec("UPDATE reservations SET status = 'ANNULÉE' WHERE id = 1"));
    assert.equal((await reserve(10)).status, 201);
  });
});

test('R8: an unknown customer or part answers 404 and stores nothing', async () => {
  await withStock(async ({ reserve, dbPath }) => {
    const customer = await reserve(1, 'P1', 99);
    assert.equal(customer.status, 404);
    assert.equal(customer.body.error, 'customer 99 not found');
    const part = await reserve(1, 'NOPE');
    assert.equal(part.status, 404);
    assert.equal(part.body.error, 'part NOPE not found');
    assert.deepEqual(rows(dbPath), []);
  });
});

test('R8: a bad field or body answers 400 and stores nothing', async () => {
  await withStock(async ({ request, dbPath }) => {
    const good = { customerId: 1, partReference: 'P1', quantity: 1 };
    const refused = async (body, error) => {
      const res = await request('POST', '/reservations', body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.match(res.body.error, error, JSON.stringify(body));
    };
    for (const quantity of [0, -1, 1.5, '1', undefined, 2 ** 53]) await refused({ ...good, quantity }, /^quantity /);
    for (const customerId of [0, 1.5, '1', undefined]) await refused({ ...good, customerId }, /^customerId /);
    for (const partReference of ['  ', 12, undefined]) await refused({ ...good, partReference }, /^partReference /);
    for (const body of ['null', '[]', '"P1"']) await refused(body, /JSON object with customerId/);
    await refused('{', /not valid JSON/);
    assert.deepEqual(rows(dbPath), []);
  });
});

test('R8: a method other than POST answers 405 with Allow', async () => {
  await withStock(async ({ request }) => {
    for (const url of ['/reservations', '/reservations?x=1']) {
      const res = await request('GET', url);
      assert.equal(res.status, 405, url);
      assert.equal(res.allow, 'POST', url);
    }
  });
});

test('R8: a reservation leaves the stock and its movements unchanged', async () => {
  await withStock(async ({ request, reserve }) => {
    const before = (await request('GET', '/parts/P1/stock')).body;
    assert.equal((await reserve(3)).status, 201);
    assert.deepEqual((await request('GET', '/parts/P1/stock')).body, before);
  });
});

test('R8: a storage failure answers 500 and logs the cause', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  await withStock(async ({ reserve, dbPath }) => {
    withDb(dbPath, (db) => db.exec('DROP TABLE reservations'));
    const res = await reserve(1);
    assert.equal(res.status, 500);
    assert.equal(res.body.error, 'could not store the reservation');
    assert.match(log.mock.calls[0].arguments[0], /^could not store the reservation, check .*no such table/);
  });
});

const listed = (id, customerId, partReference, quantity) =>
  ({ id, customerId, partReference, quantity, status: 'ACTIVE' });

async function addCustomer(request, name, phone) {
  const res = await request('POST', '/customers', { name, phone, city: 'Douala' });
  assert.equal(res.status, 201);
}

test('R11: the list holds only the active reservations of the customer, by number', async () => {
  await withStock(async ({ request, reserve, dbPath }) => {
    await addCustomer(request, 'Bello', '677000111');
    await addPart(request, 'P2', 5);
    assert.equal((await reserve(1)).status, 201);
    assert.equal((await reserve(2, 'P1', 2)).status, 201);
    assert.equal((await reserve(3, 'P2')).status, 201);
    assert.equal((await reserve(4)).status, 201);
    withDb(dbPath, (db) => db.exec("UPDATE reservations SET status = 'ANNULÉE' WHERE id = 4"));
    const mine = await request('GET', '/customers/1/reservations');
    assert.equal(mine.status, 200);
    assert.deepEqual(mine.body, [listed(1, 1, 'P1', 1), listed(3, 1, 'P2', 3)]);
    const other = await request('GET', '/customers/2/reservations?x=1');
    assert.equal(other.status, 200);
    assert.deepEqual(other.body, [listed(2, 2, 'P1', 2)]);
  });
});

test('R11: a customer without an active reservation gets an empty list', async () => {
  await withStock(async ({ request, reserve, dbPath }) => {
    await addCustomer(request, 'Bello', '677000111');
    assert.equal((await reserve(1)).status, 201);
    withDb(dbPath, (db) => db.exec("UPDATE reservations SET status = 'ANNULÉE'"));
    for (const url of ['/customers/1/reservations', '/customers/2/reservations']) {
      const res = await request('GET', url);
      assert.equal(res.status, 200, url);
      assert.deepEqual(res.body, [], url);
    }
  });
});

test('R11: an unknown or malformed customer id answers 404', async () => {
  await withStock(async ({ request }) => {
    for (const id of ['99', 'abc', '0', '01']) {
      const res = await request('GET', `/customers/${id}/reservations`);
      assert.equal(res.status, 404, id);
      assert.equal(res.body.error, `customer ${id} not found`);
    }
  });
});

test('R11: a method other than GET answers 405 with Allow', async () => {
  await withStock(async ({ request }) => {
    const res = await request('POST', '/customers/1/reservations', {});
    assert.equal(res.status, 405);
    assert.equal(res.allow, 'GET');
  });
});

test('R11: a storage failure answers 500 and logs the cause', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  await withStock(async ({ request, dbPath }) => {
    withDb(dbPath, (db) => db.exec('DROP TABLE reservations'));
    const res = await request('GET', '/customers/1/reservations');
    assert.equal(res.status, 500);
    assert.equal(res.body.error, 'could not list the reservations');
    assert.match(log.mock.calls[0].arguments[0], /^could not list the reservations, check .*no such table/);
  });
});
