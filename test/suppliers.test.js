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

test('R3: DELETE /suppliers returns 405 with Allow: GET, POST', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    const res = await fetch(url, { method: 'DELETE' });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'GET, POST');
    assert.deepEqual(await res.json(), { error: 'method not allowed, use GET or POST' });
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

// ---- US-06 S3 (R4, I4): usual purchase price of a part at a supplier ----

const put = (url, body, raw) =>
  fetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: raw ? body : JSON.stringify(body) });
function priceRows(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    return db.prepare('SELECT supplier_id, part_id, price_cents FROM supplier_part_prices ORDER BY part_id').all()
      .map((r) => ({ supplierId: Number(r.supplier_id), partId: Number(r.part_id), cents: Number(r.price_cents) }));
  } finally { db.close(); }
}
async function addPart(base, reference, price = 10) {
  const r = await post(`${base}/parts`, { reference, designation: `Pièce ${reference}`, price });
  assert.equal(r.status, 201);
  return (await r.json()).id;
}
async function addSupplier(url, body) {
  const r = await post(url, body);
  assert.equal(r.status, 201);
  return (await r.json()).id;
}

test('R4: first PUT /suppliers/:id/parts/:reference returns 201 and stores one row in cents', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    const partId = await addPart(base, 'P-1');
    const id = await addSupplier(url, foreign);
    const res = await put(`${url}/${id}/parts/P-1`, { price: 12.5 });
    assert.equal(res.status, 201);
    assert.deepEqual(await res.json(), { supplierId: id, reference: 'P-1', price: 12.5, currency: 'CNY' });
    assert.deepEqual(priceRows(dbPath), [{ supplierId: id, partId, cents: 1250 }]);
  } finally { await stop(); }
});

// R4 falsifier: an insert that duplicates instead of replacing.
test('R4: second PUT replaces the price, returns 200 and keeps one row', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    const partId = await addPart(base, 'P-1');
    const id = await addSupplier(url, foreign);
    assert.equal((await put(`${url}/${id}/parts/P-1`, { price: 12.5 })).status, 201);
    const res = await put(`${url}/${id}/parts/P-1`, { price: 9.99 });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { supplierId: id, reference: 'P-1', price: 9.99, currency: 'CNY' });
    assert.deepEqual(priceRows(dbPath), [{ supplierId: id, partId, cents: 999 }]);
  } finally { await stop(); }
});

// Advisor trap: the currency is the supplier's (D4), never the body's.
test('R4: GET /suppliers/:id/parts lists prices by reference in the supplier currency', async () => {
  const { base, url, stop } = await start(tmpDb());
  try {
    await addPart(base, 'P-2');
    await addPart(base, 'P-1');
    const id = await addSupplier(url, local);
    const other = await addSupplier(url, foreign);
    assert.equal((await put(`${url}/${id}/parts/P-2`, { price: 1500 })).status, 201);
    const withUsd = await put(`${url}/${id}/parts/P-1`, { price: 2000, currency: 'USD' });
    assert.equal(withUsd.status, 201);
    assert.equal((await withUsd.json()).currency, 'XAF');
    assert.equal((await put(`${url}/${other}/parts/P-1`, { price: 3 })).status, 201);
    const res = await fetch(`${url}/${id}/parts`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), [
      { reference: 'P-1', designation: 'Pièce P-1', price: 2000, currency: 'XAF' },
      { reference: 'P-2', designation: 'Pièce P-2', price: 1500, currency: 'XAF' },
    ]);
    const res2 = await fetch(`${url}/${other}/parts`);
    assert.deepEqual(await res2.json(), [
      { reference: 'P-1', designation: 'Pièce P-1', price: 3, currency: 'CNY' },
    ]);
  } finally { await stop(); }
});

test('R4: GET /suppliers/:id/parts for a supplier without prices returns 200 []', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    const id = await addSupplier(url, foreign);
    const res = await fetch(`${url}/${id}/parts`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), []);
  } finally { await stop(); }
});

// R4 falsifier: a store with no existence check (K4).
test('R4: unknown supplier or part returns 404 and stores nothing', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    await addPart(base, 'P-1');
    const id = await addSupplier(url, foreign);
    assert.equal((await put(`${url}/${id}/parts/P-1`, { price: 1 })).status, 201);
    const before = priceRows(dbPath);
    const s = await put(`${url}/999/parts/P-1`, { price: 2 });
    assert.equal(s.status, 404);
    assert.deepEqual(await s.json(), { error: 'supplier 999 not found' });
    const p = await put(`${url}/${id}/parts/NOPE`, { price: 2 });
    assert.equal(p.status, 404);
    assert.deepEqual(await p.json(), { error: 'part NOPE not found' });
    const g = await fetch(`${url}/999/parts`);
    assert.equal(g.status, 404);
    assert.deepEqual(await g.json(), { error: 'supplier 999 not found' });
    assert.deepEqual(priceRows(dbPath), before);
  } finally { await stop(); }
});

