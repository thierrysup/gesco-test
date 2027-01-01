'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createServer } = require('../src/server.js');

function tmpDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'unsold-')), 'u.db');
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

// Runs fn on a server over dbPath, with helpers that go through the API. Customer 1 exists.
async function withServer(dbPath, fn) {
  const server = createServer({ dbPath });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (url, body, status = 201) => expectStatus(status, 'POST', base + url, body);
  // An approved adjustment is the shortest way to move the stock.
  const adjust = async (reference, quantity) => {
    const { id } = await post(`/parts/${reference}/stock/adjustments`,
      { quantity, reason: 'AUTRE', comment: 'count', author: 'Awa' });
    await post(`/stock-adjustments/${id}/approve`, { author: 'Bello' }, 200);
  };
  const api = {
    base,
    adjust,
    addPart: async (reference, stock = 0) => {
      await post('/parts', { reference, designation: `Pièce ${reference}`, price: 4.5 });
      if (stock > 0) await adjust(reference, stock);
    },
    draft: async (reference, quantity) => (await post('/sales',
      { customerId: 1, lines: [{ partReference: reference, quantity }] })).id,
    validate: (id) => post(`/sales/${id}/validate`, undefined, 200),
    cancel: (id) => post(`/sales/${id}/cancel`, undefined, 200),
    giveBack: (id, reference, quantity) =>
      post(`/sales/${id}/returns`, { partReference: reference, quantity, reason: 'defective' }),
    unsold: () => expectStatus(200, 'GET', `${base}/unsold-parts`),
  };
  try {
    await post('/customers', { name: 'Awa', phone: '699123456', city: 'Douala' });
    return await fn(api);
  } finally { await new Promise((r) => server.close(r)); }
}

const part = (reference, quantity) => ({ reference, designation: `Pièce ${reference}`, quantity });

test('R20: [] when there is no part', async () => {
  await withServer(tmpDb(), async (api) => {
    assert.deepEqual(await api.unsold(), []);
  });
});

test('R20: parts in stock and never sold are listed by reference, with their stock', async () => {
  await withServer(tmpDb(), async (api) => {
    await api.addPart('C', 3);
    await api.addPart('A', 1);
    await api.addPart('B', 2);
    assert.deepEqual(await api.unsold(), [part('A', 1), part('B', 2), part('C', 3)]);
  });
});

test('R20: a part with no stock is not listed', async () => {
  await withServer(tmpDb(), async (api) => {
    await api.addPart('NEVER');
    await api.addPart('EMPTIED', 4);
    await api.adjust('EMPTIED', -4);
    await api.addPart('KEPT', 1);
    assert.deepEqual(await api.unsold(), [part('KEPT', 1)]);
  });
});

test('R20: a part only in a draft or a cancelled sale is listed', async () => {
  await withServer(tmpDb(), async (api) => {
    await api.addPart('DRAFT', 5);
    await api.addPart('CANCELLED', 5);
    await api.draft('DRAFT', 2);
    await api.cancel(await api.draft('CANCELLED', 2));
    assert.deepEqual(await api.unsold(), [part('CANCELLED', 5), part('DRAFT', 5)]);
  });
});

test('R20: a sold part is not listed, even once the sale is returned', async () => {
  await withServer(tmpDb(), async (api) => {
    await api.addPart('SOLD', 5);
    await api.addPart('OTHER', 1);
    const id = await api.draft('SOLD', 2);
    await api.validate(id);
    // A later draft does not make it unsold again.
    await api.draft('SOLD', 1);
    assert.deepEqual(await api.unsold(), [part('OTHER', 1)]);
    await api.giveBack(id, 'SOLD', 2);
    assert.deepEqual(await api.unsold(), [part('OTHER', 1)]);
  });
});

test('R20: a query string is ignored', async () => {
  await withServer(tmpDb(), async (api) => {
    await api.addPart('A', 1);
    assert.deepEqual(await expectStatus(200, 'GET', `${api.base}/unsold-parts?x=1`), [part('A', 1)]);
  });
});

test('R20: another method answers 405 with Allow', async () => {
  await withServer(tmpDb(), async (api) => {
    for (const method of ['POST', 'PUT', 'DELETE']) {
      assert.deepEqual(await request(method, `${api.base}/unsold-parts`),
        { status: 405, body: { error: 'method not allowed, use GET' }, allow: 'GET' });
    }
  });
});

// sale_lines fails the list statement, stock_movements the stock of a listed part.
for (const table of ['sale_lines', 'stock_movements']) {
  test(`R20: a failed read of ${table} answers 500, logs the cause and leaves the server working`, async (t) => {
    const log = t.mock.method(console, 'error', () => {});
    const dbPath = tmpDb();
    await withServer(dbPath, async (api) => {
      await api.addPart('A');
      const db = new DatabaseSync(dbPath);
      try { db.exec(`DROP TABLE ${table}`); } finally { db.close(); }
      assert.deepEqual(await expectStatus(500, 'GET', `${api.base}/unsold-parts`),
        { error: 'could not read the unsold parts' });
      assert.match(log.mock.calls[0].arguments[0], new RegExp(`no such table: .*${table}`));
      await api.addPart('B');
    });
  });
}
