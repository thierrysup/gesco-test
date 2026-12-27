'use strict';
// US-05: price changes with history and price in force at a date.
// parts.price_cents stays the creation price; every change is a row of
// part_price_changes, and the price in force at a date is read from there (D3).

const ROUTE = /^\/parts\/([^/?#]+)\/prices(\?.*)?$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

// The server's date, UTC (toISOString). Near midnight it can differ from the
// local date. Reads Date on each call so tests can fix the clock.
function today() {
  return new Date().toISOString().slice(0, 10);
}

// A real calendar date in YYYY-MM-DD form: '2026-02-30' is refused.
function isDate(v) {
  if (typeof v !== 'string') return false;
  const m = DATE.exec(v);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toISOString().slice(0, 10) === v;
}

// Same price rule and messages as validate() in server.js.
function validateChange(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'body must be a JSON object with price, effectiveDate, author' };
  }
  const { price, effectiveDate, author } = body;
  if (typeof price !== 'number' || !Number.isFinite(price) || price < 0) {
    return { error: 'price must be a number >= 0' };
  }
  const cents = Math.round(price * 100);
  if (!Number.isSafeInteger(cents)) {
    return { error: 'price is too large: its value in cents must be a safe integer' };
  }
  if (Math.abs(cents / 100 - price) > 1e-9) {
    return { error: 'price must have at most 2 decimals' };
  }
  if (!isDate(effectiveDate)) {
    return { error: 'effectiveDate must be a date YYYY-MM-DD' };
  }
  if (typeof author !== 'string' || !author.trim()) {
    return { error: 'author is required (non-empty text)' };
  }
  return { change: { cents, effectiveDate, author: author.trim() } };
}

// Reads the whole request body and parses it as JSON (same pattern as server.js).
function readJson(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        resolve({ value: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
      } catch {
        resolve({ error: 'body is not valid JSON' });
      }
    });
  });
}

function mount(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS part_price_changes(
    id INTEGER PRIMARY KEY,
    part_id INTEGER NOT NULL REFERENCES parts(id),
    old_price_cents INTEGER NOT NULL,
    new_price_cents INTEGER NOT NULL,
    effective_date TEXT NOT NULL,
    author TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(part_id, effective_date))`);
  const partByRefStmt = db.prepare('SELECT id, reference, price_cents FROM parts WHERE reference = ?');
  const partPriceStmt = db.prepare('SELECT price_cents FROM parts WHERE id = ?');
  const insertStmt = db.prepare(`INSERT INTO part_price_changes(part_id, old_price_cents, new_price_cents,
    effective_date, author) VALUES (?, ?, ?, ?, ?)`);
  const listStmt = db.prepare(`SELECT id, new_price_cents, effective_date, author
    FROM part_price_changes WHERE part_id = ? ORDER BY effective_date, id`);
  const inForceStmt = db.prepare(`SELECT new_price_cents FROM part_price_changes
    WHERE part_id = ? AND effective_date <= ? ORDER BY effective_date DESC LIMIT 1`);
  const beforeStmt = db.prepare(`SELECT new_price_cents FROM part_price_changes
    WHERE part_id = ? AND effective_date < ? ORDER BY effective_date DESC LIMIT 1`);

  // Price in force at a date, in cents; the creation price before the first change.
  function priceAt(partId, creationCents, date) {
    const r = inForceStmt.get(partId, date);
    return Number(r ? r.new_price_cents : creationCents);
  }

  async function post(req, send, part, reference) {
    const body = await readJson(req);
    if (body.error) return send(400, { error: body.error });
    const v = validateChange(body.value);
    if (v.error) return send(400, { error: v.error });
    const c = v.change;
    const prev = beforeStmt.get(part.id, c.effectiveDate);
    const oldCents = Number(prev ? prev.new_price_cents : part.price_cents);
    let r;
    try {
      r = insertStmt.run(part.id, oldCents, c.cents, c.effectiveDate, c.author);
    } catch (e) {
      if (String(e && e.message).includes('UNIQUE constraint failed')) {
        return send(409, { error: `a price change for ${reference} on ${c.effectiveDate} already exists` });
      }
      return send(500, { error: 'could not store the price change' });
    }
    send(201, {
      id: Number(r.lastInsertRowid), reference,
      oldPrice: oldCents / 100, newPrice: c.cents / 100,
      effectiveDate: c.effectiveDate, author: c.author,
    });
  }

  function get(send, part, reference, query) {
    const at = new URLSearchParams(query).get('at');
    if (at !== null) {
      if (!isDate(at)) return send(400, { error: 'at must be a date YYYY-MM-DD' });
      return send(200, { reference, at, price: priceAt(part.id, part.price_cents, at) / 100 });
    }
    // Each old price is the previous row's new price. old_price_cents only records
    // what was known at entry and can be wrong after a late entry: not read here.
    let previousCents = Number(part.price_cents);
    send(200, listStmt.all(part.id).map((r) => {
      const oldCents = previousCents;
      previousCents = Number(r.new_price_cents);
      return {
        id: Number(r.id),
        oldPrice: oldCents / 100,
        newPrice: previousCents / 100,
        effectiveDate: r.effective_date,
        author: r.author,
      };
    }));
  }

  // Claims only /parts/:reference/prices[?query]; returns false for any other URL.
  function handle(req, send) {
    const m = ROUTE.exec(req.url);
    if (!m) return false;
    let reference;
    try {
      reference = decodeURIComponent(m[1]).trim();
    } catch {
      send(400, { error: 'reference is not valid URL encoding' });
      return true;
    }
    // Foreign keys are not enforced: check the part exists here.
    const part = partByRefStmt.get(reference);
    if (!part) {
      send(404, { error: `reference ${reference} not found` });
      return true;
    }
    if (req.method !== 'GET' && req.method !== 'POST') {
      send(405, { error: 'method not allowed, use GET or POST' }, { Allow: 'GET, POST' });
      return true;
    }
    if (req.method === 'POST') post(req, send, part, reference);
    else get(send, part, reference, m[2] ? m[2].slice(1) : '');
    return true;
  }

  // Wraps lookup()'s send: on a 200 part body, price becomes the price in force
  // today; same four fields. Every other answer passes through unchanged.
  function wrapLookupSend(send) {
    return (status, body, headers) => {
      if (status !== 200 || !body || typeof body.id !== 'number') return send(status, body, headers);
      const row = partPriceStmt.get(body.id);
      if (!row) return send(status, body, headers);
      const price = priceAt(body.id, row.price_cents, today()) / 100;
      return send(200, { id: body.id, reference: body.reference, designation: body.designation, price }, headers);
    };
  }

  // Price in force today, in cents.
  function priceToday(partId, creationCents) {
    return priceAt(partId, creationCents, today());
  }

  return { handle, wrapLookupSend, priceToday };
}

module.exports = { mount };
