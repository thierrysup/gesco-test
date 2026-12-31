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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'best-sellers-'));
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
// Customer 1 and the parts, created in the given order, with 100 in stock each.
async function setup(request, references = ['A', 'B']) {
  await post(request, '/customers', { name: 'Awa', phone: '699123456', city: 'Douala' });
  for (const reference of references) {
    await post(request, '/parts', { reference, designation: `Part ${reference}`, price: 5 });
    const adjustment = await post(request, `/parts/${reference}/stock/adjustments`,
      { quantity: 100, reason: 'AUTRE', comment: 'opening stock', author: 'Awa' });
    await post(request, `/stock-adjustments/${adjustment.id}/approve`, { author: 'Bello' }, 200);
  }
}
// quantities is {reference: quantity}, one line per part.
async function draftSale(request, quantities) {
  const lines = Object.entries(quantities).map(([partReference, quantity]) => ({ partReference, quantity }));
  return (await post(request, '/sales', { customerId: 1, lines })).id;
}
async function validatedSale(request, quantities) {
  const id = await draftSale(request, quantities);
  await post(request, `/sales/${id}/validate`, undefined, 200);
  return id;
}
const giveBack = (request, saleId, partReference, quantity) =>
  post(request, `/sales/${saleId}/returns`, { partReference, quantity, reason: 'defective' });
const item = (reference, quantity) => ({ reference, designation: `Part ${reference}`, quantity });

async function assertRanking(request, expected, url = '/best-selling-parts') {
  const res = await request('GET', url);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, expected);
}
// Written in the database, so the test does not depend on the cancel route.
function cancelInDatabase(dbPath, saleId) {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("UPDATE sales SET status = 'ANNULÉE' WHERE id = ?").run(saleId);
  } finally { db.close(); }
}

test('R19: nothing sold gives [], drafts and cancelled sales do not count', async () => {
  await withServer(async (request, dbPath) => {
    await assertRanking(request, []);
    await setup(request);
    await draftSale(request, { A: 3 });
    cancelInDatabase(dbPath, await draftSale(request, { B: 4 }));
    await assertRanking(request, []);
  });
});

test('R19: quantities add up over validated sales, ranked from the largest', async () => {
  await withServer(async (request, dbPath) => {
    await setup(request);
    await validatedSale(request, { A: 2, B: 4 });
    await validatedSale(request, { B: 3 });
    await validatedSale(request, { A: 1 });
    await draftSale(request, { A: 50 });
    cancelInDatabase(dbPath, await draftSale(request, { A: 60, B: 1 }));
    await assertRanking(request, [item('B', 7), item('A', 3)]);
  });
});

test('R19: a return reverses the ranking of two parts', async () => {
  await withServer(async (request) => {
    await setup(request);
    const sale = await validatedSale(request, { A: 5, B: 3 });
    await assertRanking(request, [item('A', 5), item('B', 3)]);
    await giveBack(request, sale, 'A', 4);
    await assertRanking(request, [item('B', 3), item('A', 1)]);
  });
});

test('R19: several returns on one line count the line once', async () => {
  await withServer(async (request) => {
    await setup(request);
    const sale = await validatedSale(request, { A: 10 });
    await giveBack(request, sale, 'A', 2);
    await giveBack(request, sale, 'A', 3);
    await assertRanking(request, [item('A', 5)]);
  });
});

test('R19: a return on one of two sales of a part is deducted from its total', async () => {
  await withServer(async (request) => {
    await setup(request);
    const first = await validatedSale(request, { A: 6 });
    await validatedSale(request, { A: 4 });
    await giveBack(request, first, 'A', 5);
    await assertRanking(request, [item('A', 5)]);
  });
});

test('R19: a part returned in full is absent', async () => {
  await withServer(async (request) => {
    await setup(request);
    const sale = await validatedSale(request, { A: 2 });
    await giveBack(request, sale, 'A', 2);
    await assertRanking(request, []);
    await validatedSale(request, { B: 1 });
    await assertRanking(request, [item('B', 1)]);
  });
});

test('R19: equal quantities are sorted by reference', async () => {
  await withServer(async (request) => {
    await setup(request, ['C', 'B', 'A']);
    for (const reference of ['C', 'B', 'A']) await validatedSale(request, { [reference]: 2 });
    await assertRanking(request, [item('A', 2), item('B', 2), item('C', 2)]);
  });
});

test('R19: a query is accepted, another method answers 405 with Allow', async () => {
  await withServer(async (request) => {
    await assertRanking(request, [], '/best-selling-parts?x=1');
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const res = await request(method, '/best-selling-parts');
      assert.equal(res.status, 405, method);
      assert.equal(res.allow, 'GET');
    }
  });
});

test('R19: a failed read answers 500 and logs the cause', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  await withServer(async (request, dbPath) => {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('ALTER TABLE sale_returns RENAME COLUMN quantity TO gone');
    } finally { db.close(); }
    const res = await request('GET', '/best-selling-parts');
    assert.equal(res.status, 500);
    assert.deepEqual(res.body, { error: 'could not read the best-selling parts' });
    assert.match(log.mock.calls[0].arguments[0], /could not read the best-selling parts, check.*quantity/);
  });
});
