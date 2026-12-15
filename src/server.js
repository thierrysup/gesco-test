'use strict';
const http = require('node:http');
const { DatabaseSync } = require('node:sqlite');

function validate(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'body must be a JSON object with reference, designation, price' };
  }
  const { reference, designation, price } = body;
  if (typeof reference !== 'string' || !reference.trim()) {
    return { error: 'reference is required (non-empty text)' };
  }
  if (typeof designation !== 'string' || !designation.trim()) {
    return { error: 'designation is required (non-empty text)' };
  }
  if (typeof price !== 'number' || !Number.isFinite(price) || price < 0) {
    return { error: 'price must be a number >= 0' };
  }
  const cents = Math.round(price * 100);
  if (Math.abs(cents / 100 - price) > 1e-9) {
    return { error: 'price must have at most 2 decimals' };
  }
  return { part: { reference: reference.trim(), designation: designation.trim(), cents } };
}

function createServer({ dbPath }) {
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE IF NOT EXISTS parts(
    id INTEGER PRIMARY KEY,
    reference TEXT NOT NULL UNIQUE,
    designation TEXT NOT NULL,
    price_cents INTEGER NOT NULL CHECK(price_cents >= 0))`);
  const stmt = db.prepare('INSERT INTO parts(reference, designation, price_cents) VALUES (?, ?, ?)');

  // Lookup by exact reference; the UNIQUE index on reference serves it.
  const selectStmt = db.prepare('SELECT id, reference, designation, price_cents FROM parts WHERE reference = ?');

  // GET /parts/:reference. Called only when the URL is not exactly '/parts',
  // so the POST /parts branch (and its 404/405) is never affected.
  function lookup(req, send) {
    let pathname;
    try {
      // new URL throws on targets such as 'http://[': answer 404 instead of crashing.
      pathname = new URL(req.url, 'http://x').pathname;
    } catch {
      return send(404, { error: 'not found' });
    }
    // Exactly one non-empty segment: '/parts/' and '/parts/a/b' stay 404.
    const m = /^\/parts\/([^/]+)$/.exec(pathname);
    if (!m) return send(404, { error: 'not found' });
    if (req.method !== 'GET') {
      return send(405, { error: 'method not allowed, use GET' }, { Allow: 'GET' });
    }
    let reference;
    try {
      // Stored references are trimmed, so the lookup is trimmed too.
      reference = decodeURIComponent(m[1]).trim();
    } catch {
      return send(400, { error: 'reference is not valid URL encoding' });
    }
    const row = selectStmt.get(reference);
    if (!row) return send(404, { error: `reference ${reference} not found` });
    // Prices are stored in cents; return euros like the POST 201 does.
    send(200, { id: Number(row.id), reference: row.reference, designation: row.designation, price: row.price_cents / 100 });
  }

  function insert(part) {
    try {
      const r = stmt.run(part.reference, part.designation, part.cents);
      return {
        status: 201,
        body: { id: Number(r.lastInsertRowid), reference: part.reference, designation: part.designation, price: part.cents / 100 },
      };
    } catch (e) {
      if (String(e && e.message).includes('UNIQUE constraint failed')) {
        return { status: 409, body: { error: `reference ${part.reference} already used` } };
      }
      return { status: 500, body: { error: 'could not store the part' } };
    }
  }

  const server = http.createServer((req, res) => {
    const send = (status, body, headers) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    if (req.url !== '/parts') return lookup(req, send);
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return send(405, { error: 'method not allowed, use POST' });
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let parsed;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return send(400, { error: 'body is not valid JSON' });
      }
      const v = validate(parsed);
      if (v.error) return send(400, { error: v.error });
      const out = insert(v.part);
      send(out.status, out.body);
    });
  });
  const origClose = server.close.bind(server);
  server.close = (cb) => {
    origClose(() => {
      try { db.close(); } catch {}
      if (cb) cb();
    });
    server.closeAllConnections();
    return server;
  };
  return server;
}

module.exports = { createServer, validate };

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  createServer({ dbPath: process.env.DB_PATH || 'parts.db' }).listen(port, () => {
    console.log(`listening on ${port}`);
  });
}
