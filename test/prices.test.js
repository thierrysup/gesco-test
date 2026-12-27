'use strict';
const { test, mock, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createServer } = require('../src/server.js');

function tmpDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'prices-')), 'p.db');
}
async function start(dbPath) {
  const server = createServer({ dbPath });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const stop = () => new Promise((r) => server.close(r));
  return { base, stop };
}
const post = (url, body, raw) =>
  fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw ? body : JSON.stringify(body) });
function rows(dbPath, sql) {
  const db = new DatabaseSync(dbPath);
  try { return db.prepare(sql).all(); } finally { db.close(); }
}
async function withPart(fn) {
  const dbPath = tmpDb();
  const { base, stop } = await start(dbPath);
  try {
    const res = await post(`${base}/parts`, { reference: 'A-1', designation: 'Filtre à huile', price: 10 });
    assert.equal(res.status, 201);
    const part = await res.json();
    await fn({ base, dbPath, part, url: `${base}/parts/A-1/prices` });
  } finally { await stop(); }
}

afterEach(() => mock.timers.reset());

// R1 (US-05 I1): a change stores one history row; parts.price_cents is untouched.
test('R1: POST /parts/:reference/prices returns 201 and stores one history row', async () => {
  await withPart(async ({ dbPath, part, url }) => {
    const res = await post(url, { price: 12.5, effectiveDate: '2026-03-01', author: 'gérant' });
    assert.equal(res.status, 201);
    const b = await res.json();
    assert.equal(typeof b.id, 'number');
    assert.deepEqual(b, {
      id: b.id, reference: 'A-1', oldPrice: 10, newPrice: 12.5, effectiveDate: '2026-03-01', author: 'gérant',
    });
    const r = rows(dbPath, 'SELECT * FROM part_price_changes');
    assert.equal(r.length, 1);
    assert.equal(r[0].id, b.id);
    assert.equal(r[0].part_id, part.id);
    assert.equal(r[0].old_price_cents, 1000);
    assert.equal(r[0].new_price_cents, 1250);
    assert.equal(r[0].effective_date, '2026-03-01');
    assert.equal(r[0].author, 'gérant');
    assert.equal(rows(dbPath, 'SELECT price_cents FROM parts')[0].price_cents, 1000);
  });
});

test('R1: the old price of a later change is the price in force before it', async () => {
  await withPart(async ({ url }) => {
    assert.equal((await post(url, { price: 12.5, effectiveDate: '2026-03-01', author: 'gérant' })).status, 201);
    const res = await post(url, { price: 15, effectiveDate: '2026-05-01', author: 'gérant' });
    assert.equal(res.status, 201);
    const b = await res.json();
    assert.equal(b.oldPrice, 12.5);
    assert.equal(b.newPrice, 15);
  });
});

test('R1: invalid body 400, unknown part 404, same date 409, other method 405', async () => {
  await withPart(async ({ base, dbPath, url }) => {
    const ok = { price: 12.5, effectiveDate: '2026-03-01', author: 'gérant' };
    const unknown = await post(`${base}/parts/NOPE/prices`, ok);
    assert.equal(unknown.status, 404);
    assert.equal((await unknown.json()).error, 'reference NOPE not found');
    const cases = [
      { effectiveDate: '2026-03-01', author: 'x' },
      { ...ok, price: -1 },
      { ...ok, price: 1.234 },
      { ...ok, price: '12' },
      { ...ok, effectiveDate: '2026-02-30' },
      { ...ok, effectiveDate: '01/03/2026' },
      { ...ok, effectiveDate: undefined },
      { ...ok, author: '  ' },
      { price: 12.5, effectiveDate: '2026-03-01' },
      [ok],
      null,
    ];
    for (const body of cases) {
      const res = await post(url, body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(typeof (await res.json()).error, 'string');
    }
    const bad = await post(url, '{nope', true);
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error, 'body is not valid JSON');
    assert.equal(rows(dbPath, 'SELECT * FROM part_price_changes').length, 0);

    assert.equal((await post(url, ok)).status, 201);
    const dup = await post(url, { ...ok, price: 13 });
    assert.equal(dup.status, 409);
    assert.equal(typeof (await dup.json()).error, 'string');
    assert.equal(rows(dbPath, 'SELECT * FROM part_price_changes').length, 1);

    const put = await fetch(url, { method: 'PUT' });
    assert.equal(put.status, 405);
    assert.equal(put.headers.get('allow'), 'GET, POST');
  });
});

