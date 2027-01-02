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
      ['PUT', '/customers', 'GET, POST'], ['DELETE', '/customers', 'GET, POST'],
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

// Creates one customer per [name, city], each with its own phone, and returns them as answered.
async function createAll(request, entries) {
  const created = [];
  for (const [i, [name, city]] of entries.entries()) {
    const res = await request('POST', '/customers', { name, phone: `69900000${i}`, city });
    assert.equal(res.status, 201, name);
    created.push(res.body);
  }
  return created;
}

test('R2: the list of an empty database is empty', async () => {
  await withServer(tmpDb(), async (request) => {
    const res = await request('GET', '/customers');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, []);
  });
});

test('R2: customers are listed by name in French order', async () => {
  await withServer(tmpDb(), async (request) => {
    const [zoe, alice, emile, bruno] = await createAll(request,
      [['Zoé', 'Douala'], ['alice', 'Yaoundé'], ['Émile', 'Douala'], ['Bruno', 'Bafoussam']]);
    const res = await request('GET', '/customers');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, [alice, bruno, emile, zoe]);
  });
});

test('R2: customers of the same name are listed by ascending id', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await createAll(request, [['Paul', 'Douala'], ['Paul', 'Douala'], ['Paul', 'Douala']]);
    // Rows are read in id order by default: make the store return them backwards.
    withDb(dbPath, (db) => db.exec('CREATE INDEX customers_back ON customers(id DESC, name, phone, city)'));
    const res = await request('GET', '/customers');
    assert.deepEqual(res.body.map((c) => c.id), [1, 2, 3]);
  });
});

test('R2: the city filter ignores case, accent composition and surrounding spaces', async () => {
  await withServer(tmpDb(), async (request) => {
    const [zoe, alice] = await createAll(request, [
      ['Zoé', 'Édéa'], ['alice', 'Édéa'.normalize('NFD')], ['Bruno', 'Edea'], ['Chantal', 'Édéa Nord'],
    ]);
    for (const city of ['Édéa', 'édéa', 'ÉDÉA', 'édéa'.normalize('NFD'), '  Édéa ']) {
      const res = await request('GET', `/customers?city=${encodeURIComponent(city)}`);
      assert.equal(res.status, 200, city);
      assert.deepEqual(res.body, [alice, zoe], city);
    }
    for (const city of ['Kribi', 'Éd']) {
      const res = await request('GET', `/customers?city=${encodeURIComponent(city)}`);
      assert.equal(res.status, 200, city);
      assert.deepEqual(res.body, [], city);
    }
  });
});

test('R2: an empty city answers 400, a query without city is not claimed', async () => {
  await withServer(tmpDb(), async (request) => {
    for (const url of ['/customers?city=', '/customers?city=%20%20']) {
      const res = await request('GET', url);
      assert.equal(res.status, 400, url);
      assert.match(res.body.error, /^city /, url);
    }
    const res = await request('GET', '/customers?town=Douala');
    assert.equal(res.status, 404);
    assert.equal(res.body.error, 'not found');
  });
});

test('R2: a storage failure on the list answers 500 and logs the cause', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    withDb(dbPath, (db) => db.exec('DROP TABLE customers'));
    const res = await request('GET', '/customers');
    assert.equal(res.status, 500);
    assert.equal(res.body.error, 'could not list the customers');
    assert.match(log.mock.calls[0].arguments[0], /^could not list the customers, check .*no such table/);
  });
});

const byPhone = (phone) => `/customers?phone=${encodeURIComponent(phone)}`;

test('phone search: the customer is found however either side is written, as GET /customers/:id returns it', async () => {
  await withServer(tmpDb(), async (request) => {
    // [recorded, searched]: always written differently.
    const cases = [
      ['699 12 34 56', '699123456'],
      ['677001122', ' 677.00-11 (22) '],
      ['(655) 44.33-22', '655443322'],
      ['[691]000111', '691 000 111'],
      ['690222333', '[690] 222.333'],
      ['+237 6 99 88 77 66', '+237699887766'],
    ];
    const ids = [];
    for (const [phone] of cases) {
      const res = await request('POST', '/customers', { ...AWA, phone });
      assert.equal(res.status, 201, phone);
      ids.push(res.body.id);
    }
    for (const [i, [, searched]] of cases.entries()) {
      const read = await request('GET', `/customers/${ids[i]}`);
      const res = await request('GET', byPhone(searched));
      assert.equal(res.status, 200, searched);
      assert.deepEqual(res.body, [read.body], searched);
    }
  });
});

test('phone search: no customer of that whole number answers an empty list', async () => {
  await withServer(tmpDb(), async (request) => {
    assert.equal((await request('POST', '/customers', AWA)).status, 201);
    for (const phone of ['600000000', '699 12', '699 12 34 567', '+699123456']) {
      const res = await request('GET', byPhone(phone));
      assert.equal(res.status, 200, phone);
      assert.deepEqual(res.body, [], phone);
    }
  });
});

test('phone search: an empty phone or only separators answers 400', async () => {
  await withServer(tmpDb(), async (request) => {
    for (const phone of ['', '   ', '--', ' (.) [] ']) {
      const res = await request('GET', byPhone(phone));
      assert.equal(res.status, 400, phone);
      assert.equal(res.body.error, 'phone must contain more than separators', phone);
    }
  });
});

test('phone search: city and phone together answer 400, even empty', async () => {
  await withServer(tmpDb(), async (request) => {
    assert.equal((await request('POST', '/customers', AWA)).status, 201);
    for (const query of ['city=Douala&phone=699123456', 'phone=699123456&city=Douala',
      'city=&phone=699123456', 'city=Douala&phone=', 'phone=&city=']) {
      const res = await request('GET', `/customers?${query}`);
      assert.equal(res.status, 400, query);
      assert.equal(res.body.error, 'give city or phone, not both', query);
    }
  });
});

test('phone search: a storage failure answers 500 and logs the cause', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    withDb(dbPath, (db) => db.exec('DROP TABLE customers'));
    const res = await request('GET', byPhone('699123456'));
    assert.equal(res.status, 500);
    assert.equal(res.body.error, 'could not find the customer');
    assert.match(log.mock.calls[0].arguments[0], /^could not find the customer, check .*no such table/);
  });
});
