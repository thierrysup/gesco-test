'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('../src/server.js');

function tmpDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'categories-')), 'c.db');
}

// Runs fn on a server over dbPath. body is sent as is when it is a string, so that a
// test can send invalid JSON. The timeout makes an unanswered request fail.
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
    await fn(request);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

async function add(request, name) {
  const res = await request('POST', '/categories', { name });
  assert.equal(res.status, 201, `${name}: ${JSON.stringify(res.body)}`);
  return res.body;
}

async function list(request, url = '/categories') {
  const res = await request('GET', url);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
}

test('POST /categories answers 201 with the id and the trimmed name', async () => {
  await withServer(tmpDb(), async (request) => {
    const created = await add(request, '  Freinage  ');
    assert.ok(Number.isInteger(created.id));
    assert.deepEqual(created, { id: created.id, name: 'Freinage' });
  });
});

test('GET /categories answers an empty list on an empty database', async () => {
  await withServer(tmpDb(), async (request) => {
    assert.deepEqual(await list(request), []);
  });
});

test('GET /categories lists all categories by name in French order', async () => {
  await withServer(tmpDb(), async (request) => {
    const zinc = await add(request, 'zinc');
    const freins = await add(request, 'Freins');
    const eclairage = await add(request, 'Éclairage');
    const batterie = await add(request, 'batterie');
    const expected = [batterie, eclairage, freins, zinc];
    assert.deepEqual(await list(request), expected);
    assert.deepEqual(await list(request, '/categories?x=1'), expected);
  });
});

test('a name already used answers 409, ignoring case, accented form and spaces', async () => {
  await withServer(tmpDb(), async (request) => {
    const first = await add(request, 'Éclairage');
    const names = ['Éclairage', 'éclairage', 'ÉCLAIRAGE', 'Éclairage'.normalize('NFD'), '  éclairage '];
    for (const name of names) {
      const res = await request('POST', '/categories', { name });
      assert.equal(res.status, 409, `${JSON.stringify(name)}: ${JSON.stringify(res.body)}`);
      assert.match(res.body.error, /already exists/);
    }
    assert.deepEqual(await list(request), [first]);
  });
});

test('POST /categories answers 400 to a bad body and stores nothing', async () => {
  await withServer(tmpDb(), async (request) => {
    const bodies = ['{', 'null', '[]', '"Freins"', {}, { name: 12 }, { name: '' }, { name: '   ' }];
    for (const body of bodies) {
      const res = await request('POST', '/categories', body);
      assert.equal(res.status, 400, `${JSON.stringify(body)}: ${JSON.stringify(res.body)}`);
    }
    assert.deepEqual(await list(request), []);
  });
});

test('another method on /categories answers 405 with the allowed ones', async () => {
  await withServer(tmpDb(), async (request) => {
    for (const method of ['PUT', 'DELETE']) {
      const res = await request(method, '/categories');
      assert.equal(res.status, 405, method);
      assert.equal(res.allow, 'GET, POST');
    }
  });
});

test('categories and their unique names survive a restart', async () => {
  const dbPath = tmpDb();
  let created;
  await withServer(dbPath, async (request) => {
    created = await add(request, 'Éclairage');
  });
  await withServer(dbPath, async (request) => {
    assert.deepEqual(await list(request), [created]);
    assert.equal((await request('POST', '/categories', { name: 'éclairage' })).status, 409);
  });
});
