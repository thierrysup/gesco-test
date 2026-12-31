'use strict';
// Returns of a validated sale: POST /sales/:id/returns. A part is never returned beyond
// the quantity sold, earlier returns counted. The stock rises through stock.js.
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

function mount(db, { readJson, recordReturn }) {
  const saleStmt = db.prepare('SELECT status FROM sales WHERE id = ?');
  const partStmt = db.prepare('SELECT id FROM parts WHERE reference = ?');
  const lineStmt = db.prepare('SELECT id, quantity FROM sale_lines WHERE sale_id = ? AND part_id = ?');
  const returnedStmt = db.prepare('SELECT quantity FROM sale_returns WHERE sale_line_id = ?');
  const insertStmt = db.prepare(
    'INSERT INTO sale_returns(sale_line_id, quantity, reason, created_at) VALUES (?, ?, ?, ?)');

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
    return { id, saleId, partReference, quantity, reason, date };
  }

  // seg is one raw URL segment.
  async function create(req, send, seg) {
    if (!/^[1-9][0-9]*$/.test(seg)) return send(404, { error: `sale ${seg} not found` });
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
    if (req.method !== 'POST') {
      send(405, { error: 'method not allowed, use POST' }, { Allow: 'POST' });
    } else {
      create(req, send, m[1]);
    }
    return true;
  }

  return { handle };
}

module.exports = { mount };