// R2 (US-05 I2): history ordered by effective date.
test('R2: GET /parts/:reference/prices lists the history ordered by effective date', async () => {
  await withPart(async ({ base, url }) => {
    const empty = await fetch(url);
    assert.equal(empty.status, 200);
    assert.deepEqual(await empty.json(), []);
    assert.equal((await post(url, { price: 15, effectiveDate: '2026-05-01', author: 'bob' })).status, 201);
    assert.equal((await post(url, { price: 12.5, effectiveDate: '2026-03-01', author: 'alice' })).status, 201);
    const res = await fetch(url);
    assert.equal(res.status, 200);
    const list = await res.json();
    assert.equal(list.length, 2);
    for (const r of list) assert.equal(typeof r.id, 'number');
    assert.deepEqual(list.map(({ id, ...r }) => r), [
      { oldPrice: 10, newPrice: 12.5, effectiveDate: '2026-03-01', author: 'alice' },
      // The new price of the previous change by effective date, even entered later.
      { oldPrice: 12.5, newPrice: 15, effectiveDate: '2026-05-01', author: 'bob' },
    ]);
    assert.equal((await fetch(`${base}/parts/NOPE/prices`)).status, 404);
  });
});

test('R2: ?at= returns the price in force at that date', async () => {
  await withPart(async ({ base, url }) => {
    assert.equal((await post(url, { price: 12.5, effectiveDate: '2026-03-01', author: 'a' })).status, 201);
    assert.equal((await post(url, { price: 15, effectiveDate: '2026-05-01', author: 'a' })).status, 201);
    const expect = { '2026-02-01': 10, '2026-03-01': 12.5, '2026-04-15': 12.5, '2026-05-01': 15, '2027-01-01': 15 };
    for (const [at, price] of Object.entries(expect)) {
      const res = await fetch(`${url}?at=${at}`);
      assert.equal(res.status, 200, at);
      assert.deepEqual(await res.json(), { reference: 'A-1', at, price }, at);
    }
    for (const at of ['2026-02-30', 'tomorrow', '']) {
      assert.equal((await fetch(`${url}?at=${at}`)).status, 400, at);
    }
    assert.equal((await fetch(`${base}/parts/NOPE/prices?at=2026-03-01`)).status, 404);
  });
});

// R2 / O1 = B: GET /parts/:reference shows the price in force today. "Today" is
// fixed at 2026-06-15 (UTC) with mock timers, so the test does not use the clock.
test('R2: GET /parts/:reference returns the price in force today, not a future one', async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-06-15T12:00:00Z') });
  await withPart(async ({ base, part, url }) => {
    const other = await post(`${base}/parts`, { reference: 'B-2', designation: 'Bougie', price: 4.2 });
    assert.equal(other.status, 201);
    assert.equal((await post(url, { price: 20, effectiveDate: '2026-06-15', author: 'a' })).status, 201);
    assert.equal((await post(url, { price: 25, effectiveDate: '2026-06-16', author: 'a' })).status, 201);
    const res = await fetch(`${base}/parts/A-1`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { id: part.id, reference: 'A-1', designation: 'Filtre à huile', price: 20 });
    const b = await fetch(`${base}/parts/B-2`);
    assert.equal(b.status, 200);
    assert.equal((await b.json()).price, 4.2);
  });
});

// R8: the lookup's other answers are unchanged; a non-prices sub-path stays 404.
test('R8: GET /parts/:reference error answers are unchanged', async () => {
  await withPart(async ({ base }) => {
    const nope = await fetch(`${base}/parts/NOPE`);
    assert.equal(nope.status, 404);
    assert.deepEqual(await nope.json(), { error: 'reference NOPE not found' });
    const p = await post(`${base}/parts/A-1`, {});
    assert.equal(p.status, 405);
    assert.equal(p.headers.get('allow'), 'GET');
    assert.deepEqual(await p.json(), { error: 'method not allowed, use GET' });
    const enc = await fetch(`${base}/parts/%E0`);
    assert.equal(enc.status, 400);
    assert.deepEqual(await enc.json(), { error: 'reference is not valid URL encoding' });
    const sub = await fetch(`${base}/parts/A-1/other`);
    assert.equal(sub.status, 404);
    assert.deepEqual(await sub.json(), { error: 'not found' });
  });
});

// PRIX-MAX-2: a price whose cents are not a safe integer is refused on write.
// 90071992547409.92 is the smallest unsafe price (2^53 cents), 90071992547409.91 the
// largest safe one (Number.MAX_SAFE_INTEGER cents). Keep them literal.
const TOO_LARGE = [1000000000000000, 90071992547409.92];
const TOO_LARGE_ERROR = 'price is too large: its value in cents must be a safe integer';

test('PRIX-MAX-2 R2: POST /parts/:reference/prices refuses a too-large price with 400 and stores nothing', async () => {
  await withPart(async ({ dbPath, url }) => {
    for (const price of TOO_LARGE) {
      const res = await post(url, { price, effectiveDate: '2026-03-01', author: 'gérant' });
      assert.equal(res.status, 400, `price ${price}`);
      assert.deepEqual(await res.json(), { error: TOO_LARGE_ERROR });
      assert.deepEqual(rows(dbPath, 'SELECT id FROM part_price_changes'), []);
    }
  });
});

test('PRIX-MAX-2 R4: POST /parts/:reference/prices accepts the largest safe price and GET returns it', async () => {
  await withPart(async ({ url }) => {
    const res = await post(url, { price: 90071992547409.91, effectiveDate: '2026-03-01', author: 'gérant' });
    assert.equal(res.status, 201);
    const history = await fetch(url);
    assert.equal(history.status, 200);
    assert.deepEqual((await history.json()).map((r) => r.newPrice), [90071992547409.91]);
    const at = await fetch(`${url}?at=2026-03-01`);
    assert.equal(at.status, 200);
    assert.equal((await at.json()).price, 90071992547409.91);
  });
});

