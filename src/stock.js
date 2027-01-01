'use strict';
// Stock of a part: the movements that explain it, and GET /parts/:reference/stock.
// The stock is never stored: it is always the sum of the movements.
// Also creates stock_adjustments, which the movements reference (stock-adjustments.js).
// The movements also reference sale_lines and sale_returns, created by sales.js, and
// inventory_lines: inventories.js must be mounted first, or no movement can be inserted.

const ROUTE = /^\/parts\/([^/?#]+)\/stock(\?.*)?$/;

// Five shapes only: a receipt has its order and its line, an adjustment has its
// adjustment, a sale (stock going out) has its sale line, a return has its sale line
// and its return. A sale line has one sale and possibly several returns, so only
// return_id is UNIQUE. An inventory movement has its inventory line, which gives at most
// one. The explicit IS NULL tests matter: SQLite accepts a CHECK that gives NULL.
// recorded_at is null when the date of the receipt was not kept.
function createMovements(db, table) {
  db.exec(`CREATE TABLE ${table}(
    id INTEGER PRIMARY KEY,
    part_id INTEGER NOT NULL REFERENCES parts(id),
    type TEXT NOT NULL,
    quantity INTEGER NOT NULL,
    order_id INTEGER REFERENCES purchase_orders(id),
    line_id INTEGER REFERENCES purchase_order_lines(id),
    recorded_at TEXT,
    adjustment_id INTEGER UNIQUE REFERENCES stock_adjustments(id),
    sale_line_id INTEGER REFERENCES sale_lines(id),
    return_id INTEGER UNIQUE REFERENCES sale_returns(id),
    inventory_line_id INTEGER UNIQUE REFERENCES inventory_lines(id),
    CHECK((type = 'RECEPTION' AND quantity > 0
        AND order_id IS NOT NULL AND line_id IS NOT NULL AND adjustment_id IS NULL
        AND sale_line_id IS NULL AND return_id IS NULL AND inventory_line_id IS NULL)
      OR (type = 'AJUSTEMENT' AND quantity <> 0
        AND order_id IS NULL AND line_id IS NULL AND adjustment_id IS NOT NULL
        AND sale_line_id IS NULL AND return_id IS NULL AND inventory_line_id IS NULL)
      OR (type = 'VENTE' AND quantity < 0
        AND order_id IS NULL AND line_id IS NULL AND adjustment_id IS NULL
        AND sale_line_id IS NOT NULL AND return_id IS NULL AND inventory_line_id IS NULL)
      OR (type = 'RETOUR' AND quantity > 0
        AND order_id IS NULL AND line_id IS NULL AND adjustment_id IS NULL
        AND sale_line_id IS NOT NULL AND return_id IS NOT NULL AND inventory_line_id IS NULL)
      OR (type = 'INVENTAIRE' AND quantity <> 0
        AND order_id IS NULL AND line_id IS NULL AND adjustment_id IS NULL
        AND sale_line_id IS NULL AND return_id IS NULL AND inventory_line_id IS NOT NULL)))`);
}

// Creates the tables, and rebuilds once a stock_movements table made before the
// inventories, with or without the sales and the adjustments: SQLite cannot relax its constraints in place. All in one transaction:
// an error leaves the old table as it was, and is not caught by the caller, so the
// server does not start.
function prepareSchema(db) {
  db.exec('BEGIN IMMEDIATE');
  try {
    // First, because stock_movements references it and foreign keys are enforced.
    db.exec(`CREATE TABLE IF NOT EXISTS stock_adjustments(
      id INTEGER PRIMARY KEY,
      part_id INTEGER NOT NULL REFERENCES parts(id),
      quantity INTEGER NOT NULL CHECK(quantity <> 0),
      reason TEXT NOT NULL,
      comment TEXT NOT NULL,
      author TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('EN_ATTENTE', 'VALIDE', 'REFUSE')),
      created_at TEXT NOT NULL,
      decided_by TEXT,
      decided_at TEXT,
      CHECK((status = 'EN_ATTENTE' AND decided_by IS NULL AND decided_at IS NULL)
        OR (status <> 'EN_ATTENTE' AND decided_by IS NOT NULL AND decided_at IS NOT NULL)))`);
    db.exec('CREATE INDEX IF NOT EXISTS stock_adjustments_part ON stock_adjustments(part_id)');
    const columns = db.prepare('PRAGMA table_info(stock_movements)').all().map((c) => c.name);
    if (columns.length === 0) {
      createMovements(db, 'stock_movements');
    } else if (!columns.includes('inventory_line_id')) {
      createMovements(db, 'rebuilt_movements');
      // The ids are copied: they are the order in which the movements were stored.
      // Every column of the old table exists in the new one.
      const copied = columns.join(', ');
      db.exec(`INSERT INTO rebuilt_movements(${copied}) SELECT ${copied} FROM stock_movements ORDER BY id`);
      // Also drops its index and its triggers, created again below.
      db.exec('DROP TABLE stock_movements');
      db.exec('ALTER TABLE rebuilt_movements RENAME TO stock_movements');
    }
    db.exec('CREATE INDEX IF NOT EXISTS stock_movements_part ON stock_movements(part_id)');
    db.exec(`CREATE TRIGGER IF NOT EXISTS stock_movements_no_update BEFORE UPDATE ON stock_movements
      BEGIN SELECT RAISE(ABORT, 'a stock movement is never changed'); END`);
    db.exec(`CREATE TRIGGER IF NOT EXISTS stock_movements_no_delete BEFORE DELETE ON stock_movements
      BEGIN SELECT RAISE(ABORT, 'a stock movement is never deleted'); END`);
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    throw e;
  }
}

// Exact above 2^53, where Numbers are rounded. Added up here, not with an SQL SUM,
// which can overflow.
function exactSum(rows) {
  return rows.reduce((sum, r) => sum + BigInt(r.quantity), 0n);
}

// lookup is server.js's GET /parts/:reference: it owns the 405, 400 and 404
// answers. Reads purchase_order_lines: server.js mounts this module after
// purchase-orders.js, which creates that table.
function mount(db, lookup) {
  prepareSchema(db);

  // Counts the quantities received without a movement, by a version that did not
  // record them. Runs at every start: it adds only what a line's movements do not
  // explain yet, so it needs no marker, never counts twice, and also repairs the
  // receipts stored by an old version after a rollback. An error is not caught:
  // the server must not start with a wrong stock. The adjustments have no line: left
  // in, they would form one group whose SUM could overflow and stop the start.
  db.exec(`INSERT INTO stock_movements(part_id, type, quantity, order_id, line_id, recorded_at)
    SELECT l.part_id, 'RECEPTION', l.received_quantity - COALESCE(m.n, 0), l.order_id, l.id, NULL
    FROM purchase_order_lines l
    LEFT JOIN (SELECT line_id, SUM(quantity) AS n FROM stock_movements
      WHERE line_id IS NOT NULL GROUP BY line_id) m
      ON m.line_id = l.id
    WHERE l.part_id IS NOT NULL AND l.received_quantity > COALESCE(m.n, 0)
    ORDER BY l.id`);

  // The part and the order come from the stored line. A model line inserts nothing.
  const recordStmt = db.prepare(`INSERT INTO stock_movements(part_id, type, quantity, order_id, line_id, recorded_at)
    SELECT part_id, 'RECEPTION', ?, order_id, id, ? FROM purchase_order_lines
    WHERE id = ? AND order_id = ? AND part_id IS NOT NULL`);
  const adjustStmt = db.prepare(`INSERT INTO stock_movements(part_id, type, quantity, recorded_at, adjustment_id)
    SELECT part_id, 'AJUSTEMENT', quantity, decided_at, id FROM stock_adjustments
    WHERE id = ? AND status = 'VALIDE'`);
  // One movement per line of a validated sale, leaving the stock. No date is kept on
  // the sale: the movement takes the time it is recorded.
  const sellStmt = db.prepare(`INSERT INTO stock_movements(part_id, type, quantity, recorded_at, sale_line_id)
    SELECT l.part_id, 'VENTE', -l.quantity, ?, l.id FROM sale_lines l JOIN sales s ON s.id = l.sale_id
    WHERE s.id = ? AND s.status = 'VALIDÉE' ORDER BY l.id`);
  const saleLineCountStmt = db.prepare('SELECT COUNT(*) AS n FROM sale_lines WHERE sale_id = ?');
  const returnStmt = db.prepare(`INSERT INTO stock_movements(part_id, type, quantity, recorded_at, sale_line_id, return_id)
    SELECT l.part_id, 'RETOUR', r.quantity, r.created_at, l.id, r.id
    FROM sale_returns r JOIN sale_lines l ON l.id = r.sale_line_id WHERE r.id = ?`);
  const quantitiesStmt = db.prepare('SELECT quantity FROM stock_movements WHERE part_id = ?');
  const listStmt = db.prepare(`SELECT m.id, m.type, m.quantity, m.order_id, m.line_id, m.recorded_at,
      m.adjustment_id, m.sale_line_id, l.sale_id, i.inventory_id
    FROM stock_movements m LEFT JOIN sale_lines l ON l.id = m.sale_line_id
      LEFT JOIN inventory_lines i ON i.id = m.inventory_line_id
    WHERE m.part_id = ? ORDER BY m.id`);
  const closedStmt = db.prepare(`SELECT COUNT(l.id) - COUNT(l.stock_at_close) AS missing
    FROM inventories i LEFT JOIN inventory_lines l ON l.inventory_id = i.id
    WHERE i.id = ? AND i.status = 'CLÔTURÉ' GROUP BY i.id`);
  // Brings each counted part to its counted quantity; an equal one gets no movement.
  const inventoryStmt = db.prepare(`INSERT INTO stock_movements(part_id, type, quantity, recorded_at, inventory_line_id)
    SELECT l.part_id, 'INVENTAIRE', l.counted_quantity - l.stock_at_close, i.closed_at, l.id
    FROM inventory_lines l JOIN inventories i ON i.id = l.inventory_id
    WHERE i.id = ? AND l.counted_quantity <> l.stock_at_close ORDER BY l.id`);

  // Records one receipt; lines is [{ lineId, quantity }]. The caller owns the
  // transaction: this function is synchronous and lets errors through, so that
  // the caller rolls back the receipt and its movements together.
  function recordReceipt(orderId, lines) {
    const date = new Date().toISOString();
    for (const l of lines) recordStmt.run(l.quantity, date, l.lineId, orderId);
  }

  // Records the movement of an approved adjustment, dated by its decision. Like
  // recordReceipt: synchronous, throws on failure, and the caller owns the transaction.
  function recordAdjustment(adjustmentId) {
    if (Number(adjustStmt.run(adjustmentId).changes) !== 1) {
      throw new Error(`stock adjustment ${adjustmentId} is not approved: no movement stored`);
    }
  }

  // Records the movements of a validated sale: set its status first, in the same
  // transaction. It does not refuse a second call for the same sale: the caller checks
  // that the sale was a draft. Like recordReceipt: synchronous, throws on failure, and
  // the caller owns the transaction.
  function recordSale(saleId) {
    const stored = Number(sellStmt.run(new Date().toISOString(), saleId).changes);
    if (stored === 0 || stored !== Number(saleLineCountStmt.get(saleId).n)) {
      throw new Error(`sale ${saleId}: no stock movement to store, set it to VALIDÉE and check that it has lines`);
    }
  }

  // Records the movement of a stored return, dated like it. A second call for the same
  // return fails on the UNIQUE return_id. Same contract as recordSale.
  function recordReturn(returnId) {
    if (Number(returnStmt.run(returnId).changes) !== 1) {
      throw new Error(`sale return ${returnId} not found: store it before its movement`);
    }
  }

  // Records the movements of a closed inventory, dated by its closing: set its status,
  // closed_at and the stock_at_close of each line first, in the same transaction. It may
  // store none. A second call fails on the UNIQUE inventory_line_id when there was a
  // difference. Same contract as recordSale.
  function recordInventory(inventoryId) {
    const closed = closedStmt.get(inventoryId);
    if (!closed || Number(closed.missing) !== 0) {
      throw new Error(`inventory ${inventoryId}: no stock movement stored, close it and store the stock_at_close of its lines first`);
    }
    inventoryStmt.run(inventoryId);
  }

  // The stock of a part, by numeric part id, as a BigInt.
  function exactQuantity(partId) {
    return exactSum(quantitiesStmt.all(partId));
  }

  function toMovement(r) {
    const received = r.type === 'RECEPTION';
    const movement = {
      id: Number(r.id),
      type: r.type,
      quantity: Number(r.quantity),
      orderId: received ? Number(r.order_id) : null,
      lineId: received ? Number(r.line_id) : null,
      date: r.recorded_at,
    };
    // Each type adds only its own fields: a receipt keeps exactly its fields.
    if (r.type === 'AJUSTEMENT') movement.adjustmentId = Number(r.adjustment_id);
    if (r.type === 'VENTE' || r.type === 'RETOUR') {
      movement.saleId = Number(r.sale_id);
      movement.saleLineId = Number(r.sale_line_id);
    }
    if (r.type === 'INVENTAIRE') movement.inventoryId = Number(r.inventory_id);
    return movement;
  }

  // Claims only /parts/:reference/stock[?query]; returns false for any other URL.
  function handle(req, send) {
    const m = ROUTE.exec(req.url);
    if (!m) return false;
    // The segment stays encoded: lookup decodes it.
    lookup({ method: req.method, url: `/parts/${m[1]}` }, (status, body, headers) => {
      if (status !== 200) return send(status, body, headers);
      const movements = listStmt.all(body.id).map(toMovement);
      // Two sums on purpose. With any other movement than a receipt the exact one is
      // needed: rounded steps can end below 0. With receipts only, the answer stays the
      // one given before the adjustments existed, rounding above 2^53 included.
      const quantity = movements.some((mv) => mv.type !== 'RECEPTION')
        ? Number(exactSum(movements))
        : movements.reduce((sum, mv) => sum + mv.quantity, 0);
      send(200, { reference: body.reference, quantity, movements });
    });
    return true;
  }

  return { handle, recordReceipt, exactQuantity, recordAdjustment, recordSale, recordReturn, recordInventory };
}

module.exports = { mount };
