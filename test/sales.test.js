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
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sales-')), 's.db');
}
function withDb(dbPath, fn) {
  const db = new DatabaseSync(dbPath);
  try { return fn(db); } finally { db.close(); }
}
const count = (dbPath, table) =>
  withDb(dbPath, (db) => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n));
function assertNothingStored(dbPath) {
  assert.equal(count(dbPath, 'sales'), 0);
  assert.equal(count(dbPath, 'sale_lines'), 0);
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
  const res = await request('POST', `/parts/${reference}/prices`, { price, effectiveDate, author: 'gérant' });
  assert.equal(res.status, 201);
}
// One customer (id 1) and two parts: A costs 0.1 today (created at 5), B costs 0.2.
async function setup(request) {
  const res = await request('POST', '/customers', { name: 'Awa', phone: '699123456', city: 'Douala' });
  assert.equal(res.status, 201);
  await addPart(request, 'A', 5);
  await changePrice(request, 'A', 0.1, '2026-01-01');
  await addPart(request, 'B', 0.2);
}
const sale = (...lines) => ({
  customerId: 1,
  lines: lines.map(([partReference, quantity]) => ({ partReference, quantity })),
});

test('R9: a draft sale is created with the prices of the day and read back', async () => {
  await withServer(tmpDb(), async (request) => {
    await setup(request);
    const expected = {
      id: 1, customerId: 1, status: 'BROUILLON',
      lines: [
        { partReference: 'B', quantity: 1, unitPrice: 0.2, lineTotal: 0.2 },
        { partReference: 'A', quantity: 1, unitPrice: 0.1, lineTotal: 0.1 },
      ],
      total: 0.3,
    };
    const created = await request('POST', '/sales', sale([' B ', 1], ['A', 1]));
    assert.equal(created.status, 201);
    assert.deepEqual(created.body, expected);
    const read = await request('GET', '/sales/1');
    assert.equal(read.status, 200);
    assert.deepEqual(read.body, expected);
  });
});

test('R9: a sale keeps its price after a later change, also after a restart', async () => {
  const dbPath = tmpDb();
  let first;
  await withServer(dbPath, async (request) => {
    await setup(request);
    await changePrice(request, 'A', 99, '2999-01-01');
    const created = await request('POST', '/sales', sale(['A', 3]));
    assert.equal(created.status, 201);
    first = created.body;
    assert.equal(first.lines[0].unitPrice, 0.1);
    assert.equal(first.total, 0.3);
    await changePrice(request, 'A', 7, today());
    assert.deepEqual((await request('GET', '/sales/1')).body, first);
    const second = await request('POST', '/sales', sale(['A', 3]));
    assert.equal(second.status, 201);
    assert.equal(second.body.id, 2);
    assert.equal(second.body.lines[0].unitPrice, 7);
    assert.equal(second.body.total, 21);
  });
  await withServer(dbPath, async (request) => {
    const read = await request('GET', '/sales/1');
    assert.equal(read.status, 200);
    assert.deepEqual(read.body, first);
  });
});

test('R9: an unknown customer or part answers 404 and stores nothing', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await setup(request);
    const cases = [
      [{ ...sale(['A', 1]), customerId: 999 }, 'customer 999 not found'],
      [sale(['NOPE', 1]), 'part NOPE not found'],
      [sale(['A', 1], ['NOPE', 1]), 'part NOPE not found'],
    ];
    for (const [body, error] of cases) {
      const res = await request('POST', '/sales', body);
      assert.equal(res.status, 404);
      assert.deepEqual(res.body, { error });
    }
    assertNothingStored(dbPath);
  });
});

test('R9: an invalid sale answers 400 naming the field and stores nothing', async () => {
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
      [{ ...ok, lines: [line, 'A'] }, /^lines\[1\] /],
      [{ ...ok, lines: [{ quantity: 1 }] }, /^lines\[0\]\.partReference/],
      [{ ...ok, lines: [{ ...line, partReference: '  ' }] }, /^lines\[0\]\.partReference/],
      [{ ...ok, lines: [{ ...line, partReference: 12 }] }, /^lines\[0\]\.partReference/],
      ...[undefined, 0, -1, 1.5, '1', MAX + 1].map(
        (quantity) => [{ ...ok, lines: [{ ...line, quantity }] }, /^lines\[0\]\.quantity/]),
    ];
    for (const [body, error] of cases) {
      const res = await request('POST', '/sales', body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.match(res.body.error, error);
    }
    assertNothingStored(dbPath);
  });
});

