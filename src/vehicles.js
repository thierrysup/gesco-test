'use strict';
// Vehicles: record one for a customer, read it back, list those of a customer. A registration belongs to
// one vehicle only, however it is written: registration_key, upper case without spaces or hyphens,
// carries the uniqueness.

// One segment only: /vehicles/:id/... stays free.
const COLLECTION = /^\/vehicles(\?.*)?$/;
const ITEM = /^\/vehicles\/([^/?#]+)$/;
const OF_CUSTOMER = /^\/customers\/([^/?#]+)\/vehicles(?:\?.*)?$/;
const SEPARATORS = /[\s\-]/g;

const isId = (v) => Number.isSafeInteger(v) && v >= 1;

function validateVehicle(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'body must be a JSON object with customerId, registration, modelId' };
  }
  const { customerId, registration, modelId } = body;
  if (!isId(customerId)) return { error: 'customerId must be an integer >= 1' };
  if (typeof registration !== 'string' || !registration.trim()) {
    return { error: 'registration is required (non-empty text)' };
  }
  const typed = registration.trim();
  const key = typed.toUpperCase().replace(SEPARATORS, '');
  if (!key) return { error: 'registration must contain more than spaces and hyphens' };
  if (!isId(modelId)) return { error: 'modelId must be an integer >= 1' };
  return { vehicle: { customerId, registration: typed, modelId }, key };
}

// Never registration_key: it is only there for the uniqueness.
function toVehicleJson(row) {
  return {
    id: Number(row.id),
    customerId: Number(row.customer_id),
    registration: row.registration,
    modelId: Number(row.model_id),
  };
}

// The customers and models tables must exist.
function mount(db, { readJson }) {
  db.exec(`CREATE TABLE IF NOT EXISTS vehicles(
    id INTEGER PRIMARY KEY,
    customer_id INTEGER NOT NULL REFERENCES customers(id),
    registration TEXT NOT NULL,
    registration_key TEXT NOT NULL UNIQUE,
    model_id INTEGER NOT NULL REFERENCES models(id))`);
  const customerStmt = db.prepare('SELECT id FROM customers WHERE id = ?');
  const modelStmt = db.prepare('SELECT id FROM models WHERE id = ?');
  const insertStmt = db.prepare(
    'INSERT INTO vehicles(customer_id, registration, registration_key, model_id) VALUES (?, ?, ?, ?)');
  const selectStmt = db.prepare('SELECT id, customer_id, registration, model_id FROM vehicles WHERE id = ?');
  const byCustomerStmt = db.prepare(
    'SELECT id, customer_id, registration, model_id FROM vehicles WHERE customer_id = ? ORDER BY registration_key');

  async function create(req, send) {
    const body = await readJson(req);
    if (body.error) return send(400, { error: body.error });
    const v = validateVehicle(body.value);
    if (v.error) return send(400, { error: v.error });
    const { customerId, registration, modelId } = v.vehicle;
    let r;
    try {
      if (!customerStmt.get(customerId)) return send(404, { error: `customer ${customerId} not found` });
      if (!modelStmt.get(modelId)) return send(404, { error: `model ${modelId} not found` });
      r = insertStmt.run(customerId, registration, v.key, modelId);
    } catch (e) {
      if (String(e && e.message).includes('UNIQUE constraint failed')) {
        return send(409, { error: `registration ${registration} already used` });
      }
      console.error('could not store the vehicle, check the vehicles, customers and models tables '
        + `in the database: ${e.message}`);
      return send(500, { error: 'could not store the vehicle' });
    }
    send(201, toVehicleJson({
      id: r.lastInsertRowid, customer_id: customerId, registration, model_id: modelId,
    }));
  }

  // seg is one raw URL segment.
  function read(send, seg) {
    const notFound = { error: `vehicle ${seg} not found` };
    if (!/^[1-9][0-9]*$/.test(seg)) return send(404, notFound);
    let row;
    try {
      row = selectStmt.get(Number(seg));
    } catch (e) {
      console.error(`could not read the vehicle, check the vehicles table in the database: ${e.message}`);
      return send(500, { error: 'could not read the vehicle' });
    }
    if (!row) return send(404, notFound);
    send(200, toVehicleJson(row));
  }

  // seg is one raw URL segment.
  function listOfCustomer(send, seg) {
    const notFound = { error: `customer ${seg} not found` };
    if (!/^[1-9][0-9]*$/.test(seg)) return send(404, notFound);
    let rows;
    try {
      if (!customerStmt.get(Number(seg))) return send(404, notFound);
      rows = byCustomerStmt.all(Number(seg));
    } catch (e) {
      console.error('could not list the vehicles, check the vehicles and customers tables '
        + `in the database: ${e.message}`);
      return send(500, { error: 'could not list the vehicles' });
    }
    send(200, rows.map(toVehicleJson));
  }

  // Claims only /vehicles, /vehicles/:id and /customers/:id/vehicles; returns false for any other URL.
  function handle(req, send) {
    const c = OF_CUSTOMER.exec(req.url);
    if (c) {
      if (req.method !== 'GET') {
        send(405, { error: 'method not allowed, use GET' }, { Allow: 'GET' });
      } else {
        listOfCustomer(send, c[1]);
      }
      return true;
    }
    if (COLLECTION.test(req.url)) {
      if (req.method !== 'POST') {
        send(405, { error: 'method not allowed, use POST' }, { Allow: 'POST' });
      } else {
        create(req, send);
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
