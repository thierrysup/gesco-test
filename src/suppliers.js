'use strict';
// US-06: suppliers. Mounted by server.js (D2): mount(db) creates the table and
// returns handle(req, send), which claims only /suppliers, /suppliers/... and
// GET /suppliers?country=. /suppliers/:id/claims is left to claims.js.

// One list for the table CHECK and the validator (D4).
const CURRENCIES = ['XAF', 'USD', 'CNY', 'EUR', 'NGN'];
// Local supplier country: the NIU is required for it only (D4).
const LOCAL_COUNTRY = 'CM';
// Country rule and error, shared by creation and the list filter.
const COUNTRY_CODE = /^[A-Z]{2}$/;
const COUNTRY_ERROR = 'country must be an ISO 3166-1 alpha-2 code such as CM';

function isText(v) {
  return typeof v === 'string' && v.trim() !== '';
}

function validateContact(c) {
  if (c === null || typeof c !== 'object' || Array.isArray(c)) return null;
  if (!isText(c.name)) return null;
  const out = { name: c.name.trim() };
  for (const k of ['phone', 'email']) {
    if (c[k] === undefined || c[k] === null) continue;
    if (typeof c[k] !== 'string') return null;
    if (c[k].trim() !== '') out[k] = c[k].trim();
  }
  return out;
}

function validateSupplier(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'body must be a JSON object with name, country, currency, contacts, leadTimeDays' };
  }
  const { name, country, currency, niu, contacts, leadTimeDays } = body;
  if (!isText(name)) return { error: 'name is required (non-empty text)' };
  if (typeof country !== 'string' || !COUNTRY_CODE.test(country)) {
    return { error: COUNTRY_ERROR };
  }
  if (!CURRENCIES.includes(currency)) {
    return { error: `currency must be one of ${CURRENCIES.join(', ')}` };
  }
  let outNiu = null;
  if (niu !== undefined && niu !== null) {
    if (typeof niu !== 'string') return { error: 'niu must be text' };
    outNiu = niu.trim() || null;
  }
  if (country === LOCAL_COUNTRY && outNiu === null) {
    return { error: 'niu is required for a supplier in CM (non-empty text)' };
  }
  if (!Array.isArray(contacts)) {
    return { error: 'contacts must be an array of { name, phone?, email? }' };
  }
  const outContacts = [];
  for (const c of contacts) {
    const v = validateContact(c);
    if (!v) return { error: 'each contact needs a non-empty name; phone and email must be text' };
    outContacts.push(v);
  }
  if (!Number.isInteger(leadTimeDays) || leadTimeDays < 0) {
    return { error: 'leadTimeDays must be an integer >= 0' };
  }
  if (!Number.isSafeInteger(leadTimeDays)) {
    return { error: 'leadTimeDays is too large: it must be at most 9007199254740991' };
  }
  return {
    supplier: {
      name: name.trim(), country, currency, niu: outNiu, contacts: outContacts, leadTimeDays,
    },
  };
}

// Reads the whole request body and parses it as JSON (same as server.js).
function readJson(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        resolve({ value: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
      } catch {
        resolve({ error: 'body is not valid JSON' });
      }
    });
  });
}

// US-06 S3: usual purchase price, same rule as validate() in server.js. The
// currency is never read from the body: it is the supplier's default (D4).
function validatePrice(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'body must be a JSON object with price' };
  }
  const { price } = body;
  if (typeof price !== 'number' || !Number.isFinite(price) || price < 0) {
    return { error: 'price must be a number >= 0' };
  }
  const cents = Math.round(price * 100);
  if (!Number.isSafeInteger(cents)) {
    return { error: 'price is too large: its value in cents must be a safe integer' };
  }
  if (Math.abs(cents / 100 - price) > 1e-9) {
    return { error: 'price must have at most 2 decimals' };
  }
  return { cents };
}

// Same fields for the POST 201 and the GET 200.
function toSupplierJson(row) {
  return {
    id: Number(row.id),
    name: row.name,
    country: row.country,
    currency: row.currency,
    niu: row.niu === null ? null : row.niu,
    contacts: JSON.parse(row.contacts_json),
    leadTimeDays: Number(row.lead_time_days),
  };
}

