'use strict';
// Vehicles: record one for a customer, read it back, find it by its registration, list those of a
// customer and the parts compatible with one. A registration belongs to one vehicle only, however it is
// written: registration_key, upper case without spaces or hyphens, carries the uniqueness.

// One segment only: /vehicles/:id/... stays free.
const COLLECTION = /^\/vehicles(\?.*)?$/;
const ITEM = /^\/vehicles\/([^/?#]+)$/;
const PARTS = /^\/vehicles\/([^/?#]+)\/parts(\?.*)?$/;
const OF_CUSTOMER = /^\/customers\/([^/?#]+)\/vehicles(?:\?.*)?$/;
const SEPARATORS = /[\s\-]/g;

const isId = (v) => Number.isSafeInteger(v) && v >= 1;

// The form under which a registration is unique and searched.
const registrationKey = (typed) => typed.trim().toUpperCase().replace(SEPARATORS, '');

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
  const key = registrationKey(typed);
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

// The customers, models, parts and compatibilities tables must exist. priceToday returns cents,
// exactQuantity a BigInt.
function mount(db, { readJson, priceToday, exactQuantity }) {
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
  const byKeyStmt = db.prepare(
    'SELECT id, customer_id, registration, model_id FROM vehicles WHERE registration_key = ?');
  const byCustomerStmt = db.prepare(
    'SELECT id, customer_id, registration, model_id FROM vehicles WHERE customer_id = ? ORDER BY registration_key');

  // One row per part, whatever the number of year ranges. The years are not filtered: a vehicle has none.
  const partsStmt = db.prepare(`SELECT p.id, p.reference, p.designation, p.price_cents FROM parts p
    WHERE EXISTS (SELECT 1 FROM compatibilities c WHERE c.part_id = p.id AND c.model_id = ?)
    ORDER BY p.reference`);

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

  // registration is the decoded query value, null when the parameter is absent.
  function search(send, registration) {
    const key = registration === null ? '' : registrationKey(registration);
    if (!key) {
      return send(400, { error: 'registration is required, with more than spaces and hyphens' });
    }
    let rows;
    try {
      rows = byKeyStmt.all(key);
    } catch (e) {
      console.error(`could not search the vehicles, check the vehicles table in the database: ${e.message}`);
      return send(500, { error: 'could not search the vehicles' });
    }
    send(200, rows.map(toVehicleJson));
  }

  // seg is one raw URL segment. Answers 404 or 500 itself and returns undefined.
  function find(send, seg) {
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
    return row;
  }

  function read(send, seg) {
    const row = find(send, seg);
    if (row) send(200, toVehicleJson(row));
  }

  function listParts(send, seg) {
    const vehicle = find(send, seg);
    if (!vehicle) return;
    let parts;
    try {
      parts = partsStmt.all(vehicle.model_id).map((p) => ({
        reference: p.reference,
        designation: p.designation,
        price: priceToday(Number(p.id), p.price_cents) / 100,
        quantity: Number(exactQuantity(Number(p.id))),
      }));
    } catch (e) {
      console.error('could not list the parts of the vehicle, check the parts, compatibilities, price '
        + `changes and stock movements tables in the database: ${e.message}`);
      return send(500, { error: 'could not list the parts of the vehicle' });
    }
    send(200, parts);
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

  // Claims only /vehicles (record, or search by ?registration=), /vehicles/:id, /vehicles/:id/parts and
  // /customers/:id/vehicles; returns false for any other URL.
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
      if (req.method === 'POST') {
        create(req, send);
      } else if (req.method === 'GET') {
        search(send, new URLSearchParams(req.url.slice('/vehicles'.length)).get('registration'));
      } else {
        send(405, { error: 'method not allowed, use GET or POST' }, { Allow: 'GET, POST' });
      }
      return true;
    }
    const item = ITEM.exec(req.url);
    const m = item || PARTS.exec(req.url);
    if (!m) return false;
    if (req.method !== 'GET') {
      send(405, { error: 'method not allowed, use GET' }, { Allow: 'GET' });
    } else if (item) {
      read(send, m[1]);
    } else {
      listParts(send, m[1]);
    }
    return true;
  }

  return { handle };
}

module.exports = { mount };
