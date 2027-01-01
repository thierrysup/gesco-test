'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createServer } = require('../src/server.js');

// Runs fn on a server over a new database.
async function withServer(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'best-customers-'));
  const dbPath = path.join(dir, 'b.db');
  const server = createServer({ dbPath });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = async (method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    return { status: res.status, body: await res.json(), allow: res.headers.get('allow') };
  };
  try {
    return await fn(request, dbPath);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function post(request, url, body, status = 201) {
  const res = await request('POST', url, body);
  assert.equal(res.status, status, `POST ${url}: ${JSON.stringify(res.body)}`);
  return res.body;
}
// Parts A (10.10) and B (0.20), with 100 in stock each; customers get ids 1, 2... in the given order.
async function setup(request, names) {
  for (const [i, name] of names.entries()) {
    await post(request, '/customers', { name, phone: `69912345${i}`, city: 'Douala' });
  }
  for (const [reference, price] of [['A', 10.1], ['B', 0.2]]) {
    await post(request, '/parts', { reference, designation: `Part ${reference}`, price });
    const adjustment = await post(request, `/parts/${reference}/stock/adjustments`,
      { quantity: 100, reason: 'AUTRE', comment: 'opening stock', author: 'Awa' });
    await post(request, `/stock-adjustments/${adjustment.id}/approve`, { author: 'Bello' }, 200);
  }
}
// quantities is {reference: quantity}, one line per part.
async function draftSale(request, customerId, quantities) {
  const lines = Object.entries(quantities).map(([partReference, quantity]) => ({ partReference, quantity }));
  return (await post(request, '/sales', { customerId, lines })).id;
}
async function validatedSale(request, customerId, quantities) {
  const id = await draftSale(request, customerId, quantities);
  await post(request, `/sales/${id}/validate`, undefined, 200);
  return id;
}
const item = (customerId, name, total) => ({ customerId, name, total });

async function assertRanking(request, expected, url = '/best-customers') {
  const res = await request('GET', url);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, expected);
}

test('R21: highest total first, sales added up, equal to validatedTotal', async () => {
  await withServer(async (request) => {
    await setup(request, ['Awa', 'Bello', 'Chantal']);
    await validatedSale(request, 1, { B: 3 });
    await validatedSale(request, 2, { A: 1, B: 1 });
    await validatedSale(request, 3, { A: 2 });
    await validatedSale(request, 2, { A: 2, B: 1 });
    const expected = [item(2, 'Bello', 30.7), item(3, 'Chantal', 20.2), item(1, 'Awa', 0.6)];
    await assertRanking(request, expected);
    for (const { customerId, total } of expected) {
      const history = await request('GET', `/customers/${customerId}/sales`);
      assert.equal(history.body.validatedTotal, total);
    }
  });
});

test('R21: draft and cancelled sales are ignored, customers without validated sale are absent', async () => {
  await withServer(async (request) => {
    await setup(request, ['Awa', 'Bello', 'Chantal', 'Draft only', 'Cancelled only', 'No sale']);
    await validatedSale(request, 1, { A: 2 });
    await validatedSale(request, 2, { A: 1 });
    await draftSale(request, 2, { A: 50 });
    await post(request, `/sales/${await draftSale(request, 2, { A: 60 })}/cancel`, undefined, 200);
    await draftSale(request, 4, { A: 70 });
    await post(request, `/sales/${await draftSale(request, 5, { A: 80 })}/cancel`, undefined, 200);
    await assertRanking(request, [item(1, 'Awa', 20.2), item(2, 'Bello', 10.1)]);
  });
});

test('R21: a return changes neither the total nor the rank', async () => {
  await withServer(async (request) => {
    await setup(request, ['Awa', 'Bello']);
    const sale = await validatedSale(request, 1, { A: 3 });
    await validatedSale(request, 2, { A: 2 });
    await post(request, `/sales/${sale}/returns`, { partReference: 'A', quantity: 3, reason: 'defective' });
    await assertRanking(request, [item(1, 'Awa', 30.3), item(2, 'Bello', 20.2)]);
  });
});

test('R21: equal totals are ordered by name in French order, then by id', async () => {
  await withServer(async (request) => {
    const names = ['Zoé', 'Émile', 'Awa', 'Awa'];
    await setup(request, names);
    for (const id of [4, 1, 2, 3]) await validatedSale(request, id, { A: 1 });
    await assertRanking(request, [3, 4, 2, 1].map((id) => item(id, names[id - 1], 10.1)));
  });
});

test('R21: the total uses the price of the sale, not the current one', async () => {
  await withServer(async (request, dbPath) => {
    await setup(request, ['Awa']);
    await validatedSale(request, 1, { A: 1 });
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("UPDATE parts SET price_cents = 99900 WHERE reference = 'A'");
    } finally { db.close(); }
    await assertRanking(request, [item(1, 'Awa', 10.1)]);
  });
});

test('R21: no validated sale gives [], a query is accepted, another method answers 405', async () => {
  await withServer(async (request) => {
    await assertRanking(request, []);
    await assertRanking(request, [], '/best-customers?x=1');
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const res = await request(method, '/best-customers');
      assert.equal(res.status, 405, method);
      assert.equal(res.allow, 'GET');
    }
  });
});

test('R21: a failed read answers 500 and logs the cause', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  await withServer(async (request, dbPath) => {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('ALTER TABLE sale_lines RENAME COLUMN unit_price_cents TO gone');
    } finally { db.close(); }
    const res = await request('GET', '/best-customers');
    assert.equal(res.status, 500);
    assert.deepEqual(res.body, { error: 'could not read the best customers' });
    assert.match(log.mock.calls[0].arguments[0], /could not read the best customers, check.*unit_price_cents/);
  });
});
