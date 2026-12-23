'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createServer } = require('../src/server.js');

function tmpDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'suppliers-')), 's.db');
}
async function start(dbPath) {
  const server = createServer({ dbPath });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const stop = () => new Promise((r) => server.close(r));
  return { base, url: `${base}/suppliers`, stop };
}
const post = (url, body, raw) =>
  fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw ? body : JSON.stringify(body) });
function count(dbPath) {
  const db = new DatabaseSync(dbPath);
  try { return Number(db.prepare('SELECT COUNT(*) AS n FROM suppliers').get().n); } finally { db.close(); }
}

const foreign = {
  name: 'Shenzhen Moto Parts', country: 'CN', currency: 'CNY',
  contacts: [{ name: 'Li Wei', phone: '+86 755 1234 5678', email: 'li@example.com' }],
  leadTimeDays: 30,
};
const local = {
  name: 'Douala Pièces', country: 'CM', currency: 'XAF', niu: 'M012345678901A',
  contacts: [{ name: 'Awa' }], leadTimeDays: 3,
};

// R3 (I3): a supplier with every field is stored and returned (niu null when absent).
test('R3: POST /suppliers with all fields returns 201 and stores one row', async () => {
  const dbPath = tmpDb();
  const { url, stop } = await start(dbPath);
  try {
    const res = await post(url, foreign);
    assert.equal(res.status, 201);
    const b = await res.json();
    assert.equal(typeof b.id, 'number');
    assert.deepEqual(b, { id: b.id, ...foreign, niu: null });
    assert.equal(count(dbPath), 1);
  } finally { await stop(); }
});

// R3: GET /suppliers/:id reads back exactly the fields of the 201.
test('R3: local supplier with NIU is created, GET /suppliers/:id returns the same fields', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    const res = await post(url, local);
    assert.equal(res.status, 201);
    const created = await res.json();
    assert.deepEqual(created, { id: created.id, ...local });
    const got = await fetch(`${url}/${created.id}`);
    assert.equal(got.status, 200);
    assert.deepEqual(await got.json(), created);
  } finally { await stop(); }
});

// R3 falsifier: a validator without the CM rule would accept these.
test('R3: CM supplier without NIU (absent or blank) returns 400 and stores nothing', async () => {
  const dbPath = tmpDb();
  const { url, stop } = await start(dbPath);
  try {
    const noNiu = { ...local };
    delete noNiu.niu;
    for (const body of [noNiu, { ...local, niu: '  ' }, { ...local, niu: null }]) {
      const res = await post(url, body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.match((await res.json()).error, /niu/);
    }
    assert.equal(count(dbPath), 0);
  } finally { await stop(); }
});

// R3 falsifier: a validator that requires the NIU for everyone would refuse this.
test('R3: foreign supplier without NIU returns 201', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    const res = await post(url, { ...foreign, country: 'NG', currency: 'NGN' });
    assert.equal(res.status, 201);
    assert.equal((await res.json()).niu, null);
  } finally { await stop(); }
});

// R3: currency is one of the five listed; anything else is 400.
test('R3: unknown currency returns 400; each of the five currencies is accepted', async () => {
  const dbPath = tmpDb();
  const { url, stop } = await start(dbPath);
  try {
    const res = await post(url, { ...foreign, currency: 'GBP' });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /currency/);
    assert.equal(count(dbPath), 0);
    for (const currency of ['XAF', 'USD', 'CNY', 'EUR', 'NGN']) {
      const r = await post(url, { ...foreign, currency });
      assert.equal(r.status, 201, currency);
      assert.equal((await r.json()).currency, currency);
    }
    assert.equal(count(dbPath), 5);
  } finally { await stop(); }
});

// R3: other invalid input gives 400 and stores nothing.
test('R3: invalid fields return 400 and store nothing', async () => {
  const dbPath = tmpDb();
  const { url, stop } = await start(dbPath);
  try {
    const noName = { ...foreign };
    delete noName.name;
    const cases = [
      { ...foreign, country: 'cm' },
      { ...foreign, country: 'Cameroun' },
      { ...foreign, leadTimeDays: -1 },
      { ...foreign, leadTimeDays: 2.5 },
      { ...foreign, contacts: 'Li Wei' },
      { ...foreign, contacts: [{ phone: '123' }] },
      noName,
      [foreign],
    ];
    for (const body of cases) {
      const res = await post(url, body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(typeof (await res.json()).error, 'string');
    }
    const bad = await post(url, '{"name":', true);
    assert.equal(bad.status, 400);
    assert.deepEqual(await bad.json(), { error: 'body is not valid JSON' });
    assert.equal(count(dbPath), 0);
  } finally { await stop(); }
});

// R3: unknown or non-numeric id is 404 with the module's message.
test('R3: GET /suppliers/:id for an unknown id returns 404', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    const res = await fetch(`${url}/999`);
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'supplier 999 not found' });
    const abc = await fetch(`${url}/abc`);
    assert.equal(abc.status, 404);
    assert.deepEqual(await abc.json(), { error: 'supplier abc not found' });
  } finally { await stop(); }
});

test('R3: GET /suppliers returns 405 with Allow: POST', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    const res = await fetch(url);
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'POST');
  } finally { await stop(); }
});

// R8: the existing routes still answer on the same server.
test('R8: POST /parts and GET /parts/:reference still answer next to suppliers', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    assert.equal((await post(url, foreign)).status, 201);
    const p = await post(`${base}/parts`, { reference: 'FLT-01', designation: 'Filtre', price: 12.5 });
    assert.equal(p.status, 201);
    const g = await fetch(`${base}/parts/FLT-01`);
    assert.equal(g.status, 200);
    assert.deepEqual(await g.json(), { id: 1, reference: 'FLT-01', designation: 'Filtre', price: 12.5 });
    assert.equal(count(dbPath), 1);
  } finally { await stop(); }
});
