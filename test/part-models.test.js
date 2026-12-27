'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('../src/server.js');

function tmpDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'part-models-')), 'p.db');
}
async function create(url, body) {
  const res = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal(res.status, 201);
  return res.json();
}
// Runs fn on a fresh server holding the part A-1; the helpers insert through the API.
async function withServer(fn) {
  const server = createServer({ dbPath: tmpDb() });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const addPart = (reference) => create(`${base}/parts`, { reference, designation: 'Filtre', price: 10 });
  const addModel = async (brand, model) =>
    (await create(`${base}/models`, { brand, model, displacement: 125, type: 'scooter', sold: false })).id;
  const link = (modelId, fields, partReference = 'A-1') =>
    create(`${base}/compatibilities`, { partReference, modelId, ...fields });
  try {
    await addPart('A-1');
    await fn({ base, url: `${base}/parts/A-1/models`, addPart, addModel, link });
  } finally { await new Promise((r) => server.close(r)); }
}
async function getList(url) {
  const res = await fetch(url);
  assert.equal(res.status, 200);
  return res.json();
}

test('R1: six fields, ordered by brand, model, start year (absent first), compatibility id', async () => {
  await withServer(async ({ url, addModel, link }) => {
    const yamaha = await addModel('Yamaha', 'NMAX');
    const sh = await addModel('Honda', 'SH');
    const pcxLow = await addModel('Honda', 'PCX');
    const pcxHigh = await addModel('Honda', 'PCX');
    await link(yamaha, { yearFrom: 2001, note: 'avec adaptateur' });
    await link(sh, { yearFrom: 2012, yearTo: 2020 });
    await link(sh, { yearFrom: 2012, yearTo: 2015 });
    await link(sh, { yearTo: 2010 });
    await link(pcxHigh, { yearFrom: 2018 });
    await link(pcxLow, { yearFrom: 2018 });
    assert.deepEqual(await getList(url), [
      { modelId: pcxHigh, brand: 'Honda', model: 'PCX', yearFrom: 2018, yearTo: null, note: null },
      { modelId: pcxLow, brand: 'Honda', model: 'PCX', yearFrom: 2018, yearTo: null, note: null },
      { modelId: sh, brand: 'Honda', model: 'SH', yearFrom: null, yearTo: 2010, note: null },
      { modelId: sh, brand: 'Honda', model: 'SH', yearFrom: 2012, yearTo: 2020, note: null },
      { modelId: sh, brand: 'Honda', model: 'SH', yearFrom: 2012, yearTo: 2015, note: null },
      { modelId: yamaha, brand: 'Yamaha', model: 'NMAX', yearFrom: 2001, yearTo: null, note: 'avec adaptateur' },
    ]);
  });
});

test('R1: only the compatibilities of the requested part are listed', async () => {
  await withServer(async ({ base, url, addPart, addModel, link }) => {
    await addPart('B-2');
    const mine = await addModel('Honda', 'PCX');
    const other = await addModel('Honda', 'SH');
    await link(other, {}, 'B-2');
    await link(mine, {});
    assert.deepEqual((await getList(url)).map((e) => e.modelId), [mine]);
    assert.deepEqual((await getList(`${base}/parts/B-2/models`)).map((e) => e.modelId), [other]);
  });
});

test('R1: a query string is ignored and an encoded reference is decoded', async () => {
  await withServer(async ({ base, url, addPart, addModel, link }) => {
    await addPart('A/1 é');
    const id = await addModel('Honda', 'PCX');
    await link(id, {});
    await link(id, { yearFrom: 2015 }, 'A/1 é');
    const expected = { modelId: id, brand: 'Honda', model: 'PCX', yearFrom: null, yearTo: null, note: null };
    assert.deepEqual(await getList(`${url}?x=1`), [expected]);
    assert.deepEqual(await getList(`${base}/parts/${encodeURIComponent('A/1 é')}/models`),
      [{ ...expected, yearFrom: 2015 }]);
  });
});

test('R1: a year above 2^53 is listed and the server keeps answering', async () => {
  await withServer(async ({ base, url, addModel, link }) => {
    const id = await addModel('Honda', 'PCX');
    await link(id, { yearTo: 1e17 });
    assert.deepEqual((await getList(url)).map((e) => e.yearTo), [1e17]);
    assert.equal((await fetch(`${base}/parts/A-1`)).status, 200);
  });
});

test('R2: a part without compatibility gives an empty list', async () => {
  await withServer(async ({ url }) => {
    assert.deepEqual(await getList(url), []);
  });
});

test('R2: unknown reference 404, badly encoded reference 400', async () => {
  await withServer(async ({ base }) => {
    const unknown = await fetch(`${base}/parts/NOPE/models`);
    assert.equal(unknown.status, 404);
    assert.deepEqual(await unknown.json(), { error: 'reference NOPE not found' });
    const bad = await fetch(`${base}/parts/%E0%A4%A/models`);
    assert.equal(bad.status, 400);
    assert.deepEqual(await bad.json(), { error: 'reference is not valid URL encoding' });
  });
});

test('R2: other methods give 405 with Allow: GET, before the reference is checked', async () => {
  await withServer(async ({ base, url }) => {
    for (const target of [url, `${base}/parts/NOPE/models`]) {
      for (const method of ['POST', 'PUT', 'DELETE']) {
        const res = await fetch(target, { method });
        assert.equal(res.status, 405, `${method} ${target}`);
        assert.equal(res.headers.get('allow'), 'GET');
        assert.deepEqual(await res.json(), { error: 'method not allowed, use GET' });
      }
    }
  });
});