test('R9: the same part twice answers 400 and stores nothing', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await setup(request);
    const res = await request('POST', '/sales', sale(['A', 1], [' A ', 2]));
    assert.equal(res.status, 400);
    assert.match(res.body.error, /part A appears twice/);
    assertNothingStored(dbPath);
  });
});

test('R9: a total above the safe integer range in cents answers 400, the limit is accepted', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await setup(request);
    await addPart(request, 'CENT', 0.01);
    await addPart(request, 'CENT2', 0.01);
    for (const body of [sale(['B', MAX]), sale(['CENT', MAX], ['CENT2', 1])]) {
      const res = await request('POST', '/sales', body);
      assert.equal(res.status, 400);
      assert.match(res.body.error, /total is too large/);
    }
    assertNothingStored(dbPath);
    const res = await request('POST', '/sales', sale(['CENT', MAX - 1], ['CENT2', 1]));
    assert.equal(res.status, 201);
    assert.equal(res.body.total, MAX / 100);
  });
});

test('R9: a draft sale leaves the stock unchanged', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await setup(request);
    const before = await request('GET', '/parts/A/stock');
    assert.equal(before.status, 200);
    assert.equal((await request('POST', '/sales', sale(['A', 4]))).status, 201);
    assert.deepEqual((await request('GET', '/parts/A/stock')).body, before.body);
    assert.equal(count(dbPath, 'stock_movements'), 0);
  });
});

test('R9: the sales table accepts the three statuses and no other', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await setup(request);
    assert.equal((await request('POST', '/sales', sale(['A', 1]))).status, 201);
  });
  withDb(dbPath, (db) => {
    const update = db.prepare('UPDATE sales SET status = ? WHERE id = 1');
    for (const status of ['VALIDÉE', 'ANNULÉE', 'BROUILLON']) assert.equal(update.run(status).changes, 1);
    assert.throws(() => update.run('PAYÉE'), /CHECK constraint failed/);
  });
});

test('R9: wrong methods, unknown sales and other URLs', async () => {
  await withServer(tmpDb(), async (request) => {
    await setup(request);
    assert.equal((await request('POST', '/sales', sale(['A', 1]))).status, 201);
    for (const [method, url, allow] of [
      ['DELETE', '/sales', 'GET, POST'],
      ['POST', '/sales/1', 'GET'], ['DELETE', '/sales/1', 'GET'],
    ]) {
      const res = await request(method, url);
      assert.equal(res.status, 405, `${method} ${url}`);
      assert.equal(res.allow, allow);
    }
    for (const seg of ['999', 'abc', '0']) {
      const res = await request('GET', `/sales/${seg}`);
      assert.equal(res.status, 404);
      assert.deepEqual(res.body, { error: `sale ${seg} not found` });
    }
    const returns = await request('GET', '/sales/1/returns');
    assert.equal(returns.status, 404);
    assert.deepEqual(returns.body, { error: 'not found' });
  });
});

const emptySummary = { total: 0, byStatus: { BROUILLON: 0, VALIDÉE: 0, ANNULÉE: 0 }, validatedTotal: 0 };
// The validate and cancel routes are not used: the status is written directly.
const setStatus = (dbPath, id, status) =>
  withDb(dbPath, (db) => db.prepare('UPDATE sales SET status = ? WHERE id = ?').run(status, id));
async function addSales(request, ...bodies) {
  for (const body of bodies) assert.equal((await request('POST', '/sales', body)).status, 201);
}

test('R18: the summary of an empty database gives every status at zero', async () => {
  await withServer(tmpDb(), async (request) => {
    const res = await request('GET', '/sales/summary');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, emptySummary);
  });
});

test('R18: drafts are counted and add nothing to the validated amount', async () => {
  await withServer(tmpDb(), async (request) => {
    await setup(request);
    await addSales(request, sale(['A', 1]), sale(['B', 2]));
    const res = await request('GET', '/sales/summary');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, {
      total: 2, byStatus: { BROUILLON: 2, VALIDÉE: 0, ANNULÉE: 0 }, validatedTotal: 0,
    });
  });
});

