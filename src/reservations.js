'use strict';
// Reservations: set a quantity of a part aside for a customer. Never more than the
// available quantity, which is the stock minus the active reservations, computed at
// each reservation and never stored. A reservation moves no stock.
// Also shows the stock, reserved and available quantity of a part.

// Of the reservations, only the collection: any /reservations/:id/... belongs to other modules.
const COLLECTION = /^\/reservations(?:\?.*)?$/;
const AVAILABILITY = /^\/parts\/([^/?#]+)\/availability(\?.*)?$/;

// A refusal decided inside the transaction, answered after the rollback.
class Refusal extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function validateReservation(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'body must be a JSON object with customerId, partReference, quantity' };
  }
  const { customerId, partReference, quantity } = body;
  if (!Number.isSafeInteger(customerId) || customerId < 1) return { error: 'customerId must be an integer >= 1' };
  if (typeof partReference !== 'string' || !partReference.trim()) {
    return { error: 'partReference is required (non-empty text)' };
  }
  if (!Number.isSafeInteger(quantity) || quantity <= 0) {
    return { error: `quantity must be an integer > 0, at most ${Number.MAX_SAFE_INTEGER}` };
  }
  return { reservation: { customerId, partReference: partReference.trim(), quantity } };
}

function mount(db, { readJson, exactQuantity }) {
  // Both statuses are there from the start: SQLite cannot widen a CHECK in place.
  db.exec(`CREATE TABLE IF NOT EXISTS reservations(
    id INTEGER PRIMARY KEY,
    customer_id INTEGER NOT NULL REFERENCES customers(id),
    part_id INTEGER NOT NULL REFERENCES parts(id),
    quantity INTEGER NOT NULL CHECK(quantity > 0),
    status TEXT NOT NULL CHECK(status IN ('ACTIVE','ANNULÉE')))`);
  db.exec('CREATE INDEX IF NOT EXISTS reservations_part ON reservations(part_id)');
  const customerStmt = db.prepare('SELECT id FROM customers WHERE id = ?');
  const partStmt = db.prepare('SELECT id FROM parts WHERE reference = ?');
  // Not summed in SQL: a SUM of large quantities can overflow.
  const activeStmt = db.prepare("SELECT quantity FROM reservations WHERE part_id = ? AND status = 'ACTIVE'");
  const insertStmt = db.prepare(
    "INSERT INTO reservations(customer_id, part_id, quantity, status) VALUES (?, ?, ?, 'ACTIVE')");

  // Checks everything before the write. Runs inside the caller's transaction.
  function store({ customerId, partReference, quantity }) {
    if (!customerStmt.get(customerId)) throw new Refusal(404, `customer ${customerId} not found`);
    const part = partStmt.get(partReference);
    if (!part) throw new Refusal(404, `part ${partReference} not found`);
    let available = exactQuantity(part.id);
    for (const r of activeStmt.all(part.id)) available -= BigInt(r.quantity);
    if (BigInt(quantity) > available) {
      throw new Refusal(409, `not enough available quantity of part ${partReference} to reserve ${quantity}`);
    }
    const id = Number(insertStmt.run(customerId, part.id, quantity).lastInsertRowid);
    return { id, customerId, partReference, quantity, status: 'ACTIVE' };
  }

  async function create(req, send) {
    const body = await readJson(req);
    if (body.error) return send(400, { error: body.error });
    const v = validateReservation(body.value);
    if (v.error) return send(400, { error: v.error });
    // No await from here to COMMIT: every request shares this connection.
    let reservation;
    try {
      // IMMEDIATE takes the write lock before the reads: the available quantity
      // cannot change between the check and the insert.
      db.exec('BEGIN IMMEDIATE');
      reservation = store(v.reservation);
      db.exec('COMMIT');
    } catch (e) {
      if (db.isTransaction) db.exec('ROLLBACK');
      if (e instanceof Refusal) return send(e.status, { error: e.message });
      console.error(`could not store the reservation, check the reservations and stock_movements tables in the database: ${e.message}`);
      return send(500, { error: 'could not store the reservation' });
    }
    send(201, reservation);
  }

  // Nothing is stored: both quantities are read at each request. Sales ignore
  // reservations, so available can be negative and is shown as it is.
  function availability(send, seg) {
    let reference;
    try {
      reference = decodeURIComponent(seg).trim();
    } catch {
      return send(400, { error: 'reference is not valid URL encoding' });
    }
    try {
      const part = partStmt.get(reference);
      if (!part) return send(404, { error: `part ${reference} not found` });
      const stock = exactQuantity(part.id);
      let reserved = 0n;
      for (const r of activeStmt.all(part.id)) reserved += BigInt(r.quantity);
      send(200, { reference, stock: Number(stock), reserved: Number(reserved), available: Number(stock - reserved) });
    } catch (e) {
      console.error(`could not read the availability, check the parts, reservations and stock_movements tables in the database: ${e.message}`);
      send(500, { error: 'could not read the availability' });
    }
  }

  // Claims only /reservations and /parts/:reference/availability; returns false for any other URL.
  function handle(req, send) {
    const m = AVAILABILITY.exec(req.url);
    if (m) {
      if (req.method !== 'GET') {
        send(405, { error: 'method not allowed, use GET' }, { Allow: 'GET' });
      } else {
        availability(send, m[1]);
      }
      return true;
    }
    if (!COLLECTION.test(req.url)) return false;
    if (req.method !== 'POST') {
      send(405, { error: 'method not allowed, use POST' }, { Allow: 'POST' });
    } else {
      create(req, send);
    }
    return true;
  }

  return { handle };
}

module.exports = { mount };
