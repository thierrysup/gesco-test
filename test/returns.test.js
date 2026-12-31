'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createServer } = require('../src/server.js');

function tmpDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'returns-')), 'r.db');
}
function withDb(dbPath, fn) {
  const db = new DatabaseSync(dbPath);
  try { return fn(db); } finally { db.close(); }
}
const returnRows = (dbPath) =>
  withDb(dbPath, (db) => Number(db.prepare('SELECT COUNT(*) AS n FROM sale_returns').get().n));

// Runs fn on a server over a new database. A string body is sent as is.
async function withServer(fn) {
  const dbPath = tmpDb();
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
    return await fn(request, dbPath);
  } finally { await new Promise((r) => server.close(r)); }
}

async function post(request, url, body, status = 201) {
  const res = await request('POST', url, body);
  assert.equal(res.status, status, `POST ${url}: ${JSON.stringify(res.body)}`);
  return res.body;
}
// Customer 1, parts A and B with 20 in stock each.
async function setup(request) {
  await post(request, '/customers', { name: 'Awa', phone: '699123456', city: 'Douala' });
  for (const reference of ['A', 'B']) {
    await post(request, '/parts', { reference, designation: `Part ${reference}`, price: 5 });
    const adjustment = await post(request, `/parts/${reference}/stock/adjustments`,
      { quantity: 20, reason: 'AUTRE', comment: 'opening stock', author: 'Awa' });
    await post(request, `/stock-adjustments/${adjustment.id}/approve`, { author: 'Bello' }, 200);
  }
}
async function draftSale(request, quantity, partReference = 'A') {
  return (await post(request, '/sales', { customerId: 1, lines: [{ partReference, quantity }] })).id;
}
async function validatedSale(request, quantity, partReference = 'A') {
  const id = await draftSale(request, quantity, partReference);
  await post(request, `/sales/${id}/validate`, undefined, 200);
  return id;
}
const giveBack = (request, saleId, quantity, over = {}) => request('POST', `/sales/${saleId}/returns`,
  { partReference: 'A', quantity, reason: 'defective', ...over });
const stockOf = async (request, reference = 'A') => (await request('GET', `/parts/${reference}/stock`)).body;
const retours = (stock) => stock.movements.filter((m) => m.type === 'RETOUR');

test('R13: a return answers 201, raises the stock and stores one RETOUR movement', async () => {
  await withServer(async (request) => {
    await setup(request);
    const sale = await validatedSale(request, 5);
    assert.equal((await stockOf(request)).quantity, 15);
    const res = await giveBack(request, sale, 2, { partReference: ' A ', reason: '  defective  ' });
    assert.equal(res.status, 201);
    const { date, ...rest } = res.body;
    assert.deepEqual(rest, { id: 1, saleId: sale, partReference: 'A', quantity: 2, reason: 'defective' });
    assert.equal(new Date(date).toISOString(), date);
    const stock = await stockOf(request);
    assert.equal(stock.quantity, 17);
    assert.equal(retours(stock).length, 1);
    assert.equal(retours(stock)[0].quantity, 2);
    assert.equal(retours(stock)[0].saleId, sale);
    assert.equal((await request('GET', `/sales/${sale}`)).body.status, 'VALIDÉE');
  });
});

test('R14: earlier returns count towards the quantity sold', async () => {
  await withServer(async (request, dbPath) => {
    await setup(request);
    const sale = await validatedSale(request, 5);
    assert.equal((await giveBack(request, sale, 3)).status, 201);
    const before = await stockOf(request);
    const refused = await giveBack(request, sale, 3);
    assert.equal(refused.status, 409);
    assert.deepEqual(refused.body,
      { error: `quantity is too high: 2 of part A can still be returned on sale ${sale}` });
    assert.deepEqual(await stockOf(request), before);
    assert.equal(returnRows(dbPath), 1);
    assert.equal((await giveBack(request, sale, 2)).status, 201);
    assert.equal((await giveBack(request, sale, 1)).status, 409);
  });
});

