'use strict';
const http = require('node:http');
const { DatabaseSync } = require('node:sqlite');

function validate(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'body must be a JSON object with reference, designation, price' };
  }
  const { reference, designation, price } = body;
  if (typeof reference !== 'string' || !reference.trim()) {
    return { error: 'reference is required (non-empty text)' };
  }
  if (typeof designation !== 'string' || !designation.trim()) {
    return { error: 'designation is required (non-empty text)' };
  }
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
  return { part: { reference: reference.trim(), designation: designation.trim(), cents } };
}

function isText(v) {
  return typeof v === 'string' && v.trim() !== '';
}

function validateModel(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'body must be a JSON object with brand, model, displacement, type, sold' };
  }
  const { brand, model, displacement, type, sold, colors, price, warrantyMonths } = body;
  if (!isText(brand)) return { error: 'brand is required (non-empty text)' };
  if (!isText(model)) return { error: 'model is required (non-empty text)' };
  if (!Number.isInteger(displacement) || displacement <= 0) {
    return { error: 'displacement must be an integer > 0' };
  }
  if (!Number.isSafeInteger(displacement)) {
    return { error: 'displacement is too large: it must be at most 9007199254740991' };
  }
  if (!isText(type)) return { error: 'type is required (non-empty text)' };
  if (typeof sold !== 'boolean') return { error: 'sold is required (true or false)' };
  let outColors = null;
  if (sold || colors !== undefined) {
    if (!Array.isArray(colors) || colors.length === 0 || !colors.every(isText)) {
      return { error: 'colors must be a non-empty array of non-empty texts' };
    }
    outColors = colors.map((c) => c.trim());
  }
  let cents = null;
  if (sold || price !== undefined) {
    if (typeof price !== 'number' || !Number.isFinite(price) || price < 0) {
      return { error: 'price must be a number >= 0' };
    }
    cents = Math.round(price * 100);
    if (!Number.isSafeInteger(cents)) {
      return { error: 'price is too large: its value in cents must be a safe integer' };
    }
    if (Math.abs(cents / 100 - price) > 1e-9) {
      return { error: 'price must have at most 2 decimals' };
    }
  }
  let warranty = null;
  if (sold || warrantyMonths !== undefined) {
    if (!Number.isInteger(warrantyMonths) || warrantyMonths <= 0) {
      return { error: 'warrantyMonths must be an integer > 0' };
    }
    if (!Number.isSafeInteger(warrantyMonths)) {
      return { error: 'warrantyMonths is too large: it must be at most 9007199254740991' };
    }
    warranty = warrantyMonths;
  }
  return {
    model: {
      brand: brand.trim(), model: model.trim(), displacement, type: type.trim(), sold,
      colors: outColors, cents, warrantyMonths: warranty,
    },
  };
}

function isYear(v) {
  return Number.isInteger(v) && v >= 1;
}

// Years must be integers >= 1: the unique index uses 0 as the "no year" sentinel.
function validateCompatibility(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'body must be a JSON object with partReference, modelId' };
  }
  const { partReference, modelId, yearFrom, yearTo, note } = body;
  if (!isText(partReference)) return { error: 'partReference is required (non-empty text)' };
  if (!Number.isInteger(modelId) || modelId < 1) return { error: 'modelId must be an integer >= 1' };
  const from = yearFrom === undefined || yearFrom === null ? null : yearFrom;
  const to = yearTo === undefined || yearTo === null ? null : yearTo;
  if (from !== null && !isYear(from)) return { error: 'yearFrom must be an integer >= 1' };
  if (to !== null && !isYear(to)) return { error: 'yearTo must be an integer >= 1' };
  if (from !== null && to !== null && from > to) return { error: 'yearFrom must be <= yearTo' };
  let outNote = null;
  if (note !== undefined && note !== null) {
    if (typeof note !== 'string') return { error: 'note must be text' };
    outNote = note.trim() || null;
  }
  return {
    compat: { partReference: partReference.trim(), modelId, yearFrom: from, yearTo: to, note: outNote },
  };
}

