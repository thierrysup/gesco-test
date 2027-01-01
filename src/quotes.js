'use strict';
// Quotes: create a quote for a customer, read it back with its total, list the quotes,
// optionally by status, summarise them, and accept or refuse one while it is open. Each line
// keeps the price in force on the day of the quote. Accepting creates a draft sale at those
// prices. A quote never moves stock.

// Only these routes: any other /quotes/:id/... belongs to other modules.
// SUMMARY is tested before ITEM, so "summary" is never read as a quote number.
const COLLECTION = /^\/quotes(?:\?.*)?$/;
const SUMMARY = /^\/quotes\/summary(?:\?.*)?$/;
const ITEM = /^\/quotes\/([^/?#]+)$/;
const REFUSE = /^\/quotes\/([^/?#]+)\/refuse$/;
const ACCEPT = /^\/quotes\/([^/?#]+)\/accept$/;
const MAX_CENTS = BigInt(Number.MAX_SAFE_INTEGER);
const STATUSES = ['OUVERT', 'ACCEPTÉ', 'REFUSÉ'];

// A refusal decided inside the transaction, answered after the rollback.
class Refusal extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function validateQuote(body) {
  if (!isObject(body)) return { error: 'body must be a JSON object with customerId, lines' };
  const { customerId, lines } = body;
  if (!Number.isSafeInteger(customerId) || customerId < 1) return { error: 'customerId must be an integer >= 1' };
  if (!Array.isArray(lines) || lines.length === 0) return { error: 'lines must be a non-empty array' };
  const out = [];
  for (const [i, line] of lines.entries()) {
    if (!isObject(line)) return { error: `lines[${i}] must be an object with partReference, quantity` };
    const { partReference, quantity } = line;
    if (typeof partReference !== 'string' || !partReference.trim()) {
      return { error: `lines[${i}].partReference is required (non-empty text)` };
    }
    if (!Number.isSafeInteger(quantity) || quantity <= 0) {
      return { error: `lines[${i}].quantity must be an integer > 0, at most ${Number.MAX_SAFE_INTEGER}` };
    }
    out.push({ partReference: partReference.trim(), quantity });
  }
  return { quote: { customerId, lines: out } };
}

function mount(db, { readJson, priceToday, createDraft }) {
  // All the statuses and sale_id are there from the start: SQLite cannot widen a CHECK
  // in place.
  const statusList = STATUSES.map((s) => `'${s}'`).join(',');
  db.exec(`CREATE TABLE IF NOT EXISTS quotes(
    id INTEGER PRIMARY KEY,
    customer_id INTEGER NOT NULL REFERENCES customers(id),
    status TEXT NOT NULL CHECK(status IN (${statusList})),
    sale_id INTEGER REFERENCES sales(id))`);
  db.exec(`CREATE TABLE IF NOT EXISTS quote_lines(
    id INTEGER PRIMARY KEY,
    quote_id INTEGER NOT NULL REFERENCES quotes(id),
    part_id INTEGER NOT NULL REFERENCES parts(id),
    quantity INTEGER NOT NULL CHECK(quantity > 0),
    unit_price_cents INTEGER NOT NULL CHECK(unit_price_cents >= 0),
    UNIQUE(quote_id, part_id))`);
  const customerStmt = db.prepare('SELECT id FROM customers WHERE id = ?');
  const partStmt = db.prepare('SELECT id, price_cents FROM parts WHERE reference = ?');
  const insertQuoteStmt = db.prepare("INSERT INTO quotes(customer_id, status) VALUES (?, 'OUVERT')");
  const insertLineStmt = db.prepare(
    'INSERT INTO quote_lines(quote_id, part_id, quantity, unit_price_cents) VALUES (?, ?, ?, ?)');
  const quoteStmt = db.prepare('SELECT id, customer_id, status, sale_id FROM quotes WHERE id = ?');
  const linesStmt = db.prepare(`SELECT p.reference, l.quantity, l.unit_price_cents
    FROM quote_lines l JOIN parts p ON p.id = l.part_id WHERE l.quote_id = ? ORDER BY l.id`);
  const statusCountStmt = db.prepare('SELECT status, COUNT(*) AS n FROM quotes GROUP BY status');
  // The id is the number of the quote.
  const quoteIdsStmt = db.prepare('SELECT id FROM quotes ORDER BY id');
  const quoteIdsByStatusStmt = db.prepare('SELECT id FROM quotes WHERE status = ? ORDER BY id');

  // The one builder of the quote body; null for an unknown id. Sums in cents, returns euros.
  function readQuote(id) {
    const quote = quoteStmt.get(id);
    if (!quote) return null;
    let total = 0n;
    const lines = linesStmt.all(id).map((l) => {
      const lineTotal = BigInt(l.quantity) * BigInt(l.unit_price_cents);
      total += lineTotal;
      return {
        partReference: l.reference,
        quantity: Number(l.quantity),
        unitPrice: Number(l.unit_price_cents) / 100,
        lineTotal: Number(lineTotal) / 100,
      };
    });
    return {
      id: Number(quote.id), customerId: Number(quote.customer_id), status: quote.status,
      saleId: quote.sale_id === null ? null : Number(quote.sale_id),
      lines, total: Number(total) / 100,
    };
  }

  // Checks everything before the first write. Runs inside the caller's transaction.
  function store({ customerId, lines }) {
    if (!customerStmt.get(customerId)) throw new Refusal(404, `customer ${customerId} not found`);
    const parts = new Set();
    let total = 0n;
    const priced = lines.map(({ partReference, quantity }) => {
      const part = partStmt.get(partReference);
      if (!part) throw new Refusal(404, `part ${partReference} not found`);
      if (parts.has(part.id)) {
        throw new Refusal(400, `lines: part ${partReference} appears twice, send one line per part`);
      }
      parts.add(part.id);
      const unitCents = priceToday(part.id, part.price_cents);
      total += BigInt(quantity) * BigInt(unitCents);
      return { partId: part.id, quantity, unitCents };
    });
    if (total > MAX_CENTS) {
      throw new Refusal(400, 'lines: the total is too large, its value in cents must be a safe integer');
    }
    const quoteId = insertQuoteStmt.run(customerId).lastInsertRowid;
    for (const l of priced) insertLineStmt.run(quoteId, l.partId, l.quantity, l.unitCents);
    // Read before COMMIT: a 500 never follows a stored quote.
    return readQuote(quoteId);
  }

  async function create(req, send) {
    const body = await readJson(req);
    if (body.error) return send(400, { error: body.error });
    const v = validateQuote(body.value);
    if (v.error) return send(400, { error: v.error });
    // No await from here to COMMIT: every request shares this connection.
    let quote;
    try {
      db.exec('BEGIN IMMEDIATE');
      quote = store(v.quote);
      db.exec('COMMIT');
    } catch (e) {
      if (db.isTransaction) db.exec('ROLLBACK');
      if (e instanceof Refusal) return send(e.status, { error: e.message });
      console.error(`could not store the quote, check the quotes and quote_lines tables in the database: ${e.message}`);
      return send(500, { error: 'could not store the quote' });
    }
    send(201, quote);
  }

  // seg is one raw URL segment.
  function read(send, seg) {
    const notFound = { error: `quote ${seg} not found` };
    if (!/^[1-9][0-9]*$/.test(seg)) return send(404, notFound);
    let quote;
    try {
      quote = readQuote(Number(seg));
    } catch (e) {
      console.error(`could not read the quote, check the quotes and quote_lines tables in the database: ${e.message}`);
      return send(500, { error: 'could not read the quote' });
    }
    if (!quote) return send(404, notFound);
    send(200, quote);
  }

  // Every quote, or those in the given status, by number, each with the body of the single read.
  function list(send, status) {
    let quotes;
    try {
      const rows = status === undefined ? quoteIdsStmt.all() : quoteIdsByStatusStmt.all(status);
      quotes = rows.map((row) => readQuote(Number(row.id)));
    } catch (e) {
      console.error(`could not read the quotes, check the quotes and quote_lines tables in the database: ${e.message}`);
      return send(500, { error: 'could not read the quotes' });
    }
    send(200, quotes);
  }

  // One conditional UPDATE: the WHERE clause holds the rule, so only an open quote is refused.
  const refuseStmt = db.prepare("UPDATE quotes SET status = 'REFUSÉ' WHERE id = ? AND status = 'OUVERT'");

  // seg is one raw URL segment.
  function refuse(send, seg) {
    const notFound = { error: `quote ${seg} not found` };
    if (!/^[1-9][0-9]*$/.test(seg)) return send(404, notFound);
    let refused;
    let quote;
    try {
      refused = Number(refuseStmt.run(Number(seg)).changes) === 1;
      // After a refusal, read only to tell an unknown quote from a wrong status.
      quote = readQuote(Number(seg));
    } catch (e) {
      console.error(`could not refuse the quote, check the quotes and quote_lines tables in the database: ${e.message}`);
      return send(500, { error: 'could not refuse the quote' });
    }
    if (!quote) return send(404, notFound);
    if (!refused) return send(409, { error: `cannot refuse a quote in status ${quote.status}` });
    send(200, quote);
  }

  const quoteLinesStmt = db.prepare(
    'SELECT part_id, quantity, unit_price_cents FROM quote_lines WHERE quote_id = ? ORDER BY id');
  const setAcceptedStmt = db.prepare(
    "UPDATE quotes SET status = 'ACCEPTÉ', sale_id = ? WHERE id = ? AND status = 'OUVERT'");

  // The draft sale and the quote change together. Runs inside the caller's transaction.
  function turnIntoSale(id) {
    const quote = quoteStmt.get(id);
    if (!quote) throw new Refusal(404, `quote ${id} not found`);
    if (quote.status !== 'OUVERT') throw new Refusal(409, `cannot accept a quote in status ${quote.status}`);
    const lines = quoteLinesStmt.all(id).map((l) => (
      { partId: l.part_id, quantity: l.quantity, unitCents: l.unit_price_cents }));
    const saleId = createDraft(quote.customer_id, lines);
    if (Number(setAcceptedStmt.run(saleId, id).changes) !== 1) throw new Error(`quote ${id} was not updated`);
    // Read before COMMIT: a 500 never follows a stored acceptance.
    return readQuote(id);
  }

  // seg is one raw URL segment. Nothing is awaited: every request shares this connection.
  function accept(send, seg) {
    if (!/^[1-9][0-9]*$/.test(seg)) return send(404, { error: `quote ${seg} not found` });
    let quote;
    try {
      db.exec('BEGIN IMMEDIATE');
      quote = turnIntoSale(Number(seg));
      db.exec('COMMIT');
    } catch (e) {
      if (db.isTransaction) db.exec('ROLLBACK');
      if (e instanceof Refusal) return send(e.status, { error: e.message });
      console.error(`could not accept the quote, check the quotes, quote_lines, sales and sale_lines tables in the database: ${e.message}`);
      return send(500, { error: 'could not accept the quote' });
    }
    send(200, quote);
  }

  // Counts per status, zeros included. acceptedShare ignores the open quotes: they have
  // no answer yet. It is null when no quote is answered.
  function summary(send) {
    const byStatus = Object.fromEntries(STATUSES.map((s) => [s, 0]));
    try {
      for (const row of statusCountStmt.all()) byStatus[row.status] = Number(row.n);
    } catch (e) {
      console.error(`could not summarise the quotes, check the quotes table in the database: ${e.message}`);
      return send(500, { error: 'could not summarise the quotes' });
    }
    const total = STATUSES.reduce((sum, s) => sum + byStatus[s], 0);
    const answered = byStatus['ACCEPTÉ'] + byStatus['REFUSÉ'];
    send(200, { total, byStatus, acceptedShare: answered === 0 ? null : byStatus['ACCEPTÉ'] / answered });
  }

  // Claims only /quotes, /quotes/summary, /quotes/:id, /quotes/:id/accept and
  // /quotes/:id/refuse; returns false for any other URL, and for a GET on /quotes with a query
  // that has no status.
  function handle(req, send) {
    if (COLLECTION.test(req.url)) {
      if (req.method === 'POST') {
        create(req, send);
      } else if (req.method !== 'GET') {
        send(405, { error: 'method not allowed, use GET or POST' }, { Allow: 'GET, POST' });
      } else if (req.url === '/quotes') {
        list(send);
      } else {
        const query = new URLSearchParams(req.url.slice(req.url.indexOf('?') + 1));
        if (!query.has('status')) return false;
        const status = query.get('status');
        if (STATUSES.includes(status)) {
          list(send, status);
        } else {
          send(400, { error: `status must be one of ${STATUSES.join(', ')}` });
        }
      }
      return true;
    }
    const r = REFUSE.exec(req.url);
    if (r) {
      if (req.method !== 'POST') {
        send(405, { error: 'method not allowed, use POST' }, { Allow: 'POST' });
      } else {
        refuse(send, r[1]);
      }
      return true;
    }
    const a = ACCEPT.exec(req.url);
    if (a) {
      if (req.method !== 'POST') {
        send(405, { error: 'method not allowed, use POST' }, { Allow: 'POST' });
      } else {
        accept(send, a[1]);
      }
      return true;
    }
    if (SUMMARY.test(req.url)) {
      if (req.method !== 'GET') {
        send(405, { error: 'method not allowed, use GET' }, { Allow: 'GET' });
      } else {
        summary(send);
      }
      return true;
    }
    const m = ITEM.exec(req.url);
    if (!m) return false;
    if (req.method !== 'GET') {
      send(405, { error: 'method not allowed, use GET' }, { Allow: 'GET' });
    } else {
      read(send, m[1]);
    }
    return true;
  }

  return { handle };
}

module.exports = { mount };
