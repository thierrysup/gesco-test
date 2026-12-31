'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createServer } = require('../src/server.js');

function tmpDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'locations-')), 'l.db');
}

// The timeout makes a request left unanswered fail instead of hanging.
async function request(method, url, raw) {
  const res = await fetch(url, {
    method,
    headers: raw === undefined ? {} : { 'Content-Type': 'application/json' },
    body: raw,
    signal: AbortSignal.timeout(5000),
  });
  return { status: res.status, body: await res.json(), allow: res.headers.get('allow') };
}

// Runs fn on a server over dbPath, with helpers on /locations.
async function withServer(dbPath, fn) {
  const server = createServer({ dbPath });
  await new Promise((r) => server.listen(0, r));
  const url = `http://127.0.0.1:${server.address().port}/locations`;
  const api = {
    url,
    post: (body) => request('POST', url, JSON.stringify(body)),
    postRaw: (raw) => request('POST', url, raw),
    list: async (query = '') => {
      const res = await request('GET', url + query);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body;
    },
  };
  try {
    return await fn(api);
  } finally { await new Promise((r) => server.close(r)); }
}

async function expectStored(api, code, label) {
  const res = await api.post({ code, label });
  assert.deepEqual([res.status, res.body], [201, { code, label }]);
}

test('R3: POST answers 201 with the trimmed code and label', async () => {
  await withServer(tmpDb(), async (api) => {
    const res = await api.post({ code: '  A-01 ', label: ' Étagère du fond ' });
    assert.equal(res.status, 201);
    assert.deepEqual(res.body, { code: 'A-01', label: 'Étagère du fond' });
    assert.deepEqual(await api.list(), [{ code: 'A-01', label: 'Étagère du fond' }]);
  });
});

test('R3: GET answers [] when there is no location', async () => {
  await withServer(tmpDb(), async (api) => {
    assert.deepEqual(await api.list(), []);
  });
});

test('R3: GET lists by code in binary order, with or without a query string', async () => {
  await withServer(tmpDb(), async (api) => {
    for (const code of ['b1', 'É1', 'A2', 'A10']) await expectStored(api, code, `Bac ${code}`);
    const expected = ['A10', 'A2', 'b1', 'É1'].map((code) => ({ code, label: `Bac ${code}` }));
    assert.deepEqual(await api.list(), expected);
    assert.deepEqual(await api.list('?x=1'), expected);
  });
});

test('R3: a code already used answers 409, ignoring case, accented form and spaces', async () => {
  await withServer(tmpDb(), async (api) => {
    const code = 'é-1'.normalize('NFC');
    await expectStored(api, code, 'Premier');
    for (const again of [code, 'É-1', code.normalize('NFD'), 'É-1'.normalize('NFD'), `  ${code} `]) {
      const res = await api.post({ code: again, label: 'Second' });
      assert.equal(res.status, 409, JSON.stringify(again));
      assert.deepEqual(res.body,
        { error: `location code ${again.trim()} already used, choose another code` });
    }
    assert.deepEqual(await api.list(), [{ code, label: 'Premier' }]);
  });
});

test('R3: an invalid body answers 400 and stores nothing', async () => {
  await withServer(tmpDb(), async (api) => {
    const bodies = ['{', '', 'null', '[]', '"A1"', '{}',
      ...[undefined, 1, null, '', '   '].flatMap((bad) => [
        JSON.stringify({ code: bad, label: 'Bac' }),
        JSON.stringify({ code: 'A1', label: bad }),
      ])];
    for (const raw of bodies) {
      const res = await api.postRaw(raw);
      assert.equal(res.status, 400, `${raw}: ${JSON.stringify(res.body)}`);
      assert.equal(typeof res.body.error, 'string');
    }
    assert.deepEqual(await api.list(), []);
  });
});

test('R3: another method answers 405 with Allow', async () => {
  await withServer(tmpDb(), async (api) => {
    for (const method of ['PUT', 'DELETE']) {
      assert.deepEqual(await request(method, api.url),
        { status: 405, body: { error: 'method not allowed, use GET or POST' }, allow: 'GET, POST' });
    }
  });
});

test('R3: a location is kept, and its code refused, after a restart', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, (api) => expectStored(api, 'A1', 'Bac'));
  await withServer(dbPath, async (api) => {
    assert.equal((await api.post({ code: 'a1', label: 'Autre' })).status, 409);
    assert.deepEqual(await api.list(), [{ code: 'A1', label: 'Bac' }]);
  });
});

test('R3: a storage failure answers 500 and logs the cause', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const dbPath = tmpDb();
  await withServer(dbPath, async (api) => {
    const db = new DatabaseSync(dbPath);
    try { db.exec('DROP TABLE locations'); } finally { db.close(); }
    const stored = await api.post({ code: 'A1', label: 'Bac' });
    assert.deepEqual([stored.status, stored.body], [500, { error: 'could not store the location' }]);
    const read = await request('GET', api.url);
    assert.deepEqual([read.status, read.body], [500, { error: 'could not read the locations' }]);
    assert.equal(log.mock.callCount(), 2);
    for (const call of log.mock.calls) assert.match(call.arguments[0], /check the locations table/);
  });
});
