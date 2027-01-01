'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createServer } = require('../src/server.js');

const today = () => new Date().toISOString().slice(0, 10);
const MAX = Number.MAX_SAFE_INTEGER;

function tmpDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'quotes-')), 'q.db');
}
function withDb(dbPath, fn) {
  const db = new DatabaseSync(dbPath);
  try { return fn(db); } finally { db.close(); }
}
const count = (dbPath, table) =>
  withDb(dbPath, (db) => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n));
function assertNothingStored(dbPath) {
  assert.equal(count(dbPath, 'quotes'), 0);
  assert.equal(count(dbPath, 'quote_lines'), 0);
}

// Runs fn on a server over dbPath. A string body is sent as is, to send invalid JSON.
async function withServer(dbPath, fn) {
  const server = createServer({ dbPath });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = async (method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined || typeof body === 'string' ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    return { status: res.status, body: await res.json(), allow: res.headers.get('allow') };
  };
  try {
    return await fn(request);
  } finally { await new Promise((r) => server.close(r)); }
}

async function addPart(request, reference, price) {
  const res = await request('POST', '/parts', { reference, designation: `Part ${reference}`, price });
  assert.equal(res.status, 201);
}
async function changePrice(request, reference, price, effectiveDate) {
  const res = await request('POST', `/parts/${reference}/prices`, { price, effectiveDate, author: 'Ali' });
  assert.equal(res.status, 201);
}
// Customer 1, part A created at 5 and at 0.1 since a dated change, part B at 0.2.
async function setup(request) {
  const res = await request('POST', '/customers', { name: 'Awa', phone: '699123456', city: 'Douala' });
  assert.equal(res.status, 201);
  await addPart(request, 'A', 5);
  await changePrice(request, 'A', 0.1, '2026-01-01');
  await addPart(request, 'B', 0.2);
}
// Stock only moves through an approved adjustment or a receipt.
async function addStock(request, reference, quantity) {
  const declared = await request('POST', `/parts/${reference}/stock/adjustments`,
    { quantity, reason: 'AUTRE', comment: 'initial count', author: 'Ali' });
  assert.equal(declared.status, 201);
  const approved = await request('POST', `/stock-adjustments/${declared.body.id}/approve`, { author: 'Bea' });
  assert.equal(approved.status, 200);
}
const quote = (...lines) => ({
  customerId: 1,
  lines: lines.map(([partReference, quantity]) => ({ partReference, quantity })),
});

test('R4: a quote with one line is created and read back with its total', async () => {
  await withServer(tmpDb(), async (request) => {
    await setup(request);
    const expected = {
      id: 1, customerId: 1, status: 'OUVERT', saleId: null,
      lines: [{ partReference: 'B', quantity: 3, unitPrice: 0.2, lineTotal: 0.6 }],
      total: 0.6,
    };
    const created = await request('POST', '/quotes', quote(['B', 3]));
    assert.equal(created.status, 201);
    assert.deepEqual(created.body, expected);
    const read = await request('GET', '/quotes/1');
    assert.equal(read.status, 200);
    assert.deepEqual(read.body, expected);
  });
});

test('R4: several lines keep the order sent, the prices of the day and an exact total', async () => {
  await withServer(tmpDb(), async (request) => {
    await setup(request);
    await changePrice(request, 'A', 99, '2999-01-01');
    const expected = {
      id: 1, customerId: 1, status: 'OUVERT', saleId: null,
      lines: [
        { partReference: 'B', quantity: 1, unitPrice: 0.2, lineTotal: 0.2 },
        { partReference: 'A', quantity: 1, unitPrice: 0.1, lineTotal: 0.1 },
      ],
      total: 0.3,
    };
    const created = await request('POST', '/quotes', quote([' B ', 1], ['A', 1]));
    assert.equal(created.status, 201);
    assert.deepEqual(created.body, expected);
    assert.deepEqual((await request('GET', '/quotes/1')).body, expected);
  });
});

test('R4: a quote keeps its price after a later change, also after a restart', async () => {
  const dbPath = tmpDb();
  let first;
  await withServer(dbPath, async (request) => {
    await setup(request);
    const created = await request('POST', '/quotes', quote(['A', 3]));
    assert.equal(created.status, 201);
    first = created.body;
    assert.equal(first.lines[0].unitPrice, 0.1);
    assert.equal(first.total, 0.3);
    await changePrice(request, 'A', 7, today());
    assert.deepEqual((await request('GET', '/quotes/1')).body, first);
    const second = await request('POST', '/quotes', quote(['A', 3]));
    assert.equal(second.body.id, 2);
    assert.equal(second.body.total, 21);
  });
  await withServer(dbPath, async (request) => {
    const read = await request('GET', '/quotes/1');
    assert.equal(read.status, 200);
    assert.deepEqual(read.body, first);
  });
});

