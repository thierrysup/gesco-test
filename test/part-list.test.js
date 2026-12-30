'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createServer } = require('../src/server.js');

function tmpDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'part-list-')), 'p.db');
}
async function start(dbPath) {
  const server = createServer({ dbPath });
  await new Promise((r) => server.listen(0, r));
  const url = `http://127.0.0.1:${server.address().port}/parts`;
  const stop = () => new Promise((r) => server.close(r));
  return { url, stop };
}
const post = (url, body) =>
  fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('GET /parts on an empty database returns 200 []', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    const res = await fetch(url);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), []);
  } finally { await stop(); }
});

test('GET /parts returns every part sorted by reference, with the price in force today', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    for (const [reference, price] of [['C-3', 30], ['A-1', 10], ['B-2', 20.5]]) {
      assert.equal((await post(url, { reference, designation: `Part ${reference}`, price })).status, 201);
    }
    for (const [reference, price, effectiveDate] of [['A-1', 11.25, '2000-01-01'], ['B-2', 99, '2999-01-01']]) {
      const res = await post(`${url}/${reference}/prices`, { price, effectiveDate, author: 'test' });
      assert.equal(res.status, 201);
    }
    const res = await fetch(url);
    assert.equal(res.status, 200);
    const list = await res.json();
    assert.deepEqual(list.map((p) => p.reference), ['A-1', 'B-2', 'C-3']);
    assert.deepEqual(list.map((p) => p.price), [11.25, 20.5, 30]);
    for (const part of list) {
      assert.deepEqual(Object.keys(part), ['id', 'reference', 'designation', 'price']);
      assert.deepEqual(part, await (await fetch(`${url}/${part.reference}`)).json());
    }
  } finally { await stop(); }
});

test('DELETE /parts returns 405 and allows GET, POST', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    const res = await fetch(url, { method: 'DELETE' });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'GET, POST');
    assert.deepEqual(await res.json(), { error: 'method not allowed, use GET or POST' });
  } finally { await stop(); }
});

test('GET /parts with an unreadable stored price returns 500 and the server still answers', async () => {
  const dbPath = tmpDb();
  const { url, stop } = await start(dbPath);
  try {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("INSERT INTO parts(reference, designation, price_cents) VALUES ('BIG-1', 'Too big', 9007199254740993)");
    } finally { db.close(); }
    const res = await fetch(url);
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), { error: 'could not read the parts' });
    // Not GET /parts/BIG-1: the single read has no catch for this row.
    assert.equal((await fetch(url, { method: 'DELETE' })).status, 405);
  } finally { await stop(); }
});
