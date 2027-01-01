'use strict';
// Claims on purchase orders: record one with its reason and read it back.

// One segment only: /claims/:id/... belongs to other modules.
const ITEM = /^\/claims\/([^/?#]+)$/;
// The two statuses of a claim, for the CHECK.
const STATUSES = ['OUVERTE', 'CLÔTURÉE'];

function validateClaim(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'body must be a JSON object with purchaseOrderId, reason' };
  }
  const { purchaseOrderId, reason } = body;
  if (!Number.isInteger(purchaseOrderId) || purchaseOrderId < 1) {
    return { error: 'purchaseOrderId must be an integer >= 1' };
  }
  if (typeof reason !== 'string' || !reason.trim()) {
    return { error: 'reason is required (non-empty text)' };
  }
  return { claim: { purchaseOrderId, reason: reason.trim() } };
}

// Same body for the POST 201 and the GET 200.
function toClaimJson(row) {
  return {
    id: Number(row.id),
    purchaseOrderId: Number(row.order_id),
    reason: row.reason,
    status: row.status,
    response: row.response,
  };
}

// Mounted after purchase-orders.js, which creates the referenced table.
function mount(db, { readJson }) {
  const statusList = STATUSES.map((s) => `'${s}'`).join(',');
  db.exec(`CREATE TABLE IF NOT EXISTS claims(
    id INTEGER PRIMARY KEY,
    order_id INTEGER NOT NULL REFERENCES purchase_orders(id),
    reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'OUVERTE' CHECK(status IN (${statusList})),
    response TEXT)`);
  const selectOrderStmt = db.prepare('SELECT id FROM purchase_orders WHERE id = ?');
  const insertStmt = db.prepare('INSERT INTO claims(order_id, reason) VALUES (?, ?)');
  const selectStmt = db.prepare('SELECT id, order_id, reason, status, response FROM claims WHERE id = ?');

  async function create(req, send) {
    const body = await readJson(req);
    if (body.error) return send(400, { error: body.error });
    const v = validateClaim(body.value);
    if (v.error) return send(400, { error: v.error });
    const { purchaseOrderId, reason } = v.claim;
    let claim;
    try {
      // Any order status is accepted; only an unknown order is refused.
      if (!selectOrderStmt.get(purchaseOrderId)) {
        return send(404, { error: `purchase order ${purchaseOrderId} not found` });
      }
      const r = insertStmt.run(purchaseOrderId, reason);
      claim = toClaimJson(selectStmt.get(r.lastInsertRowid));
    } catch (e) {
      console.error(`could not store the claim, check the claims table in the database: ${e.message}`);
      return send(500, { error: 'could not store the claim' });
    }
    send(201, claim);
  }

  // seg is one raw URL segment.
  function read(send, seg) {
    const notFound = { error: `claim ${seg} not found` };
    if (!/^[1-9][0-9]*$/.test(seg)) return send(404, notFound);
    let row;
    try {
      row = selectStmt.get(Number(seg));
    } catch (e) {
      console.error(`could not read the claim, check the claims table in the database: ${e.message}`);
      return send(500, { error: 'could not read the claim' });
    }
    if (!row) return send(404, notFound);
    send(200, toClaimJson(row));
  }

  // Claims only /claims and /claims/:id; returns false for any other URL.
  function handle(req, send) {
    if (req.url === '/claims') {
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
