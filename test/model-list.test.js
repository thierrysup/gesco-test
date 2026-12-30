'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createServer } = require('../src/server.js');

function tmpDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'model-list-')), 'm.db');
}
async function start(dbPath) {
  const server = createServer({ dbPath });
  await new Promise((r) => server.listen(0, r));
  const url = `http://127.0.0.1:${server.address().port}/models`;
  const stop = () => new Promise((r) => server.close(r));
  return { url, stop };
}
const post = (url, body) =>
  fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

const unsold = (brand, model) => ({ brand, model, displacement: 471, type: 'roadster', sold: false });
const sold = (brand, model) => ({
  ...unsold(brand, model), sold: true, colors: ['red', 'black'], price: 8999.99, warrantyMonths: 24,
});

// Stores the models in the given order and returns their ids.
async function store(url, models) {
  const ids = [];
  for (const model of models) {
    const res = await post(url, model);
    assert.equal(res.status, 201);
    ids.push((await res.json()).id);
  }
  return ids;
}
async function list(url) {
  const res = await fetch(url);
  assert.equal(res.status, 200, url);
  return res.json();
}
async function assertSameAsSingleReads(url, models) {
  for (const model of models) {
    assert.deepEqual(model, await list(`${url}/${model.id}`));
  }
}

test('R1: GET /models on an empty database returns 200 []', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    assert.deepEqual(await list(url), []);
  } finally { await stop(); }
});

test('R1: GET /models sorts by brand, model, id, each item equal to its single read', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    const ids = await store(url, [
      unsold('honda', 'Dax'),
      sold('Yamaha', 'MT-07'),
      unsold('Honda', 'CB500F'),
      sold('Honda', 'CB500F'),
      sold('Honda', 'Africa Twin'),
    ]);
    const models = await list(url);
    // SQLite's binary order: upper case before lower case.
    assert.deepEqual(models.map((m) => m.id), [ids[4], ids[2], ids[3], ids[1], ids[0]]);
    await assertSameAsSingleReads(url, models);
  } finally { await stop(); }
});

test('R2: GET /models?brand= returns only the models of exactly that brand, sorted', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    const ids = await store(url, [
      unsold('honda', 'Dax'),
      unsold('Honda Racing', 'RC213V'),
      sold('Honda', 'CB500F'),
      unsold('Yamaha', 'MT-07'),
      unsold('Honda', 'CB500F'),
      unsold('Honda', 'Africa Twin'),
    ]);
    const models = await list(`${url}?brand=Honda`);
    assert.deepEqual(models.map((m) => m.id), [ids[5], ids[2], ids[4]]);
    await assertSameAsSingleReads(url, models);
  } finally { await stop(); }
});

test('R2: GET /models?brand= decodes spaces, does not trim, and returns [] without a match', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    await store(url, [unsold('Honda', 'CB500F'), unsold('Honda Racing', 'RC213V')]);
    for (const query of ['?brand=Honda%20Racing', '?brand=Honda+Racing']) {
      assert.deepEqual((await list(`${url}${query}`)).map((m) => m.brand), ['Honda Racing'], query);
    }
    for (const query of ['?brand=Hon', '?brand=Unknown', '?brand=%20Honda']) {
      assert.deepEqual(await list(`${url}${query}`), [], query);
    }
  } finally { await stop(); }
});

test('R2: GET /models with an empty or blank brand returns 400 naming brand', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    for (const query of ['?brand', '?brand=', '?brand=%20']) {
      const res = await fetch(`${url}${query}`);
      assert.equal(res.status, 400, query);
      assert.deepEqual(await res.json(), { error: 'brand must be a non-empty text' });
    }
  } finally { await stop(); }
});

test('R3: PUT and DELETE /models return 405 with Allow: GET, POST', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    for (const method of ['PUT', 'DELETE']) {
      const res = await fetch(url, { method });
      assert.equal(res.status, 405, method);
      assert.equal(res.headers.get('allow'), 'GET, POST');
      assert.deepEqual(await res.json(), { error: 'method not allowed, use GET or POST' });
    }
  } finally { await stop(); }
});

test('D7: GET /models with unreadable stored colors returns 500 and the server still answers', async () => {
  const dbPath = tmpDb();
  const { url, stop } = await start(dbPath);
  try {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`INSERT INTO models(brand, model, displacement, type, sold, serial_required, colors_json)
        VALUES ('Honda', 'CB500F', 471, 'roadster', 0, 0, '{bad')`);
    } finally { db.close(); }
    const res = await fetch(url);
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), { error: 'could not read the models' });
    // Not GET /models/:id: the single read has no catch for this row.
    assert.equal((await fetch(url, { method: 'PUT' })).status, 405);
  } finally { await stop(); }
});

test('regression guard, R3: POST /models returns 201 and GET /models/:id the same body', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    const res = await post(url, sold('Yamaha', 'MT-07'));
    assert.equal(res.status, 201);
    const created = await res.json();
    assert.deepEqual(created, { id: created.id, ...sold('Yamaha', 'MT-07'), serialNumberRequired: true });
    assert.deepEqual(await list(`${url}/${created.id}`), created);
  } finally { await stop(); }
});

test('regression guard, D5: GET /models?x=1 and PUT /models?brand=Honda return 404', async () => {
  const { url, stop } = await start(tmpDb());
  try {
    assert.equal((await fetch(`${url}?x=1`)).status, 404);
    assert.equal((await fetch(`${url}?brand=Honda`, { method: 'PUT' })).status, 404);
  } finally { await stop(); }
});