test('R18: the summary counts each status and adds up the validated sales only, at their sale price', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await setup(request);
    // Validated: 0.1 + 0.2, then 3 x 0.1. A floating sum would give 0.6000000000000001.
    await addSales(request, sale(['A', 1], ['B', 1]), sale(['A', 3]), sale(['B', 5]), sale(['A', 7]));
    setStatus(dbPath, 1, 'VALIDÉE');
    setStatus(dbPath, 2, 'VALIDÉE');
    setStatus(dbPath, 3, 'ANNULÉE');
    const expected = {
      total: 4, byStatus: { BROUILLON: 1, VALIDÉE: 2, ANNULÉE: 1 }, validatedTotal: 0.6,
    };
    const res = await request('GET', '/sales/summary');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, expected);
    await changePrice(request, 'A', 99, today());
    assert.deepEqual((await request('GET', '/sales/summary')).body, expected);
  });
});

test('R18: the summary route takes GET only and leaves the sale read alone', async () => {
  await withServer(tmpDb(), async (request) => {
    await setup(request);
    await addSales(request, sale(['A', 1]));
    for (const method of ['POST', 'DELETE']) {
      const res = await request(method, '/sales/summary');
      assert.equal(res.status, 405, method);
      assert.equal(res.allow, 'GET');
    }
    assert.equal((await request('GET', '/sales/summary')).status, 200);
    assert.equal((await request('GET', '/sales/summary?x=1')).status, 404);
    assert.equal((await request('GET', '/sales/1')).status, 200);
  });
});

test('R18: an unreadable store answers 500, logs the cause and keeps serving', async (t) => {
  const dbPath = tmpDb();
  const log = t.mock.method(console, 'error', () => {});
  await withServer(dbPath, async (request) => {
    withDb(dbPath, (db) => db.exec('ALTER TABLE sales RENAME TO sales_gone'));
    for (let i = 0; i < 2; i++) {
      const res = await request('GET', '/sales/summary');
      assert.equal(res.status, 500);
      assert.deepEqual(res.body, { error: 'could not read the sales summary' });
    }
    assert.match(log.mock.calls[0].arguments[0], /could not read the sales summary.*no such table/);
// R11: POST /sales/:id/cancel
test('R11: a draft sale is cancelled without any stock movement', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await setup(request);
    const created = await request('POST', '/sales', sale(['A', 4], ['B', 1]));
    assert.equal(created.status, 201);
    const stock = await request('GET', '/parts/A/stock');
    assert.equal(stock.status, 200);
    const movements = count(dbPath, 'stock_movements');
    const cancelled = { ...created.body, status: 'ANNULÉE' };
    const res = await request('POST', '/sales/1/cancel');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, cancelled);
    assert.deepEqual((await request('GET', '/sales/1')).body, cancelled);
    assert.equal(count(dbPath, 'stock_movements'), movements);
    assert.deepEqual((await request('GET', '/parts/A/stock')).body, stock.body);
  });
});

test('R11: a validated sale cannot be cancelled and is unchanged', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await setup(request);
    const created = await request('POST', '/sales', sale(['A', 1]));
    assert.equal(created.status, 201);
    withDb(dbPath, (db) => db.prepare("UPDATE sales SET status = 'VALIDÉE' WHERE id = 1").run());
    const res = await request('POST', '/sales/1/cancel');
    assert.equal(res.status, 409);
    assert.deepEqual(res.body, { error: 'cannot cancel a sale in status VALIDÉE' });
    assert.deepEqual((await request('GET', '/sales/1')).body, { ...created.body, status: 'VALIDÉE' });
  });
});

test('R11: a cancelled sale cannot be cancelled again and is unchanged', async () => {
  await withServer(tmpDb(), async (request) => {
    await setup(request);
    assert.equal((await request('POST', '/sales', sale(['A', 1]))).status, 201);
    const first = await request('POST', '/sales/1/cancel');
    assert.equal(first.status, 200);
    const second = await request('POST', '/sales/1/cancel');
    assert.equal(second.status, 409);
    assert.deepEqual(second.body, { error: 'cannot cancel a sale in status ANNULÉE' });
    assert.deepEqual((await request('GET', '/sales/1')).body, first.body);
  });
});

