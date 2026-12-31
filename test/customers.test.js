'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createServer } = require('../src/server.js');

const AWA = { name: 'Awa Ndiaye', phone: '699 12 34 56', city: 'Douala' };

function tmpDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'customers-')), 'c.db');
}
function withDb(dbPath, fn) {
  const db = new DatabaseSync(dbPath);
  try { return fn(db); } finally { db.close(); }
}
const count = (dbPath) =>
  withDb(dbPath, (db) => Number(db.prepare('SELECT COUNT(*) AS n FROM customers').get().n));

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

test('R1: a customer is recorded trimmed and read back, also after a restart', async () => {
  const dbPath = tmpDb();
  const expected = { id: 1, ...AWA };
  await withServer(dbPath, async (request) => {
    const created = await request('POST', '/customers',
      { name: `  ${AWA.name} `, phone: ` ${AWA.phone}\t`, city: `\n${AWA.city}  ` });
    assert.equal(created.status, 201);
    assert.deepEqual(created.body, expected);
    const read = await request('GET', '/customers/1');
    assert.equal(read.status, 200);
    assert.deepEqual(read.body, expected);
  });
  await withServer(dbPath, async (request) => {
    const read = await request('GET', '/customers/1');
    assert.equal(read.status, 200);
    assert.deepEqual(read.body, expected);
  });
});

test('R1: a missing, empty or non-text field and an unreadable body answer 400 and store nothing', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    const refused = async (body, error) => {
      const res = await request('POST', '/customers', body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.match(res.body.error, error, JSON.stringify(body));
    };
    for (const field of ['name', 'phone', 'city']) {
      for (const value of [undefined, '', '   ', 12, null]) {
        await refused({ ...AWA, [field]: value }, new RegExp(`^${field} `));
      }
    }
    for (const phone of ['--', ' (.) [] ']) await refused({ ...AWA, phone }, /^phone /);
    await refused('{', /not valid JSON/);
    for (const body of ['null', '[]', '"Awa"']) await refused(body, /JSON object with name, phone, city/);
  });
  assert.equal(count(dbPath), 0);
});

test('R1: a phone already used, however it is written, answers 409 and stores nothing', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    assert.equal((await request('POST', '/customers', AWA)).status, 201);
    for (const phone of ['699123456', '699.12.34.56', '699-12-34-56', '(699) 123456', '[699]123456']) {
      const res = await request('POST', '/customers', { name: 'Paul', phone, city: 'Yaoundé' });
      assert.equal(res.status, 409, phone);
      assert.equal(res.body.error, `phone ${phone} already used`);
    }
    assert.equal(count(dbPath), 1);
    assert.equal((await request('POST', '/customers', { ...AWA, phone: '699 12 34 57' })).status, 201);
  });
});

test('R1: an unknown customer id answers 404', async () => {
  await withServer(tmpDb(), async (request) => {
    for (const seg of ['999', 'abc', '0']) {
      const res = await request('GET', `/customers/${seg}`);
      assert.equal(res.status, 404, seg);
      assert.equal(res.body.error, `customer ${seg} not found`);
    }
  });
});

test('R1: a wrong method on a customer route answers 405 with Allow', async () => {
  await withServer(tmpDb(), async (request) => {
    for (const [method, url, allow] of [
      ['GET', '/customers', 'POST'], ['PUT', '/customers', 'POST'], ['DELETE', '/customers', 'POST'],
      ['POST', '/customers/1', 'GET'], ['DELETE', '/customers/1', 'GET'],
    ]) {
      const res = await request(method, url);
      assert.equal(res.status, 405, `${method} ${url}`);
      assert.equal(res.allow, allow, `${method} ${url}`);
    }
  });
});

test('R1: a deeper customer path is not claimed by the customer routes', async () => {
  await withServer(tmpDb(), async (request) => {
    assert.equal((await request('POST', '/customers', AWA)).status, 201);
    const res = await request('GET', '/customers/1/other');
    assert.equal(res.status, 404);
    assert.equal(res.body.error, 'not found');
  });
});

test('R1: a storage failure answers 500 and logs the cause', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    withDb(dbPath, (db) => db.exec('DROP TABLE customers'));
    const created = await request('POST', '/customers', AWA);
    assert.equal(created.status, 500);
    assert.equal(created.body.error, 'could not store the customer');
    const read = await request('GET', '/customers/1');
    assert.equal(read.status, 500);
    assert.equal(read.body.error, 'could not read the customer');
    const lines = log.mock.calls.map((c) => c.arguments[0]);
    assert.equal(lines.length, 2);
    assert.match(lines[0], /^could not store the customer, check .*no such table/);
    assert.match(lines[1], /^could not read the customer, check .*no such table/);
  });
});
