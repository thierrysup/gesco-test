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

async function createPart(api, reference) {
  const res = await request('POST', new URL('/parts', api.url).href,
    JSON.stringify({ reference, designation: 'Filtre', price: 12.5 }));
  assert.equal(res.status, 201, JSON.stringify(res.body));
}

function partUrl(api, reference, suffix = '/location') {
  return new URL(`/parts/${encodeURIComponent(reference)}${suffix}`, api.url).href;
}

async function expectPut(api, reference, code, expected) {
  const res = await request('PUT', partUrl(api, reference), JSON.stringify({ code }));
  assert.deepEqual([res.status, res.body], [200, { reference, location: expected }]);
}

async function expectLocation(api, reference, expected, query = '') {
  const res = await request('GET', partUrl(api, reference) + query);
  assert.deepEqual([res.status, res.body], [200, { reference, location: expected }]);
}

async function expectNoLocation(api, reference) {
  const res = await request('GET', partUrl(api, reference));
  assert.deepEqual([res.status, res.body], [404, { error: `part ${reference} has no location` }]);
}

const BAC = { code: 'A1', label: 'Bac' };
const RACK = { code: 'B2', label: 'Rack' };

test('R4: PUT gives a part its location and GET reads it', async () => {
  await withServer(tmpDb(), async (api) => {
    await createPart(api, 'P1');
    await expectStored(api, 'A1', 'Bac');
    await expectPut(api, 'P1', 'A1', BAC);
    await expectLocation(api, 'P1', BAC);
    await expectLocation(api, 'P1', BAC, '?x=1');
  });
});

test('R4: the code is matched ignoring case, spaces and accented form', async () => {
  await withServer(tmpDb(), async (api) => {
    await createPart(api, 'P1');
    const stored = { code: 'É-1'.normalize('NFC'), label: 'Étagère' };
    await expectStored(api, stored.code, stored.label);
    await expectPut(api, 'P1', ' é-1 '.normalize('NFD'), stored);
    await expectLocation(api, 'P1', stored);
  });
});

test('R4: a second PUT replaces the location of that part only', async () => {
  await withServer(tmpDb(), async (api) => {
    await createPart(api, 'P1');
    await createPart(api, 'P2');
    await expectStored(api, 'A1', 'Bac');
    await expectStored(api, 'B2', 'Rack');
    await expectPut(api, 'P1', 'A1', BAC);
    await expectPut(api, 'P2', 'A1', BAC);
    await expectPut(api, 'P1', 'B2', RACK);
    await expectLocation(api, 'P1', RACK);
    await expectLocation(api, 'P2', BAC);
  });
});

test('R4: a reference that needs URL encoding works', async () => {
  await withServer(tmpDb(), async (api) => {
    await createPart(api, 'AB 1/2');
    await expectStored(api, 'A1', 'Bac');
    await expectPut(api, 'AB 1/2', 'A1', BAC);
    await expectLocation(api, 'AB 1/2', BAC);
  });
});

test('R4: an unknown part answers 404 naming it', async () => {
  await withServer(tmpDb(), async (api) => {
    await expectStored(api, 'A1', 'Bac');
    for (const [method, body] of [['GET'], ['PUT', '{"code":"A1"}']]) {
      const res = await request(method, partUrl(api, 'NOPE'), body);
      assert.deepEqual([res.status, res.body], [404, { error: 'reference NOPE not found' }]);
    }
  });
});

test('R4: an unknown location answers 404 naming it and stores nothing', async () => {
  await withServer(tmpDb(), async (api) => {
    await createPart(api, 'P1');
    await expectStored(api, 'A1', 'Bac');
    const putUnknown = async () => {
      const res = await request('PUT', partUrl(api, 'P1'), '{"code":" Z9 "}');
      assert.deepEqual([res.status, res.body], [404, { error: 'location Z9 not found' }]);
    };
    await putUnknown();
    await expectNoLocation(api, 'P1');
    await expectPut(api, 'P1', 'A1', BAC);
    await putUnknown();
    await expectLocation(api, 'P1', BAC);
  });
});

