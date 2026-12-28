'use strict';
// Stock of a part: the movements that explain it, and GET /parts/:reference/stock.
// The stock is never stored: it is always the sum of the movements.

const ROUTE = /^\/parts\/([^/?#]+)\/stock(\?.*)?$/;

// lookup is server.js's GET /parts/:reference: it owns the 405, 400 and 404
// answers. Reads purchase_order_lines: server.js mounts this module after
// purchase-orders.js, which creates that table.
function mount(db, lookup) {
  // recorded_at is null when the date of the receipt was not kept.
  db.exec(`CREATE TABLE IF NOT EXISTS stock_movements(
    id INTEGER PRIMARY KEY,
    part_id INTEGER NOT NULL REFERENCES parts(id),
    type TEXT NOT NULL,
    quantity INTEGER NOT NULL CHECK(quantity > 0),
    order_id INTEGER NOT NULL REFERENCES purchase_orders(id),
    line_id INTEGER NOT NULL REFERENCES purchase_order_lines(id),
    recorded_at TEXT)`);
  db.exec('CREATE INDEX IF NOT EXISTS stock_movements_part ON stock_movements(part_id)');
  db.exec(`CREATE TRIGGER IF NOT EXISTS stock_movements_no_update BEFORE UPDATE ON stock_movements
    BEGIN SELECT RAISE(ABORT, 'a stock movement is never changed'); END`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS stock_movements_no_delete BEFORE DELETE ON stock_movements
    BEGIN SELECT RAISE(ABORT, 'a stock movement is never deleted'); END`);

  // Counts the quantities received without a movement, by a version that did not
  // record them. Runs at every start: it adds only what a line's movements do not
  // explain yet, so it needs no marker, never counts twice, and also repairs the
  // receipts stored by an old version after a rollback. An error is not caught:
  // the server must not start with a wrong stock.
  db.exec(`INSERT INTO stock_movements(part_id, type, quantity, order_id, line_id, recorded_at)
    SELECT l.part_id, 'RECEPTION', l.received_quantity - COALESCE(m.n, 0), l.order_id, l.id, NULL
    FROM purchase_order_lines l
    LEFT JOIN (SELECT line_id, SUM(quantity) AS n FROM stock_movements GROUP BY line_id) m
      ON m.line_id = l.id
    WHERE l.part_id IS NOT NULL AND l.received_quantity > COALESCE(m.n, 0)
    ORDER BY l.id`);

  // The part and the order come from the stored line. A model line inserts nothing.
  const recordStmt = db.prepare(`INSERT INTO stock_movements(part_id, type, quantity, order_id, line_id, recorded_at)
    SELECT part_id, 'RECEPTION', ?, order_id, id, ? FROM purchase_order_lines
    WHERE id = ? AND order_id = ? AND part_id IS NOT NULL`);
  const listStmt = db.prepare(`SELECT id, type, quantity, order_id, line_id, recorded_at
    FROM stock_movements WHERE part_id = ? ORDER BY id`);

  // Records one receipt; lines is [{ lineId, quantity }]. The caller owns the
  // transaction: this function is synchronous and lets errors through, so that
  // the caller rolls back the receipt and its movements together.
  function recordReceipt(orderId, lines) {
    const date = new Date().toISOString();
    for (const l of lines) recordStmt.run(l.quantity, date, l.lineId, orderId);
  }

  // Claims only /parts/:reference/stock[?query]; returns false for any other URL.
  function handle(req, send) {
    const m = ROUTE.exec(req.url);
    if (!m) return false;
    // The segment stays encoded: lookup decodes it.
    lookup({ method: req.method, url: `/parts/${m[1]}` }, (status, body, headers) => {
      if (status !== 200) return send(status, body, headers);
      const movements = listStmt.all(body.id).map((r) => ({
        id: Number(r.id),
        type: r.type,
        quantity: Number(r.quantity),
        orderId: Number(r.order_id),
        lineId: Number(r.line_id),
        date: r.recorded_at,
      }));
      // Added up here, not with an SQL SUM: node:sqlite throws when it reads a
      // total above 2^53, which two lines of the largest quantity reach.
      const quantity = movements.reduce((sum, mv) => sum + mv.quantity, 0);
      send(200, { reference: body.reference, quantity, movements });
    });
    return true;
  }

  return { handle, recordReceipt };
}

module.exports = { mount };
