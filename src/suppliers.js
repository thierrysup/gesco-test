'use strict';
// US-06: suppliers. Mounted by server.js (D2): mount(db) creates the table and
// returns handle(req, send), which claims only /suppliers and /suppliers/...

// One list for the table CHECK and the validator (D4).
const CURRENCIES = ['XAF', 'USD', 'CNY', 'EUR', 'NGN'];
// Local supplier country: the NIU is required for it only (D4).
const LOCAL_COUNTRY = 'CM';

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
  if (typeof country !== 'string' || !/^[A-Z]{2}$/.test(country)) {
    return { error: 'country must be an ISO 3166-1 alpha-2 code such as CM' };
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

  // Returns true when the URL is a supplier URL (and answers it), false otherwise.
  function handle(req, send) {
    if (req.url === '/suppliers') {
      if (req.method !== 'POST') {
        send(405, { error: 'method not allowed, use POST' }, { Allow: 'POST' });
      } else {
        create(req, send);
      }
      return true;
    }
    const m = /^\/suppliers\/([^/?#]+)(\/.*)?$/.exec(req.url);
    if (!m) return false;
    // Sub-paths (S3 adds /suppliers/:id/parts/:reference here) are not served yet.
    if (m[2] !== undefined) {
      send(404, { error: 'not found' });
      return true;
    }
    read(req, send, m[1]);
    return true;
  }

  return { handle };
}

module.exports = { mount };
