'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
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

async function addPart(request, reference) {
  const res = await request('POST', '/parts', { reference, designation: 'Ampoule', price: 4.5 });
  assert.equal(res.status, 201, `${reference}: ${JSON.stringify(res.body)}`);
  return res.body;
}

async function assign(request, reference, category) {
  const res = await request('PUT', `/parts/${reference}/category`, { categoryId: category.id });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body, { reference, category });
}

async function assertCategory(request, reference, category) {
  const res = await request('GET', `/parts/${reference}/category`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body, { reference, category });
}

async function assertNoCategory(request, reference) {
  const res = await request('GET', `/parts/${reference}/category`);
  assert.equal(res.status, 404, JSON.stringify(res.body));
  assert.equal(res.body.error, `part ${reference} has no category`);
}

test('PUT gives a part its category and GET reads it', async () => {
  await withServer(tmpDb(), async (request) => {
    await addPart(request, 'A1');
    const eclairage = await add(request, 'Éclairage');
    await assign(request, 'A1', eclairage);
    await assertCategory(request, 'A1', eclairage);
  });
});

test('a second PUT replaces the category, which survives a restart', async () => {
  const dbPath = tmpDb();
  let freins;
  await withServer(dbPath, async (request) => {
    await addPart(request, 'A1');
    const eclairage = await add(request, 'Éclairage');
    freins = await add(request, 'Freins');
    await assign(request, 'A1', eclairage);
    await assign(request, 'A1', freins);
    await assertCategory(request, 'A1', freins);
  });
  await withServer(dbPath, async (request) => {
    await assertCategory(request, 'A1', freins);
  });
});

test('a part with no category answers 404 on GET', async () => {
  await withServer(tmpDb(), async (request) => {
    await addPart(request, 'A1');
    await assertNoCategory(request, 'A1');
  });
});

