'use strict';
// Returns of a sale: GET and POST /sales/:id/returns. Only a validated sale takes a return,
// and a part is never returned beyond the quantity sold, earlier returns counted.
// The stock rises through stock.js.
// sales.js creates sale_returns.

const ROUTE = /^\/sales\/([^/?#]+)\/returns(\?.*)?$/;

// A refusal decided inside the transaction, answered after the rollback.
class Refusal extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function isText(v) {
  return typeof v === 'string' && v.trim() !== '';
}

function validateReturn(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'body must be a JSON object with partReference, quantity, reason' };
  }
  const { partReference, quantity, reason } = body;
  if (!isText(partReference)) return { error: 'partReference is required (non-empty text)' };
  if (!Number.isSafeInteger(quantity) || quantity <= 0) {
    return { error: `quantity must be an integer > 0, at most ${Number.MAX_SAFE_INTEGER}` };
  }
  if (!isText(reason)) return { error: 'reason is required (non-empty text)' };
  return { value: { partReference: partReference.trim(), quantity, reason: reason.trim() } };
}

// The body of one return, as answered by POST and GET.
function toReturn({ id, saleId, partReference, quantity, reason, date }) {
  return { id: Number(id), saleId: Number(saleId), partReference, quantity: Number(quantity), reason, date };
}

function mount(db, { readJson, recordReturn }) {
  const saleStmt = db.prepare('SELECT status FROM sales WHERE id = ?');
  const partStmt = db.prepare('SELECT id FROM parts WHERE reference = ?');
  const lineStmt = db.prepare('SELECT id, quantity FROM sale_lines WHERE sale_id = ? AND part_id = ?');
  const returnedStmt = db.prepare('SELECT quantity FROM sale_returns WHERE sale_line_id = ?');
  const insertStmt = db.prepare(
    'INSERT INTO sale_returns(sale_line_id, quantity, reason, created_at) VALUES (?, ?, ?, ?)');

  const listStmt = db.prepare(`
    SELECT r.id, l.sale_id AS saleId, p.reference AS partReference, r.quantity, r.reason,
      r.created_at AS date
    FROM sale_returns r
    JOIN sale_lines l ON l.id = r.sale_line_id
    JOIN parts p ON p.id = l.part_id
    WHERE l.sale_id = ?
    ORDER BY r.id`);

  // Checks everything before the first write. Runs inside the caller's transaction.
  function store(saleId, { partReference, quantity, reason }) {
    const sale = saleStmt.get(saleId);
    if (!sale) throw new Refusal(404, `sale ${saleId} not found`);
    const part = partStmt.get(partReference);
    if (!part) throw new Refusal(404, `part ${partReference} not found`);
    if (sale.status !== 'VALIDÉE') {
      throw new Refusal(409, `sale ${saleId} cannot take a return, its status is ${sale.status}`);
    }
    const line = lineStmt.get(saleId, part.id);
    if (!line) throw new Refusal(409, `part ${partReference} is not in sale ${saleId}`);
    // Added up here as BigInt: an SQL SUM can overflow.
    const returned = returnedStmt.all(line.id).reduce((sum, r) => sum + BigInt(r.quantity), 0n);
    const returnable = BigInt(line.quantity) - returned;
    if (BigInt(quantity) > returnable) {
      throw new Refusal(409,
        `quantity is too high: ${returnable} of part ${partReference} can still be returned on sale ${saleId}`);
    }
    const date = new Date().toISOString();
    const id = Number(insertStmt.run(line.id, quantity, reason, date).lastInsertRowid);
    recordReturn(id);
    return toReturn({ id, saleId, partReference, quantity, reason, date });
  }

  const isSaleId = (seg) => /^[1-9][0-9]*$/.test(seg);

  // seg is one raw URL segment.
  function list(send, seg) {
    let rows;
    try {
      if (!isSaleId(seg) || !saleStmt.get(Number(seg))) return send(404, { error: `sale ${seg} not found` });
      rows = listStmt.all(Number(seg));
    } catch (e) {
      console.error(`could not read the returns, check the sale_returns table in the database: ${e.message}`);
      return send(500, { error: 'could not read the returns' });
    }
    send(200, rows.map(toReturn));
  }

  async function create(req, send, seg) {
    if (!isSaleId(seg)) return send(404, { error: `sale ${seg} not found` });
    const body = await readJson(req);
    if (body.error) return send(400, { error: body.error });
    const v = validateReturn(body.value);
    if (v.error) return send(400, { error: v.error });
    // No await from here to COMMIT: every request shares this connection.
    let stored;
    try {
      // IMMEDIATE takes the write lock before the reads: the quantity already
      // returned cannot change between the cap and the insert.
      db.exec('BEGIN IMMEDIATE');
      stored = store(Number(seg), v.value);
      db.exec('COMMIT');
    } catch (e) {
      if (db.isTransaction) db.exec('ROLLBACK');
      if (e instanceof Refusal) return send(e.status, { error: e.message });
      console.error(`could not record the return, check the sale_returns and stock_movements tables in the database: ${e.message}`);
      return send(500, { error: 'could not record the return' });
    }
    send(201, stored);
  }

  // Claims only /sales/:id/returns; returns false for any other URL.
  function handle(req, send) {
    const m = ROUTE.exec(req.url);
    if (!m) return false;
    if (req.method === 'GET') {
      list(send, m[1]);
    } else if (req.method === 'POST') {
      create(req, send, m[1]);
    } else {
      send(405, { error: 'method not allowed, use GET or POST' }, { Allow: 'GET, POST' });
    }
    return true;
  }

  return { handle };
}

module.exports = { mount };
