'use strict';
// Storage locations: a unique code and a label, the location of each part, and the parts
// stored in a location.

const ROUTE = /^\/locations(\?.*)?$/;
const PART_ROUTE = /^\/parts\/([^/?#]+)\/location(\?.*)?$/;
const PARTS_ROUTE = /^\/locations\/([^/?#]+)\/parts(\?.*)?$/;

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

// lookup is server.js's GET /parts/:reference, which owns the 400 and 404 answers of a
// part.
function mount(db, { readJson, lookup }) {
  db.exec(`CREATE TABLE IF NOT EXISTS locations(
    id INTEGER PRIMARY KEY,
    code TEXT NOT NULL,
    code_key TEXT NOT NULL UNIQUE,
    label TEXT NOT NULL)`);
  const insertStmt = db.prepare('INSERT INTO locations(code, code_key, label) VALUES (?, ?, ?)');
  const listStmt = db.prepare('SELECT code, label FROM locations ORDER BY code');
  // The primary key is what gives a part one location.
  db.exec(`CREATE TABLE IF NOT EXISTS part_locations(
    part_id INTEGER PRIMARY KEY REFERENCES parts(id),
    location_id INTEGER NOT NULL REFERENCES locations(id))`);
  const selectPartLocationStmt = db.prepare(`SELECT l.code, l.label FROM part_locations pl
    JOIN locations l ON l.id = pl.location_id WHERE pl.part_id = ?`);
  const selectIdStmt = db.prepare('SELECT id FROM locations WHERE code_key = ?');
  const assignStmt = db.prepare(`INSERT INTO part_locations(part_id, location_id) VALUES (?, ?)
    ON CONFLICT(part_id) DO UPDATE SET location_id = excluded.location_id`);
  const selectPartsStmt = db.prepare(`SELECT p.reference, p.designation
    FROM part_locations pl JOIN parts p ON p.id = pl.part_id
    WHERE pl.location_id = ? ORDER BY p.reference`);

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

  function toPartLocation(reference, { code, label }) {
    return { reference, location: { code, label } };
  }

  function readPartLocation(send, part) {
    let row;
    try {
      row = selectPartLocationStmt.get(part.id);
    } catch (e) {
      console.error(`could not read the location of a part, check the part_locations and locations tables in the database: ${e.message}`);
      return send(500, { error: 'could not read the location of the part' });
    }
    if (!row) return send(404, { error: `part ${part.reference} has no location` });
    send(200, toPartLocation(part.reference, row));
  }

  async function storePartLocation(req, send, part) {
    // The only await: all requests share one connection, so another request could
    // run inside the transaction if anything were awaited between BEGIN and its end.
    const body = await readJson(req);
    if (body.error) return send(400, { error: body.error });
    const { value } = body;
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return send(400, { error: 'body must be a JSON object with code' });
    }
    if (!isText(value.code)) return send(400, { error: 'code is required (non-empty text)' });
    const code = value.code.trim();
    let stored;
    try {
      db.exec('BEGIN IMMEDIATE');
      const location = selectIdStmt.get(codeKey(code));
      if (location) {
        assignStmt.run(part.id, location.id);
        // Read before COMMIT: a 500 never follows a stored location.
        stored = toPartLocation(part.reference, selectPartLocationStmt.get(part.id));
        db.exec('COMMIT');
      } else {
        db.exec('ROLLBACK');
      }
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch {}
      console.error(`could not store the location of a part, check the part_locations and locations tables in the database: ${e.message}`);
      return send(500, { error: 'could not store the location of the part' });
    }
    if (!stored) return send(404, { error: `location ${code} not found` });
    send(200, stored);
  }

  function handlePartLocation(req, send, segment) {
    if (req.method !== 'GET' && req.method !== 'PUT') {
      return send(405, { error: 'method not allowed, use GET or PUT' }, { Allow: 'GET, PUT' });
    }
    // The segment stays encoded: lookup decodes it. Always GET: lookup refuses PUT.
    lookup({ method: 'GET', url: `/parts/${segment}` }, (status, body, headers) => {
      if (status !== 200) return send(status, body, headers);
      if (req.method === 'GET') return readPartLocation(send, body);
      storePartLocation(req, send, body);
    });
  }

  function handleLocationParts(req, send, segment) {
    if (req.method !== 'GET') {
      return send(405, { error: 'method not allowed, use GET' }, { Allow: 'GET' });
    }
    let code;
    try {
      code = decodeURIComponent(segment).trim();
    } catch {
      return send(400, { error: 'code is not valid URL encoding' });
    }
    let parts;
    try {
      const location = selectIdStmt.get(codeKey(code));
      if (location) {
        parts = selectPartsStmt.all(location.id)
          .map(({ reference, designation }) => ({ reference, designation }));
      }
    } catch (e) {
      console.error(`could not read the parts of a location, check the locations, part_locations and parts tables in the database: ${e.message}`);
      return send(500, { error: 'could not read the parts of the location' });
    }
    if (!parts) return send(404, { error: `location ${code} not found` });
    send(200, parts);
  }

  // Claims only /locations, /locations/:code/parts and /parts/:reference/location;
  // returns false for any other URL.
  function handle(req, send) {
    const inLocation = PARTS_ROUTE.exec(req.url);
    if (inLocation) {
      handleLocationParts(req, send, inLocation[1]);
      return true;
    }
    const m = PART_ROUTE.exec(req.url);
    if (m) {
      handlePartLocation(req, send, m[1]);
      return true;
    }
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