test('R11: cancelling an unknown sale answers 404, another method 405', async () => {
  await withServer(tmpDb(), async (request) => {
    await setup(request);
    assert.equal((await request('POST', '/sales', sale(['A', 1]))).status, 201);
    for (const seg of ['999', 'abc', '0']) {
      const res = await request('POST', `/sales/${seg}/cancel`);
      assert.equal(res.status, 404);
      assert.deepEqual(res.body, { error: `sale ${seg} not found` });
    }
    const res = await request('GET', '/sales/1/cancel');
    assert.equal(res.status, 405);
    assert.equal(res.allow, 'POST');
    assert.equal((await request('GET', '/sales/1')).body.status, 'BROUILLON');
const byStatus = (status) => `/sales?status=${encodeURIComponent(status)}`;

test('R12: with no sale the list is empty, filtered or not', async () => {
  await withServer(tmpDb(), async (request) => {
    for (const url of ['/sales', byStatus('BROUILLON')]) {
      const res = await request('GET', url);
      assert.equal(res.status, 200, url);
      assert.deepEqual(res.body, [], url);
    }
  });
});

test('R12: sales are listed by number, each as read alone, and filtered by status', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await setup(request);
    const other = await request('POST', '/customers', { name: 'Bello', phone: '677000111', city: 'Garoua' });
    assert.equal(other.status, 201);
    for (const body of [
      sale(['A', 1]), { ...sale(['B', 2]), customerId: 2 }, sale(['B', 1], ['A', 3]),
      { ...sale(['A', 2]), customerId: 2 }, sale(['B', 4]),
    ]) {
      assert.equal((await request('POST', '/sales', body)).status, 201);
    }
    const emptyStatus = await request('GET', byStatus('ANNULÉE'));
    assert.equal(emptyStatus.status, 200);
    assert.deepEqual(emptyStatus.body, []);
    // The validate and cancel routes are other stages: write the statuses directly.
    withDb(dbPath, (db) => {
      const update = db.prepare('UPDATE sales SET status = ? WHERE id = ?');
      for (const [status, id] of [['VALIDÉE', 2], ['VALIDÉE', 4], ['ANNULÉE', 3]]) update.run(status, id);
    });
    const all = [];
    for (let id = 1; id <= 5; id++) all.push((await request('GET', `/sales/${id}`)).body);
    for (const [url, ids] of [
      ['/sales', [1, 2, 3, 4, 5]],
      [byStatus('BROUILLON'), [1, 5]],
      [byStatus('VALIDÉE'), [2, 4]],
      [byStatus('ANNULÉE'), [3]],
    ]) {
      const res = await request('GET', url);
      assert.equal(res.status, 200, url);
      assert.deepEqual(res.body, ids.map((id) => all[id - 1]), url);
    }
  });
});

test('R12: an unknown status answers 400, a query without status is not claimed', async () => {
  await withServer(tmpDb(), async (request) => {
    for (const status of ['', 'VALIDEE', 'brouillon', 'X']) {
      const res = await request('GET', `/sales?status=${status}`);
      assert.equal(res.status, 400, status);
      assert.deepEqual(res.body, { error: 'status must be one of BROUILLON, VALIDÉE, ANNULÉE' });
    }
    const res = await request('GET', '/sales?x=1');
    assert.equal(res.status, 404);
    assert.deepEqual(res.body, { error: 'not found' });
  });
});

test('R12: a failed read of the list answers 500', async (t) => {
  const dbPath = tmpDb();
  const log = t.mock.method(console, 'error', () => {});
  await withServer(dbPath, async (request) => {
    await setup(request);
    assert.equal((await request('POST', '/sales', sale(['A', 1]))).status, 201);
    withDb(dbPath, (db) => db.exec('DROP TABLE sale_lines'));
    const res = await request('GET', '/sales');
    assert.equal(res.status, 500);
    assert.deepEqual(res.body, { error: 'could not read the sales' });
    assert.match(log.mock.calls[0].arguments[0], /could not read the sales, check/);
  });
});

// R17: statuses are written by SQL, the history only reads them.
function setStatus(dbPath, id, status) {
  withDb(dbPath, (db) => db.prepare('UPDATE sales SET status = ? WHERE id = ?').run(status, id));
}
async function addCustomer(request, name, phone) {
  const res = await request('POST', '/customers', { name, phone, city: 'Douala' });
  assert.equal(res.status, 201);
  return res.body.id;
}
async function addSale(request, customerId, ...lines) {
  const res = await request('POST', '/sales', { ...sale(...lines), customerId });
  assert.equal(res.status, 201);
  return res.body.id;
}

test('R17: the history lists every sale of the customer and totals the validated ones only', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await setup(request);
    const other = await addCustomer(request, 'Bello', '677000000');
    await addSale(request, 1, ['A', 1]);
    await addSale(request, 1, ['B', 5]);
    await addSale(request, other, ['B', 7]);
    await addSale(request, 1, ['B', 1]);
    await addSale(request, 1, ['A', 9]);
    for (const [id, status] of [[1, 'VALIDÉE'], [3, 'VALIDÉE'], [4, 'VALIDÉE'], [5, 'ANNULÉE']]) {
      setStatus(dbPath, id, status);
    }
    const sales = [];
    for (const id of [1, 2, 4, 5]) sales.push((await request('GET', `/sales/${id}`)).body);
    const res = await request('GET', '/customers/1/sales');
    assert.equal(res.status, 200);
    // 0.1 + 0.2: a sum of the euro totals would give 0.30000000000000004.
    assert.deepEqual(res.body, { customerId: 1, sales, validatedTotal: 0.3 });
  });
});