// HISTORIQUE-PRIX: in the history, each old price is the new price of the previous
// change by effective date, whatever the order of entry; the first is the creation price.
async function change(url, price, effectiveDate) {
  const res = await post(url, { price, effectiveDate, author: 'gérant' });
  assert.equal(res.status, 201);
  return res.json();
}
async function history(url) {
  const res = await fetch(url);
  assert.equal(res.status, 200);
  return res.json();
}

test('HISTORIQUE-PRIX R1, R6: after a late change the history gives 10 then 11, and ?at= agrees', async () => {
  await withPart(async ({ url }) => {
    await change(url, 12, '2026-03-01');
    await change(url, 11, '2026-02-01');
    const list = await history(url);
    assert.deepEqual(list.map((r) => r.oldPrice), [10, 11]);
    assert.deepEqual(list.map((r) => r.newPrice), [11, 12]);
    const at = await fetch(`${url}?at=2026-02-28`);
    assert.equal(at.status, 200);
    const { price } = await at.json();
    assert.equal(price, 11);
    assert.equal(list.find((r) => r.effectiveDate === '2026-03-01').oldPrice, price);
  });
});

test('HISTORIQUE-PRIX R2: a change inserted between two others becomes the old price of the next one', async () => {
  await withPart(async ({ url }) => {
    await change(url, 11, '2026-02-01');
    await change(url, 15, '2026-05-01');
    await change(url, 12.5, '2026-03-01');
    const list = await history(url);
    assert.deepEqual(list.map((r) => r.newPrice), [11, 12.5, 15]);
    assert.deepEqual(list.map((r) => r.oldPrice), [10, 11, 12.5]);
  });
});

test('HISTORIQUE-PRIX R2: a change inserted before all others starts from the creation price', async () => {
  await withPart(async ({ url }) => {
    await change(url, 12, '2026-03-01');
    await change(url, 15, '2026-05-01');
    await change(url, 11, '2026-02-01');
    const list = await history(url);
    assert.deepEqual(list.map((r) => r.newPrice), [11, 12, 15]);
    assert.deepEqual(list.map((r) => r.oldPrice), [10, 11, 12]);
  });
});

test('HISTORIQUE-PRIX R3: a wrong old price already stored is read correctly after reopening', async () => {
  const dbPath = tmpDb();
  const first = await start(dbPath);
  try {
    const res = await post(`${first.base}/parts`, { reference: 'A-1', designation: 'Filtre à huile', price: 10 });
    assert.equal(res.status, 201);
    await change(`${first.base}/parts/A-1/prices`, 12, '2026-03-01');
    await change(`${first.base}/parts/A-1/prices`, 15, '2026-05-01');
  } finally { await first.stop(); }

  const db = new DatabaseSync(dbPath);
  try {
    const r = db.prepare('UPDATE part_price_changes SET old_price_cents = 9999').run();
    assert.equal(Number(r.changes), 2);
  } finally { db.close(); }

  const second = await start(dbPath);
  try {
    const list = await history(`${second.base}/parts/A-1/prices`);
    assert.deepEqual(list.map((r) => r.oldPrice), [10, 12]);
  } finally { await second.stop(); }
});

// The three tests below are guards: they also pass without the change to the history read.
test('HISTORIQUE-PRIX R4: a late change on one part leaves the history of another part identical', async () => {
  await withPart(async ({ base, url }) => {
    const res = await post(`${base}/parts`, { reference: 'B-2', designation: 'Bougie', price: 4.2 });
    assert.equal(res.status, 201);
    const other = `${base}/parts/B-2/prices`;
    await change(other, 5, '2026-02-15');
    await change(url, 12, '2026-03-01');
    await change(other, 6, '2026-04-15');
    const before = await history(other);
    assert.deepEqual(before.map((r) => r.oldPrice), [4.2, 5]);
    await change(url, 11, '2026-02-01');
    assert.deepEqual(await history(other), before);
  });
});

test('HISTORIQUE-PRIX R5: the 201 of a late change gives the old price just before its effective date', async () => {
  await withPart(async ({ url }) => {
    await change(url, 11, '2026-02-01');
    await change(url, 15, '2026-05-01');
    assert.equal((await change(url, 12.5, '2026-03-01')).oldPrice, 11);
  });
});

test('HISTORIQUE-PRIX R7: history items keep their fields in the same order', async () => {
  await withPart(async ({ url }) => {
    await change(url, 12, '2026-03-01');
    await change(url, 15, '2026-05-01');
    const list = await history(url);
    assert.equal(list.length, 2);
    // deepEqual on the items would ignore the order of the keys.
    for (const r of list) {
      assert.deepEqual(Object.keys(r), ['id', 'oldPrice', 'newPrice', 'effectiveDate', 'author']);
    }
  });
});