test('R4: a quote leaves the stock unchanged, even for more than the stock', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await setup(request);
    await addStock(request, 'A', 2);
    await addStock(request, 'B', 5);
    const stocks = async () => [
      (await request('GET', '/parts/A/stock')).body,
      (await request('GET', '/parts/B/stock')).body,
    ];
    const before = await stocks();
    const movements = count(dbPath, 'stock_movements');
    assert.equal(movements, 2);
    assert.equal((await request('POST', '/quotes', quote(['A', 10], ['B', 1]))).status, 201);
    assert.deepEqual(await stocks(), before);
    assert.equal(count(dbPath, 'stock_movements'), movements);
  });
});

test('R4: an unknown customer or part answers 404 and stores nothing', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await setup(request);
    const cases = [
      [{ ...quote(['A', 1]), customerId: 999 }, 'customer 999 not found'],
      [quote(['A', 1], ['NOPE', 1]), 'part NOPE not found'],
    ];
    for (const [body, error] of cases) {
      const res = await request('POST', '/quotes', body);
      assert.equal(res.status, 404);
      assert.deepEqual(res.body, { error });
    }
    assertNothingStored(dbPath);
  });
});

test('R4: an invalid quote answers 400 naming the field and stores nothing', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await setup(request);
    const line = { partReference: 'A', quantity: 1 };
    const ok = { customerId: 1, lines: [line] };
    const cases = [
      ['{nope', /not valid JSON/],
      ['null', /body must be/],
      [[ok], /body must be/],
      [{ lines: [line] }, /^customerId/],
      [{ ...ok, customerId: 0 }, /^customerId/],
      [{ ...ok, customerId: '1' }, /^customerId/],
      [{ ...ok, customerId: 1.5 }, /^customerId/],
      [{ customerId: 1 }, /^lines /],
      [{ ...ok, lines: [] }, /^lines /],
      [{ ...ok, lines: line }, /^lines /],
      [{ ...ok, lines: [null] }, /^lines\[0\] /],
      [{ ...ok, lines: [{ quantity: 1 }] }, /^lines\[0\]\.partReference/],
      [{ ...ok, lines: [{ ...line, partReference: '  ' }] }, /^lines\[0\]\.partReference/],
      ...[undefined, 0, -1, 1.5, '1', MAX + 1].map(
        (quantity) => [{ ...ok, lines: [{ ...line, quantity }] }, /^lines\[0\]\.quantity/]),
      [quote(['A', 1], [' A ', 2]), /part A appears twice/],
      [quote(['B', MAX]), /total is too large/],
    ];
    for (const [body, error] of cases) {
      const res = await request('POST', '/quotes', body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.match(res.body.error, error);
    }
    assertNothingStored(dbPath);
  });
});

test('R4: an unknown quote answers 404 and other methods answer 405', async () => {
  await withServer(tmpDb(), async (request) => {
    for (const seg of ['999', '0', 'abc', '1.5']) {
      const res = await request('GET', `/quotes/${seg}`);
      assert.equal(res.status, 404);
      assert.deepEqual(res.body, { error: `quote ${seg} not found` });
    }
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const res = await request(method, '/quotes/1');
      assert.equal(res.status, 405);
      assert.equal(res.allow, 'GET');
    }
  });
});

// Creates one quote per status given, then sets the status directly in the database.
async function quotesWithStatuses(dbPath, request, statuses) {
  await setup(request);
  for (const status of statuses) {
    const created = await request('POST', '/quotes', quote(['A', 1]));
    assert.equal(created.status, 201);
    withDb(dbPath, (db) => db.prepare('UPDATE quotes SET status = ? WHERE id = ?').run(status, created.body.id));
  }
}
async function assertSummary(request, url, expected) {
  const res = await request('GET', url);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, expected);
}

test('R22: the summary of no quote has zero counts and a null accepted share', async () => {
  await withServer(tmpDb(), async (request) => {
    await assertSummary(request, '/quotes/summary',
      { total: 0, byStatus: { OUVERT: 0, 'ACCEPTÉ': 0, 'REFUSÉ': 0 }, acceptedShare: null });
  });
});

