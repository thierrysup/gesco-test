'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createServer } = require('../src/server.js');

const AWA = { name: 'Awa Ndiaye', phone: '699 12 34 56', city: 'Douala' };
const MODEL = { brand: 'Yamaha', model: 'Crux', displacement: 110, type: 'moto', sold: false };

function tmpDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vehicles-')), 'v.db');
}
function withDb(dbPath, fn) {
  const db = new DatabaseSync(dbPath);
  try { return fn(db); } finally { db.close(); }
}
const count = (dbPath) =>
  withDb(dbPath, (db) => Number(db.prepare('SELECT COUNT(*) AS n FROM vehicles').get().n));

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

// Creates one customer and one model, and returns a valid vehicle body for them.
async function seed(request) {
  const customer = await request('POST', '/customers', AWA);
  assert.equal(customer.status, 201);
  const model = await request('POST', '/models', MODEL);
  assert.equal(model.status, 201);
  return { customerId: customer.body.id, registration: 'AB 123', modelId: model.body.id };
}

test('R1: a vehicle is recorded trimmed and read back, also after a restart', async () => {
  const dbPath = tmpDb();
  let expected;
  await withServer(dbPath, async (request) => {
    const vehicle = await seed(request);
    expected = { id: 1, ...vehicle, registration: 'lt-123 Ab' };
    const created = await request('POST', '/vehicles', { ...vehicle, registration: '  lt-123 Ab\t' });
    assert.equal(created.status, 201);
    assert.deepEqual(created.body, expected);
    const read = await request('GET', '/vehicles/1');
    assert.equal(read.status, 200);
    assert.deepEqual(read.body, expected);
  });
  await withServer(dbPath, async (request) => {
    const read = await request('GET', '/vehicles/1');
    assert.equal(read.status, 200);
    assert.deepEqual(read.body, expected);
  });
});

test('R1: an unknown customer or model answers 404 naming it and stores nothing', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    const vehicle = await seed(request);
    const noCustomer = await request('POST', '/vehicles', { ...vehicle, customerId: 999 });
    assert.equal(noCustomer.status, 404);
    assert.equal(noCustomer.body.error, 'customer 999 not found');
    const noModel = await request('POST', '/vehicles', { ...vehicle, modelId: 998 });
    assert.equal(noModel.status, 404);
    assert.equal(noModel.body.error, 'model 998 not found');
  });
  assert.equal(count(dbPath), 0);
});

test('R1: a registration already used, however it is written, answers 409 and stores nothing', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    const vehicle = await seed(request);
    assert.equal((await request('POST', '/vehicles', vehicle)).status, 201);
    const other = await request('POST', '/customers', { ...AWA, phone: '699 00 00 00' });
    const otherModel = await request('POST', '/models', { ...MODEL, model: 'YBR' });
    for (const registration of ['AB 123', 'ab-123', 'ab123', ' Ab - 1 2 3 ']) {
      for (const body of [
        { ...vehicle, registration },
        { customerId: other.body.id, registration, modelId: otherModel.body.id },
      ]) {
        const res = await request('POST', '/vehicles', body);
        assert.equal(res.status, 409, registration);
        assert.equal(res.body.error, `registration ${registration.trim()} already used`);
      }
    }
    assert.equal(count(dbPath), 1);
    assert.equal((await request('POST', '/vehicles', { ...vehicle, registration: 'AB 124' })).status, 201);
  });
});

test('R1: an invalid vehicle body answers 400 naming the field and stores nothing', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    const vehicle = await seed(request);
    const refused = async (body, error) => {
      const res = await request('POST', '/vehicles', body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.match(res.body.error, error, JSON.stringify(body));
    };
    for (const field of ['customerId', 'modelId']) {
      for (const value of [undefined, null, '1', 0, -1, 1.5, 2 ** 53]) {
        await refused({ ...vehicle, [field]: value }, new RegExp(`^${field} `));
      }
    }
    for (const registration of [undefined, null, 12, '', '   ', '-', ' - - ']) {
      await refused({ ...vehicle, registration }, /^registration /);
    }
    await refused('{', /not valid JSON/);
    for (const body of ['null', '[]', '"AB"']) {
      await refused(body, /JSON object with customerId, registration, modelId/);
    }
  });
  assert.equal(count(dbPath), 0);
});

test('R1: an unknown or malformed vehicle id answers 404', async () => {
  await withServer(tmpDb(), async (request) => {
    for (const seg of ['999', 'abc', '0', '01', '99999999999999999999']) {
      const res = await request('GET', `/vehicles/${seg}`);
      assert.equal(res.status, 404, seg);
      assert.equal(res.body.error, `vehicle ${seg} not found`);
    }
  });
});

test('R1: a wrong method on a vehicle route answers 405 with Allow', async () => {
  await withServer(tmpDb(), async (request) => {
    for (const [method, url, allow] of [
      ['GET', '/vehicles', 'POST'], ['DELETE', '/vehicles', 'POST'],
      ['POST', '/vehicles/1', 'GET'], ['DELETE', '/vehicles/1', 'GET'],
    ]) {
      const res = await request(method, url);
      assert.equal(res.status, 405, `${method} ${url}`);
      assert.equal(res.allow, allow, `${method} ${url}`);
    }
    const deeper = await request('GET', '/vehicles/1/other');
    assert.equal(deeper.status, 404);
    assert.equal(deeper.body.error, 'not found');
  });
});

test('R1: a storage failure on a vehicle answers 500 and logs the cause', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    const vehicle = await seed(request);
    withDb(dbPath, (db) => db.exec('DROP TABLE vehicles'));
    const created = await request('POST', '/vehicles', vehicle);
    assert.equal(created.status, 500);
    assert.equal(created.body.error, 'could not store the vehicle');
    const read = await request('GET', '/vehicles/1');
    assert.equal(read.status, 500);
    assert.equal(read.body.error, 'could not read the vehicle');
    const lines = log.mock.calls.map((c) => c.arguments[0]);
    assert.equal(lines.length, 2);
    assert.match(lines[0], /^could not store the vehicle, check .*no such table/);
    assert.match(lines[1], /^could not read the vehicle, check .*no such table/);
  });
});
