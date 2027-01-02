'use strict';
// Customers: record one, read it back, list them by name, find one by phone (GET /customers?phone=),
// count them per city (GET /customers/summary).
// A phone belongs to one customer only, however it is written: phone_key, the phone without its
// separators, carries the uniqueness.

// One segment only: /customers/:id/... belongs to other modules.
const COLLECTION = /^\/customers(\?.*)?$/;
const ITEM = /^\/customers\/([^/?#]+)$/;
const SEPARATORS = /[\s.\-()\[\]]/g;

// NFC so that a composed and a decomposed 'é' compare equal.
const fold = (s) => s.normalize('NFC').toLowerCase();
// French order, not SQL's binary one, which puts lower case and accented names after Z.
const byName = (a, b) => a.name.localeCompare(b.name, 'fr') || a.id - b.id;
const byCity = (a, b) => a.city.localeCompare(b.city, 'fr');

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
  const listStmt = db.prepare('SELECT id, name, phone, city FROM customers');
  const selectByPhoneStmt = db.prepare('SELECT id, name, phone, city FROM customers WHERE phone_key = ?');
  // By the city as recorded, not folded: Douala and douala are two rows.
  const countByCityStmt = db.prepare('SELECT city, COUNT(*) AS n FROM customers GROUP BY city ORDER BY city');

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

  // city is the folded city to keep, or null for every customer.
  function list(send, city) {
    let customers;
    try {
      customers = listStmt.all().filter((row) => city === null || fold(row.city) === city)
        .map(toCustomerJson).sort(byName);
    } catch (e) {
      console.error(`could not list the customers, check the customers table in the database: ${e.message}`);
      return send(500, { error: 'could not list the customers' });
    }
    send(200, customers);
  }

  // A list of zero or one customer: phone_key is unique.
  function findByPhone(send, phone) {
    const phoneKey = phone.replace(SEPARATORS, '');
    if (!phoneKey) return send(400, { error: 'phone must contain more than separators' });
    let row;
    try {
      row = selectByPhoneStmt.get(phoneKey);
    } catch (e) {
      console.error(`could not find the customer, check the customers table in the database: ${e.message}`);
      return send(500, { error: 'could not find the customer' });
    }
    send(200, row ? [toCustomerJson(row)] : []);
  }

  function summary(send) {
    let cities;
    try {
      // The sort is stable: cities equal in French order keep the SQL order.
      cities = countByCityStmt.all().map((row) => ({ city: row.city, customers: Number(row.n) })).sort(byCity);
    } catch (e) {
      console.error(`could not read the customer summary, check the customers table in the database: ${e.message}`);
      return send(500, { error: 'could not read the customer summary' });
    }
    send(200, cities);
  }

  // Claims only /customers, /customers/summary and /customers/:id; returns false for any other URL.
  function handle(req, send) {
    if (COLLECTION.test(req.url)) {
      if (req.method === 'POST') {
        create(req, send);
      } else if (req.method !== 'GET') {
        send(405, { error: 'method not allowed, use GET or POST' }, { Allow: 'GET, POST' });
      } else if (req.url === '/customers') {
        list(send, null);
      } else {
        const query = new URLSearchParams(req.url.slice(req.url.indexOf('?') + 1));
        const city = query.get('city');
        const phone = query.get('phone');
        if (city !== null && phone !== null) {
          send(400, { error: 'give city or phone, not both' });
        } else if (phone !== null) {
          findByPhone(send, phone);
        } else if (city === null) {
          return false;
        } else if (fold(city.trim()) === '') {
          send(400, { error: 'city must be a non-empty city name' });
        } else {
          list(send, fold(city.trim()));
        }
      }
      return true;
    }
    // Before ITEM, which would read "summary" as an id.
    if (req.url === '/customers/summary') {
      if (req.method !== 'GET') {
        send(405, { error: 'method not allowed, use GET' }, { Allow: 'GET' });
      } else {
        summary(send);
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
