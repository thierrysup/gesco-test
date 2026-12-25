'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createServer } = require('../src/server.js');

function tmpDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'parts-')), 'p.db');
}
async function start(dbPath) {
  const server = createServer({ dbPath });
  await new Promise((r) => server.listen(0, r));
  const url = `http://127.0.0.1:${server.address().port}/parts`;
  const stop = () => new Promise((r) => server.close(r));
  return { url, stop };
}
const post = (url, body, raw) =>
  fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw ? body : JSON.stringify(body) });
function rows(dbPath, sql = 'SELECT * FROM parts') {
  const db = new DatabaseSync(dbPath);
  try { return db.prepare(sql).all(); } finally { db.close(); }
}

test('R1: valid part returns 201 and is stored in cents', async () => {
  const dbPath = tmpDb();
  const { url, stop } = await start(dbPath);
  try {
    for (const [ref, price, cents] of [['A-1', 12.5, 1250], ['A-2', 19.99, 1999], ['A-3', 0.1, 10], ['A-4', 0, 0]]) {
      const res = await post(url, { reference: ref, designation: 'Filtre', price });
      assert.equal(res.status, 201);
      const b = await res.json();
      assert.equal(b.reference, ref);
      assert.equal(b.price, price);
      const row = rows(dbPath, `SELECT * FROM parts WHERE reference='${ref}'`);
      assert.equal(row.length, 1);
      assert.equal(row[0].price_cents, cents);
      assert.equal(row[0].designation, 'Filtre');
    }
  } finally { await stop(); }
});

test('R2: duplicate reference returns 409 and leaves one row', async () => {
  const dbPath = tmpDb();
  let s = await start(dbPath);
  try {
    assert.equal((await post(s.url, { reference: 'DUP-1', designation: 'First', price: 5 })).status, 201);
    const res = await post(s.url, { reference: 'DUP-1', designation: 'Second', price: 9 });
    assert.equal(res.status, 409);
    assert.match((await res.json()).error, /DUP-1/);
  } finally { await s.stop(); }
  let r = rows(dbPath, "SELECT * FROM parts WHERE reference='DUP-1'");
  assert.equal(r.length, 1);
  assert.equal(r[0].designation, 'First');
  assert.equal(r[0].price_cents, 500);
  s = await start(dbPath);
  try {
    assert.equal((await post(s.url, { reference: 'DUP-1', designation: 'Third', price: 1 })).status, 409);
  } finally { await s.stop(); }
  assert.equal(rows(dbPath).length, 1);
});

test('R3: invalid input returns 400 and stores nothing', async () => {
  const dbPath = tmpDb();
  const { url, stop } = await start(dbPath);
  try {
    const ok = { reference: 'X', designation: 'D', price: 1 };
    const cases = [
      { designation: 'D', price: 1 },
      { reference: 'X', price: 1 },
      { reference: 'X', designation: 'D' },
      { ...ok, price: 'abc' },
      { ...ok, price: -1 },
      { ...ok, price: 1.234 },
      { ...ok, reference: '' },
      { ...ok, reference: '   ' },
      { ...ok, designation: ' ' },
    ];
    for (const c of cases) {
      const res = await post(url, c);
      assert.equal(res.status, 400, JSON.stringify(c));
      assert.ok((await res.json()).error);
    }
    const res = await post(url, 'not json{', true);
    assert.equal(res.status, 400);
    assert.ok((await res.json()).error);
  } finally { await stop(); }
  assert.equal(rows(dbPath).length, 0);
});

// GET helper: `base` is the '/parts' URL from start(); `p` is the path to request
// (e.g. '/parts/A-1'), so tests can also try paths that are not under '/parts/'.
const get = (base, p) => fetch(base.replace(/\/parts$/, '') + p);

// R1: a stored part comes back with its own fields and the price as posted (12.5, not 1250); a second part checks the right row is returned.
test('S1: GET returns the stored part, price as posted', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    await post(url, { reference: 'A-1', designation: 'Filtre', price: 12.5 });
    await post(url, { reference: 'B-2', designation: 'Joint', price: 3 });
    const res = await get(url, '/parts/A-1');
    assert.equal(res.status, 200);
    const b = await res.json();
    assert.equal(b.reference, 'A-1');
    assert.equal(b.designation, 'Filtre');
    assert.equal(b.price, 12.5);
    assert.equal((await (await get(url, '/parts/B-2')).json()).designation, 'Joint');
  } finally { await stop(); }
});

// A reference containing a space is found when the URL encodes it as %20.
test('S1: GET with encoded space finds the part', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    await post(url, { reference: 'X 1', designation: 'Vis', price: 1 });
    const res = await get(url, '/parts/X%201');
    assert.equal(res.status, 200);
    assert.equal((await res.json()).reference, 'X 1');
  } finally { await stop(); }
});

// R2: an unknown reference gives 404 whose message names it, on an empty database and on a non-empty one.
test('S1: GET unknown reference gives 404 naming it, also on empty db', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    let res = await get(url, '/parts/UNKNOWN');
    assert.equal(res.status, 404);
    assert.ok((await res.json()).error.includes('UNKNOWN'));
    await post(url, { reference: 'A-1', designation: 'Filtre', price: 1 });
    res = await get(url, '/parts/NOPE');
    assert.equal(res.status, 404);
    assert.ok((await res.json()).error.includes('NOPE'));
  } finally { await stop(); }
});

