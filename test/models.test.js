'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createServer } = require('../src/server.js');

function tmpDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'models-')), 'm.db');
}
async function start(dbPath) {
  const server = createServer({ dbPath });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const stop = () => new Promise((r) => server.close(r));
  return { base, url: `${base}/models`, stop };
}
const post = (url, body, raw) =>
  fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw ? body : JSON.stringify(body) });
function rows(dbPath, sql = 'SELECT * FROM models') {
  const db = new DatabaseSync(dbPath);
  try { return db.prepare(sql).all(); } finally { db.close(); }
}

const soldModel = {
  brand: 'Yamaha', model: 'MT-07', displacement: 689, type: 'roadster',
  sold: true, colors: ['rouge', 'noir'], price: 8999.99, warrantyMonths: 24,
};
const refModel = { brand: 'Honda', model: 'CB500F', displacement: 471, type: 'roadster', sold: false };

// R1 (US-04 I1): a sold model is stored with every field and serial_required=1.
test('R1: sold model with all fields returns 201 and is stored with serial_required=1', async () => {
  const dbPath = tmpDb();
  const { url, stop } = await start(dbPath);
  try {
    const res = await post(url, soldModel);
    assert.equal(res.status, 201);
    const b = await res.json();
    assert.equal(typeof b.id, 'number');
    assert.deepEqual(b, { id: b.id, ...soldModel, serialNumberRequired: true });
    const r = rows(dbPath);
    assert.equal(r.length, 1);
    assert.equal(r[0].id, b.id);
    assert.equal(r[0].brand, 'Yamaha');
    assert.equal(r[0].model, 'MT-07');
    assert.equal(r[0].displacement, 689);
    assert.equal(r[0].type, 'roadster');
    assert.equal(r[0].sold, 1);
    assert.equal(r[0].serial_required, 1);
    assert.deepEqual(JSON.parse(r[0].colors_json), ['rouge', 'noir']);
    assert.equal(r[0].price_cents, 899999);
    assert.equal(r[0].warranty_months, 24);
  } finally { await stop(); }
});

// R1: a missing or invalid field gives 400 and stores nothing.
test('R1: missing or invalid fields return 400 and store nothing', async () => {
  const dbPath = tmpDb();
  const { url, stop } = await start(dbPath);
  try {
    assert.equal((await post(url, soldModel)).status, 201);
    const without = (k) => { const o = { ...soldModel }; delete o[k]; return o; };
    const cases = [
      without('colors'), without('price'), without('warrantyMonths'),
      without('brand'), without('model'), without('displacement'), without('type'), without('sold'),
      { ...soldModel, displacement: 0 },
      { ...soldModel, displacement: 'abc' },
      { ...soldModel, displacement: 1.5 },
      { ...soldModel, price: -1 },
      { ...soldModel, price: 1.234 },
      { ...soldModel, colors: [] },
      { ...soldModel, warrantyMonths: 0 },
      { ...soldModel, brand: '  ' },
    ];
    for (const body of cases) {
      const res = await post(url, body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(typeof (await res.json()).error, 'string');
    }
    const bad = await post(url, '{not json', true);
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error, 'body is not valid JSON');
    assert.equal(rows(dbPath).length, 1);
  } finally { await stop(); }
});

// R1: /models accepts only POST.
test('R1: GET and PUT /models return 405 with Allow: POST', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    for (const method of ['GET', 'PUT']) {
      const res = await fetch(url, { method });
      assert.equal(res.status, 405, method);
      assert.equal(res.headers.get('allow'), 'POST');
      assert.equal((await res.json()).error, 'method not allowed, use POST');
    }
  } finally { await stop(); }
});

// R2 (US-04 I2): a compatibility-only model needs only the base fields.
test('R2: sold=false with base fields only returns 201 and nulls', async () => {
  const dbPath = tmpDb();
  const { url, stop } = await start(dbPath);
  try {
    const res = await post(url, refModel);
    assert.equal(res.status, 201);
    const b = await res.json();
    assert.deepEqual(b, {
      id: b.id, ...refModel, serialNumberRequired: false, colors: null, price: null, warrantyMonths: null,
    });
    const r = rows(dbPath);
    assert.equal(r.length, 1);
    assert.equal(r[0].sold, 0);
    assert.equal(r[0].serial_required, 0);
    assert.equal(r[0].colors_json, null);
    assert.equal(r[0].price_cents, null);
    assert.equal(r[0].warranty_months, null);
  } finally { await stop(); }
});

// R3 (US-04 I3): a stored model can be read back by id.
test('R3: GET /models/:id returns the stored model as the 201 did', async () => {
  const { base, url, stop } = await start(tmpDb());
  try {
    const first = await (await post(url, soldModel)).json();
    const second = await (await post(url, refModel)).json();
    assert.notEqual(first.id, second.id);
    let res = await fetch(`${base}/models/${second.id}`);
    assert.equal(res.status, 200);
    const got = await res.json();
    assert.deepEqual(got, second);
    assert.notDeepEqual(got, first);
    res = await fetch(`${base}/models/${first.id}`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), first);
  } finally { await stop(); }
});

