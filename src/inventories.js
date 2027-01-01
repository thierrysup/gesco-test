'use strict';
// Inventories: open one and read it back. Only one is open at a time: the partial unique index
// holds it in the database, so it also holds across restarts.

// One segment only: /inventories/:id/... is left to other handlers.
const COLLECTION = /^\/inventories(\?.*)?$/;
const ITEM = /^\/inventories\/([^/?#]+)$/;

const OPEN = 'OUVERT';

function toInventoryJson(row) {
  return { id: Number(row.id), status: row.status, openedAt: row.opened_at, closedAt: row.closed_at };
}

function mount(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS inventories(
    id INTEGER PRIMARY KEY,
    status TEXT NOT NULL CHECK(status IN ('OUVERT','CLÔTURÉ')),
    opened_at TEXT NOT NULL,
    closed_at TEXT)`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS inventories_one_open
    ON inventories(status) WHERE status = 'OUVERT'`);
  const insertStmt = db.prepare('INSERT INTO inventories(status, opened_at) VALUES (?, ?)');
  const selectStmt = db.prepare('SELECT id, status, opened_at, closed_at FROM inventories WHERE id = ?');

  // No body is expected and none is read.
  function open(send) {
    const openedAt = new Date().toISOString();
    let r;
    try {
      r = insertStmt.run(OPEN, openedAt);
    } catch (e) {
      if (String(e && e.message).includes('UNIQUE constraint failed')) {
        return send(409, { error: 'an inventory is already open' });
      }
      console.error(`could not open the inventory, check the inventories table in the database: ${e.message}`);
      return send(500, { error: 'could not open the inventory' });
    }
    send(201, toInventoryJson({ id: r.lastInsertRowid, status: OPEN, opened_at: openedAt, closed_at: null }));
  }

  // seg is one raw URL segment.
  function read(send, seg) {
    const notFound = { error: `inventory ${seg} not found` };
    if (!/^[1-9][0-9]*$/.test(seg)) return send(404, notFound);
    let row;
    try {
      row = selectStmt.get(Number(seg));
    } catch (e) {
      console.error(`could not read the inventory, check the inventories table in the database: ${e.message}`);
      return send(500, { error: 'could not read the inventory' });
    }
    if (!row) return send(404, notFound);
    send(200, toInventoryJson(row));
  }

  // Claims only /inventories and /inventories/:id; returns false for any other URL.
  function handle(req, send) {
    if (COLLECTION.test(req.url)) {
      if (req.method !== 'POST') {
        send(405, { error: 'method not allowed, use POST' }, { Allow: 'POST' });
      } else {
        open(send);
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