test('R4: invalid price returns 400 and stores nothing', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    await addPart(base, 'P-1');
    const id = await addSupplier(url, foreign);
    const target = `${url}/${id}/parts/P-1`;
    for (const body of [{ price: -1 }, { price: 1.234 }, { price: '12' }, {}, [12]]) {
      const res = await put(target, body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(typeof (await res.json()).error, 'string');
    }
    const bad = await put(target, '{"price":', true);
    assert.equal(bad.status, 400);
    assert.deepEqual(await bad.json(), { error: 'body is not valid JSON' });
    assert.deepEqual(priceRows(dbPath), []);
    assert.equal((await put(target, { price: 0 })).status, 201);
  } finally { await stop(); }
});

test('R4: wrong methods on the price routes return 405 with Allow', async () => {
  const { base, url, stop } = await start(tmpDb());
  try {
    await addPart(base, 'P-1');
    const id = await addSupplier(url, foreign);
    const d = await fetch(`${url}/${id}/parts/P-1`, { method: 'DELETE' });
    assert.equal(d.status, 405);
    assert.equal(d.headers.get('allow'), 'PUT');
    const p = await post(`${url}/${id}/parts`, {});
    assert.equal(p.status, 405);
    assert.equal(p.headers.get('allow'), 'GET');
  } finally { await stop(); }
});

// R8: the parts route answers as before once prices are recorded.
test('R8: GET /parts/:reference unchanged after a purchase price is recorded', async () => {
  const { base, url, stop } = await start(tmpDb());
  try {
    await addPart(base, 'P-1', 12.5);
    const id = await addSupplier(url, foreign);
    assert.equal((await put(`${url}/${id}/parts/P-1`, { price: 3 })).status, 201);
    const g = await fetch(`${base}/parts/P-1`);
    assert.equal(g.status, 200);
    assert.deepEqual(await g.json(), { id: 1, reference: 'P-1', designation: 'Pièce P-1', price: 12.5 });
  } finally { await stop(); }
});

test('R4: a reference that is not valid URL encoding returns 400 and stores nothing', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    await addPart(base, 'P-1');
    const id = await addSupplier(url, foreign);
    assert.equal((await put(`${url}/${id}/parts/P-1`, { price: 1 })).status, 201);
    const before = priceRows(dbPath);
    const res = await put(`${url}/${id}/parts/%E0%A4%A`, { price: 2 });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: 'reference is not valid URL encoding' });
    assert.deepEqual(priceRows(dbPath), before);
  } finally { await stop(); }
});

// PRIX-MAX-2: a price whose cents are not a safe integer is refused on write.
// 90071992547409.92 is the smallest unsafe price (2^53 cents), 90071992547409.91 the
// largest safe one (Number.MAX_SAFE_INTEGER cents). Keep them literal.
const TOO_LARGE = [1000000000000000, 90071992547409.92];
const TOO_LARGE_ERROR = 'price is too large: its value in cents must be a safe integer';

test('PRIX-MAX-2 R2: PUT /suppliers/:id/parts/:reference refuses a too-large price and keeps the stored one', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    const partId = await addPart(base, 'P-1');
    const id = await addSupplier(url, foreign);
    const target = `${url}/${id}/parts/P-1`;
    const refuseAll = async (expectedRows) => {
      for (const price of TOO_LARGE) {
        const res = await put(target, { price });
        assert.equal(res.status, 400, `price ${price}`);
        assert.deepEqual(await res.json(), { error: TOO_LARGE_ERROR });
        assert.deepEqual(priceRows(dbPath), expectedRows);
      }
    };
    await refuseAll([]);
    assert.equal((await put(target, { price: 12.5 })).status, 201);
    await refuseAll([{ supplierId: id, partId, cents: 1250 }]);
  } finally { await stop(); }
});

test('PRIX-MAX-2 R4: PUT /suppliers/:id/parts/:reference accepts the largest safe price and GET returns it', async () => {
  const { base, url, stop } = await start(tmpDb());
  try {
    await addPart(base, 'P-1');
    const id = await addSupplier(url, foreign);
    assert.equal((await put(`${url}/${id}/parts/P-1`, { price: 90071992547409.91 })).status, 201);
    const res = await fetch(`${url}/${id}/parts`);
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).map((p) => p.price), [90071992547409.91]);
  } finally { await stop(); }
});

// ENTIERS-MAX: an integer above Number.MAX_SAFE_INTEGER is refused on write, because
// node:sqlite throws when it reads one back. 9007199254740992 is the smallest refused
// value, 9007199254740991 the largest accepted one. Keep them literal.
const TOO_LARGE_INTEGERS = [9007199254740992, 100000000000000000];
// A stored too-large value stops the server on the next read: the timeouts make the
// test fail instead of hanging.
const postInTime = (url, body) =>
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(2000),
  });
const getInTime = (url) => fetch(url, { signal: AbortSignal.timeout(2000) });

