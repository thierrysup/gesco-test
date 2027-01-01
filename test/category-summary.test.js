'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createServer } = require('../src/server.js');

function tmpDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'category-summary-')), 'c.db');
}

// Runs fn on a server over dbPath. The timeout makes an unanswered request fail.
async function withServer(dbPath, fn) {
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
    await fn(request);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

async function addCategory(request, name) {
  const res = await request('POST', '/categories', { name });
  assert.equal(res.status, 201, `${name}: ${JSON.stringify(res.body)}`);
  return res.body;
}

async function addPart(request, reference) {
  const res = await request('POST', '/parts', { reference, designation: 'Ampoule', price: 4.5 });
  assert.equal(res.status, 201, `${reference}: ${JSON.stringify(res.body)}`);
}

async function assign(request, reference, category) {
  const res = await request('PUT', `/parts/${reference}/category`, { categoryId: category.id });
  assert.equal(res.status, 200, JSON.stringify(res.body));
}

async function assertSummary(request, expected) {
  const res = await request('GET', '/categories/summary');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body, expected);
}

test('GET /categories/summary counts the parts of each category, by name in French order', async () => {
  await withServer(tmpDb(), async (request) => {
    const zinc = await addCategory(request, 'zinc');
    const freins = await addCategory(request, 'Freins');
    const eclairage = await addCategory(request, 'Éclairage');
    const batterie = await addCategory(request, 'batterie');
    for (const reference of ['A1', 'B2', 'C3', 'D4', 'E5']) await addPart(request, reference);
    await assign(request, 'A1', freins);
    await assign(request, 'B2', freins);
    await assign(request, 'C3', zinc);
    await assign(request, 'D4', eclairage);
    // E5 has no category: it is counted nowhere.
    await assertSummary(request, [
      { ...batterie, parts: 0 },
      { ...eclairage, parts: 1 },
      { ...freins, parts: 2 },
      { ...zinc, parts: 1 },
    ]);
  });
});

test('GET /categories/summary answers an empty list with no category', async () => {
  await withServer(tmpDb(), async (request) => {
    await assertSummary(request, []);
  });
});

test('a part moved to another category is counted only there', async () => {
  await withServer(tmpDb(), async (request) => {
    const eclairage = await addCategory(request, 'Éclairage');
    const freins = await addCategory(request, 'Freins');
    await addPart(request, 'A1');
    await assign(request, 'A1', eclairage);
    await assertSummary(request, [{ ...eclairage, parts: 1 }, { ...freins, parts: 0 }]);
    await assign(request, 'A1', freins);
    await assertSummary(request, [{ ...eclairage, parts: 0 }, { ...freins, parts: 1 }]);
  });
});

test('another method on /categories/summary answers 405 with the allowed one', async () => {
  await withServer(tmpDb(), async (request) => {
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const res = await request(method, '/categories/summary');
      assert.equal(res.status, 405, method);
      assert.equal(res.allow, 'GET', method);
    }
  });
});

test('a failed read of the summary answers 500 and logs the cause', async (t) => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await addCategory(request, 'Freins');
    const logged = t.mock.method(console, 'error', () => {});
    const other = new DatabaseSync(dbPath);
    other.exec('DROP TABLE part_categories');
    other.close();
    const res = await request('GET', '/categories/summary');
    assert.equal(res.status, 500, JSON.stringify(res.body));
    assert.deepEqual(res.body, { error: 'could not read the category summary' });
    assert.equal(logged.mock.callCount(), 1);
    // SQLite's own words: the fixed text of the log also names the table.
    assert.match(logged.mock.calls[0].arguments[0], /no such table: part_categories/);
  });
});

test('the other /categories addresses keep their answers', async () => {
  await withServer(tmpDb(), async (request) => {
    const freins = await addCategory(request, 'Freins');
    await addPart(request, 'A1');
    await assign(request, 'A1', freins);

    assert.equal((await request('GET', '/categories/summary?x=1')).status, 404);

    const listed = await request('GET', '/categories');
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body, [freins]);
    const put = await request('PUT', '/categories');
    assert.equal(put.status, 405);
    assert.equal(put.allow, 'GET, POST');

    const parts = await request('GET', `/categories/${freins.id}/parts`);
    assert.equal(parts.status, 200);
    assert.deepEqual(parts.body, [{ reference: 'A1', designation: 'Ampoule' }]);

    const named = await request('GET', '/categories/summary/parts');
    assert.equal(named.status, 404);
    assert.equal(named.body.error, 'category summary not found');
  });
});
