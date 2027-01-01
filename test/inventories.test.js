'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createServer } = require('../src/server.js');

function tmpDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'inventories-')), 'i.db');
}
function withDb(dbPath, fn) {
  const db = new DatabaseSync(dbPath);
  try { return fn(db); } finally { db.close(); }
}
const count = (dbPath) =>
  withDb(dbPath, (db) => Number(db.prepare('SELECT COUNT(*) AS n FROM inventories').get().n));

async function withServer(dbPath, fn) {
  const server = createServer({ dbPath });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = async (method, url) => {
    const res = await fetch(base + url, { method, signal: AbortSignal.timeout(5000) });
    return { status: res.status, body: await res.json(), allow: res.headers.get('allow') };
  };
  try {
    return await fn(request);
  } finally { await new Promise((r) => server.close(r)); }
}

test('R12: an inventory is opened and read back', async () => {
  await withServer(tmpDb(), async (request) => {
    const opened = await request('POST', '/inventories');
    assert.equal(opened.status, 201);
    const { openedAt } = opened.body;
    assert.equal(new Date(openedAt).toISOString(), openedAt);
    assert.deepEqual(opened.body, { id: 1, status: 'OUVERT', openedAt, closedAt: null });
    const read = await request('GET', '/inventories/1');
    assert.equal(read.status, 200);
    assert.deepEqual(read.body, opened.body);
  });
});

test('R12: a second opening answers 409 and stores nothing, also after a restart', async () => {
  const dbPath = tmpDb();
  const assertRefused = async (request) => {
    const res = await request('POST', '/inventories');
    assert.equal(res.status, 409);
    assert.equal(res.body.error, 'an inventory is already open');
    assert.equal(count(dbPath), 1);
  };
  await withServer(dbPath, async (request) => {
    assert.equal((await request('POST', '/inventories')).status, 201);
    await assertRefused(request);
  });
  await withServer(dbPath, assertRefused);
});

test('R12: once the inventory is CLÔTURÉ a new one can be opened', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    assert.equal((await request('POST', '/inventories')).status, 201);
    const closedAt = '2027-01-02T10:00:00.000Z';
    withDb(dbPath, (db) => db.prepare("UPDATE inventories SET status = 'CLÔTURÉ', closed_at = ? WHERE id = 1")
      .run(closedAt));
    const next = await request('POST', '/inventories');
    assert.equal(next.status, 201);
    assert.equal(next.body.id, 2);
    const first = await request('GET', '/inventories/1');
    assert.equal(first.status, 200);
    assert.equal(first.body.status, 'CLÔTURÉ');
    assert.equal(first.body.closedAt, closedAt);
  });
});

test('an unknown or malformed inventory id answers 404', async () => {
  await withServer(tmpDb(), async (request) => {
    for (const id of ['99', '0', 'abc']) {
      const res = await request('GET', `/inventories/${id}`);
      assert.equal(res.status, 404);
      assert.equal(res.body.error, `inventory ${id} not found`);
    }
  });
});

test('a wrong method on the inventory routes answers 405', async () => {
  await withServer(tmpDb(), async (request) => {
    const list = await request('GET', '/inventories');
    assert.equal(list.status, 405);
    assert.equal(list.allow, 'POST');
    const remove = await request('DELETE', '/inventories/1');
    assert.equal(remove.status, 405);
    assert.equal(remove.allow, 'GET');
  });
});