test('R22: with only open quotes the accepted share is null', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await quotesWithStatuses(dbPath, request, ['OUVERT', 'OUVERT']);
    await assertSummary(request, '/quotes/summary',
      { total: 2, byStatus: { OUVERT: 2, 'ACCEPTÉ': 0, 'REFUSÉ': 0 }, acceptedShare: null });
  });
});

test('R22: the accepted share counts answered quotes only', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await quotesWithStatuses(dbPath, request, ['OUVERT', 'ACCEPTÉ', 'REFUSÉ', 'OUVERT', 'REFUSÉ']);
    await assertSummary(request, '/quotes/summary',
      { total: 5, byStatus: { OUVERT: 2, 'ACCEPTÉ': 1, 'REFUSÉ': 2 }, acceptedShare: 1 / 3 });
  });
});

test('R22: /quotes/summary is a route of its own, not a quote number', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await quotesWithStatuses(dbPath, request, ['ACCEPTÉ']);
    await assertSummary(request, '/quotes/summary?x=1',
      { total: 1, byStatus: { OUVERT: 0, 'ACCEPTÉ': 1, 'REFUSÉ': 0 }, acceptedShare: 1 });
    const post = await request('POST', '/quotes/summary');
    assert.equal(post.status, 405);
    assert.equal(post.allow, 'GET');
    const read = await request('GET', '/quotes/1');
    assert.equal(read.status, 200);
    assert.equal(read.body.id, 1);
  });
});

test('R22: a failed summary read answers 500 and logs the cause', async (t) => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    const log = t.mock.method(console, 'error', () => {});
    withDb(dbPath, (db) => db.exec('ALTER TABLE quotes RENAME COLUMN status TO state'));
    const res = await request('GET', '/quotes/summary');
    assert.equal(res.status, 500);
    assert.deepEqual(res.body, { error: 'could not summarise the quotes' });
    assert.equal(log.mock.callCount(), 1);
    assert.match(log.mock.calls[0].arguments[0], /could not summarise the quotes.*status/);
  });
});

// Five quotes, ids 1 to 5, their statuses interleaved directly in the database.
async function fiveQuotes(dbPath, request) {
  await setup(request);
  for (let i = 0; i < 5; i += 1) {
    assert.equal((await request('POST', '/quotes', quote(['B', i + 1]))).status, 201);
  }
  const statuses = ['OUVERT', 'REFUSÉ', 'ACCEPTÉ', 'OUVERT', 'REFUSÉ'];
  withDb(dbPath, (db) => {
    const update = db.prepare('UPDATE quotes SET status = ? WHERE id = ?');
    statuses.forEach((status, i) => update.run(status, i + 1));
  });
}
const ids = (res) => res.body.map((q) => q.id);

test('R7: all quotes are listed by number, each as its single read', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await fiveQuotes(dbPath, request);
    const res = await request('GET', '/quotes');
    assert.equal(res.status, 200);
    assert.deepEqual(ids(res), [1, 2, 3, 4, 5]);
    for (const item of res.body) {
      assert.deepEqual(item, (await request('GET', `/quotes/${item.id}`)).body);
    }
  });
});

test('R7: ?status= keeps only the quotes of that status, by number', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await fiveQuotes(dbPath, request);
    const cases = [
      ['OUVERT', 'OUVERT', [1, 4]],
      ['ACCEPT%C3%89', 'ACCEPTÉ', [3]],
      ['REFUS%C3%89', 'REFUSÉ', [2, 5]],
    ];
    for (const [encoded, status, expected] of cases) {
      const res = await request('GET', `/quotes?status=${encoded}`);
      assert.equal(res.status, 200);
      assert.deepEqual(ids(res), expected);
      assert.ok(res.body.every((q) => q.status === status));
    }
  });
});

test('R7: a list with no matching quote is empty', async () => {
  await withServer(tmpDb(), async (request) => {
    const none = await request('GET', '/quotes');
    assert.equal(none.status, 200);
    assert.deepEqual(none.body, []);
    await setup(request);
    assert.equal((await request('POST', '/quotes', quote(['B', 1]))).status, 201);
    const refused = await request('GET', '/quotes?status=REFUS%C3%89');
    assert.equal(refused.status, 200);
    assert.deepEqual(refused.body, []);
  });
});

