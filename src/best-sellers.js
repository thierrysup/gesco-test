'use strict';
// The best-selling parts: quantity sold in validated sales, minus the quantity returned.
// Read only.

const LIST = /^\/best-selling-parts(\?.*)?$/;

// Mounted after sales.js, which creates sales, sale_lines and sale_returns.
function mount(db) {
  // Two reads, never one join: a line would be counted once per return.
  const soldStmt = db.prepare(`SELECT l.part_id, p.reference, p.designation, l.quantity
    FROM sale_lines l JOIN sales s ON s.id = l.sale_id JOIN parts p ON p.id = l.part_id
    WHERE s.status = 'VALIDÉE' ORDER BY p.reference`);
  const returnedStmt = db.prepare(`SELECT l.part_id, r.quantity
    FROM sale_returns r JOIN sale_lines l ON l.id = r.sale_line_id JOIN sales s ON s.id = l.sale_id
    WHERE s.status = 'VALIDÉE'`);

  // Runs inside the caller's transaction. Added up as BigInt: an SQL SUM can overflow.
  function rank() {
    const parts = new Map();
    for (const { part_id, reference, designation, quantity } of soldStmt.all()) {
      const part = parts.get(part_id) ?? { reference, designation, quantity: 0n };
      part.quantity += BigInt(quantity);
      parts.set(part_id, part);
    }
    for (const { part_id, quantity } of returnedStmt.all()) {
      parts.get(part_id).quantity -= BigInt(quantity);
    }
    // The sort is stable: ties keep the reference order of the first read.
    return [...parts.values()]
      .filter((p) => p.quantity > 0n)
      .sort((a, b) => Number(b.quantity > a.quantity) - Number(b.quantity < a.quantity))
      .map((p) => ({ ...p, quantity: Number(p.quantity) }));
  }

  function list(send) {
    let parts;
    try {
      // One read transaction: the two reads cannot disagree if another process writes.
      db.exec('BEGIN');
      parts = rank();
      db.exec('COMMIT');
    } catch (e) {
      if (db.isTransaction) db.exec('ROLLBACK');
      console.error('could not read the best-selling parts, check the parts, sales, sale_lines and '
        + `sale_returns tables in the database: ${e.message}`);
      return send(500, { error: 'could not read the best-selling parts' });
    }
    send(200, parts);
  }

  // Claims only /best-selling-parts; returns false for any other URL.
  function handle(req, send) {
    if (!LIST.test(req.url)) return false;
    if (req.method !== 'GET') {
      send(405, { error: 'method not allowed, use GET' }, { Allow: 'GET' });
    } else {
      list(send);
    }
    return true;
  }

  return { handle };
}

module.exports = { mount };
