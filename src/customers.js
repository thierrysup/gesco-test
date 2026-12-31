'use strict';
// Customers: record one and read it back. A phone belongs to one customer only, however
// it is written: phone_key, the phone without its separators, carries the uniqueness.

// One segment only: /customers/:id/... belongs to other modules.
const COLLECTION = /^\/customers(\?.*)?$/;
const ITEM = /^\/customers\/([^/?#]+)$/;
const SEPARATORS = /[\s.\-()\[\]]/g;

function validateCustomer(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'body must be a JSON object with name, phone, city' };
  }
  const customer = {};
  for (const field of ['name', 'phone', 'city']) {
    const value = body[field];
    if (typeof value !== 'string' || !value.trim()) {
      return { error: `${field} is required (non-empty text)` };
    }
    customer[field] = value.trim();
  }
  const phoneKey = customer.phone.replace(SEPARATORS, '');
  if (!phoneKey) return { error: 'phone must contain more than separators' };
  return { customer, phoneKey };
}

// Never phone_key: it is only there for the uniqueness.
function toCustomerJson(row) {
  return { id: Number(row.id), name: row.name, phone: row.phone, city: row.city };
}

function mount(db, { readJson }) {
  db.exec(`CREATE TABLE IF NOT EXISTS customers(
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    phone TEXT NOT NULL,
    phone_key TEXT NOT NULL UNIQUE,
    city TEXT NOT NULL)`);
  const insertStmt = db.prepare('INSERT INTO customers(name, phone, phone_key, city) VALUES (?, ?, ?, ?)');
  const selectStmt = db.prepare('SELECT id, name, phone, city FROM customers WHERE id = ?');

  async function create(req, send) {
    const body = await readJson(req);
    if (body.error) return send(400, { error: body.error });
    const v = validateCustomer(body.value);
    if (v.error) return send(400, { error: v.error });
    const { name, phone, city } = v.customer;
    let r;
    try {
      r = insertStmt.run(name, phone, v.phoneKey, city);
    } catch (e) {
      if (String(e && e.message).includes('UNIQUE constraint failed')) {
        return send(409, { error: `phone ${phone} already used` });
      }
      console.error(`could not store the customer, check the customers table in the database: ${e.message}`);
      return send(500, { error: 'could not store the customer' });
    }
    send(201, toCustomerJson({ id: r.lastInsertRowid, name, phone, city }));
  }

  // seg is one raw URL segment.
  function read(send, seg) {
    const notFound = { error: `customer ${seg} not found` };
    if (!/^[1-9][0-9]*$/.test(seg)) return send(404, notFound);
    let row;
    try {
      row = selectStmt.get(Number(seg));
    } catch (e) {
      console.error(`could not read the customer, check the customers table in the database: ${e.message}`);
      return send(500, { error: 'could not read the customer' });
    }
    if (!row) return send(404, notFound);
    send(200, toCustomerJson(row));
  }

  // Claims only /customers and /customers/:id; returns false for any other URL.
  function handle(req, send) {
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