test('R7: an unknown status answers 400, another method 405', async () => {
  await withServer(tmpDb(), async (request) => {
    for (const status of ['PAYE', 'ouvert', '']) {
      const res = await request('GET', `/quotes?status=${status}`);
      assert.equal(res.status, 400);
      assert.deepEqual(res.body, { error: 'status must be one of OUVERT, ACCEPTÉ, REFUSÉ' });
    }
    const res = await request('PUT', '/quotes');
    assert.equal(res.status, 405);
    assert.equal(res.allow, 'GET, POST');
  });
});

// Creates an open quote and returns its body.
async function openQuote(request) {
  const created = await request('POST', '/quotes', quote(['A', 3], ['B', 1]));
  assert.equal(created.status, 201);
  return created.body;
}

test('R5: an open quote is refused', async () => {
  await withServer(tmpDb(), async (request) => {
    await setup(request);
    const expected = { ...await openQuote(request), status: 'REFUSÉ' };
    const res = await request('POST', '/quotes/1/refuse');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, expected);
    assert.deepEqual((await request('GET', '/quotes/1')).body, expected);
  });
});

test('R5: a refused quote cannot be refused again and stays unchanged', async () => {
  await withServer(tmpDb(), async (request) => {
    await setup(request);
    await openQuote(request);
    assert.equal((await request('POST', '/quotes/1/refuse')).status, 200);
    const before = (await request('GET', '/quotes/1')).body;
    const res = await request('POST', '/quotes/1/refuse');
    assert.equal(res.status, 409);
    assert.deepEqual(res.body, { error: 'cannot refuse a quote in status REFUSÉ' });
    assert.deepEqual((await request('GET', '/quotes/1')).body, before);
  });
});

test('R5: an accepted quote cannot be refused and stays unchanged', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await setup(request);
    await openQuote(request);
    // Set directly: this test is about the refusal alone.
    withDb(dbPath, (db) => db.exec("UPDATE quotes SET status = 'ACCEPTÉ' WHERE id = 1"));
    const before = (await request('GET', '/quotes/1')).body;
    const res = await request('POST', '/quotes/1/refuse');
    assert.equal(res.status, 409);
    assert.deepEqual(res.body, { error: 'cannot refuse a quote in status ACCEPTÉ' });
    assert.deepEqual((await request('GET', '/quotes/1')).body, before);
  });
});

test('R5: refusing a quote leaves the other quotes open', async () => {
  await withServer(tmpDb(), async (request) => {
    await setup(request);
    await openQuote(request);
    const other = await openQuote(request);
    assert.equal((await request('POST', '/quotes/1/refuse')).status, 200);
    assert.deepEqual((await request('GET', '/quotes/2')).body, other);
  });
});

test('R5: refusing an unknown quote answers 404 and another method answers 405', async () => {
  await withServer(tmpDb(), async (request) => {
    await setup(request);
    const open = await openQuote(request);
    for (const seg of ['999', '0', 'abc', '1.5']) {
      const res = await request('POST', `/quotes/${seg}/refuse`);
      assert.equal(res.status, 404);
      assert.deepEqual(res.body, { error: `quote ${seg} not found` });
    }
    const res = await request('GET', '/quotes/1/refuse');
    assert.equal(res.status, 405);
    assert.equal(res.allow, 'POST');
    assert.deepEqual((await request('GET', '/quotes/1')).body, open);
  });
});

test('R5: a failed refusal answers 500, logs the cause and leaves the quote open', async (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await setup(request);
    const open = await openQuote(request);
    withDb(dbPath, (db) => db.exec(
      "CREATE TRIGGER block BEFORE UPDATE ON quotes BEGIN SELECT RAISE(ABORT, 'disk trouble'); END"));
    const res = await request('POST', '/quotes/1/refuse');
    assert.equal(res.status, 500);
    assert.deepEqual(res.body, { error: 'could not refuse the quote' });
    assert.match(logged.mock.calls[0].arguments[0], /could not refuse the quote.*disk trouble/);
    assert.deepEqual((await request('GET', '/quotes/1')).body, open);
  });
});

function assertNoSale(dbPath) {
  assert.equal(count(dbPath, 'sales'), 0);
  assert.equal(count(dbPath, 'sale_lines'), 0);
}