test('an unknown part answers 404 naming it on GET and PUT', async () => {
  await withServer(tmpDb(), async (request) => {
    const freins = await add(request, 'Freins');
    for (const [method, body] of [['GET'], ['PUT', { categoryId: freins.id }]]) {
      const res = await request(method, '/parts/NOPE/category', body);
      assert.equal(res.status, 404, `${method}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.error, 'reference NOPE not found');
    }
  });
});

test('an unknown category answers 404 naming it and stores nothing', async () => {
  await withServer(tmpDb(), async (request) => {
    await addPart(request, 'A1');
    await addPart(request, 'B2');
    const freins = await add(request, 'Freins');
    await assign(request, 'B2', freins);
    for (const reference of ['A1', 'B2']) {
      const res = await request('PUT', `/parts/${reference}/category`, { categoryId: 999 });
      assert.equal(res.status, 404, JSON.stringify(res.body));
      assert.equal(res.body.error, 'category 999 not found');
    }
    await assertNoCategory(request, 'A1');
    await assertCategory(request, 'B2', freins);
  });
});

test('PUT answers 400 to a bad body and keeps the stored category', async () => {
  await withServer(tmpDb(), async (request) => {
    await addPart(request, 'A1');
    const freins = await add(request, 'Freins');
    await assign(request, 'A1', freins);
    const bodies = ['{', 'null', '[]', '1', {}, ...[0, -1, 1.5, '1', null, 9007199254740992]
      .map((categoryId) => ({ categoryId }))];
    for (const body of bodies) {
      const res = await request('PUT', '/parts/A1/category', body);
      assert.equal(res.status, 400, `${JSON.stringify(body)}: ${JSON.stringify(res.body)}`);
    }
    await assertCategory(request, 'A1', freins);
  });
});

test('another method on the category of a part answers 405 with the allowed ones', async () => {
  await withServer(tmpDb(), async (request) => {
    await addPart(request, 'A1');
    for (const method of ['DELETE', 'POST']) {
      const res = await request(method, '/parts/A1/category');
      assert.equal(res.status, 405, method);
      assert.equal(res.allow, 'GET, PUT');
    }
  });
});

test('an encoded reference works, and GET /parts/:reference is unchanged', async () => {
  await withServer(tmpDb(), async (request) => {
    const part = await addPart(request, 'AB 12');
    const freins = await add(request, 'Freins');
    const expected = { reference: 'AB 12', category: freins };
    const put = await request('PUT', '/parts/AB%2012/category', { categoryId: freins.id });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.deepEqual(put.body, expected);
    const got = await request('GET', '/parts/AB%2012/category');
    assert.deepEqual(got.body, expected);
    const sheet = await request('GET', '/parts/AB%2012');
    assert.deepEqual(sheet.body, part);
    assert.deepEqual(Object.keys(sheet.body).sort(), ['designation', 'id', 'price', 'reference']);
  });
});

async function addNamedPart(request, reference, designation) {
  const res = await request('POST', '/parts', { reference, designation, price: 4.5 });
  assert.equal(res.status, 201, `${reference}: ${JSON.stringify(res.body)}`);
}

async function assertParts(request, category, expected, query = '') {
  const res = await request('GET', `/categories/${category.id}/parts${query}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body, expected);
}

test('GET /categories/:id/parts lists only the parts of the category, by reference', async () => {
  await withServer(tmpDb(), async (request) => {
    const freins = await add(request, 'Freins');
    const eclairage = await add(request, 'Éclairage');
    await addNamedPart(request, 'C3', 'Disque');
    await addNamedPart(request, 'A1', 'Plaquette');
    await addNamedPart(request, 'B2', 'Étrier');
    await addNamedPart(request, 'D4', 'Ampoule');
    await addNamedPart(request, 'E5', 'Sans catégorie');
    for (const reference of ['C3', 'A1', 'B2']) await assign(request, reference, freins);
    await assign(request, 'D4', eclairage);
    const expected = [
      { reference: 'A1', designation: 'Plaquette' },
      { reference: 'B2', designation: 'Étrier' },
      { reference: 'C3', designation: 'Disque' },
    ];
    await assertParts(request, freins, expected);
    await assertParts(request, freins, expected, '?x=1');
  });
});

test('GET /categories/:id/parts answers an empty list for an empty category', async () => {
  await withServer(tmpDb(), async (request) => {
    await assertParts(request, await add(request, 'Freins'), []);
  });
});

test('a part that changes category moves from one list to the other', async () => {
  await withServer(tmpDb(), async (request) => {
    const freins = await add(request, 'Freins');
    const eclairage = await add(request, 'Éclairage');
    await addNamedPart(request, 'A1', 'Ampoule');
    const listed = [{ reference: 'A1', designation: 'Ampoule' }];
    await assign(request, 'A1', freins);
    await assertParts(request, freins, listed);
    await assertParts(request, eclairage, []);
    await assign(request, 'A1', eclairage);
    await assertParts(request, freins, []);
    await assertParts(request, eclairage, listed);
  });
});

test('GET /categories/:id/parts answers 404 naming an unknown or malformed id', async () => {
  await withServer(tmpDb(), async (request) => {
    assert.equal((await add(request, 'Freins')).id, 1);
    for (const id of ['999', 'abc', '0', '-1', '1.5', '01', '9007199254740993']) {
      const res = await request('GET', `/categories/${id}/parts`);
      assert.equal(res.status, 404, `${id}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.error, `category ${id} not found`);
    }
  });
});

test('another method on /categories/:id/parts answers 405 with the allowed one', async () => {
  await withServer(tmpDb(), async (request) => {
    const freins = await add(request, 'Freins');
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const res = await request(method, `/categories/${freins.id}/parts`);
      assert.equal(res.status, 405, method);
      assert.equal(res.allow, 'GET');
    }
  });
});

test('a failed read of the parts of a category answers 500 and logs the cause', async (t) => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (request) => {
    const freins = await add(request, 'Freins');
    const logged = t.mock.method(console, 'error', () => {});
    const other = new DatabaseSync(dbPath);
    other.exec('DROP TABLE part_categories');
    other.close();
    const res = await request('GET', `/categories/${freins.id}/parts`);
    assert.equal(res.status, 500, JSON.stringify(res.body));
    assert.equal(res.body.error, 'could not read the parts of the category, try again');
    assert.match(logged.mock.calls[0].arguments[0], /part_categories/);
    assert.deepEqual(await list(request), [freins]);
  });
});
