'use strict';
// Storage locations: a unique code and a label.

const ROUTE = /^\/locations(\?.*)?$/;

function isText(v) {
  return typeof v === 'string' && v.trim() !== '';
}

function validate(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'body must be a JSON object with code, label' };
  }
  const { code, label } = body;
  if (!isText(code)) return { error: 'code is required (non-empty text)' };
  if (!isText(label)) return { error: 'label is required (non-empty text)' };
  return { location: { code: code.trim(), label: label.trim() } };
}

// The form two codes are compared in. In JavaScript: SQLite NOCASE folds ASCII only.
function codeKey(code) {
  return code.normalize('NFC').toLowerCase();
}

// lookup is server.js's GET /parts/:reference: the routes of a part's location will use it.
function mount(db, { readJson, lookup }) {
  db.exec(`CREATE TABLE IF NOT EXISTS locations(
    id INTEGER PRIMARY KEY,
    code TEXT NOT NULL,
    code_key TEXT NOT NULL UNIQUE,
    label TEXT NOT NULL)`);
  const insertStmt = db.prepare('INSERT INTO locations(code, code_key, label) VALUES (?, ?, ?)');
  const listStmt = db.prepare('SELECT code, label FROM locations ORDER BY code');

  async function store(req, send) {
    const body = await readJson(req);
    if (body.error) return send(400, { error: body.error });
    const v = validate(body.value);
    if (v.error) return send(400, { error: v.error });
    const { code, label } = v.location;
    try {
      insertStmt.run(code, codeKey(code), label);
    } catch (e) {
      if (String(e && e.message).includes('UNIQUE constraint failed')) {
        return send(409, { error: `location code ${code} already used, choose another code` });
      }
      console.error(`could not store the location, check the locations table in the database: ${e.message}`);
      return send(500, { error: 'could not store the location' });
    }
    send(201, { code, label });
  }

  function list(send) {
    let locations;
    try {
      locations = listStmt.all().map(({ code, label }) => ({ code, label }));
    } catch (e) {
      console.error(`could not read the locations, check the locations table in the database: ${e.message}`);
      return send(500, { error: 'could not read the locations' });
    }
    send(200, locations);
  }

  // Claims only /locations; returns false for any other URL.
  function handle(req, send) {
    if (!ROUTE.test(req.url)) return false;
    if (req.method === 'GET') {
      list(send);
    } else if (req.method === 'POST') {
      store(req, send);
    } else {
      send(405, { error: 'method not allowed, use GET or POST' }, { Allow: 'GET, POST' });
    }
    return true;
  }

  return { handle };
}

module.exports = { mount };
