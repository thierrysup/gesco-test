'use strict';
// Inventories: open one, read it back, list them all or by status, record or correct the counted quantity of a part while it
// is open, show the differences between the counts and the stock, and close it. Only one is open at
// a time: the partial unique index holds it in the database, so it also holds across restarts.
// Counting neither reads nor writes the stock; the differences only read it. Closing sets the stock
// of each counted part to its counted quantity and freezes the differences.

// Exact shapes only: any other /inventories/:id/... is left to other handlers.
const COLLECTION = /^\/inventories(\?.*)?$/;
const ITEM = /^\/inventories\/([^/?#]+)$/;
const COUNT = /^\/inventories\/([^/?#]+)\/counts\/([^/?#]+)$/;
const DIFFERENCES = /^\/inventories\/([^/?#]+)\/differences$/;
const CLOSE = /^\/inventories\/([^/?#]+)\/close$/;

const OPEN = 'OUVERT';
const CLOSED = 'CLÔTURÉ';
const STATUSES = [OPEN, CLOSED];

function toInventoryJson(row) {
  return { id: Number(row.id), status: row.status, openedAt: row.opened_at, closedAt: row.closed_at };
}

function mount(db, { readJson, exactQuantity, recordInventory }) {
  db.exec(`CREATE TABLE IF NOT EXISTS inventories(
    id INTEGER PRIMARY KEY,
    status TEXT NOT NULL CHECK(status IN ('OUVERT','CLÔTURÉ')),
    opened_at TEXT NOT NULL,
    closed_at TEXT)`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS inventories_one_open
    ON inventories(status) WHERE status = 'OUVERT'`);
  // One line per inventory and part. stock_at_close stays null while the inventory is open.
  db.exec(`CREATE TABLE IF NOT EXISTS inventory_lines(
    id INTEGER PRIMARY KEY,
    inventory_id INTEGER NOT NULL REFERENCES inventories(id),
    part_id INTEGER NOT NULL REFERENCES parts(id),
    counted_quantity INTEGER NOT NULL CHECK(counted_quantity >= 0),
    stock_at_close INTEGER,
    UNIQUE(inventory_id, part_id))`);
  const insertStmt = db.prepare('INSERT INTO inventories(status, opened_at) VALUES (?, ?)');
  const selectStmt = db.prepare('SELECT id, status, opened_at, closed_at FROM inventories WHERE id = ?');
  const listStmt = db.prepare('SELECT id, status, opened_at, closed_at FROM inventories ORDER BY id');
  const listByStatusStmt = db.prepare(
    'SELECT id, status, opened_at, closed_at FROM inventories WHERE status = ? ORDER BY id');
  const partStmt = db.prepare('SELECT id FROM parts WHERE reference = ?');
  const lineStmt = db.prepare('SELECT id FROM inventory_lines WHERE inventory_id = ? AND part_id = ?');
  const insertLineStmt = db.prepare(
    'INSERT INTO inventory_lines(inventory_id, part_id, counted_quantity) VALUES (?, ?, ?)');
  const updateLineStmt = db.prepare('UPDATE inventory_lines SET counted_quantity = ? WHERE id = ?');
  const countedStmt = db.prepare(`SELECT l.id, l.part_id, p.reference, l.counted_quantity, l.stock_at_close
    FROM inventory_lines l JOIN parts p ON p.id = l.part_id
    WHERE l.inventory_id = ? ORDER BY p.reference`);
  // A stock_at_close can be above 2^53, where reading a Number throws.
  countedStmt.setReadBigInts(true);
  const freezeStmt = db.prepare('UPDATE inventory_lines SET stock_at_close = ? WHERE id = ?');
  const closeStmt = db.prepare('UPDATE inventories SET status = ?, closed_at = ? WHERE id = ?');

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

  // Every inventory, or those in the given status, by number, each with the body of the single read.
  function list(send, status) {
    let inventories;
    try {
      const rows = status === undefined ? listStmt.all() : listByStatusStmt.all(status);
      inventories = rows.map(toInventoryJson);
    } catch (e) {
      console.error(`could not list the inventories, check the inventories table in the database: ${e.message}`);
      return send(500, { error: 'could not list the inventories' });
    }
    send(200, inventories);
  }

  // Checks and writes one counted line; returns { status, body }. Runs inside a transaction.
  function storeCount(seg, reference, quantity) {
    const refuse = (status, error) => ({ status, body: { error } });
    const inventory = /^[1-9][0-9]*$/.test(seg) ? selectStmt.get(Number(seg)) : undefined;
    if (!inventory) return refuse(404, `inventory ${seg} not found`);
    const part = partStmt.get(reference);
    if (!part) return refuse(404, `part ${reference} not found`);
    if (inventory.status !== OPEN) return refuse(409, `inventory ${seg} is not open`);
    const line = lineStmt.get(inventory.id, part.id);
    if (line) updateLineStmt.run(quantity, line.id);
    else insertLineStmt.run(inventory.id, part.id, quantity);
    const body = { inventoryId: Number(inventory.id), partReference: reference, quantity };
    return { status: line ? 200 : 201, body };
  }

  // seg and rawReference are raw URL segments.
  async function count(req, send, seg, rawReference) {
    let reference;
    try {
      reference = decodeURIComponent(rawReference).trim();
    } catch {
      return send(400, { error: 'reference is not valid URL encoding' });
    }
    // The only await: all requests share one connection, so another request could
    // run inside the transaction if anything were awaited between BEGIN and its end.
    const body = await readJson(req);
    if (body.error) return send(400, { error: body.error });
    const { value } = body;
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return send(400, { error: 'body must be a JSON object with quantity' });
    }
    const { quantity } = value;
    // Safe integers only: node:sqlite throws when it reads back a larger one.
    if (!Number.isSafeInteger(quantity) || quantity < 0) {
      return send(400, { error: 'quantity must be an integer from 0 to 9007199254740991' });
    }
    let out;
    try {
      // IMMEDIATE takes the write lock before the reads: the inventory cannot be
      // closed between the status check and the write.
      db.exec('BEGIN IMMEDIATE');
      out = storeCount(seg, reference, quantity);
      db.exec('COMMIT');
    } catch (e) {
      if (db.isTransaction) db.exec('ROLLBACK');
      console.error(`could not store the count, check the inventories, inventory_lines and parts tables in the database: ${e.message}`);
      return send(500, { error: 'could not store the count' });
    }
    send(out.status, out.body);
  }

  // Checks and closes one inventory; returns { status, body }. Runs inside a transaction, which
  // the caller commits on 200 only.
  function storeClose(seg) {
    const refuse = (status, error) => ({ status, body: { error } });
    const inventory = /^[1-9][0-9]*$/.test(seg) ? selectStmt.get(Number(seg)) : undefined;
    if (!inventory) return refuse(404, `inventory ${seg} not found`);
    if (inventory.status !== OPEN) return refuse(409, `inventory ${seg} is not open`);
    const id = Number(inventory.id);
    for (const l of countedStmt.all(id)) {
      // The stock of now, not of the count.
      const stock = exactQuantity(l.part_id);
      // A movement that large could not be read back.
      if (!Number.isSafeInteger(Number(l.counted_quantity - stock))) {
        return refuse(409, `inventory ${seg}: the difference for part ${l.reference} is too large to store`);
      }
      freezeStmt.run(stock, l.id);
    }
    const closedAt = new Date().toISOString();
    closeStmt.run(CLOSED, closedAt, id);
    recordInventory(id);
    return { status: 200, body: toInventoryJson({ ...inventory, status: CLOSED, closed_at: closedAt }) };
  }

  // No body is expected and none is read. Nothing is awaited: all requests share one connection.
  function close(send, seg) {
    let out;
    try {
      db.exec('BEGIN IMMEDIATE');
      out = storeClose(seg);
      db.exec(out.status === 200 ? 'COMMIT' : 'ROLLBACK');
    } catch (e) {
      if (db.isTransaction) db.exec('ROLLBACK');
      console.error(`could not close the inventory, check the inventories, inventory_lines and stock_movements tables in the database: ${e.message}`);
      return send(500, { error: 'could not close the inventory' });
    }
    send(out.status, out.body);
  }

  // One row per counted part, against its current stock, or against the stock at closing once the
  // inventory is closed. seg is one raw URL segment.
  function differences(send, seg) {
    const notFound = { error: `inventory ${seg} not found` };
    if (!/^[1-9][0-9]*$/.test(seg)) return send(404, notFound);
    let rows;
    try {
      const inventory = selectStmt.get(Number(seg));
      if (!inventory) return send(404, notFound);
      rows = countedStmt.all(Number(seg)).map((l) => {
        const stock = inventory.status === CLOSED ? l.stock_at_close : exactQuantity(l.part_id);
        return {
          reference: l.reference,
          stock: Number(stock),
          counted: Number(l.counted_quantity),
          difference: Number(l.counted_quantity - stock),
        };
      });
    } catch (e) {
      console.error(`could not read the differences, check the inventories, inventory_lines, parts and stock_movements tables in the database: ${e.message}`);
      return send(500, { error: 'could not read the differences' });
    }
    send(200, rows);
  }

  // Claims only /inventories (POST, and GET with an optional ?status=), /inventories/:id, /inventories/:id/counts/:reference,
  // /inventories/:id/differences and /inventories/:id/close; returns false for any other URL.
  function handle(req, send) {
    if (COLLECTION.test(req.url)) {
      if (req.method === 'POST') {
        open(send);
      } else if (req.method === 'GET') {
        const status = new URLSearchParams(req.url.slice('/inventories'.length)).get('status');
        if (status === null) {
          list(send);
        } else if (STATUSES.includes(status)) {
          list(send, status);
        } else {
          send(400, { error: `status must be one of ${STATUSES.join(', ')}` });
        }
      } else {
        send(405, { error: 'method not allowed, use GET or POST' }, { Allow: 'GET, POST' });
      }
      return true;
    }
    const c = COUNT.exec(req.url);
    if (c) {
      if (req.method !== 'PUT') {
        send(405, { error: 'method not allowed, use PUT' }, { Allow: 'PUT' });
      } else {
        count(req, send, c[1], c[2]);
      }
      return true;
    }
    const d = DIFFERENCES.exec(req.url);
    if (d) {
      if (req.method !== 'GET') {
        send(405, { error: 'method not allowed, use GET' }, { Allow: 'GET' });
      } else {
        differences(send, d[1]);
      }
      return true;
    }
    const x = CLOSE.exec(req.url);
    if (x) {
      if (req.method !== 'POST') {
        send(405, { error: 'method not allowed, use POST' }, { Allow: 'POST' });
      } else {
        close(send, x[1]);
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
