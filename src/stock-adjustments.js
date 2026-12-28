'use strict';
// Stock adjustments: declared on a part, then approved or refused by another person.
// Only an approval changes the stock, by one movement stored with the decision.
// The tables belong to stock.js, which server.js mounts first.

const COLLECTION = /^\/parts\/([^/?#]+)\/stock\/adjustments(\?.*)?$/;
const DECISION = /^\/stock-adjustments\/([^/?#]+)\/(approve|refuse)(\?.*)?$/;

const REASONS = ['CASSE', 'VOL', 'PERTE', 'USAGE_INTERNE', 'ERREUR_SAISIE', 'AUTRE'];
const COMMENT_MAX = 500;
const PENDING = 'EN_ATTENTE';
const DECIDED = { approve: 'VALIDE', refuse: 'REFUSE' };

function isText(v) {
  return typeof v === 'string' && v.trim() !== '';
}

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function validateDeclaration(body) {
  if (!isObject(body)) {
    return { error: 'body must be a JSON object with quantity, reason, comment, author' };
  }
  const { quantity, reason, comment, author } = body;
  if (!Number.isInteger(quantity) || quantity === 0) {
    return { error: 'quantity must be an integer other than 0' };
  }
  if (!Number.isSafeInteger(quantity)) {
    return { error: 'quantity is too large: it must be between -9007199254740991 and 9007199254740991' };
  }
  if (!REASONS.includes(reason)) return { error: `reason must be one of ${REASONS.join(', ')}` };
  if (!isText(comment)) return { error: 'comment is required (non-empty text)' };
  // Spread counts code points: an emoji is one character, as for a person.
  if ([...comment.trim()].length > COMMENT_MAX) {
    return { error: `comment must have at most ${COMMENT_MAX} characters` };
  }
  if (!isText(author)) return { error: 'author is required (non-empty text)' };
  return { adjustment: { quantity, reason, comment: comment.trim(), author: author.trim() } };
}

function validateDecision(body) {
  if (!isObject(body)) return { error: 'body must be a JSON object with author' };
  if (!isText(body.author)) return { error: 'author is required (non-empty text)' };
  return { author: body.author.trim() };
}

// Names are typed: case, outer spaces and the way an accent is encoded do not make
// another person.
function samePerson(a, b) {
  const key = (name) => name.trim().normalize('NFC').toLowerCase();
  return key(a) === key(b);
}

// Same fields for every answer that gives an adjustment.
function toJson(row) {
  return {
    id: Number(row.id),
    reference: row.reference,
    quantity: Number(row.quantity),
    reason: row.reason,
    comment: row.comment,
    author: row.author,
    status: row.status,
    createdAt: row.created_at,
    decidedBy: row.decided_by,
    decidedAt: row.decided_at,
  };
}

// lookup is server.js's GET /parts/:reference, which owns the 400 and 404 answers;
// stock is the mounted stock.js.
function mount(db, { lookup, readJson, stock }) {
  const SELECT = `SELECT a.id, a.part_id, p.reference, a.quantity, a.reason, a.comment, a.author,
    a.status, a.created_at, a.decided_by, a.decided_at
    FROM stock_adjustments a JOIN parts p ON p.id = a.part_id`;
  const selectStmt = db.prepare(`${SELECT} WHERE a.id = ?`);
  const listStmt = db.prepare(`${SELECT} WHERE a.part_id = ? ORDER BY a.id`);
  const insertStmt = db.prepare(`INSERT INTO stock_adjustments(part_id, quantity, reason, comment, author, status, created_at)
    VALUES (?, ?, ?, ?, ?, '${PENDING}', ?)`);
  const decideStmt = db.prepare(`UPDATE stock_adjustments SET status = ?, decided_by = ?, decided_at = ?
    WHERE id = ? AND status = '${PENDING}'`);

  function list(send, partId) {
    let adjustments;
    try {
      adjustments = listStmt.all(partId).map(toJson);
    } catch {
      return send(500, { error: 'could not read the stock adjustments' });
    }
    send(200, adjustments);
  }

  async function declare(req, send, partId) {
    // The only await: see decide().
    const body = await readJson(req);
    if (body.error) return send(400, { error: body.error });
    const v = validateDeclaration(body.value);
    if (v.error) return send(400, { error: v.error });
    const a = v.adjustment;
    let stored;
    try {
      db.exec('BEGIN IMMEDIATE');
      const { lastInsertRowid } = insertStmt.run(partId, a.quantity, a.reason, a.comment, a.author,
        new Date().toISOString());
      // Read before COMMIT: a 500 never follows a stored declaration.
      stored = toJson(selectStmt.get(lastInsertRowid));
      db.exec('COMMIT');
    } catch {
      try { db.exec('ROLLBACK'); } catch {}
      return send(500, { error: 'could not store the stock adjustment' });
    }
    send(201, stored);
  }

  // Says why a decision is refused, as { status, error }, or returns null.
  function decisionRefusal(row, action, body, decision) {
    const error = body.error || decision.error;
    if (error) return { status: 400, error };
    if (row.status !== PENDING) {
      return { status: 409, error: `stock adjustment ${row.id} is already decided: ${row.status}` };
    }
    if (samePerson(row.author, decision.author)) {
      return { status: 409, error: `stock adjustment ${row.id} must be decided by another person than its author` };
    }
    if (action === 'approve' && stock.exactQuantity(row.part_id) + BigInt(row.quantity) < 0n) {
      return { status: 409, error: `stock adjustment ${row.id} would take the stock of part ${row.reference} below 0` };
    }
    return null;
  }

  async function decide(req, send, seg, action) {
    // The only await: all requests share one connection, so another request could
    // run inside the transaction if anything were awaited between BEGIN and its end.
    const body = await readJson(req);
    const notFound = { error: `stock adjustment ${seg} not found` };
    if (!/^[1-9][0-9]*$/.test(seg)) return send(404, notFound);
    const id = Number(seg);
    const decision = body.error ? {} : validateDecision(body.value);
    let refusal;
    let decided;
    try {
      // IMMEDIATE takes the write lock before the reads: the status and the stock
      // cannot change between the checks and the writes.
      db.exec('BEGIN IMMEDIATE');
      const row = selectStmt.get(id);
      refusal = row ? decisionRefusal(row, action, body, decision) : { status: 404, ...notFound };
      if (refusal) {
        db.exec('ROLLBACK');
      } else {
        const { changes } = decideStmt.run(DECIDED[action], decision.author, new Date().toISOString(), id);
        if (Number(changes) !== 1) throw new Error(`stock adjustment ${id} was not updated`);
        if (action === 'approve') stock.recordAdjustment(id);
        // Read before COMMIT: a 500 never follows a stored decision.
        decided = toJson(selectStmt.get(id));
        db.exec('COMMIT');
      }
    } catch {
      try { db.exec('ROLLBACK'); } catch {}
      return send(500, { error: 'could not store the decision' });
    }
    if (refusal) return send(refusal.status, { error: refusal.error });
    send(200, decided);
  }

  // Claims only the two routes above; returns false for any other URL.
  function handle(req, send) {
    const d = DECISION.exec(req.url);
    if (d) {
      if (req.method !== 'POST') {
        send(405, { error: 'method not allowed, use POST' }, { Allow: 'POST' });
      } else {
        decide(req, send, d[1], d[2]);
      }
      return true;
    }
    const c = COLLECTION.exec(req.url);
    if (!c) return false;
    if (req.method !== 'GET' && req.method !== 'POST') {
      send(405, { error: 'method not allowed, use GET or POST' }, { Allow: 'GET, POST' });
      return true;
    }
    // The segment stays encoded: lookup decodes it. Always GET: lookup refuses POST.
    lookup({ method: 'GET', url: `/parts/${c[1]}` }, (status, body, headers) => {
      if (status !== 200) return send(status, body, headers);
      if (req.method === 'GET') return list(send, body.id);
      declare(req, send, body.id);
    });
    return true;
  }

  return { handle };
}

module.exports = { mount };
