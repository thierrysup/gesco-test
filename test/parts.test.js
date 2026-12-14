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