// D6: equivalence is symmetric; self-equivalence is refused before any lookup.
function validateEquivalence(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'body must be a JSON object with reference, equivalentTo' };
  }
  const { reference, equivalentTo } = body;
  if (!isText(reference)) return { error: 'reference is required (non-empty text)' };
  if (!isText(equivalentTo)) return { error: 'equivalentTo is required (non-empty text)' };
  const a = reference.trim();
  const b = equivalentTo.trim();
  if (a === b) return { error: 'a part cannot be equivalent to itself' };
  return { equiv: { reference: a, equivalentTo: b } };
}

// Reads the whole request body and parses it as JSON.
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

// Same fields for the POST 201 and the GET 200; prices in euros.
function toModelJson(row) {
  return {
    id: Number(row.id),
    brand: row.brand,
    model: row.model,
    displacement: Number(row.displacement),
    type: row.type,
    sold: row.sold === 1,
    serialNumberRequired: row.serial_required === 1,
    colors: row.colors_json === null ? null : JSON.parse(row.colors_json),
    price: row.price_cents === null ? null : Number(row.price_cents) / 100,
    warrantyMonths: row.warranty_months === null ? null : Number(row.warranty_months),
  };
}

function createServer({ dbPath }) {
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE IF NOT EXISTS parts(
    id INTEGER PRIMARY KEY,
    reference TEXT NOT NULL UNIQUE,
    designation TEXT NOT NULL,
    price_cents INTEGER NOT NULL CHECK(price_cents >= 0))`);
  db.exec(`CREATE TABLE IF NOT EXISTS models(
    id INTEGER PRIMARY KEY,
    brand TEXT NOT NULL,
    model TEXT NOT NULL,
    displacement INTEGER NOT NULL CHECK(displacement > 0),
    type TEXT NOT NULL,
    sold INTEGER NOT NULL CHECK(sold IN (0,1)),
    serial_required INTEGER NOT NULL CHECK(serial_required IN (0,1)),
    colors_json TEXT,
    price_cents INTEGER CHECK(price_cents >= 0),
    warranty_months INTEGER CHECK(warranty_months > 0))`);
  db.exec(`CREATE TABLE IF NOT EXISTS compatibilities(
    id INTEGER PRIMARY KEY,
    part_id INTEGER NOT NULL REFERENCES parts(id),
    model_id INTEGER NOT NULL REFERENCES models(id),
    year_from INTEGER CHECK(year_from IS NULL OR year_from >= 1),
    year_to INTEGER CHECK(year_to IS NULL OR year_to >= 1),
    note TEXT)`);
  // NULLs are distinct in a plain UNIQUE: COALESCE to 0 (never a valid year) so
  // two rows without years collide too.
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS compatibilities_identity
    ON compatibilities(part_id, model_id, COALESCE(year_from, 0), COALESCE(year_to, 0))`);
  // A pair is stored once, ordered (D6): the reversed pair hits the same UNIQUE.
  db.exec(`CREATE TABLE IF NOT EXISTS part_equivalences(
    id INTEGER PRIMARY KEY,
    part_a_id INTEGER NOT NULL REFERENCES parts(id),
    part_b_id INTEGER NOT NULL REFERENCES parts(id),
    CHECK(part_a_id < part_b_id),
    UNIQUE(part_a_id, part_b_id))`);
  const stmt = db.prepare('INSERT INTO parts(reference, designation, price_cents) VALUES (?, ?, ?)');

  // Lookup by exact reference; the UNIQUE index on reference serves it.
  const selectStmt = db.prepare('SELECT id, reference, designation, price_cents FROM parts WHERE reference = ?');
  const prices = require('./prices.js').mount(db);
  const partModels = require('./part-models.js').mount(db, lookup);
  const partList = require('./part-list.js').mount(db, prices.priceToday);
  const modelList = require('./model-list.js').mount(db, toModelJson);

  // GET /parts/:reference. Called only when the URL is not exactly '/parts',
  // so the POST /parts branch (and its 404/405) is never affected.
  function lookup(req, send) {
    // The references '.' and '..' are read from the raw URL: new URL removes dot
    // segments, even written %2E, so they would never reach the lookup.
    const dots = /^\/parts\/((?:\.|%2[eE]){1,2})$/.exec(req.url.split('?', 1)[0]);
    let segment = dots && dots[1];
    if (!segment) {
      let pathname;
      try {
        // new URL throws on targets such as 'http://[': answer 404 instead of crashing.
        pathname = new URL(req.url, 'http://x').pathname;
      } catch {
        return send(404, { error: 'not found' });
      }
      // Exactly one non-empty segment: '/parts/' and '/parts/a/b' stay 404.
      const m = /^\/parts\/([^/]+)$/.exec(pathname);
      if (!m) return send(404, { error: 'not found' });
      segment = m[1];
    }
    if (req.method !== 'GET') {
      return send(405, { error: 'method not allowed, use GET' }, { Allow: 'GET' });
    }
    let reference;
    try {
      // Stored references are trimmed, so the lookup is trimmed too.
      reference = decodeURIComponent(segment).trim();
    } catch {
      return send(400, { error: 'reference is not valid URL encoding' });
    }
    const row = selectStmt.get(reference);
    if (!row) return send(404, { error: `reference ${reference} not found` });
    // Prices are stored in cents; return euros like the POST 201 does.
    send(200, { id: Number(row.id), reference: row.reference, designation: row.designation, price: row.price_cents / 100 });
  }

  const insertModelStmt = db.prepare(`INSERT INTO models(brand, model, displacement, type, sold,
    serial_required, colors_json, price_cents, warranty_months) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const selectModelStmt = db.prepare(`SELECT id, brand, model, displacement, type, sold, serial_required,
    colors_json, price_cents, warranty_months FROM models WHERE id = ?`);

  // POST /models (exact URL). GET is answered before, by model-list.js.
  async function handleModels(req, send) {
    if (req.method !== 'POST') {
      return send(405, { error: 'method not allowed, use GET or POST' }, { Allow: 'GET, POST' });
    }
    const body = await readJson(req);
    if (body.error) return send(400, { error: body.error });
    const v = validateModel(body.value);
    if (v.error) return send(400, { error: v.error });
    const m = v.model;
    const row = {
      brand: m.brand, model: m.model, displacement: m.displacement, type: m.type,
      sold: m.sold ? 1 : 0,
      // A sold model is tracked one by one (serial number required).
      serial_required: m.sold ? 1 : 0,
      colors_json: m.colors === null ? null : JSON.stringify(m.colors),
      price_cents: m.cents,
      warranty_months: m.warrantyMonths,
    };
    let r;
    try {
      r = insertModelStmt.run(row.brand, row.model, row.displacement, row.type, row.sold,
        row.serial_required, row.colors_json, row.price_cents, row.warranty_months);
    } catch {
      return send(500, { error: 'could not store the model' });
    }
    send(201, toModelJson({ id: r.lastInsertRowid, ...row }));
  }

  // GET /models/:id, seg is one raw URL segment.
  function getModel(req, send, seg) {
    if (req.method !== 'GET') {
      return send(405, { error: 'method not allowed, use GET' }, { Allow: 'GET' });
    }
    if (!/^[1-9][0-9]*$/.test(seg)) return send(404, { error: 'not found' });
    const row = selectModelStmt.get(Number(seg));
    if (!row) return send(404, { error: `model ${seg} not found` });
    send(200, toModelJson(row));
  }

  const insertCompatStmt = db.prepare(`INSERT INTO compatibilities(part_id, model_id, year_from, year_to, note)
    VALUES (?, ?, ?, ?, ?)`);
  const selectPartIdStmt = db.prepare('SELECT id FROM parts WHERE reference = ?');

  // POST /compatibilities (exact URL).
  async function handleCompatibilities(req, send) {
    if (req.method !== 'POST') {
      return send(405, { error: 'method not allowed, use POST' }, { Allow: 'POST' });
    }
    const body = await readJson(req);
    if (body.error) return send(400, { error: body.error });
    const v = validateCompatibility(body.value);
    if (v.error) return send(400, { error: v.error });
    const c = v.compat;
    const part = selectPartIdStmt.get(c.partReference);
    if (!part) return send(404, { error: `part ${c.partReference} not found` });
    // Foreign keys are not enforced: check the model exists here.
    if (!selectModelStmt.get(c.modelId)) return send(404, { error: `model ${c.modelId} not found` });
    let r;
    try {
      r = insertCompatStmt.run(part.id, c.modelId, c.yearFrom, c.yearTo, c.note);
    } catch (e) {
      if (String(e && e.message).includes('UNIQUE constraint failed')) {
        return send(409, { error: `compatibility already declared for part ${c.partReference} and model ${c.modelId}` });
      }
      return send(500, { error: 'could not store the compatibility' });
    }
    send(201, { id: Number(r.lastInsertRowid), ...c });
  }

  const insertEquivStmt = db.prepare('INSERT INTO part_equivalences(part_a_id, part_b_id) VALUES (?, ?)');
  const suppliers = require('./suppliers.js').mount(db);
  const unsuppliedParts = require('./unsupplied-parts.js').mount(db);
  // customers, then sales, before stock: sales references customers, and foreign keys
  // are enforced.
  const customers = require('./customers.js').mount(db, { readJson });
  // stock is mounted later: the arrows read it only when a sale is validated.
  const sales = require('./sales.js').mount(db, {
    readJson,
    priceToday: prices.priceToday,
    exactQuantity: (partId) => stock.exactQuantity(partId),
    recordSale: (saleId) => stock.recordSale(saleId),
  });
  // Mounted after sales.js: quotes.sale_id references sales.
  const quotes = require('./quotes.js').mount(db, {
    readJson, priceToday: prices.priceToday, createDraft: sales.createDraft,
  });
  // Mounted after sales.js, which creates the tables it reads.
  const bestSellers = require('./best-sellers.js').mount(db);
  const bestCustomers = require('./best-customers.js').mount(db);
  const locations = require('./locations.js').mount(db, { readJson, lookup });
  // stock is mounted after purchase orders, whose tables it reads, so the arrow
  // function reads it only when a receipt is stored.
  const purchaseOrders = require('./purchase-orders.js')
    .mount(db, (orderId, lines) => stock.recordReceipt(orderId, lines));
  // Mounted after purchase orders, whose table it references.
  const claims = require('./claims.js').mount(db, { readJson });
  // inventories before stock: stock.js references and reads its tables.
  const inventories = require('./inventories.js').mount(db, {
    readJson,
    exactQuantity: (partId) => stock.exactQuantity(partId),
    recordInventory: (id) => stock.recordInventory(id),
  });
  const stock = require('./stock.js').mount(db, lookup);
  const vehicles = require('./vehicles.js')
    .mount(db, { readJson, priceToday: prices.priceToday, exactQuantity: stock.exactQuantity });
  // After customers.js and stock.js, whose tables and quantities it reads.
  const reservations = require('./reservations.js').mount(db, { readJson, exactQuantity: stock.exactQuantity });
  const unsoldParts = require('./unsold-parts.js').mount(db, { exactQuantity: stock.exactQuantity });
  const returns = require('./returns.js').mount(db, { readJson, recordReturn: stock.recordReturn });
  const reorder = require('./reorder.js').mount(db, { lookup, readJson, stock, purchaseOrders });
  const stockAdjustments = require('./stock-adjustments.js').mount(db, { lookup, readJson, stock });
  const partEquivalents = require('./part-equivalents.js').mount(db, lookup, prices.priceToday);
  const partSheet = require('./part-sheet.js').mount({
    lookupPart: (req, send) => lookup(req, prices.wrapLookupSend(send)),
    listModels: partModels.list,
    listEquivalents: partEquivalents.list,
  });
  const categories = require('./categories.js').mount(db, { readJson, lookup });

  // POST /equivalences (exact URL).
  async function handleEquivalences(req, send) {
    if (req.method !== 'POST') {
      return send(405, { error: 'method not allowed, use POST' }, { Allow: 'POST' });
    }
    const body = await readJson(req);
    if (body.error) return send(400, { error: body.error });
    const v = validateEquivalence(body.value);
    if (v.error) return send(400, { error: v.error });
    const e = v.equiv;
    // Foreign keys are not enforced: check both parts exist here.
    const pa = selectPartIdStmt.get(e.reference);
    if (!pa) return send(404, { error: `part ${e.reference} not found` });
    const pb = selectPartIdStmt.get(e.equivalentTo);
    if (!pb) return send(404, { error: `part ${e.equivalentTo} not found` });
    const idA = Number(pa.id);
    const idB = Number(pb.id);
    let r;
    try {
      r = insertEquivStmt.run(Math.min(idA, idB), Math.max(idA, idB));
    } catch (err) {
      if (String(err && err.message).includes('UNIQUE constraint failed')) {
        return send(409, { error: `parts ${e.reference} and ${e.equivalentTo} are already equivalent` });
      }
      return send(500, { error: 'could not store the equivalence' });
    }
    send(201, { id: Number(r.lastInsertRowid), ...e });
  }

  function insert(part) {
    try {
      const r = stmt.run(part.reference, part.designation, part.cents);
      return {
        status: 201,
        body: { id: Number(r.lastInsertRowid), reference: part.reference, designation: part.designation, price: part.cents / 100 },
      };
    } catch (e) {
      if (String(e && e.message).includes('UNIQUE constraint failed')) {
        return { status: 409, body: { error: `reference ${part.reference} already used` } };
      }
      return { status: 500, body: { error: 'could not store the part' } };
    }
  }

  const server = http.createServer((req, res) => {
    const send = (status, body, headers) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    // Raw req.url tests only (no new URL): every other URL falls through unchanged.
    if (suppliers.handle(req, send)) return;
    if (modelList.handle(req, send)) return;
    if (req.url === '/models') return handleModels(req, send);
    const mm = /^\/models\/([^/?#]+)$/.exec(req.url);
    if (mm) return getModel(req, send, mm[1]);
    if (req.url === '/compatibilities') return handleCompatibilities(req, send);
    if (partModels.handle(req, send)) return;
    if (purchaseOrders.handle(req, send)) return;
    if (req.url === '/equivalences') return handleEquivalences(req, send);
    if (partEquivalents.handle(req, send)) return;
    if (prices.handle(req, send)) return;
    if (partSheet.handle(req, send)) return;
    if (stock.handle(req, send)) return;
    if (stockAdjustments.handle(req, send)) return;
    if (reorder.handle(req, send)) return;
    if (unsuppliedParts.handle(req, send)) return;
    if (unsoldParts.handle(req, send)) return;
    if (categories.handle(req, send)) return;
    if (locations.handle(req, send)) return;
    if (customers.handle(req, send)) return;
    if (vehicles.handle(req, send)) return;
    if (sales.handle(req, send)) return;
    if (quotes.handle(req, send)) return;
    if (returns.handle(req, send)) return;
    if (bestSellers.handle(req, send)) return;
    if (bestCustomers.handle(req, send)) return;
    if (reservations.handle(req, send)) return;
    if (claims.handle(req, send)) return;
    if (inventories.handle(req, send)) return;
    if (partList.handle(req, send)) return;
    if (req.url !== '/parts') return lookup(req, prices.wrapLookupSend(send));
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST');
      return send(405, { error: 'method not allowed, use GET or POST' });
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let parsed;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return send(400, { error: 'body is not valid JSON' });
      }
      const v = validate(parsed);
      if (v.error) return send(400, { error: v.error });
      const out = insert(v.part);
      send(out.status, out.body);
    });
  });
  const origClose = server.close.bind(server);
  server.close = (cb) => {
    origClose(() => {
      try { db.close(); } catch {}
      if (cb) cb();
    });
    server.closeAllConnections();
    return server;
  };
  return server;
}

module.exports = { createServer, validate };

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  createServer({ dbPath: process.env.DB_PATH || 'parts.db' }).listen(port, () => {
    console.log(`listening on ${port}`);
  });
}
