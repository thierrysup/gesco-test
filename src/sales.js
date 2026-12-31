'use strict';
// Sales: record a draft sale and read it back with its total. Each line keeps the price
// in force on the day of the sale. No stock is moved by a draft. The summary counts the
// sales per status and adds up the amount of the validated ones.

// Only these routes: /sales/:id/... belongs to other modules.
// in force on the day of the sale. No stock is moved by a draft, nor by its cancellation.

// Only these routes: any other /sales/:id/... belongs to other modules.
const COLLECTION = /^\/sales(?:\?.*)?$/;
const ITEM = /^\/sales\/([^/?#]+)$/;
const CANCEL = /^\/sales\/([^/?#]+)\/cancel$/;
// Sales: record a draft sale, read it back with its total, and list the sales. Each line keeps the price
// in force on the day of the sale. No stock is moved by a draft.

// Sales: record a draft sale and read it back with its total. Each line keeps the price
// in force on the day of the sale. No stock is moved by a draft. Also a customer's sales
// history with the total of the validated ones.

// Only these routes under /sales: any other /sales/:id/... belongs to other modules.
const COLLECTION = /^\/sales(?:\?.*)?$/;
const ITEM = /^\/sales\/([^/?#]+)$/;
const VALIDATION = /^\/sales\/([^/?#]+)\/validate(\?.*)?$/;
const HISTORY = /^\/customers\/([^/?#]+)\/sales(?:\?.*)?$/;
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

function mount(db, { readJson, priceToday, exactQuantity, recordSale }) {
  // The three statuses are there from the start: SQLite cannot widen a CHECK in place.
  const statusList = STATUSES.map((s) => `'${s}'`).join(',');
  db.exec(`CREATE TABLE IF NOT EXISTS sales(
    id INTEGER PRIMARY KEY,
    customer_id INTEGER NOT NULL REFERENCES customers(id),
    status TEXT NOT NULL CHECK(status IN (${statusList})))`);
  db.exec(`CREATE TABLE IF NOT EXISTS sale_lines(
    id INTEGER PRIMARY KEY,
    sale_id INTEGER NOT NULL REFERENCES sales(id),
    part_id INTEGER NOT NULL REFERENCES parts(id),
    quantity INTEGER NOT NULL CHECK(quantity > 0),
    unit_price_cents INTEGER NOT NULL CHECK(unit_price_cents >= 0),
    UNIQUE(sale_id, part_id))`);
  // Created here so that it exists before stock.js, whose movements reference it.
  db.exec(`CREATE TABLE IF NOT EXISTS sale_returns(
    id INTEGER PRIMARY KEY,
    sale_line_id INTEGER NOT NULL REFERENCES sale_lines(id),
    quantity INTEGER NOT NULL CHECK(quantity > 0),
    reason TEXT NOT NULL,
    created_at TEXT NOT NULL)`);
  const customerStmt = db.prepare('SELECT id FROM customers WHERE id = ?');
  const partStmt = db.prepare('SELECT id, price_cents FROM parts WHERE reference = ?');
  const insertSaleStmt = db.prepare("INSERT INTO sales(customer_id, status) VALUES (?, 'BROUILLON')");
  const insertLineStmt = db.prepare(
    'INSERT INTO sale_lines(sale_id, part_id, quantity, unit_price_cents) VALUES (?, ?, ?, ?)');
  const saleStmt = db.prepare('SELECT id, customer_id, status FROM sales WHERE id = ?');
  const linesStmt = db.prepare(`SELECT p.reference, l.quantity, l.unit_price_cents
    FROM sale_lines l JOIN parts p ON p.id = l.part_id WHERE l.sale_id = ? ORDER BY l.id`);
  const saleIdsStmt = db.prepare('SELECT id FROM sales ORDER BY id');
  const saleIdsByStatusStmt = db.prepare('SELECT id FROM sales WHERE status = ? ORDER BY id');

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

  const draftLinesStmt = db.prepare(`SELECT l.part_id, p.reference, l.quantity
    FROM sale_lines l JOIN parts p ON p.id = l.part_id WHERE l.sale_id = ? ORDER BY l.id`);
  const setValidatedStmt = db.prepare("UPDATE sales SET status = 'VALIDÉE' WHERE id = ? AND status = 'BROUILLON'");

  // Checks every line before the first write. Runs inside the caller's transaction.
  function takeFromStock(id) {
    const sale = saleStmt.get(id);
    if (!sale) throw new Refusal(404, `sale ${id} not found`);
    if (sale.status !== 'BROUILLON') {
      throw new Refusal(409, `sale ${id} cannot be validated, its status is ${sale.status}`);
    }
    for (const l of draftLinesStmt.all(id)) {
      if (exactQuantity(l.part_id) < BigInt(l.quantity)) {
        throw new Refusal(409, `not enough stock of part ${l.reference} to validate sale ${id}`);
      }
    }
    if (Number(setValidatedStmt.run(id).changes) !== 1) throw new Error(`sale ${id} was not updated`);
    recordSale(id);
    // Read before COMMIT: a 500 never follows a stored validation.
    return readSale(id);
  }

  // seg is one raw URL segment. Nothing is awaited: every request shares this connection.
  function validate(send, seg) {
    if (!/^[1-9][0-9]*$/.test(seg)) return send(404, { error: `sale ${seg} not found` });
    let sale;
    try {
      // IMMEDIATE takes the write lock before the reads: the status and the stock
      // cannot change between the checks and the writes.
      db.exec('BEGIN IMMEDIATE');
      sale = takeFromStock(Number(seg));
      db.exec('COMMIT');
    } catch (e) {
      if (db.isTransaction) db.exec('ROLLBACK');
      if (e instanceof Refusal) return send(e.status, { error: e.message });
      console.error(`could not validate the sale, check the sales, sale_lines and stock_movements tables in the database: ${e.message}`);
      return send(500, { error: 'could not validate the sale' });
    }
    send(200, sale);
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
  // One conditional UPDATE: the WHERE clause holds the rule, so only a draft is cancelled.
  const cancelStmt = db.prepare("UPDATE sales SET status = 'ANNULÉE' WHERE id = ? AND status = 'BROUILLON'");

  // seg is one raw URL segment.
  function cancel(send, seg) {
    const notFound = { error: `sale ${seg} not found` };
    if (!/^[1-9][0-9]*$/.test(seg)) return send(404, notFound);
    let cancelled;
    let sale;
    try {
      cancelled = Number(cancelStmt.run(Number(seg)).changes) === 1;
      // After a refusal, read only to tell an unknown sale from a wrong status.
      sale = readSale(Number(seg));
    } catch (e) {
      console.error(`could not cancel the sale, check the sales and sale_lines tables in the database: ${e.message}`);
      return send(500, { error: 'could not cancel the sale' });
    }
    if (!sale) return send(404, notFound);
    if (!cancelled) return send(409, { error: `cannot cancel a sale in status ${sale.status}` });
    send(200, sale);
  }

  // Claims only /sales, /sales/:id and /sales/:id/cancel; returns false for any other URL.
  // Every sale, or those in the given status, by number, each with the body of the single read.
  function list(send, status) {
    let sales;
    try {
      const rows = status === undefined ? saleIdsStmt.all() : saleIdsByStatusStmt.all(status);
      sales = rows.map((row) => readSale(Number(row.id)));
    } catch (e) {
      console.error(`could not read the sales, check the sales and sale_lines tables in the database: ${e.message}`);
      return send(500, { error: 'could not read the sales' });
    }
    send(200, sales);
  }

  // Claims only /sales and /sales/:id; returns false for any other URL, and for a GET
  // on /sales with a query that has no status.
  const customerSalesStmt = db.prepare('SELECT id FROM sales WHERE customer_id = ? ORDER BY id');
  // Gross amounts: returns are not deducted.
  const validatedLinesStmt = db.prepare(`SELECT l.quantity, l.unit_price_cents
    FROM sale_lines l JOIN sales s ON s.id = l.sale_id WHERE s.customer_id = ? AND s.status = 'VALIDÉE'`);

  // null for an unknown customer. Runs inside the caller's transaction.
  function readHistory(customerId) {
    if (!customerStmt.get(customerId)) return null;
    const sales = customerSalesStmt.all(customerId).map((row) => readSale(row.id));
    // Summed in cents from the lines: adding the euro totals would drift.
    let total = 0n;
    for (const l of validatedLinesStmt.all(customerId)) {
      total += BigInt(l.quantity) * BigInt(l.unit_price_cents);
    }
    return { customerId, sales, validatedTotal: Number(total) / 100 };
  }

  // seg is one raw URL segment.
  function history(send, seg) {
    const notFound = { error: `customer ${seg} not found` };
    if (!/^[1-9][0-9]*$/.test(seg)) return send(404, notFound);
    let found;
    try {
      // One read transaction: the history and the total cannot disagree if another process writes.
      db.exec('BEGIN');
      found = readHistory(Number(seg));
      db.exec('COMMIT');
    } catch (e) {
      if (db.isTransaction) db.exec('ROLLBACK');
      console.error(`could not read the sales, check the customers, sales and sale_lines tables in the database: ${e.message}`);
      return send(500, { error: 'could not read the sales' });
    }
    if (!found) return send(404, notFound);
    send(200, found);
  }

  // Claims only /sales, /sales/:id, /sales/:id/validate and /customers/:id/sales; returns
  // false for any other URL.
  function handle(req, send) {
    const h = HISTORY.exec(req.url);
    if (h) {
      if (req.method !== 'GET') {
        send(405, { error: 'method not allowed, use GET' }, { Allow: 'GET' });
      } else {
        history(send, h[1]);
      }
      return true;
    }
    if (COLLECTION.test(req.url)) {
      if (req.method === 'POST') {
        create(req, send);
      } else if (req.method !== 'GET') {
        send(405, { error: 'method not allowed, use GET or POST' }, { Allow: 'GET, POST' });
      } else if (req.url === '/sales') {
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
    const v = VALIDATION.exec(req.url);
    if (v) {
      if (req.method !== 'POST') {
        send(405, { error: 'method not allowed, use POST' }, { Allow: 'POST' });
      } else {
        validate(send, v[1]);
    const c = CANCEL.exec(req.url);
    if (c) {
      if (req.method !== 'POST') {
        send(405, { error: 'method not allowed, use POST' }, { Allow: 'POST' });
      } else {
        cancel(send, c[1]);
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
