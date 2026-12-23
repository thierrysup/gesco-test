'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createServer } = require('../src/server.js');

function tmpDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'equiv-')), 'e.db');
}
async function start(dbPath) {
  const server = createServer({ dbPath });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const stop = () => new Promise((r) => server.close(r));
  return { base, url: `${base}/equivalences`, stop };
}
const post = (url, body, raw) =>
  fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw ? body : JSON.stringify(body) });
function rows(dbPath, sql = 'SELECT part_a_id, part_b_id FROM part_equivalences ORDER BY id') {
  const db = new DatabaseSync(dbPath);
  try { return db.prepare(sql).all().map((r) => ({ ...r })); } finally { db.close(); }
}

// Fixtures through the API: parts P-1, P-2, P-3.
async function fixtures(base) {
  const ids = {};
  for (const [reference, price] of [['P-1', 19.9], ['P-2', 21.5], ['P-3', 18]]) {
    const res = await post(`${base}/parts`, { reference, designation: `Plaquettes ${reference}`, price });
    assert.equal(res.status, 201);
    ids[reference] = (await res.json()).id;
  }
  return ids;
}

// R6 (US-02 I6)
test('R6: equivalence between two existing parts returns 201 and stores one ordered pair', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    const ids = await fixtures(base);
    // Higher id first: the stored pair must still be (min, max).
    const res = await post(url, { reference: 'P-2', equivalentTo: 'P-1' });
    assert.equal(res.status, 201);
    const b = await res.json();
    assert.equal(typeof b.id, 'number');
    assert.deepEqual(b, { id: b.id, reference: 'P-2', equivalentTo: 'P-1' });
    assert.deepEqual(rows(dbPath), [{ part_a_id: Math.min(ids['P-1'], ids['P-2']), part_b_id: Math.max(ids['P-1'], ids['P-2']) }]);
  } finally { await stop(); }
});

test('R6: the same pair again, in either order, gives 409 and stores nothing', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    await fixtures(base);
    assert.equal((await post(url, { reference: 'P-2', equivalentTo: 'P-1' })).status, 201);
    const same = await post(url, { reference: 'P-2', equivalentTo: 'P-1' });
    assert.equal(same.status, 409);
    assert.match((await same.json()).error, /already equivalent/);
    // Reversed order: a 201 here would mean pairs are not normalised.
    const reversed = await post(url, { reference: 'P-1', equivalentTo: 'P-2' });
    assert.equal(reversed.status, 409);
    assert.equal(rows(dbPath).length, 1);
  } finally { await stop(); }
});

test('R6: one part can be equivalent to several parts', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    const ids = await fixtures(base);
    assert.equal((await post(url, { reference: 'P-2', equivalentTo: 'P-1' })).status, 201);
    const res = await post(url, { reference: 'P-1', equivalentTo: 'P-3' });
    assert.equal(res.status, 201);
    assert.deepEqual(rows(dbPath), [
      { part_a_id: Math.min(ids['P-1'], ids['P-2']), part_b_id: Math.max(ids['P-1'], ids['P-2']) },
      { part_a_id: Math.min(ids['P-1'], ids['P-3']), part_b_id: Math.max(ids['P-1'], ids['P-3']) },
    ]);
  } finally { await stop(); }
});

test('R6: a part equivalent to itself gives 400, also after trimming and for an unknown part', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    await fixtures(base);
    for (const body of [
      { reference: 'P-1', equivalentTo: 'P-1' },
      { reference: ' P-1 ', equivalentTo: 'P-1' },
      { reference: 'NOPE', equivalentTo: 'NOPE' },
    ]) {
      const res = await post(url, body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.match((await res.json()).error, /itself/);
    }
    assert.equal(rows(dbPath).length, 0);
  } finally { await stop(); }
});

test('R6: an unknown part gives 404 naming it', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    await fixtures(base);
    const r1 = await post(url, { reference: 'NOPE', equivalentTo: 'P-1' });
    assert.equal(r1.status, 404);
    assert.match((await r1.json()).error, /NOPE/);
    const r2 = await post(url, { reference: 'P-1', equivalentTo: 'GONE' });
    assert.equal(r2.status, 404);
    assert.match((await r2.json()).error, /GONE/);
    assert.equal(rows(dbPath).length, 0);
  } finally { await stop(); }
});

test('R6: invalid bodies give 400 and store nothing', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    await fixtures(base);
    assert.equal((await post(url, { reference: 'P-2', equivalentTo: 'P-1' })).status, 201);
    assert.equal((await post(url, { reference: 'P-1', equivalentTo: 'P-3' })).status, 201);
    const bad = [
      { equivalentTo: 'P-1' },
      { reference: 'P-1' },
      { reference: '', equivalentTo: 'P-1' },
      { reference: 'P-1', equivalentTo: '   ' },
      { reference: 42, equivalentTo: 'P-1' },
      ['P-1', 'P-2'],
    ];
    for (const body of bad) {
      const res = await post(url, body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(typeof (await res.json()).error, 'string');
    }
    const raw = await post(url, '{not json', true);
    assert.equal(raw.status, 400);
    assert.deepEqual(await raw.json(), { error: 'body is not valid JSON' });
    assert.equal(rows(dbPath).length, 2);
  } finally { await stop(); }
});

test('R6: GET /equivalences gives 405 with Allow: POST', async () => {
  const dbPath = tmpDb();
  const { url, stop } = await start(dbPath);
  try {
    const res = await fetch(url);
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'POST');
  } finally { await stop(); }
});

// R7 guard: parts stay readable as created after equivalence calls.
test('R7: GET /parts/P-1 is unchanged after equivalence calls', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    const ids = await fixtures(base);
    assert.equal((await post(url, { reference: 'P-2', equivalentTo: 'P-1' })).status, 201);
    const res = await fetch(`${base}/parts/P-1`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { id: ids['P-1'], reference: 'P-1', designation: 'Plaquettes P-1', price: 19.9 });
  } finally { await stop(); }
});
