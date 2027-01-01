'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createServer } = require('../src/server.js');

function tmpDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'customer-summary-')), 'c.db');
}
function withDb(dbPath, fn) {
  const db = new DatabaseSync(dbPath);
  try { return fn(db); } finally { db.close(); }
}

// Runs fn on a server over dbPath.
async function withServer(dbPath, fn) {
  const server = createServer({ dbPath });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = async (method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    return { status: res.status, body: await res.json(), allow: res.headers.get('allow') };
  };
  try {
    return await fn(request);
  } finally { await new Promise((r) => server.close(r)); }
}

// Creates one customer per city, each with its own name and phone, and returns them as answered.
async function createIn(request, cities) {
  const created = [];
  for (const [i, city] of cities.entries()) {
    const res = await request('POST', '/customers', { name: `Customer ${i}`, phone: `69900000${i}`, city });
    assert.equal(res.status, 201, city);
    created.push(res.body);
  }
  return created;
}

// Composed on purpose: decomposed, it would sort before Yaoundé even in binary order.
const EDEA = 'Édéa'.normalize('NFC');

test('R3: the summary of an empty database is empty', async () => {
  await withServer(tmpDb(), async (request) => {
    const res = await request('GET', '/customers/summary');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, []);
  });
});

test('R3: customers are counted per recorded city, in French order, Douala and douala apart', async () => {
  await withServer(tmpDb(), async (request) => {
    await createIn(request,
      ['Yaoundé', 'Douala', EDEA, 'douala', 'Yaoundé', 'Douala', 'Bafoussam', 'Douala', EDEA]);
    const res = await request('GET', '/customers/summary');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, [
      { city: 'Bafoussam', customers: 1 },
      { city: 'douala', customers: 1 },
      { city: 'Douala', customers: 3 },
      { city: EDEA, customers: 2 },
      { city: 'Yaoundé', customers: 2 },
    ]);
  });
});

test('R3: a composed and a decomposed city stay two rows, each as recorded', async () => {
  const decomposed = EDEA.normalize('NFD');
  await withServer(tmpDb(), async (request) => {
    await createIn(request, [EDEA, decomposed]);
    const res = await request('GET', '/customers/summary');
    assert.equal(res.status, 200);
    // Equal in French order: the SQL order decides.
    assert.deepEqual(res.body, [{ city: decomposed, customers: 1 }, { city: EDEA, customers: 1 }]);
  });
});

test('R3: a storage failure on the summary answers 500 and logs the cause', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    withDb(dbPath, (db) => db.exec('DROP TABLE customers'));
    const res = await request('GET', '/customers/summary');
    assert.equal(res.status, 500);
    assert.deepEqual(res.body, { error: 'could not read the customer summary' });
    assert.equal(log.mock.calls.length, 1);
    assert.match(log.mock.calls[0].arguments[0],
      /^could not read the customer summary, check .*no such table/);
  });
});

test('R4 guard: another method on the summary answers 405 with Allow: GET', async () => {
  await withServer(tmpDb(), async (request) => {
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const res = await request(method, '/customers/summary');
      assert.equal(res.status, 405, method);
      assert.equal(res.allow, 'GET', method);
    }
  });
});

test('R4 guard: the other customer addresses keep their answers', async () => {
  await withServer(tmpDb(), async (request) => {
    const [first, second, third] = await createIn(request, ['Douala', 'douala', 'Yaoundé']);
    for (const method of ['GET', 'POST']) {
      const res = await request(method, '/customers/summary?x=1');
      assert.equal(res.status, 404, method);
      assert.equal(res.body.error, 'not found', method);
    }
    for (const [url, expected] of [
      ['/customers', [first, second, third]],
      ['/customers?city=douala', [first, second]],
      ['/customers/1', first],
    ]) {
      const res = await request('GET', url);
      assert.equal(res.status, 200, url);
      assert.deepEqual(res.body, expected, url);
    }
    const unknown = await request('GET', '/customers/abc');
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.error, 'customer abc not found');
  });
});
