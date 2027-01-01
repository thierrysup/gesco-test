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
      ['DELETE', '/vehicles', 'GET, POST'],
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

// A part of the catalogue, declared compatible with each [modelId, years] given.
async function addPart(request, reference, price, compatibilities) {
  const part = await request('POST', '/parts', { reference, designation: `Pièce ${reference}`, price });
  assert.equal(part.status, 201);
  for (const [modelId, years] of compatibilities) {
    const res = await request('POST', '/compatibilities', { partReference: reference, modelId, ...years });
    assert.equal(res.status, 201);
  }
}

// Puts quantity of a part in stock through a received purchase order.
async function receive(request, partReference, quantity) {
  const supplier = await request('POST', '/suppliers', {
    name: 'Shenzhen Moto Parts', country: 'CN', currency: 'CNY',
    contacts: [{ name: 'Li Wei' }], leadTimeDays: 30,
  });
  assert.equal(supplier.status, 201);
  const order = await request('POST', '/purchase-orders', {
    supplierId: supplier.body.id, lines: [{ partReference, quantity, price: 2.5 }],
  });
  assert.equal(order.status, 201);
  const url = `/purchase-orders/${order.body.id}`;
  assert.equal((await request('POST', `${url}/send`)).status, 200);
  const received = await request('POST', `${url}/receive`, {
    lines: [{ lineId: order.body.lines[0].id, quantity }],
  });
  assert.equal(received.status, 200);
}

test('R3: the parts of the vehicle model are listed once, with today\'s price and the stock', async () => {
  await withServer(tmpDb(), async (request) => {
    const vehicle = await seed(request);
    const other = (await request('POST', '/models', { ...MODEL, model: 'YBR' })).body.id;
    assert.equal((await request('POST', '/vehicles', vehicle)).status, 201);
    await addPart(request, 'Z-9', 3.25, [[vehicle.modelId, {}]]);
    await addPart(request, 'B-2', 7, [[other, {}]]);
    await addPart(request, 'A-1', 10, [
      [vehicle.modelId, { yearFrom: 1990, yearTo: 1995 }],
      [vehicle.modelId, { yearFrom: 2000, yearTo: 2005 }],
      [other, {}],
    ]);
    for (const [price, effectiveDate] of [[12.5, '2026-03-01'], [20, '2999-01-01']]) {
      const change = await request('POST', '/parts/A-1/prices', { price, effectiveDate, author: 'gérant' });
      assert.equal(change.status, 201);
    }
    await receive(request, 'A-1', 6);
    const res = await request('GET', '/vehicles/1/parts');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, [
      { reference: 'A-1', designation: 'Pièce A-1', price: 12.5, quantity: 6 },
      { reference: 'Z-9', designation: 'Pièce Z-9', price: 3.25, quantity: 0 },
    ]);
  });
});

test('R3: a vehicle whose model has no compatible part gets an empty list', async () => {
  await withServer(tmpDb(), async (request) => {
    const vehicle = await seed(request);
    const other = (await request('POST', '/models', { ...MODEL, model: 'YBR' })).body.id;
    await addPart(request, 'B-2', 7, [[other, {}]]);
    assert.equal((await request('POST', '/vehicles', vehicle)).status, 201);
    const res = await request('GET', '/vehicles/1/parts?x=1');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, []);
  });
});

test('R3: the parts of an unknown or malformed vehicle answer 404, another method 405', async () => {
  await withServer(tmpDb(), async (request) => {
    for (const seg of ['999', 'abc', '01']) {
      const res = await request('GET', `/vehicles/${seg}/parts`);
      assert.equal(res.status, 404, seg);
      assert.equal(res.body.error, `vehicle ${seg} not found`);
    }
    const post = await request('POST', '/vehicles/1/parts');
    assert.equal(post.status, 405);
    assert.equal(post.allow, 'GET');
  });
});

test('R3: a storage failure on the parts of a vehicle answers 500 and logs the cause', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    assert.equal((await request('POST', '/vehicles', await seed(request))).status, 201);
    withDb(dbPath, (db) => db.exec('DROP TABLE compatibilities'));
    const res = await request('GET', '/vehicles/1/parts');
    assert.equal(res.status, 500);
    assert.equal(res.body.error, 'could not list the parts of the vehicle');
    assert.match(log.mock.calls[0].arguments[0], /^could not list the parts of the vehicle, check .*no such table/);
  });
});

test('R2: the vehicles of a customer come back sorted by registration, only theirs', async () => {
  await withServer(tmpDb(), async (request) => {
    const vehicle = await seed(request);
    const other = await request('POST', '/customers', { ...AWA, phone: '699 00 00 00' });
    const created = {};
    for (const [customerId, registration] of [
      [vehicle.customerId, 'CD200'],
      [vehicle.customerId, 'AB 950'],
      [other.body.id, 'AB 100'],
      [vehicle.customerId, 'bb100'],
      [vehicle.customerId, 'AB-900'],
    ]) {
      const res = await request('POST', '/vehicles', { ...vehicle, customerId, registration });
      assert.equal(res.status, 201, registration);
      created[registration] = res.body;
    }
    const list = await request('GET', `/customers/${vehicle.customerId}/vehicles`);
    assert.equal(list.status, 200);
    assert.deepEqual(list.body, ['AB-900', 'AB 950', 'bb100', 'CD200'].map((r) => created[r]));
    const theirs = await request('GET', `/customers/${other.body.id}/vehicles?x=1`);
    assert.equal(theirs.status, 200);
    assert.deepEqual(theirs.body, [created['AB 100']]);
  });
});

