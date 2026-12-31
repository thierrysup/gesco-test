'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createServer } = require('../src/server.js');

function tmpDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'unsupplied-')), 'u.db');
}

// The timeout makes a request left unanswered fail instead of hanging.
async function request(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  return { status: res.status, body: await res.json(), allow: res.headers.get('allow') };
}
async function expectStatus(status, method, url, body) {
  const res = await request(method, url, body);
  assert.equal(res.status, status, `${method} ${url}: ${JSON.stringify(res.body)}`);
  return res.body;
}

// Runs fn on a server over dbPath, with helpers that go through the API.
async function withServer(dbPath, fn) {
  const server = createServer({ dbPath });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (url, body) => expectStatus(201, 'POST', base + url, body);
  const api = {
    base,
    addPart: (reference) => post('/parts', { reference, designation: `Pièce ${reference}`, price: 4.5 }),
    addSupplier: async (name) => (await post('/suppliers', {
      name, country: 'CN', currency: 'CNY', contacts: [{ name: 'Li Wei' }], leadTimeDays: 30,
    })).id,
    offer: (supplierId, reference, price) =>
      expectStatus(201, 'PUT', `${base}/suppliers/${supplierId}/parts/${reference}`, { price }),
    order: (supplierId, reference) => post('/purchase-orders', {
      supplierId, lines: [{ partReference: reference, quantity: 1, price: 2.5 }],
    }),
    unsupplied: () => expectStatus(200, 'GET', `${base}/unsupplied-parts`),
  };
  try {
    return await fn(api);
  } finally { await new Promise((r) => server.close(r)); }
}

const part = (reference) => ({ reference, designation: `Pièce ${reference}` });

test('R16: [] when there is no part', async () => {
  await withServer(tmpDb(), async (api) => {
    assert.deepEqual(await api.unsupplied(), []);
  });
});

test('R16: parts no supplier offers are listed by reference, with reference and designation only', async () => {
  await withServer(tmpDb(), async (api) => {
    for (const reference of ['C', 'A', 'B']) await api.addPart(reference);
    assert.deepEqual(await api.unsupplied(), [part('A'), part('B'), part('C')]);
  });
});

test('R16: a part leaves the list once a supplier offers it, even at price 0', async () => {
  await withServer(tmpDb(), async (api) => {
    for (const reference of ['A', 'B', 'C', 'D']) await api.addPart(reference);
    const first = await api.addSupplier('Un');
    const second = await api.addSupplier('Deux');
    await api.offer(first, 'B', 0);
    assert.deepEqual(await api.unsupplied(), [part('A'), part('C'), part('D')]);
    await api.offer(first, 'C', 3);
    await api.offer(second, 'C', 4);
    assert.deepEqual(await api.unsupplied(), [part('A'), part('D')]);
    await api.offer(second, 'A', 1);
    await api.offer(second, 'D', 1);
    assert.deepEqual(await api.unsupplied(), []);
  });
});

test('R16: a part that is only on a purchase order is still listed', async () => {
  await withServer(tmpDb(), async (api) => {
    await api.addPart('A');
    await api.order(await api.addSupplier('Un'), 'A');
    assert.deepEqual(await api.unsupplied(), [part('A')]);
  });
});

test('R16: a query string is ignored', async () => {
  await withServer(tmpDb(), async (api) => {
    await api.addPart('A');
    assert.deepEqual(await expectStatus(200, 'GET', `${api.base}/unsupplied-parts?x=1`), [part('A')]);
  });
});

test('R16: another method answers 405 with Allow', async () => {
  await withServer(tmpDb(), async (api) => {
    for (const method of ['POST', 'PUT', 'DELETE']) {
      assert.deepEqual(await request(method, `${api.base}/unsupplied-parts`),
        { status: 405, body: { error: 'method not allowed, use GET' }, allow: 'GET' });
    }
  });
});

test('R16: a failed read answers 500, logs the cause and leaves the server working', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const dbPath = tmpDb();
  await withServer(dbPath, async (api) => {
    const db = new DatabaseSync(dbPath);
    try { db.exec('DROP TABLE supplier_part_prices'); } finally { db.close(); }
    assert.deepEqual(await expectStatus(500, 'GET', `${api.base}/unsupplied-parts`),
      { error: 'could not read the unsupplied parts' });
    assert.match(log.mock.calls[0].arguments[0], /supplier_part_prices/);
    await api.addPart('A');
  });
});
