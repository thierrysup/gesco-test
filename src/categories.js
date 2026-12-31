'use strict';
// Part categories: POST /categories records one, GET /categories lists them by name.

const ROUTE = /^\/categories(\?.*)?$/;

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

  // Claims only /categories; returns false for any other URL.
  function handle(req, send) {
    if (!ROUTE.test(req.url)) return false;
    if (req.method === 'GET') list(send);
    else if (req.method === 'POST') create(req, send);
    else send(405, { error: 'method not allowed, use GET or POST' }, { Allow: 'GET, POST' });
    return true;
  }

  return { handle };
}

module.exports = { mount };
