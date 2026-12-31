'use strict';
// Sales: record a draft sale and read it back with its total. Each line keeps the price
// in force on the day of the sale. No stock is moved by a draft. The summary counts the
// sales per status and adds up the amount of the validated ones.

// Only these routes: /sales/:id/... belongs to other modules.
const COLLECTION = /^\/sales(?:\?.*)?$/;
const ITEM = /^\/sales\/([^/?#]+)$/;
const MAX_CENTS = BigInt(Number.MAX_SAFE_INTEGER);
const STATUSES = ['BROUILLON', 'VALIDÉE', 'ANNULÉE'];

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

function validateSale(body) {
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
  return { sale: { customerId, lines: out } };
}

function mount(db, { readJson, priceToday }) {
  // The three statuses are there from the start: SQLite cannot widen a CHECK in place.
  db.exec(`CREATE TABLE IF NOT EXISTS sales(
    id INTEGER PRIMARY KEY,
    customer_id INTEGER NOT NULL REFERENCES customers(id),
    status TEXT NOT NULL CHECK(status IN ('BROUILLON','VALIDÉE','ANNULÉE')))`);
  db.exec(`CREATE TABLE IF NOT EXISTS sale_lines(
    id INTEGER PRIMARY KEY,
    sale_id INTEGER NOT NULL REFERENCES sales(id),
    part_id INTEGER NOT NULL REFERENCES parts(id),
    quantity INTEGER NOT NULL CHECK(quantity > 0),
    unit_price_cents INTEGER NOT NULL CHECK(unit_price_cents >= 0),
    UNIQUE(sale_id, part_id))`);
  const customerStmt = db.prepare('SELECT id FROM customers WHERE id = ?');
  const partStmt = db.prepare('SELECT id, price_cents FROM parts WHERE reference = ?');
  const insertSaleStmt = db.prepare("INSERT INTO sales(customer_id, status) VALUES (?, 'BROUILLON')");
  const insertLineStmt = db.prepare(
    'INSERT INTO sale_lines(sale_id, part_id, quantity, unit_price_cents) VALUES (?, ?, ?, ?)');
  const saleStmt = db.prepare('SELECT id, customer_id, status FROM sales WHERE id = ?');
  const linesStmt = db.prepare(`SELECT p.reference, l.quantity, l.unit_price_cents
    FROM sale_lines l JOIN parts p ON p.id = l.part_id WHERE l.sale_id = ? ORDER BY l.id`);

  // The one builder of the sale body; null for an unknown id. Sums in cents, returns euros.
  function readSale(id) {
    const sale = saleStmt.get(id);
    if (!sale) return null;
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
      id: Number(sale.id), customerId: Number(sale.customer_id), status: sale.status,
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
    const saleId = insertSaleStmt.run(customerId).lastInsertRowid;
    for (const l of priced) insertLineStmt.run(saleId, l.partId, l.quantity, l.unitCents);
    return readSale(saleId);
  }

  async function create(req, send) {
    const body = await readJson(req);
    if (body.error) return send(400, { error: body.error });
    const v = validateSale(body.value);
    if (v.error) return send(400, { error: v.error });
    // No await from here to COMMIT: every request shares this connection.
    let sale;
    try {
      db.exec('BEGIN IMMEDIATE');
      sale = store(v.sale);
      db.exec('COMMIT');
    } catch (e) {
      if (db.isTransaction) db.exec('ROLLBACK');
      if (e instanceof Refusal) return send(e.status, { error: e.message });
      console.error(`could not store the sale, check the sales and sale_lines tables in the database: ${e.message}`);
      return send(500, { error: 'could not store the sale' });
    }
    send(201, sale);
  }

  // seg is one raw URL segment.
  function read(send, seg) {
    const notFound = { error: `sale ${seg} not found` };
    if (!/^[1-9][0-9]*$/.test(seg)) return send(404, notFound);
    let sale;
    try {
      sale = readSale(Number(seg));
    } catch (e) {
      console.error(`could not read the sale, check the sales and sale_lines tables in the database: ${e.message}`);
      return send(500, { error: 'could not read the sale' });
    }
    if (!sale) return send(404, notFound);
    send(200, sale);
  }

  const countByStatusStmt = db.prepare('SELECT status, COUNT(*) AS n FROM sales GROUP BY status');
  // Not summed in SQL: a SUM of large amounts can overflow.
  const validatedLinesStmt = db.prepare(`SELECT l.quantity, l.unit_price_cents
    FROM sale_lines l JOIN sales s ON s.id = l.sale_id WHERE s.status = 'VALIDÉE'`);

  // Number of sales, in total and per status, zeros included, and the gross amount of
  // the validated ones: returns are not deducted.
  function summary(send) {
    let total = 0;
    const byStatus = Object.fromEntries(STATUSES.map((s) => [s, 0]));
    let cents = 0n;
    try {
      for (const { status, n } of countByStatusStmt.all()) {
        byStatus[status] = Number(n);
        total += Number(n);
      }
      for (const l of validatedLinesStmt.all()) {
        cents += BigInt(l.quantity) * BigInt(l.unit_price_cents);
      }
    } catch (e) {
      console.error(`could not read the sales summary, check the sales and sale_lines tables in the database: ${e.message}`);
      return send(500, { error: 'could not read the sales summary' });
    }
    send(200, { total, byStatus, validatedTotal: Number(cents) / 100 });
  }

  // Claims only /sales, /sales/summary and /sales/:id; returns false for any other URL.
  function handle(req, send) {
    if (COLLECTION.test(req.url)) {
      if (req.method !== 'POST') {
        send(405, { error: 'method not allowed, use POST' }, { Allow: 'POST' });
      } else {
        create(req, send);
      }
      return true;
    }
    // Before the /:id pattern, which would read "summary" as a sale number.
    if (req.url === '/sales/summary') {
      if (req.method === 'GET') {
        summary(send);
      } else {
        send(405, { error: 'method not allowed, use GET' }, { Allow: 'GET' });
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
