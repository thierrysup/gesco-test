'use strict';
const { test, mock, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('../src/server.js');

function tmpDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'part-equiv-')), 'e.db');
}
async function start(dbPath) {
  const server = createServer({ dbPath });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const stop = () => new Promise((r) => server.close(r));
  return { base, stop };
}
const post = (url, body) =>
  fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

// Fixtures through the API: parts are [reference, price], pairs [reference, equivalentTo].
async function withParts(parts, pairs, fn) {
  const { base, stop } = await start(tmpDb());
  try {
    for (const [reference, price] of parts) {
      const res = await post(`${base}/parts`, { reference, designation: `Pièce ${reference}`, price });
      assert.equal(res.status, 201);
    }
    for (const [reference, equivalentTo] of pairs) {
      assert.equal((await post(`${base}/equivalences`, { reference, equivalentTo })).status, 201);
    }
    await fn(base);
  } finally { await stop(); }
}
async function equivalents(base, reference, query = '') {
  const res = await fetch(`${base}/parts/${reference}/equivalents${query}`);
  assert.equal(res.status, 200);
  return res.json();
}
const item = (reference, price) => ({ reference, designation: `Pièce ${reference}`, price });

afterEach(() => mock.timers.reset());

// R3 (I2)
test('R3: equivalents are read from both parts of a pair, without transitivity', async () => {
  // B=A is declared higher id first.
  await withParts([['A', 19.9], ['B', 21.5], ['C', 18]], [['B', 'A'], ['B', 'C']], async (base) => {
    assert.deepEqual(await equivalents(base, 'A'), [item('B', 21.5)]);
    assert.deepEqual(await equivalents(base, 'B'), [item('A', 19.9), item('C', 18)]);
    assert.deepEqual(await equivalents(base, 'C'), [item('B', 21.5)]);
  });
});

test('R3: equivalents are ordered by reference, not by creation or declaration', async () => {
  // M is created third: it is the second part of its pairs with Z and D, the first with K and A.
  const parts = [['Z', 1], ['D', 2], ['M', 3], ['K', 4], ['A', 5]];
  const pairs = [['M', 'K'], ['M', 'Z'], ['M', 'A'], ['M', 'D']];
  await withParts(parts, pairs, async (base) => {
    assert.deepEqual(await equivalents(base, 'M'), [item('A', 5), item('D', 2), item('K', 4), item('Z', 1)]);
  });
});

test('R3: price is the one in force today, as GET /parts/:reference gives', async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-06-15T12:00:00Z') });
  await withParts([['A', 1], ['B', 10], ['C', 30]], [['A', 'B'], ['A', 'C']], async (base) => {
    for (const [reference, price, effectiveDate] of [
      ['B', 12.5, '2026-03-01'], ['B', 15, '2026-07-01'], ['C', 33, '2026-07-01'],
    ]) {
      const res = await post(`${base}/parts/${reference}/prices`, { price, effectiveDate, author: 'gérant' });
      assert.equal(res.status, 201);
    }
    const samePriceAsPart = async (list) => {
      for (const e of list) {
        const part = await (await fetch(`${base}/parts/${e.reference}`)).json();
        assert.equal(e.price, part.price, e.reference);
      }
    };
    const before = await equivalents(base, 'A');
    assert.deepEqual(before, [item('B', 12.5), item('C', 30)]);
    await samePriceAsPart(before);
    mock.timers.setTime(Date.parse('2026-07-01T12:00:00Z'));
    const after = await equivalents(base, 'A');
    assert.deepEqual(after, [item('B', 15), item('C', 33)]);
    await samePriceAsPart(after);
  });
});

test('R3: a query string is ignored', async () => {
  await withParts([['A', 1], ['B', 2]], [['A', 'B']], async (base) => {
    assert.deepEqual(await equivalents(base, 'A', '?x=1'), [item('B', 2)]);
  });
});

// R4 (I4)
test('R4: a part without equivalence gives an empty list', async () => {
  await withParts([['A', 1], ['B', 2], ['C', 3]], [['B', 'C']], async (base) => {
    assert.deepEqual(await equivalents(base, 'A'), []);
  });
});

// The message matters: a missing route also answers 404, with 'not found'.
test('R4: an unknown reference gives 404 naming the reference', async () => {
  await withParts([], [], async (base) => {
    const res = await fetch(`${base}/parts/NOPE/equivalents`);
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'reference NOPE not found' });
  });
});

test('R4: a badly encoded reference gives 400', async () => {
  await withParts([], [], async (base) => {
    const res = await fetch(`${base}/parts/%E0/equivalents`);
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: 'reference is not valid URL encoding' });
  });
});

test('R4: another method gives 405 with Allow: GET', async () => {
  await withParts([['A', 1]], [], async (base) => {
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const res = await fetch(`${base}/parts/A/equivalents`, { method });
      assert.equal(res.status, 405, method);
      assert.equal(res.headers.get('allow'), 'GET', method);
      assert.deepEqual(await res.json(), { error: 'method not allowed, use GET' }, method);
    }
  });
});
