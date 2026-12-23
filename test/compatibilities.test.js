'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createServer } = require('../src/server.js');

function tmpDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'compat-')), 'c.db');
}
async function start(dbPath) {
  const server = createServer({ dbPath });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const stop = () => new Promise((r) => server.close(r));
  return { base, url: `${base}/compatibilities`, stop };
}
const post = (url, body, raw) =>
  fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw ? body : JSON.stringify(body) });
function rows(dbPath, sql = 'SELECT * FROM compatibilities ORDER BY id') {
  const db = new DatabaseSync(dbPath);
  try { return db.prepare(sql).all(); } finally { db.close(); }
}

// Fixtures through the API: one part P-1 and two models.
async function fixtures(base) {
  const p = await post(`${base}/parts`, { reference: 'P-1', designation: 'Plaquettes', price: 19.9 });
  assert.equal(p.status, 201);
  const partId = (await p.json()).id;
  const model = { brand: 'Honda', model: 'CB500F', displacement: 471, type: 'roadster', sold: false };
  const m1 = await post(`${base}/models`, model);
  assert.equal(m1.status, 201);
  const m2 = await post(`${base}/models`, { ...model, model: 'CB650R', displacement: 649 });
  assert.equal(m2.status, 201);
  return { partId, m1: (await m1.json()).id, m2: (await m2.json()).id };
}

// R4 (US-02 I4)
test('R4: compatibility with years and note returns 201 and is stored', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    const { partId, m1 } = await fixtures(base);
    const body = { partReference: 'P-1', modelId: m1, yearFrom: 2010, yearTo: 2015, note: 'sauf ABS' };
    const res = await post(url, body);
    assert.equal(res.status, 201);
    const b = await res.json();
    assert.equal(typeof b.id, 'number');
    assert.deepEqual(b, { id: b.id, ...body });
    const r = rows(dbPath);
    assert.equal(r.length, 1);
    assert.equal(r[0].id, b.id);
    assert.equal(r[0].part_id, partId);
    assert.equal(r[0].model_id, m1);
    assert.equal(r[0].year_from, 2010);
    assert.equal(r[0].year_to, 2015);
    assert.equal(r[0].note, 'sauf ABS');
  } finally { await stop(); }
});

test('R4: compatibility without years nor note returns 201 with nulls', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    const { partId, m2 } = await fixtures(base);
    const res = await post(url, { partReference: 'P-1', modelId: m2 });
    assert.equal(res.status, 201);
    const b = await res.json();
    assert.deepEqual(b, { id: b.id, partReference: 'P-1', modelId: m2, yearFrom: null, yearTo: null, note: null });
    const r = rows(dbPath);
    assert.equal(r.length, 1);
    assert.equal(r[0].part_id, partId);
    assert.equal(r[0].model_id, m2);
    assert.equal(r[0].year_from, null);
    assert.equal(r[0].year_to, null);
    assert.equal(r[0].note, null);
  } finally { await stop(); }
});

test('R4: unknown part or model gives 404 naming it, invalid bodies give 400, nothing stored', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    const { m1, m2 } = await fixtures(base);
    assert.equal((await post(url, { partReference: 'P-1', modelId: m1, yearFrom: 2010, yearTo: 2015 })).status, 201);
    assert.equal((await post(url, { partReference: 'P-1', modelId: m2 })).status, 201);

    let res = await post(url, { partReference: 'NOPE', modelId: m1 });
    assert.equal(res.status, 404);
    assert.match((await res.json()).error, /NOPE/);
    res = await post(url, { partReference: 'P-1', modelId: 9999 });
    assert.equal(res.status, 404);
    assert.match((await res.json()).error, /9999/);

    const bad = [
      { partReference: 'P-1', modelId: m1, yearFrom: 2016, yearTo: 2010 },
      { partReference: 'P-1', modelId: m1, yearFrom: 0 },
      { partReference: 'P-1', modelId: m1, yearTo: 0 },
      { partReference: 'P-1', modelId: m1, yearFrom: -1 },
      { partReference: 'P-1', modelId: m1, yearTo: -1 },
      { partReference: 'P-1', modelId: m1, yearFrom: 1.5 },
      { partReference: 'P-1', modelId: m1, yearFrom: '2010' },
      { modelId: m1 },
      { partReference: 'P-1' },
      { partReference: 'P-1', modelId: 1.5 },
      { partReference: 'P-1', modelId: String(m1) },
    ];
    for (const body of bad) {
      const r = await post(url, body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal(typeof (await r.json()).error, 'string');
    }
    res = await post(url, '{not json', true);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, 'body is not valid JSON');

    assert.equal(rows(dbPath).length, 2);
  } finally { await stop(); }
});

test('R4: GET /compatibilities gives 405 with Allow: POST', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    const res = await fetch(url);
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'POST');
  } finally { await stop(); }
});

// R5 (US-02 I5)
test('R5: same part, model and years twice gives 409 and one row, also without years', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    const { m1, m2 } = await fixtures(base);
    const withYears = { partReference: 'P-1', modelId: m1, yearFrom: 2010, yearTo: 2015 };
    assert.equal((await post(url, withYears)).status, 201);
    let res = await post(url, { ...withYears, note: 'autre remarque' });
    assert.equal(res.status, 409);
    assert.match((await res.json()).error, /already declared/);
    assert.equal(rows(dbPath, `SELECT * FROM compatibilities WHERE model_id = ${m1}
      AND year_from = 2010 AND year_to = 2015`).length, 1);

    const noYears = { partReference: 'P-1', modelId: m2 };
    assert.equal((await post(url, noYears)).status, 201);
    res = await post(url, noYears);
    assert.equal(res.status, 409);
    assert.equal(rows(dbPath, `SELECT * FROM compatibilities WHERE model_id = ${m2}
      AND year_from IS NULL AND year_to IS NULL`).length, 1);

    assert.equal(rows(dbPath).length, 2);
  } finally { await stop(); }
});

test('R5: same pair with different or partial years is accepted', async () => {
  const dbPath = tmpDb();
  const { base, url, stop } = await start(dbPath);
  try {
    const { m1, m2 } = await fixtures(base);
    assert.equal((await post(url, { partReference: 'P-1', modelId: m1, yearFrom: 2010, yearTo: 2015 })).status, 201);
    assert.equal((await post(url, { partReference: 'P-1', modelId: m2 })).status, 201);
    const ok = [
      { partReference: 'P-1', modelId: m1, yearFrom: 2016, yearTo: 2020 },
      { partReference: 'P-1', modelId: m2, yearFrom: 2010 },
      // Sentinel 0 with years >= 1: {yearFrom: 1} and {} are different keys.
      { partReference: 'P-1', modelId: m2, yearFrom: 1 },
      { partReference: 'P-1', modelId: m2, yearTo: 2010 },
    ];
    for (const body of ok) {
      assert.equal((await post(url, body)).status, 201, JSON.stringify(body));
    }
    assert.equal(rows(dbPath).length, 6);
  } finally { await stop(); }
});
