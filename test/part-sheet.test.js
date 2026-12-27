'use strict';
const { test, mock, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('../src/server.js');

function tmpDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'part-sheet-')), 's.db');
}
async function create(url, body) {
  const res = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal(res.status, 201);
  return res.json();
}
async function getJson(url) {
  const res = await fetch(url);
  assert.equal(res.status, 200, url);
  return res.json();
}
// Runs fn on a fresh server; the helpers insert through the API.
async function withServer(fn) {
  const server = createServer({ dbPath: tmpDb() });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const addPart = (reference, price) =>
    create(`${base}/parts`, { reference, designation: `Pièce ${reference}`, price });
  const changePrice = (reference, price, effectiveDate) =>
    create(`${base}/parts/${reference}/prices`, { price, effectiveDate, author: 'gérant' });
  const addModel = async (brand, model) =>
    (await create(`${base}/models`, { brand, model, displacement: 125, type: 'scooter', sold: false })).id;
  const link = (partReference, modelId, fields) =>
    create(`${base}/compatibilities`, { partReference, modelId, ...fields });
  const pair = (reference, equivalentTo) => create(`${base}/equivalences`, { reference, equivalentTo });
  try {
    await fn({ base, addPart, changePrice, addModel, link, pair });
  } finally { await new Promise((r) => server.close(r)); }
}
const fixClock = () => mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-06-15T12:00:00Z') });

afterEach(() => mock.timers.reset());

// R5 (I3)
test('R5: the sheet gives the same content as the three routes, with prices in force', async () => {
  fixClock();
  await withServer(async ({ base, addPart, changePrice, addModel, link, pair }) => {
    // A is not the first part, so its id differs from the ids of the other tables' first rows.
    await addPart('C', 30);
    await addPart('B', 10);
    const a = await addPart('A', 20);
    await changePrice('A', 22.5, '2026-03-01');
    await changePrice('B', 12.5, '2026-03-01');
    const sh = await addModel('Honda', 'SH');
    const pcx = await addModel('Honda', 'PCX');
    await link('A', sh, { yearFrom: 2012, yearTo: 2020 });
    await link('A', pcx, { note: 'avec adaptateur' });
    await pair('A', 'C');
    await pair('B', 'A');

    const sheet = await getJson(`${base}/parts/A/sheet`);
    assert.deepEqual(sheet, {
      part: { id: a.id, reference: 'A', designation: 'Pièce A', price: 22.5 },
      models: [
        { modelId: pcx, brand: 'Honda', model: 'PCX', yearFrom: null, yearTo: null, note: 'avec adaptateur' },
        { modelId: sh, brand: 'Honda', model: 'SH', yearFrom: 2012, yearTo: 2020, note: null },
      ],
      equivalents: [
        { reference: 'B', designation: 'Pièce B', price: 12.5 },
        { reference: 'C', designation: 'Pièce C', price: 30 },
      ],
    });
    assert.deepEqual(sheet.part, await getJson(`${base}/parts/A`));
    assert.deepEqual(sheet.models, await getJson(`${base}/parts/A/models`));
    assert.deepEqual(sheet.equivalents, await getJson(`${base}/parts/A/equivalents`));
  });
});

test('R5: the price in force is read on each request', async () => {
  fixClock();
  await withServer(async ({ base, addPart, changePrice, pair }) => {
    await addPart('A', 20);
    await addPart('B', 10);
    await pair('A', 'B');
    await changePrice('A', 25, '2026-07-01');
    await changePrice('B', 15, '2026-07-01');
    const sheetPrices = async () => {
      const { part, equivalents } = await getJson(`${base}/parts/A/sheet`);
      return [part.price, equivalents.map((e) => e.price)];
    };
    assert.deepEqual(await sheetPrices(), [20, [10]]);
    mock.timers.setTime(Date.parse('2026-07-01T12:00:00Z'));
    assert.deepEqual(await sheetPrices(), [25, [15]]);
  });
});

test('R5: a query string is ignored and an encoded reference is decoded', async () => {
  await withServer(async ({ base, addPart, pair }) => {
    const part = await addPart('A/1 é', 20);
    await addPart('B', 10);
    await pair('A/1 é', 'B');
    const url = `${base}/parts/${encodeURIComponent('A/1 é')}/sheet`;
    const expected = { part, models: [], equivalents: [{ reference: 'B', designation: 'Pièce B', price: 10 }] };
    assert.deepEqual(await getJson(url), expected);
    assert.deepEqual(await getJson(`${url}?x=1`), expected);
  });
});

// R6 (I4)
test('R6: a part without data gives two empty lists', async () => {
  await withServer(async ({ base, addPart, addModel, link, pair }) => {
    const a = await addPart('A', 20);
    await addPart('B', 10);
    await addPart('C', 30);
    await link('B', await addModel('Honda', 'PCX'), {});
    await pair('B', 'C');
    assert.deepEqual(await getJson(`${base}/parts/A/sheet`), {
      part: { id: a.id, reference: 'A', designation: 'Pièce A', price: 20 }, models: [], equivalents: [],
    });
  });
});

// The message matters: a missing route also answers 404, with 'not found'.
test('R6: an unknown reference gives 404 naming the reference', async () => {
  await withServer(async ({ base }) => {
    const res = await fetch(`${base}/parts/NOPE/sheet`);
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'reference NOPE not found' });
  });
});

test('R6: a badly encoded reference gives 400', async () => {
  await withServer(async ({ base }) => {
    const res = await fetch(`${base}/parts/%E0/sheet`);
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: 'reference is not valid URL encoding' });
  });
});

test('R6: other methods give 405 with Allow: GET, before the reference is checked', async () => {
  await withServer(async ({ base, addPart }) => {
    await addPart('A', 20);
    for (const segment of ['A', 'NOPE', '%E0']) {
      for (const method of ['POST', 'PUT', 'DELETE']) {
        const label = `${method} ${segment}`;
        const res = await fetch(`${base}/parts/${segment}/sheet`, { method });
        assert.equal(res.status, 405, label);
        assert.equal(res.headers.get('allow'), 'GET', label);
        assert.deepEqual(await res.json(), { error: 'method not allowed, use GET' }, label);
      }
    }
  });
});