test('R17: no sale gives an empty history, no validated sale a total of 0', async () => {
  await withServer(tmpDb(), async (request) => {
    await setup(request);
    const other = await addCustomer(request, 'Bello', '677000000');
    await addSale(request, 1, ['A', 2]);
    const none = await request('GET', `/customers/${other}/sales`);
    assert.equal(none.status, 200);
    assert.deepEqual(none.body, { customerId: other, sales: [], validatedTotal: 0 });
    const draft = await request('GET', '/customers/1/sales');
    assert.equal(draft.status, 200);
    assert.deepEqual(draft.body,
      { customerId: 1, sales: [(await request('GET', '/sales/1')).body], validatedTotal: 0 });
  });
});

test('R17: an unknown customer answers 404, another method 405', async () => {
  await withServer(tmpDb(), async (request) => {
    await setup(request);
    for (const seg of ['999', 'abc', '0']) {
      const res = await request('GET', `/customers/${seg}/sales`);
      assert.equal(res.status, 404);
      assert.deepEqual(res.body, { error: `customer ${seg} not found` });
    }
    for (const method of ['POST', 'DELETE']) {
      const res = await request(method, '/customers/1/sales');
      assert.equal(res.status, 405, method);
      assert.equal(res.allow, 'GET');
    }
  });
});

test('R17: a read failure answers 500 and leaves no transaction open', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await setup(request);
    withDb(dbPath, (db) => db.exec('DROP TABLE sale_lines'));
    const res = await request('GET', '/customers/1/sales');
    assert.equal(res.status, 500);
    assert.deepEqual(res.body, { error: 'could not read the sales' });
    // A transaction left open would make the next BEGIN fail with a 500.
    assert.equal((await request('GET', '/customers/999/sales')).status, 404);
  });
});

// Puts stock on a part: an adjustment declared, then approved by another person.
async function addStock(request, reference, quantity) {
  const declared = await request('POST', `/parts/${reference}/stock/adjustments`,
    { quantity, reason: 'AUTRE', comment: 'opening stock', author: 'Awa' });
  assert.equal(declared.status, 201);
  const approved = await request('POST', `/stock-adjustments/${declared.body.id}/approve`, { author: 'Bello' });
  assert.equal(approved.status, 200);
}
const stockOf = async (request, reference) => (await request('GET', `/parts/${reference}/stock`)).body;
const salesOf = async (request, reference) =>
  (await stockOf(request, reference)).movements.filter((m) => m.type === 'VENTE');

