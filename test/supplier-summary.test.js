'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createServer } = require('../src/server.js');

function tmpDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'supplier-summary-')), 's.db');
}
async function start(dbPath) {
  const server = createServer({ dbPath });
  await new Promise((r) => server.listen(0, r));
  const url = `http://127.0.0.1:${server.address().port}/suppliers`;
  const stop = () => new Promise((r) => server.close(r));
  return { url, stop };
}
// The timeout turns a request the server never answers into a failure, not a hang.
const request = (url, options) => fetch(url, { signal: AbortSignal.timeout(2000), ...options });
async function addSupplier(url, body) {
  const res = await request(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal(res.status, 201);
  return (await res.json()).id;
}
function exec(dbPath, sql) {
  const db = new DatabaseSync(dbPath);
  try { db.exec(sql); } finally { db.close(); }
}

const foreign = {
  name: 'Shenzhen Moto Parts', country: 'CN', currency: 'CNY',
  contacts: [{ name: 'Li Wei', phone: '+86 755 1234 5678' }], leadTimeDays: 30,
};
const local = {
  name: 'Douala Pièces', country: 'CM', currency: 'XAF', niu: 'M012345678901A',
  contacts: [{ name: 'Awa' }], leadTimeDays: 3,
};

test('R4: GET /suppliers/summary counts the suppliers per country, sorted by country', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    for (const country of ['NG', 'CM', 'CN', 'CM', 'CN', 'CM']) {
      await addSupplier(url, { ...(country === 'CM' ? local : foreign), country });
    }
    const res = await request(`${url}/summary`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), [
      { country: 'CM', suppliers: 3 },
      { country: 'CN', suppliers: 2 },
      { country: 'NG', suppliers: 1 },
    ]);
  } finally { await stop(); }
});

test('R4: GET /suppliers/summary with no supplier returns 200 []', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    const res = await request(`${url}/summary`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), []);
  } finally { await stop(); }
});

test('D7: a failed read answers 500 and the server keeps answering', async (t) => {
  const dbPath = tmpDb();
  const { url, stop } = await start(dbPath);
  try {
    await addSupplier(url, local);
    const log = t.mock.method(console, 'error', () => {});
    exec(dbPath, 'ALTER TABLE suppliers RENAME TO suppliers_away');
    const failed = await request(`${url}/summary`);
    assert.equal(failed.status, 500);
    assert.deepEqual(await failed.json(), { error: 'could not read the suppliers' });
    assert.equal(log.mock.callCount(), 1);
    assert.match(log.mock.calls[0].arguments[0], /no such table/);

    exec(dbPath, 'ALTER TABLE suppliers_away RENAME TO suppliers');
    const next = await request(`${url}/summary`);
    assert.equal(next.status, 200);
    assert.deepEqual(await next.json(), [{ country: 'CM', suppliers: 1 }]);
  } finally { await stop(); }
});

// ---- Guards: already true before the summary route, must stay true (K2) ----

test('guard R5: POST, PUT and DELETE /suppliers/summary return 405 with Allow: GET', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const res = await request(`${url}/summary`, { method });
      assert.equal(res.status, 405, method);
      assert.equal(res.headers.get('allow'), 'GET', method);
      assert.deepEqual(await res.json(), { error: 'method not allowed, use GET' });
    }
  } finally { await stop(); }
});

test('guard R5: GET /suppliers and GET /suppliers/:id keep their bodies', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    const first = { id: await addSupplier(url, foreign), ...foreign, niu: null };
    const second = { id: await addSupplier(url, local), ...local };
    const all = await request(url);
    assert.equal(all.status, 200);
    assert.deepEqual(await all.json(), [first, second]);
    for (const supplier of [first, second]) {
      const one = await request(`${url}/${supplier.id}`);
      assert.equal(one.status, 200);
      assert.deepEqual(await one.json(), supplier);
    }
  } finally { await stop(); }
});

test('guard D5: only the exact URL is the summary, a query or a trailing slash stays 404', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    for (const target of [`${url}/summary?x=1`, `${url}/summary/`]) {
      assert.equal((await request(target)).status, 404, target);
    }
  } finally { await stop(); }
});