test('R2: a customer without vehicle has an empty list', async () => {
  await withServer(tmpDb(), async (request) => {
    const { customerId } = await seed(request);
    const list = await request('GET', `/customers/${customerId}/vehicles`);
    assert.equal(list.status, 200);
    assert.deepEqual(list.body, []);
  });
});

test('R2: the vehicles of an unknown or malformed customer id answer 404', async () => {
  await withServer(tmpDb(), async (request) => {
    await seed(request);
    for (const seg of ['999', 'abc', '0', '01', '99999999999999999999']) {
      const res = await request('GET', `/customers/${seg}/vehicles`);
      assert.equal(res.status, 404, seg);
      assert.equal(res.body.error, `customer ${seg} not found`);
    }
  });
});

test('R2: a wrong method on the vehicles of a customer answers 405 with Allow', async () => {
  await withServer(tmpDb(), async (request) => {
    for (const method of ['POST', 'DELETE']) {
      const res = await request(method, '/customers/1/vehicles');
      assert.equal(res.status, 405, method);
      assert.equal(res.allow, 'GET', method);
    }
  });
});

test('R2: a storage failure on the vehicles of a customer answers 500 and logs the cause', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    const { customerId } = await seed(request);
    withDb(dbPath, (db) => db.exec('DROP TABLE vehicles'));
    const list = await request('GET', `/customers/${customerId}/vehicles`);
    assert.equal(list.status, 500);
    assert.equal(list.body.error, 'could not list the vehicles');
    assert.equal(log.mock.calls.length, 1);
    assert.match(log.mock.calls[0].arguments[0], /^could not list the vehicles, check .*no such table/);
  });
});

const search = (registration) => `/vehicles?registration=${encodeURIComponent(registration)}`;

// Records two vehicles, so that a route listing every vehicle cannot pass.
async function seedTwo(request) {
  const vehicle = await seed(request);
  const created = [];
  for (const registration of ['LT-123 Ab', 'CE 456 XY']) {
    const res = await request('POST', '/vehicles', { ...vehicle, registration });
    assert.equal(res.status, 201);
    created.push(res.body);
  }
  return created;
}

test('R3: an exact registration finds that vehicle only, as the single read returns it', async () => {
  await withServer(tmpDb(), async (request) => {
    const [first, second] = await seedTwo(request);
    for (const { id, registration } of [first, second]) {
      const read = await request('GET', `/vehicles/${id}`);
      const res = await request('GET', search(registration));
      assert.equal(res.status, 200, registration);
      assert.deepEqual(res.body, [read.body]);
    }
    const extra = await request('GET', `${search(first.registration)}&x=1`);
    assert.deepEqual(extra.body, [first]);
    const repeated = await request('GET', `${search(second.registration)}&registration=${
      encodeURIComponent(first.registration)}`);
    assert.deepEqual(repeated.body, [second]);
  });
});

test('R3: a registration written with other case, spaces or hyphens finds the vehicle', async () => {
  await withServer(tmpDb(), async (request) => {
    const [first] = await seedTwo(request);
    for (const registration of ['lt-123 ab', 'LT123AB', 'lt 123-aB', '  Lt - 1 2 3 - a b\t']) {
      const res = await request('GET', search(registration));
      assert.equal(res.status, 200, registration);
      assert.deepEqual(res.body, [first], registration);
    }
  });
});

test('R3: an unknown or partial registration gets an empty list', async () => {
  await withServer(tmpDb(), async (request) => {
    await seedTwo(request);
    for (const registration of ['ZZ 999', 'LT-123', '123', 'LT-123 ABC', '%']) {
      const res = await request('GET', search(registration));
      assert.equal(res.status, 200, registration);
      assert.deepEqual(res.body, [], registration);
    }
  });
});

test('R4: a missing or empty registration answers 400 with a message', async () => {
  await withServer(tmpDb(), async (request) => {
    await seedTwo(request);
    const urls = ['/vehicles', '/vehicles?', '/vehicles?x=1', '/vehicles?registration',
      ...['', '   ', '-', ' - - '].map(search)];
    for (const url of urls) {
      const res = await request('GET', url);
      assert.equal(res.status, 400, url);
      assert.match(res.body.error, /^registration /, url);
    }
  });
});

test('R3: a storage failure on the search answers 500 and logs the cause', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await seedTwo(request);
    withDb(dbPath, (db) => db.exec('DROP TABLE vehicles'));
    const res = await request('GET', search('LT-123 Ab'));
    assert.equal(res.status, 500);
    assert.equal(res.body.error, 'could not search the vehicles');
    assert.equal(log.mock.calls.length, 1);
    assert.match(log.mock.calls[0].arguments[0], /^could not search the vehicles, check .*no such table/);
  });
});

test('R7: another method on /vehicles answers 405 with Allow: GET, POST', async () => {
  await withServer(tmpDb(), async (request) => {
    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      for (const url of ['/vehicles', search('AB 123')]) {
        const res = await request(method, url);
        assert.equal(res.status, 405, `${method} ${url}`);
        assert.equal(res.allow, 'GET, POST', `${method} ${url}`);
      }
    }
  });
});