test('R4: an invalid body answers 400 and stores nothing', async () => {
  await withServer(tmpDb(), async (api) => {
    await createPart(api, 'P1');
    const bodies = ['{', '', 'null', '[]', '"A1"', '{}',
      ...[1, null, '', '   '].map((code) => JSON.stringify({ code }))];
    for (const raw of bodies) {
      const res = await request('PUT', partUrl(api, 'P1'), raw);
      assert.equal(res.status, 400, `${raw}: ${JSON.stringify(res.body)}`);
      assert.equal(typeof res.body.error, 'string');
    }
    await expectNoLocation(api, 'P1');
  });
});

test('R4: a reference with invalid URL encoding answers 400', async () => {
  await withServer(tmpDb(), async (api) => {
    const res = await request('GET', new URL('/parts/%E0%A4%A/location', api.url).href);
    assert.deepEqual([res.status, res.body], [400, { error: 'reference is not valid URL encoding' }]);
  });
});

test('R4: another method on the location of a part answers 405 with Allow', async () => {
  await withServer(tmpDb(), async (api) => {
    for (const method of ['POST', 'DELETE']) {
      assert.deepEqual(await request(method, partUrl(api, 'P1')),
        { status: 405, body: { error: 'method not allowed, use GET or PUT' }, allow: 'GET, PUT' });
    }
  });
});

test('R4: the part keeps its four fields and its location survives a restart', async () => {
  const dbPath = tmpDb();
  await withServer(dbPath, async (api) => {
    await createPart(api, 'P1');
    await expectStored(api, 'A1', 'Bac');
    await expectPut(api, 'P1', 'A1', BAC);
    const part = await request('GET', partUrl(api, 'P1', ''));
    assert.deepEqual(Object.keys(part.body), ['id', 'reference', 'designation', 'price']);
  });
  await withServer(dbPath, (api) => expectLocation(api, 'P1', BAC));
});

test('R4: a storage failure answers 500, logs the cause and leaves no transaction open', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const dbPath = tmpDb();
  await withServer(dbPath, async (api) => {
    await createPart(api, 'P1');
    await expectStored(api, 'A1', 'Bac');
    const db = new DatabaseSync(dbPath);
    try { db.exec('DROP TABLE part_locations'); } finally { db.close(); }
    const put = await request('PUT', partUrl(api, 'P1'), '{"code":"A1"}');
    assert.deepEqual([put.status, put.body],
      [500, { error: 'could not store the location of the part' }]);
    const read = await request('GET', partUrl(api, 'P1'));
    assert.deepEqual([read.status, read.body],
      [500, { error: 'could not read the location of the part' }]);
    assert.equal(log.mock.callCount(), 2);
    for (const call of log.mock.calls) assert.match(call.arguments[0], /check the part_locations/);
    // A transaction left open would keep this write uncommitted or refuse the next one.
    await expectStored(api, 'B2', 'Rack');
    const other = new DatabaseSync(dbPath);
    try {
      assert.equal(other.prepare('SELECT COUNT(*) AS n FROM locations').get().n, 2);
    } finally { other.close(); }
  });
});

async function createNamedPart(api, reference, designation) {
  const res = await request('POST', new URL('/parts', api.url).href,
    JSON.stringify({ reference, designation, price: 12.5 }));
  assert.equal(res.status, 201, JSON.stringify(res.body));
}

// segment is put in the URL as given: the caller encodes it.
function locationPartsUrl(api, segment, query = '') {
  return `${api.url}/${segment}/parts${query}`;
}

async function expectParts(api, segment, expected, query = '') {
  const res = await request('GET', locationPartsUrl(api, segment, query));
  assert.deepEqual([res.status, res.body], [200, expected]);
}