test('R14: one return above the quantity sold answers 409 and stores nothing', async () => {
  await withServer(async (request, dbPath) => {
    await setup(request);
    const sale = await validatedSale(request, 5);
    const res = await giveBack(request, sale, 6);
    assert.equal(res.status, 409);
    assert.match(res.body.error, /5 of part A can still be returned/);
    assert.equal(returnRows(dbPath), 0);
    assert.equal((await stockOf(request)).quantity, 15);
  });
});

test('R14: the cap is per sale', async () => {
  await withServer(async (request) => {
    await setup(request);
    const first = await validatedSale(request, 3);
    const second = await validatedSale(request, 4);
    assert.equal((await giveBack(request, first, 3)).status, 201);
    assert.equal((await giveBack(request, second, 4)).status, 201);
  });
});

test('R14: two returns sent together give one 201 and one 409', async () => {
  await withServer(async (request) => {
    await setup(request);
    const sale = await validatedSale(request, 5);
    const answers = await Promise.all([giveBack(request, sale, 5), giveBack(request, sale, 5)]);
    assert.deepEqual(answers.map((a) => a.status).sort(), [201, 409]);
    assert.equal(retours(await stockOf(request)).length, 1);
  });
});

test('R13: a sale that is not validated answers 409 and stores nothing', async () => {
  await withServer(async (request, dbPath) => {
    await setup(request);
    const draft = await draftSale(request, 2);
    const cancelled = await draftSale(request, 2);
    withDb(dbPath, (db) => db.prepare("UPDATE sales SET status = 'ANNULÉE' WHERE id = ?").run(cancelled));
    for (const [sale, status] of [[draft, 'BROUILLON'], [cancelled, 'ANNULÉE']]) {
      const res = await giveBack(request, sale, 1);
      assert.equal(res.status, 409);
      assert.deepEqual(res.body, { error: `sale ${sale} cannot take a return, its status is ${status}` });
    }
    assert.equal(returnRows(dbPath), 0);
    assert.equal((await stockOf(request)).quantity, 20);
  });
});

test('R13: a part not in the sale answers 409, an unknown part or sale 404', async () => {
  await withServer(async (request, dbPath) => {
    await setup(request);
    const sale = await validatedSale(request, 2);
    for (const [seg, partReference, status, error] of [
      [sale, 'B', 409, `part B is not in sale ${sale}`],
      [sale, 'NOPE', 404, 'part NOPE not found'],
      ['999', 'A', 404, 'sale 999 not found'],
      ['abc', 'A', 404, 'sale abc not found'],
      ['0', 'A', 404, 'sale 0 not found'],
    ]) {
      const res = await giveBack(request, seg, 1, { partReference });
      assert.equal(res.status, status, `${seg} ${partReference}`);
      assert.deepEqual(res.body, { error });
    }
    assert.equal(returnRows(dbPath), 0);
  });
});

test('R13: an invalid return answers 400 naming the field and stores nothing', async () => {
  await withServer(async (request, dbPath) => {
    await setup(request);
    const sale = await validatedSale(request, 2);
    const good = { partReference: 'A', quantity: 1, reason: 'defective' };
    const cases = [['{', /JSON/], ['[]', /body/], ['null', /body/], ['"x"', /body/]];
    for (const quantity of [undefined, 0, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1]) {
      cases.push([{ ...good, quantity }, /quantity/]);
    }
    for (const field of ['reason', 'partReference']) {
      for (const value of [undefined, '   ', 7]) cases.push([{ ...good, [field]: value }, new RegExp(field)]);
    }
    for (const [body, error] of cases) {
      const res = await request('POST', `/sales/${sale}/returns`, body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.match(res.body.error, error);
    }
    assert.equal(returnRows(dbPath), 0);
  });
});

test('R13: a failed movement answers 500, logs the cause and stores nothing', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  await withServer(async (request, dbPath) => {
    await setup(request);
    const sale = await validatedSale(request, 2);
    withDb(dbPath, (db) => db.exec(`CREATE TRIGGER fail_return BEFORE INSERT ON stock_movements
      WHEN NEW.type = 'RETOUR' BEGIN SELECT RAISE(ABORT, 'boom'); END`));
    const res = await giveBack(request, sale, 1);
    assert.equal(res.status, 500);
    assert.deepEqual(res.body, { error: 'could not record the return' });
    assert.match(log.mock.calls[0].arguments[0], /could not record the return, check.*boom/);
    assert.equal(returnRows(dbPath), 0);
  });
});