// Parts A (stock 5) and B (stock 3), and a draft sale 1 taking the given quantities.
async function draft(request, quantityA, quantityB) {
  await setup(request);
  await addStock(request, 'A', 5);
  await addStock(request, 'B', 3);
  assert.equal((await request('POST', '/sales', sale(['A', quantityA], ['B', quantityB]))).status, 201);
}

// Sale 1 is in the given status, and no sale movement exists.
async function assertNotValidated(dbPath, request, status = 'BROUILLON') {
  assert.equal((await request('GET', '/sales/1')).body.status, status);
  for (const [reference, quantity] of [['A', 5], ['B', 3]]) {
    assert.equal((await stockOf(request, reference)).quantity, quantity, reference);
    assert.deepEqual(await salesOf(request, reference), [], reference);
  }
}

test('R10: validating a draft lowers the stock, one VENTE movement per line', async () => {
  await withServer(tmpDb(), async (request) => {
    await draft(request, 2, 3);
    const before = (await request('GET', '/sales/1')).body;
    const res = await request('POST', '/sales/1/validate');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { ...before, status: 'VALIDÉE' });
    assert.deepEqual((await request('GET', '/sales/1')).body, res.body);
    for (const [reference, left, sold] of [['A', 3, -2], ['B', 0, -3]]) {
      assert.equal((await stockOf(request, reference)).quantity, left, reference);
      assert.deepEqual((await salesOf(request, reference)).map((m) => [m.quantity, m.saleId]), [[sold, 1]], reference);
    }
  });
});

test('R10: one line short of stock answers 409 naming the part and changes nothing', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await draft(request, 2, 4);
    const res = await request('POST', '/sales/1/validate');
    assert.equal(res.status, 409);
    assert.deepEqual(res.body, { error: 'not enough stock of part B to validate sale 1' });
    await assertNotValidated(dbPath, request);
  });
});

test('R10: a validated sale is not validated again', async () => {
  await withServer(tmpDb(), async (request) => {
    await draft(request, 2, 1);
    assert.equal((await request('POST', '/sales/1/validate')).status, 200);
    const res = await request('POST', '/sales/1/validate');
    assert.equal(res.status, 409);
    assert.deepEqual(res.body, { error: 'sale 1 cannot be validated, its status is VALIDÉE' });
    assert.equal((await salesOf(request, 'A')).length, 1);
    assert.equal((await stockOf(request, 'A')).quantity, 3);
  });
});

test('R10: a cancelled sale answers 409 and nothing moves', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    await draft(request, 2, 1);
    setStatus(dbPath, 1, 'ANNULÉE');
    const res = await request('POST', '/sales/1/validate');
    assert.equal(res.status, 409);
    assert.deepEqual(res.body, { error: 'sale 1 cannot be validated, its status is ANNULÉE' });
    await assertNotValidated(dbPath, request, 'ANNULÉE');
  });
});

test('R10: an unknown sale answers 404, another method 405', async () => {
  await withServer(tmpDb(), async (request) => {
    for (const seg of ['999', 'abc', '0']) {
      const res = await request('POST', `/sales/${seg}/validate`);
      assert.equal(res.status, 404);
      assert.deepEqual(res.body, { error: `sale ${seg} not found` });
    }
    const res = await request('GET', '/sales/1/validate');
    assert.equal(res.status, 405);
    assert.equal(res.allow, 'POST');
  });
});

test('R10: a failed write answers 500 and leaves the sale a draft with no movement', async (t) => {
  const dbPath = tmpDb();
  const log = t.mock.method(console, 'error', () => {});
  await withServer(dbPath, async (request) => {
    await draft(request, 2, 1);
    // Aborts the movement of the second line, after the first one is written.
    withDb(dbPath, (db) => db.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON stock_movements
      WHEN NEW.sale_line_id = 2 BEGIN SELECT RAISE(ABORT, 'boom'); END`));
    const res = await request('POST', '/sales/1/validate');
    assert.equal(res.status, 500);
    assert.deepEqual(res.body, { error: 'could not validate the sale' });
    assert.match(log.mock.calls[0].arguments[0], /could not validate the sale, check/);
    await assertNotValidated(dbPath, request);
  });
});