test('R5: the parts of a location are listed by reference, with two fields each', async () => {
  await withServer(tmpDb(), async (api) => {
    await expectStored(api, 'A1', 'Bac');
    await expectStored(api, 'B2', 'Rack');
    for (const reference of ['b1', 'É1', 'A2', 'A10', 'ELSEWHERE', 'NOWHERE']) {
      await createNamedPart(api, reference, `Pièce ${reference}`);
    }
    for (const reference of ['b1', 'É1', 'A2', 'A10']) await expectPut(api, reference, 'A1', BAC);
    await expectPut(api, 'ELSEWHERE', 'B2', RACK);
    const expected = ['A10', 'A2', 'b1', 'É1']
      .map((reference) => ({ reference, designation: `Pièce ${reference}` }));
    await expectParts(api, 'A1', expected);
    await expectParts(api, 'A1', expected, '?x=1');
  });
});

test('R5: an empty location answers []', async () => {
  await withServer(tmpDb(), async (api) => {
    await expectStored(api, 'A1', 'Bac');
    await expectParts(api, 'A1', []);
  });
});

test('R5: the code in the URL is matched ignoring case, spaces and accented form', async () => {
  await withServer(tmpDb(), async (api) => {
    const code = 'É-1'.normalize('NFC');
    await createNamedPart(api, 'P1', 'Filtre');
    await expectStored(api, code, 'Étagère');
    await expectPut(api, 'P1', code, { code, label: 'Étagère' });
    for (const again of [code, 'é-1'.normalize('NFC'), code.normalize('NFD'), ` ${code} `]) {
      await expectParts(api, encodeURIComponent(again), [{ reference: 'P1', designation: 'Filtre' }]);
    }
  });
});

test('R5: a moved part leaves the first location and appears in the second', async () => {
  await withServer(tmpDb(), async (api) => {
    await createNamedPart(api, 'P1', 'Filtre');
    await expectStored(api, 'A1', 'Bac');
    await expectStored(api, 'B2', 'Rack');
    const listed = [{ reference: 'P1', designation: 'Filtre' }];
    await expectPut(api, 'P1', 'A1', BAC);
    await expectParts(api, 'A1', listed);
    await expectParts(api, 'B2', []);
    await expectPut(api, 'P1', 'B2', RACK);
    await expectParts(api, 'A1', []);
    await expectParts(api, 'B2', listed);
  });
});

test('R5: an unknown location answers 404 naming it', async () => {
  await withServer(tmpDb(), async (api) => {
    await expectStored(api, 'A1', 'Bac');
    const res = await request('GET', locationPartsUrl(api, '%20Z9%20'));
    assert.deepEqual([res.status, res.body], [404, { error: 'location Z9 not found' }]);
  });
});

test('R5: a code with invalid URL encoding answers 400', async () => {
  await withServer(tmpDb(), async (api) => {
    const res = await request('GET', locationPartsUrl(api, '%E0%A4%A'));
    assert.deepEqual([res.status, res.body], [400, { error: 'code is not valid URL encoding' }]);
  });
});

test('R5: another method on the parts of a location answers 405 with Allow', async () => {
  await withServer(tmpDb(), async (api) => {
    for (const method of ['POST', 'PUT', 'DELETE']) {
      assert.deepEqual(await request(method, locationPartsUrl(api, 'A1')),
        { status: 405, body: { error: 'method not allowed, use GET' }, allow: 'GET' });
    }
  });
});

test('R5: a storage failure answers 500 and logs the cause', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const dbPath = tmpDb();
  await withServer(dbPath, async (api) => {
    await expectStored(api, 'A1', 'Bac');
    const db = new DatabaseSync(dbPath);
    try { db.exec('DROP TABLE part_locations'); } finally { db.close(); }
    const res = await request('GET', locationPartsUrl(api, 'A1'));
    assert.deepEqual([res.status, res.body],
      [500, { error: 'could not read the parts of the location' }]);
    assert.equal(log.mock.callCount(), 1);
    assert.match(log.mock.calls[0].arguments[0], /check the locations, part_locations and parts/);
  });
});