test('R6: accepting creates a draft sale at the quoted prices, even after a price change', async () => {
  await withServer(tmpDb(), async (request) => {
    await setup(request);
    const open = await openQuote(request);
    await changePrice(request, 'A', 7, today());
    const expected = { ...open, status: 'ACCEPTÉ', saleId: 1 };
    const res = await request('POST', '/quotes/1/accept');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, expected);
    assert.deepEqual((await request('GET', '/quotes/1')).body, expected);
    const sale = await request('GET', '/sales/1');
    assert.equal(sale.status, 200);
    assert.deepEqual(sale.body, {
      id: 1, customerId: open.customerId, status: 'BROUILLON', lines: open.lines, total: open.total,
    });
  });
});

test('R6: the quote keeps the number of its own sale', async () => {
  await withServer(tmpDb(), async (request) => {
    await setup(request);
    assert.equal((await request('POST', '/sales', quote(['B', 2]))).status, 201);
    await openQuote(request);
    const res = await request('POST', '/quotes/1/accept');
    assert.equal(res.status, 200);
    assert.equal(res.body.saleId, 2);
    assert.equal((await request('GET', '/quotes/1')).body.saleId, 2);
  });
});

test('R6: accepting leaves the stock unchanged, even for more than the stock', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await setup(request);
    await addStock(request, 'A', 2);
    await addStock(request, 'B', 5);
    const stocks = async () => [
      (await request('GET', '/parts/A/stock')).body,
      (await request('GET', '/parts/B/stock')).body,
    ];
    const before = await stocks();
    const movements = count(dbPath, 'stock_movements');
    assert.equal((await request('POST', '/quotes', quote(['A', 10], ['B', 1]))).status, 201);
    assert.equal((await request('POST', '/quotes/1/accept')).status, 200);
    assert.deepEqual(await stocks(), before);
    assert.equal(count(dbPath, 'stock_movements'), movements);
  });
});

test('R6: an accepted quote cannot be accepted or refused again', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await setup(request);
    await openQuote(request);
    const accepted = await request('POST', '/quotes/1/accept');
    assert.equal(accepted.status, 200);
    for (const action of ['accept', 'refuse']) {
      const res = await request('POST', `/quotes/1/${action}`);
      assert.equal(res.status, 409);
      assert.deepEqual(res.body, { error: `cannot ${action} a quote in status ACCEPTÉ` });
      assert.deepEqual((await request('GET', '/quotes/1')).body, accepted.body);
      assert.equal(count(dbPath, 'sales'), 1);
    }
  });
});

test('R6: a refused quote cannot be accepted and creates no sale', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await setup(request);
    await openQuote(request);
    const refused = await request('POST', '/quotes/1/refuse');
    assert.equal(refused.status, 200);
    const res = await request('POST', '/quotes/1/accept');
    assert.equal(res.status, 409);
    assert.deepEqual(res.body, { error: 'cannot accept a quote in status REFUSÉ' });
    assert.deepEqual((await request('GET', '/quotes/1')).body, refused.body);
    assertNoSale(dbPath);
  });
});

test('R6: a failed acceptance answers 500 and stores neither sale nor status', async (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await setup(request);
    const open = await openQuote(request);
    withDb(dbPath, (db) => db.exec(
      "CREATE TRIGGER block BEFORE UPDATE ON quotes BEGIN SELECT RAISE(ABORT, 'disk trouble'); END"));
    const res = await request('POST', '/quotes/1/accept');
    assert.equal(res.status, 500);
    assert.deepEqual(res.body, { error: 'could not accept the quote' });
    assert.match(logged.mock.calls[0].arguments[0], /could not accept the quote.*disk trouble/);
    assert.deepEqual((await request('GET', '/quotes/1')).body, open);
    assertNoSale(dbPath);
    withDb(dbPath, (db) => db.exec('DROP TRIGGER block'));
    assert.equal((await request('POST', '/quotes/1/accept')).status, 200);
  });
});

test('R6: accepting an unknown quote answers 404 and another method answers 405', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await setup(request);
    const open = await openQuote(request);
    for (const seg of ['999', '0', 'abc', '1.5']) {
      const res = await request('POST', `/quotes/${seg}/accept`);
      assert.equal(res.status, 404);
      assert.deepEqual(res.body, { error: `quote ${seg} not found` });
    }
    const res = await request('GET', '/quotes/1/accept');
    assert.equal(res.status, 405);
    assert.equal(res.allow, 'POST');
    assert.deepEqual((await request('GET', '/quotes/1')).body, open);
    assertNoSale(dbPath);
  });
});