// R3: unknown or non-integer ids give 404; only GET is allowed.
test('R3: unknown id gives 404 and DELETE gives 405 with Allow: GET', async () => {
  const { base, url, stop } = await start(tmpDb());
  try {
    const m = await (await post(url, soldModel)).json();
    const unknown = await fetch(`${base}/models/9999`);
    assert.equal(unknown.status, 404);
    assert.equal((await unknown.json()).error, 'model 9999 not found');
    for (const seg of ['abc', '0', '1.5', '-1']) {
      const res = await fetch(`${base}/models/${seg}`);
      assert.equal(res.status, 404, seg);
      assert.equal((await res.json()).error, 'not found');
    }
    const del = await fetch(`${base}/models/${m.id}`, { method: 'DELETE' });
    assert.equal(del.status, 405);
    assert.equal(del.headers.get('allow'), 'GET');
    assert.equal((await del.json()).error, 'method not allowed, use GET');
    // The DELETE removed nothing.
    assert.equal((await fetch(`${base}/models/${m.id}`)).status, 200);
  } finally { await stop(); }
});

// PRIX-MAX-2: a price whose cents are not a safe integer is refused on write.
// 90071992547409.92 is the smallest unsafe price (2^53 cents), 90071992547409.91 the
// largest safe one (Number.MAX_SAFE_INTEGER cents). Keep them literal.
const TOO_LARGE = [1000000000000000, 90071992547409.92];
const TOO_LARGE_ERROR = 'price is too large: its value in cents must be a safe integer';

test('PRIX-MAX-2 R1: POST /models refuses a too-large price with 400 and stores nothing', async () => {
  const dbPath = tmpDb();
  const { url, stop } = await start(dbPath);
  try {
    for (const model of [soldModel, refModel]) {
      for (const price of TOO_LARGE) {
        const res = await post(url, { ...model, price });
        assert.equal(res.status, 400, `sold ${model.sold}, price ${price}`);
        assert.deepEqual(await res.json(), { error: TOO_LARGE_ERROR });
        assert.deepEqual(rows(dbPath, 'SELECT id FROM models'), []);
      }
    }
  } finally { await stop(); }
});

test('PRIX-MAX-2 R4: POST /models accepts the largest safe price and GET returns it', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    const res = await post(url, { ...soldModel, price: 90071992547409.91 });
    assert.equal(res.status, 201);
    const { id } = await res.json();
    assert.equal(rows(dbPath)[0].price_cents, Number.MAX_SAFE_INTEGER);
    const got = await fetch(`${base}/models/${id}`);
    assert.equal(got.status, 200);
    assert.equal((await got.json()).price, 90071992547409.91);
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

for (const field of ['displacement', 'warrantyMonths']) {
  test(`ENTIERS-MAX R3: POST /models refuses a too-large ${field}, sold or not, stores nothing and still answers`, async () => {
    const dbPath = tmpDb();
    const { url, stop } = await start(dbPath);
    try {
      for (const model of [soldModel, refModel]) {
        for (const value of TOO_LARGE_INTEGERS) {
          const res = await postInTime(url, { ...model, [field]: value });
          assert.equal(res.status, 400, `sold ${model.sold}, ${field} ${value}`);
          assert.deepEqual(await res.json(), {
            error: `${field} is too large: it must be at most 9007199254740991`,
          });
          // Not SELECT *: it would throw on a stored too-large value.
          assert.deepEqual(rows(dbPath, 'SELECT id FROM models'), []);
        }
      }
      const next = await postInTime(url, soldModel);
      assert.equal(next.status, 201);
      assert.equal((await getInTime(`${url}/${(await next.json()).id}`)).status, 200);
    } finally { await stop(); }
  });

  test(`ENTIERS-MAX R5: POST /models accepts ${field} 9007199254740991, sold or not, and GET returns it`, async () => {
    const { url, stop } = await start(tmpDb());
    try {
      for (const model of [soldModel, refModel]) {
        const res = await postInTime(url, { ...model, [field]: 9007199254740991 });
        assert.equal(res.status, 201, `sold ${model.sold}`);
        const got = await getInTime(`${url}/${(await res.json()).id}`);
        assert.equal(got.status, 200);
        assert.equal((await got.json())[field], 9007199254740991);
      }
    } finally { await stop(); }
  });

  test(`ENTIERS-MAX R7: other invalid ${field} values keep their message`, async () => {
    const dbPath = tmpDb();
    const { url, stop } = await start(dbPath);
    try {
      for (const value of [0, -1, 1.5, 'abc', -100000000000000000]) {
        const res = await postInTime(url, { ...soldModel, [field]: value });
        assert.equal(res.status, 400, `${field} ${value}`);
        assert.deepEqual(await res.json(), { error: `${field} must be an integer > 0` });
      }
      assert.deepEqual(rows(dbPath, 'SELECT id FROM models'), []);
    } finally { await stop(); }
  });
}