// Only GET is allowed on /parts/:reference (405 + Allow: GET); a malformed %-encoding gives 400.
test('S1: non-GET on a part is 405 Allow GET; bad encoding is 400', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    const res = await fetch(url + '/A-1', { method: 'DELETE' });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'GET');
    assert.equal((await get(url, '/parts/%E0%A4%A')).status, 400);
  } finally { await stop(); }
});

// Paths that are not exactly one reference segment keep the generic 404 'not found', as on main.
test('S1: /parts/, /parts/a/b and /parts?x=1 stay 404 not found', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    for (const p of ['/parts/', '/parts/a/b', '/parts?x=1']) {
      const res = await get(url, p);
      assert.equal(res.status, 404);
      assert.equal((await res.json()).error, 'not found');
    }
  } finally { await stop(); }
});

// A request line that new URL() cannot parse must give 404, not crash the process.
test('S1: an unparsable request target gets 404 and does not crash the server', async () => {
  const net = require('node:net');
  const { url, stop } = await start(tmpDb());
  try {
    const port = Number(new URL(url).port);
    const raw = await new Promise((resolve, reject) => {
      const sock = net.connect(port, '127.0.0.1', () => sock.write('GET http://[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
      let data = '';
      sock.on('data', (d) => { data += d; });
      sock.on('end', () => resolve(data));
      sock.on('error', reject);
    });
    assert.match(raw, /^HTTP\/1\.1 404/);
    assert.match(raw, /not found/);
    assert.equal((await get(url, '/parts/ZZ')).status, 404);
  } finally { await stop(); }
});

// I1: with 500 parts stored, one GET of a stored reference answers 200 in under 2 seconds.
test('S1: GET of a stored part answers in under 2000 ms', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    for (let i = 1; i <= 500; i++) {
      const ref = `P-${String(i).padStart(4, '0')}`;
      assert.equal((await post(url, { reference: ref, designation: `Piece ${i}`, price: 1.5 })).status, 201);
    }
    const t0 = performance.now();
    const res = await get(url, '/parts/P-0250');
    const body = await res.json();
    const elapsed = performance.now() - t0;
    assert.equal(res.status, 200);
    assert.equal(body.reference, 'P-0250');
    assert.ok(elapsed < 2000, `GET took ${elapsed} ms`);
  } finally { await stop(); }
});

// PRIX-MAX R1: a price whose cents are not a safe integer must be refused on write.
// Before the fix, POST stored it (201) and the next GET crashed the process:
// selectStmt.get threw ERR_OUT_OF_RANGE ("Value is too large to be represented as a JavaScript number").
// The 400 is asserted first so that, without the fix, the test fails before any GET that could crash.
test('PRIX-MAX R1: price whose cents are not a safe integer is refused with 400 and nothing is stored', async () => {
  const dbPath = tmpDb();
  const { url, stop } = await start(dbPath);
  try {
    // 90071992547409.92 is the smallest unsafe price (cents 9007199254740992 = 2^53); keep it literal.
    for (const [ref, price] of [['BIG', 100000000000000], ['BIG2', 90071992547409.92]]) {
      const res = await post(url, { reference: ref, designation: 'Moteur', price });
      assert.equal(res.status, 400, `price ${price}`);
      const { error } = await res.json();
      assert.match(error, /price/);
      assert.match(error, /too large/);
      assert.equal((await get(url, `/parts/${ref}`)).status, 404);
    }
    // The server still answers.
    assert.equal((await post(url, { reference: 'OK-1', designation: 'Filtre', price: 1 })).status, 201);
    assert.equal((await get(url, '/parts/OK-1')).status, 200);
  } finally { await stop(); }
  assert.deepEqual(rows(dbPath, "SELECT * FROM parts WHERE reference IN ('BIG','BIG2')"), []);
});

// PRIX-MAX R2: ordinary prices and the largest safe cents value are still accepted.
test('PRIX-MAX R2: ordinary prices and the largest safe cents value are still accepted', async () => {
  const dbPath = tmpDb();
  const { url, stop } = await start(dbPath);
  try {
    for (const [ref, price, cents] of [['P-0', 0, 0], ['P-1999', 19.99, 1999], ['P-1M', 1000000, 100000000]]) {
      assert.equal((await post(url, { reference: ref, designation: 'Piece', price })).status, 201, `price ${price}`);
      const res = await get(url, `/parts/${ref}`);
      assert.equal(res.status, 200);
      assert.equal((await res.json()).price, price);
      assert.equal(rows(dbPath, `SELECT * FROM parts WHERE reference='${ref}'`)[0].price_cents, cents);
    }
    // Float-sensitive boundary (checked on Node v24.23.0): this literal parses to cents
    // 9007199254740991 = Number.MAX_SAFE_INTEGER, so it must be accepted. Keep it literal.
    assert.equal((await post(url, { reference: 'MAX', designation: 'Piece', price: 90071992547409.91 })).status, 201);
    assert.equal(rows(dbPath, "SELECT * FROM parts WHERE reference='MAX'")[0].price_cents, Number.MAX_SAFE_INTEGER);
  } finally { await stop(); }
});
