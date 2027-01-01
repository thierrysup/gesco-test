'use strict';
// Part categories: POST /categories records one, GET /categories lists them by name,
// PUT and GET /parts/:reference/category set and read the category of a part,
// GET /categories/:id/parts lists the parts of a category,
// GET /categories/summary counts the parts of each category.

const ROUTE = /^\/categories(\?.*)?$/;
const PART_ROUTE = /^\/parts\/([^/?#]+)\/category(\?.*)?$/;
const PARTS_ROUTE = /^\/categories\/([^/?#]+)\/parts(\?.*)?$/;

// The uniqueness key of a name. SQLite's NOCASE only folds ASCII letters, so the key
// is folded here: 'Éclairage', 'éclairage' and their decomposed forms collide.
function nameKey(name) {
  return name.normalize('NFC').toLowerCase();
}

// lookup is server.js's GET /parts/:reference, for the routes that give a part its category.
function mount(db, { readJson, lookup }) {
  db.exec(`CREATE TABLE IF NOT EXISTS categories(
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL UNIQUE)`);
  const insertStmt = db.prepare('INSERT INTO categories(name, name_key) VALUES (?, ?)');
  const listStmt = db.prepare('SELECT id, name FROM categories');
  // The primary key is what gives a part one category.
  db.exec(`CREATE TABLE IF NOT EXISTS part_categories(
    part_id INTEGER PRIMARY KEY REFERENCES parts(id),
    category_id INTEGER NOT NULL REFERENCES categories(id))`);
  const selectStmt = db.prepare('SELECT id, name FROM categories WHERE id = ?');
  const selectPartStmt = db.prepare(`SELECT c.id, c.name
    FROM part_categories pc JOIN categories c ON c.id = pc.category_id WHERE pc.part_id = ?`);
  const storeStmt = db.prepare(`INSERT INTO part_categories(part_id, category_id) VALUES (?, ?)
    ON CONFLICT(part_id) DO UPDATE SET category_id = excluded.category_id`);

  const listPartsStmt = db.prepare(`SELECT p.reference, p.designation
    FROM part_categories pc JOIN parts p ON p.id = pc.part_id
    WHERE pc.category_id = ? ORDER BY p.reference`);
  // COUNT(pc.part_id), not COUNT(*): an empty category counts 0.
  const summaryStmt = db.prepare(`SELECT c.id, c.name, COUNT(pc.part_id) AS parts
    FROM categories c LEFT JOIN part_categories pc ON pc.category_id = c.id GROUP BY c.id`);

  async function create(req, send) {
    const body = await readJson(req);
    if (body.error) return send(400, { error: body.error });
    const value = body.value;
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return send(400, { error: 'body must be a JSON object with name' });
    }
    if (typeof value.name !== 'string' || !value.name.trim()) {
      return send(400, { error: 'name is required (non-empty text)' });
    }
    const name = value.name.trim();
    let r;
    try {
      r = insertStmt.run(name, nameKey(name));
    } catch (e) {
      if (String(e && e.message).includes('UNIQUE constraint failed')) {
        return send(409, { error: `category ${name} already exists, use another name` });
      }
      return send(500, { error: 'could not store the category, try again' });
    }
    send(201, { id: Number(r.lastInsertRowid), name });
  }

  function list(send) {
    let rows;
    try {
      rows = listStmt.all();
    } catch {
      return send(500, { error: 'could not read the categories, try again' });
    }
    // Sorted here: SQLite has no French collation.
    const categories = rows.map((r) => ({ id: Number(r.id), name: r.name }));
    send(200, categories.sort((a, b) => a.name.localeCompare(b.name, 'fr')));
  }

  function toPartJson(reference, row) {
    return { reference, category: { id: Number(row.id), name: row.name } };
  }

  function readCategory(send, part) {
    let row;
    try {
      row = selectPartStmt.get(part.id);
    } catch {
      return send(500, { error: 'could not read the category of the part, try again' });
    }
    if (!row) return send(404, { error: `part ${part.reference} has no category` });
    send(200, toPartJson(part.reference, row));
  }

  async function storeCategory(req, send, part) {
    // The only await: all requests share one connection, so another request could
    // run inside the transaction if anything were awaited between BEGIN and its end.
    const body = await readJson(req);
    if (body.error) return send(400, { error: body.error });
    const value = body.value;
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return send(400, { error: 'body must be a JSON object with categoryId' });
    }
    const { categoryId } = value;
    if (!Number.isSafeInteger(categoryId) || categoryId < 1) {
      return send(400, { error: 'categoryId must be an integer >= 1' });
    }
    let stored;
    try {
      db.exec('BEGIN IMMEDIATE');
      if (selectStmt.get(categoryId)) {
        storeStmt.run(part.id, categoryId);
        // Read before COMMIT: a 500 never follows a stored category.
        stored = toPartJson(part.reference, selectPartStmt.get(part.id));
        db.exec('COMMIT');
      } else {
        db.exec('ROLLBACK');
      }
    } catch {
      try { db.exec('ROLLBACK'); } catch {}
      return send(500, { error: 'could not store the category of the part, try again' });
    }
    if (!stored) return send(404, { error: `category ${categoryId} not found` });
    send(200, stored);
  }

  function handlePart(req, send, segment) {
    if (req.method !== 'GET' && req.method !== 'PUT') {
      return send(405, { error: 'method not allowed, use GET or PUT' }, { Allow: 'GET, PUT' });
    }
    // The segment stays encoded: lookup decodes it. Always GET: lookup refuses PUT.
    lookup({ method: 'GET', url: `/parts/${segment}` }, (status, body, headers) => {
      if (status !== 200) return send(status, body, headers);
      if (req.method === 'GET') return readCategory(send, body);
      storeCategory(req, send, body);
    });
  }

  // segment is the id as written in the URL: only a plain positive integer names a category.
  function listParts(send, segment) {
    const id = Number(segment);
    let parts;
    try {
      if (/^[1-9][0-9]*$/.test(segment) && Number.isSafeInteger(id) && selectStmt.get(id)) {
        parts = listPartsStmt.all(id)
          .map(({ reference, designation }) => ({ reference, designation }));
      }
    } catch (e) {
      console.error(`could not read the parts of category ${segment}, check the categories, part_categories and parts tables in the database: ${e.message}`);
      return send(500, { error: 'could not read the parts of the category, try again' });
    }
    if (!parts) return send(404, { error: `category ${segment} not found` });
    send(200, parts);
  }

  function summary(send) {
    let rows;
    try {
      rows = summaryStmt.all();
    } catch (e) {
      console.error(`could not read the category summary, check the categories and part_categories tables in the database: ${e.message}`);
      return send(500, { error: 'could not read the category summary' });
    }
    // Sorted here, as in list: SQLite has no French collation.
    const categories = rows
      .map((r) => ({ id: Number(r.id), name: r.name, parts: Number(r.parts) }));
    send(200, categories.sort((a, b) => a.name.localeCompare(b.name, 'fr') || a.id - b.id));
  }

  // Claims only /categories, /categories/summary (exact URL, no query string),
  // /categories/:id/parts and /parts/:reference/category; returns false for any other URL.
  function handle(req, send) {
    const m = PART_ROUTE.exec(req.url);
    if (m) {
      handlePart(req, send, m[1]);
      return true;
    }
    const listed = PARTS_ROUTE.exec(req.url);
    if (listed) {
      if (req.method === 'GET') listParts(send, listed[1]);
      else send(405, { error: 'method not allowed, use GET' }, { Allow: 'GET' });
      return true;
    }
    if (req.url === '/categories/summary') {
      if (req.method === 'GET') summary(send);
      else send(405, { error: 'method not allowed, use GET' }, { Allow: 'GET' });
      return true;
    }
    if (!ROUTE.test(req.url)) return false;
    if (req.method === 'GET') list(send);
    else if (req.method === 'POST') create(req, send);
    else send(405, { error: 'method not allowed, use GET or POST' }, { Allow: 'GET, POST' });
    return true;
  }

  return { handle };
}

module.exports = { mount };