test('R13: another method answers 405 with Allow', async () => {
  await withServer(async (request) => {
    for (const method of ['PUT', 'DELETE']) {
      const res = await request(method, '/sales/1/returns');
      assert.equal(res.status, 405, method);
      assert.match(res.allow, /POST/);
    }
  });
});

const returnsOf = (request, saleId) => request('GET', `/sales/${saleId}/returns`);

test('R15: a sale lists its own returns only, in the order recorded', async () => {
  await withServer(async (request) => {
    await setup(request);
    const a = (await post(request, '/sales',
      { customerId: 1, lines: [{ partReference: 'A', quantity: 5 }, { partReference: 'B', quantity: 5 }] })).id;
    await post(request, `/sales/${a}/validate`, undefined, 200);
    const b = await validatedSale(request, 5);
    const ofA = [];
    const ofB = [];
    for (const [sale, partReference, quantity, into] of [
      [a, 'B', 1, ofA], [b, 'A', 2, ofB], [a, 'A', 1, ofA], [b, 'A', 1, ofB], [a, 'B', 3, ofA],
    ]) {
      const res = await giveBack(request, sale, quantity, { partReference, reason: `reason ${quantity}` });
      assert.equal(res.status, 201);
      into.push(res.body);
    }
    for (const [sale, expected] of [[a, ofA], [b, ofB]]) {
      const res = await returnsOf(request, sale);
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, expected);
    }
  });
});

test('R15: a sale with no return answers an empty list', async () => {
  await withServer(async (request) => {
    await setup(request);
    for (const sale of [await validatedSale(request, 2), await draftSale(request, 2)]) {
      const res = await returnsOf(request, sale);
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, []);
    }
  });
});

test('R15: the returns of an unknown sale answer 404', async () => {
  await withServer(async (request) => {
    for (const seg of ['999', 'abc', '0']) {
      const res = await returnsOf(request, seg);
      assert.equal(res.status, 404, seg);
      assert.deepEqual(res.body, { error: `sale ${seg} not found` });
    }
  });
});

test('R15: the route allows GET and POST only', async () => {
  await withServer(async (request) => {
    const res = await request('DELETE', '/sales/1/returns');
    assert.equal(res.status, 405);
    assert.equal(res.allow, 'GET, POST');
    assert.deepEqual(res.body, { error: 'method not allowed, use GET or POST' });
  });
});

test('R15: the returns are still listed after a restart', async () => {
  await withServer(async (request, dbPath) => {
    await setup(request);
    const sale = await validatedSale(request, 5);
    assert.equal((await giveBack(request, sale, 2)).status, 201);
    const before = await returnsOf(request, sale);
    assert.equal(before.body.length, 1);
    const server = createServer({ dbPath });
    await new Promise((r) => server.listen(0, r));
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/sales/${sale}/returns`,
        { signal: AbortSignal.timeout(5000) });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), before.body);
    } finally { await new Promise((r) => server.close(r)); }
  });
});

test('R15: a failed read answers 500 and logs the cause', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  await withServer(async (request, dbPath) => {
    await setup(request);
    const sale = await validatedSale(request, 2);
    withDb(dbPath, (db) => db.exec('ALTER TABLE sale_returns RENAME COLUMN reason TO motive'));
    const res = await returnsOf(request, sale);
    assert.equal(res.status, 500);
    assert.deepEqual(res.body, { error: 'could not read the returns' });
    assert.match(log.mock.calls[0].arguments[0], /could not read the returns, check.*reason/);
  });
});