test('ENTIERS-MAX R2: POST /suppliers refuses a too-large leadTimeDays, stores nothing and still answers', async () => {
  const dbPath = tmpDb();
  const { url, stop } = await start(dbPath);
  try {
    for (const leadTimeDays of TOO_LARGE_INTEGERS) {
      const res = await postInTime(url, { ...foreign, leadTimeDays });
      assert.equal(res.status, 400, `leadTimeDays ${leadTimeDays}`);
      assert.deepEqual(await res.json(), {
        error: 'leadTimeDays is too large: it must be at most 9007199254740991',
      });
      assert.equal(count(dbPath), 0);
    }
    const next = await postInTime(url, foreign);
    assert.equal(next.status, 201);
    assert.equal((await getInTime(`${url}/${(await next.json()).id}`)).status, 200);
  } finally { await stop(); }
});

test('ENTIERS-MAX R5: POST /suppliers accepts leadTimeDays 9007199254740991 and GET returns it', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    const res = await postInTime(url, { ...foreign, leadTimeDays: 9007199254740991 });
    assert.equal(res.status, 201);
    const got = await getInTime(`${url}/${(await res.json()).id}`);
    assert.equal(got.status, 200);
    assert.equal((await got.json()).leadTimeDays, 9007199254740991);
  } finally { await stop(); }
});

test('ENTIERS-MAX R7: other invalid leadTimeDays keep their message', async () => {
  const dbPath = tmpDb();
  const { url, stop } = await start(dbPath);
  try {
    for (const leadTimeDays of [-1, 1.5, 'abc', -100000000000000000]) {
      const res = await postInTime(url, { ...foreign, leadTimeDays });
      assert.equal(res.status, 400, `leadTimeDays ${leadTimeDays}`);
      assert.deepEqual(await res.json(), { error: 'leadTimeDays must be an integer >= 0' });
    }
    assert.equal(count(dbPath), 0);
  } finally { await stop(); }
});

// ---- LISTE-FOURNISSEURS S1: list suppliers, optional country filter ----

const COUNTRY_ERROR = 'country must be an ISO 3166-1 alpha-2 code such as CM';

test('LISTE-FOURNISSEURS R1: GET /suppliers lists every supplier by number, as GET /suppliers/:id', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    const ids = [];
    // Names in reverse order of the numbers, countries mixed.
    for (const body of [{ ...foreign, name: 'Zed' }, { ...local, name: 'Mid' }, { ...foreign, name: 'Abc' }]) {
      ids.push(await addSupplier(url, body));
    }
    const res = await fetch(url);
    assert.equal(res.status, 200);
    const all = await res.json();
    assert.deepEqual(all.map((s) => s.id), ids);
    for (const s of all) assert.deepEqual(s, await (await fetch(`${url}/${s.id}`)).json());
  } finally { await stop(); }
});

test('LISTE-FOURNISSEURS R2: GET /suppliers with no supplier returns 200 []', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    const res = await fetch(url);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), []);
  } finally { await stop(); }
});

test('LISTE-FOURNISSEURS R3: ?country= keeps only that country, by number; no match returns []', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    const first = await addSupplier(url, { ...local, name: 'Zed' });
    await addSupplier(url, foreign);
    const second = await addSupplier(url, { ...local, name: 'Abc' });
    await addSupplier(url, { ...foreign, country: 'NG' });
    const res = await fetch(`${url}?country=CM`);
    assert.equal(res.status, 200);
    const cm = await res.json();
    assert.deepEqual(cm.map((s) => s.id), [first, second]);
    for (const s of cm) assert.deepEqual(s, await (await fetch(`${url}/${s.id}`)).json());
    const none = await fetch(`${url}?country=FR`);
    assert.equal(none.status, 200);
    assert.deepEqual(await none.json(), []);
  } finally { await stop(); }
});

test('LISTE-FOURNISSEURS R4: a badly written or empty country returns 400 naming country', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    await addSupplier(url, local);
    for (const code of ['cm', 'Cameroun', 'C', 'CMR', 'C1', '%20CM', '']) {
      const res = await fetch(`${url}?country=${code}`);
      assert.equal(res.status, 400, `country '${code}'`);
      assert.deepEqual(await res.json(), { error: COUNTRY_ERROR });
    }
    // Other query strings and methods stay unclaimed.
    assert.equal((await fetch(`${url}?pays=CM`)).status, 404);
    assert.equal((await fetch(`${url}?`)).status, 404);
    assert.equal((await post(`${url}?country=CM`, local)).status, 404);
  } finally { await stop(); }
});

test('LISTE-FOURNISSEURS: an unreadable stored row makes the list answer 500 and the server keeps answering', async (t) => {
  const dbPath = tmpDb();
  const { url, stop } = await start(dbPath);
  try {
    const id = await addSupplier(url, local);
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare('UPDATE suppliers SET contacts_json = ? WHERE id = ?').run('not json', id);
    } finally { db.close(); }
    const log = t.mock.method(console, 'error', () => {});
    for (const target of [url, `${url}?country=CM`]) {
      const res = await getInTime(target);
      assert.equal(res.status, 500, target);
      assert.deepEqual(await res.json(), { error: 'could not read the suppliers' });
    }
    assert.equal(log.mock.callCount(), 2);
    assert.equal((await postInTime(url, foreign)).status, 201);
  } finally { await stop(); }
});