function mount(db) {
  const currencyList = CURRENCIES.map((c) => `'${c}'`).join(',');
  db.exec(`CREATE TABLE IF NOT EXISTS suppliers(
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    country TEXT NOT NULL CHECK(length(country) = 2),
    currency TEXT NOT NULL CHECK(currency IN (${currencyList})),
    niu TEXT,
    contacts_json TEXT NOT NULL,
    lead_time_days INTEGER NOT NULL CHECK(lead_time_days >= 0))`);
  const insertStmt = db.prepare(`INSERT INTO suppliers(name, country, currency, niu, contacts_json,
    lead_time_days) VALUES (?, ?, ?, ?, ?, ?)`);
  const selectStmt = db.prepare(`SELECT id, name, country, currency, niu, contacts_json, lead_time_days
    FROM suppliers WHERE id = ?`);
  const listStmt = db.prepare(`SELECT id, name, country, currency, niu, contacts_json, lead_time_days
    FROM suppliers ORDER BY id`);
  const listByCountryStmt = db.prepare(`SELECT id, name, country, currency, niu, contacts_json,
    lead_time_days FROM suppliers WHERE country = ? ORDER BY id`);
  const countByCountryStmt = db.prepare(
    'SELECT country, COUNT(*) AS n FROM suppliers GROUP BY country ORDER BY country');
  // One row per (supplier, part): the composite key makes PUT a replace (D4).
  db.exec(`CREATE TABLE IF NOT EXISTS supplier_part_prices(
    supplier_id INTEGER NOT NULL,
    part_id INTEGER NOT NULL,
    price_cents INTEGER NOT NULL CHECK(price_cents >= 0),
    PRIMARY KEY(supplier_id, part_id))`);
  const supplierCurrencyStmt = db.prepare('SELECT id, currency FROM suppliers WHERE id = ?');
  // server.js creates parts before mounting this module.
  const partIdStmt = db.prepare('SELECT id FROM parts WHERE reference = ?');
  const priceExistsStmt = db.prepare(
    'SELECT 1 AS x FROM supplier_part_prices WHERE supplier_id = ? AND part_id = ?');
  const upsertPriceStmt = db.prepare(`INSERT INTO supplier_part_prices(supplier_id, part_id, price_cents)
    VALUES (?, ?, ?) ON CONFLICT(supplier_id, part_id) DO UPDATE SET price_cents = excluded.price_cents`);
  const listPricesStmt = db.prepare(`SELECT p.reference, p.designation, sp.price_cents
    FROM supplier_part_prices sp JOIN parts p ON p.id = sp.part_id
    WHERE sp.supplier_id = ? ORDER BY p.reference`);

  // Unknown or non-numeric id: null (the caller answers 404).
  function findSupplier(seg) {
    if (!/^[1-9][0-9]*$/.test(seg)) return null;
    return supplierCurrencyStmt.get(Number(seg)) || null;
  }

  // PUT /suppliers/:id/parts/:reference {price}: 201 when new, 200 when replaced.
  async function putPrice(req, send, seg, rawRef) {
    if (req.method !== 'PUT') {
      return send(405, { error: 'method not allowed, use PUT' }, { Allow: 'PUT' });
    }
    const supplier = findSupplier(seg);
    if (!supplier) return send(404, { error: `supplier ${seg} not found` });
    let reference;
    try {
      reference = decodeURIComponent(rawRef).trim();
    } catch {
      return send(400, { error: 'reference is not valid URL encoding' });
    }
    // Foreign keys are not enforced: check the part exists here (K4).
    const part = partIdStmt.get(reference);
    if (!part) return send(404, { error: `part ${reference} not found` });
    const body = await readJson(req);
    if (body.error) return send(400, { error: body.error });
    const v = validatePrice(body.value);
    if (v.error) return send(400, { error: v.error });
    const supplierId = Number(supplier.id);
    const partId = Number(part.id);
    let existed;
    try {
      existed = priceExistsStmt.get(supplierId, partId) !== undefined;
      upsertPriceStmt.run(supplierId, partId, v.cents);
    } catch {
      return send(500, { error: 'could not store the purchase price' });
    }
    send(existed ? 200 : 201, { supplierId, reference, price: v.cents / 100, currency: supplier.currency });
  }

  // GET /suppliers/:id/parts: the supplier's usual prices, in its currency.
  function listPrices(req, send, seg) {
    if (req.method !== 'GET') {
      return send(405, { error: 'method not allowed, use GET' }, { Allow: 'GET' });
    }
    const supplier = findSupplier(seg);
    if (!supplier) return send(404, { error: `supplier ${seg} not found` });
    const rows = listPricesStmt.all(Number(supplier.id));
    send(200, rows.map((r) => ({
      reference: r.reference, designation: r.designation,
      price: r.price_cents / 100, currency: supplier.currency,
    })));
  }

  async function create(req, send) {
    const body = await readJson(req);
    if (body.error) return send(400, { error: body.error });
    const v = validateSupplier(body.value);
    if (v.error) return send(400, { error: v.error });
    const s = v.supplier;
    const row = {
      name: s.name, country: s.country, currency: s.currency, niu: s.niu,
      contacts_json: JSON.stringify(s.contacts), lead_time_days: s.leadTimeDays,
    };
    let r;
    try {
      r = insertStmt.run(row.name, row.country, row.currency, row.niu, row.contacts_json, row.lead_time_days);
    } catch {
      return send(500, { error: 'could not store the supplier' });
    }
    send(201, toSupplierJson({ id: r.lastInsertRowid, ...row }));
  }

  function read(req, send, seg) {
    if (req.method !== 'GET') {
      return send(405, { error: 'method not allowed, use GET' }, { Allow: 'GET' });
    }
    if (!/^[1-9][0-9]*$/.test(seg)) return send(404, { error: `supplier ${seg} not found` });
    const row = selectStmt.get(Number(seg));
    if (!row) return send(404, { error: `supplier ${seg} not found` });
    send(200, toSupplierJson(row));
  }

  // Every supplier, or those of the given country, each with the same body as the single read.
  function list(send, country) {
    if (country !== undefined && !COUNTRY_CODE.test(country)) {
      return send(400, { error: COUNTRY_ERROR });
    }
    let suppliers;
    try {
      const rows = country === undefined ? listStmt.all() : listByCountryStmt.all(country);
      suppliers = rows.map(toSupplierJson);
    } catch (e) {
      console.error(`could not read the suppliers, check the suppliers table in the database: ${e.message}`);
      return send(500, { error: 'could not read the suppliers' });
    }
    send(200, suppliers);
  }

  // GET /suppliers/summary: how many suppliers each country has, by country code.
  function summary(send) {
    let countries;
    try {
      countries = countByCountryStmt.all().map(({ country, n }) => ({ country, suppliers: Number(n) }));
    } catch (e) {
      console.error(`could not read the suppliers, check the suppliers table in the database: ${e.message}`);
      return send(500, { error: 'could not read the suppliers' });
    }
    send(200, countries);
  }

  // Returns true when the URL is a supplier URL (and answers it), false otherwise.
  function handle(req, send) {
    if (req.url === '/suppliers') {
      if (req.method === 'GET') {
        list(send);
      } else if (req.method === 'POST') {
        create(req, send);
      } else {
        send(405, { error: 'method not allowed, use GET or POST' }, { Allow: 'GET, POST' });
      }
      return true;
    }
    if (req.method === 'GET' && req.url.startsWith('/suppliers?')) {
      const country = new URLSearchParams(req.url.slice(req.url.indexOf('?') + 1)).get('country');
      if (country !== null) {
        list(send, country);
        return true;
      }
    }
    // Before the /:id pattern, which would read "summary" as a supplier id.
    if (req.url === '/suppliers/summary') {
      if (req.method === 'GET') {
        summary(send);
      } else {
        send(405, { error: 'method not allowed, use GET' }, { Allow: 'GET' });
      }
      return true;
    }
    const m = /^\/suppliers\/([^/?#]+)(\/.*)?$/.exec(req.url);
    if (!m) return false;
    if (m[2] !== undefined) {
      const pm = /^\/parts\/([^/?#]+)$/.exec(m[2]);
      if (pm) {
        putPrice(req, send, m[1], pm[1]);
        return true;
      }
      if (m[2] === '/parts') {
        listPrices(req, send, m[1]);
        return true;
      }
      // The claims of a supplier belong to claims.js, which also refuses other methods.
      if (/^\/claims(?:\?.*)?$/.test(m[2])) return false;
      // Any other sub-path is not served.
      send(404, { error: 'not found' });
      return true;
    }
    read(req, send, m[1]);
    return true;
  }

  return { handle };
}

module.exports = { mount };
