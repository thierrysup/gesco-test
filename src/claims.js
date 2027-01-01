'use strict';
// Claims on purchase orders: record one with its reason, read it back, list them,
// optionally by status, close one with a response, count them per supplier
// (GET /claims/summary), and list those of one supplier (GET /suppliers/:id/claims).

const COLLECTION = /^\/claims(?:\?.*)?$/;
// One segment only: of the sub-paths of a claim, only /close is claimed here.
const ITEM = /^\/claims\/([^/?#]+)$/;
const CLOSE = /^\/claims\/([^/?#]+)\/close$/;
const OF_SUPPLIER = /^\/suppliers\/([^/?#]+)\/claims(?:\?.*)?$/;
// The two statuses of a claim, for the CHECK and the list filter.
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

// Mounted after suppliers.js and purchase-orders.js, which create the tables read here.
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
  const listStmt = db.prepare('SELECT id, order_id, reason, status, response FROM claims ORDER BY id');
  const listByStatusStmt = db.prepare(
    'SELECT id, order_id, reason, status, response FROM claims WHERE status = ? ORDER BY id');
  const supplierStmt = db.prepare('SELECT id FROM suppliers WHERE id = ?');
  const listOfSupplierStmt = db.prepare(`SELECT c.id, c.order_id, c.reason, c.status, c.response FROM claims c
    JOIN purchase_orders o ON o.id = c.order_id
    WHERE o.supplier_id = ? ORDER BY c.id`);
  // One conditional UPDATE: the WHERE clause holds the rule, so a closed claim never changes.
  const closeStmt = db.prepare("UPDATE claims SET status = 'CLÔTURÉE', response = ? WHERE id = ? AND status = 'OUVERTE'");

  // Open and closed claims both count. COUNT(c.id) keeps at 0 a supplier with no
  // order, or with orders and no claim.
  const summaryStmt = db.prepare(`SELECT s.id, s.name, COUNT(c.id) AS n FROM suppliers s
    LEFT JOIN purchase_orders o ON o.supplier_id = s.id
    LEFT JOIN claims c ON c.order_id = o.id
    GROUP BY s.id ORDER BY s.id`);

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

  function summary(send) {
    let rows;
    try {
      rows = summaryStmt.all();
    } catch (e) {
      console.error(`could not read the claims summary, check the suppliers, purchase_orders and claims tables in the database: ${e.message}`);
      return send(500, { error: 'could not read the claims summary' });
    }
    send(200, rows.map((r) => ({ supplierId: Number(r.id), name: r.name, claims: Number(r.n) })));
  }

  // Every claim, or those in the given status, by number, each with the body of the single read.
  function list(send, status) {
    let claims;
    try {
      const rows = status === undefined ? listStmt.all() : listByStatusStmt.all(status);
      claims = rows.map(toClaimJson);
    } catch (e) {
      console.error(`could not list the claims, check the claims table in the database: ${e.message}`);
      return send(500, { error: 'could not list the claims' });
    }
    send(200, claims);
  }

  // seg is one raw URL segment.
  function listOfSupplier(send, seg) {
    const notFound = { error: `supplier ${seg} not found` };
    if (!/^[1-9][0-9]*$/.test(seg)) return send(404, notFound);
    let claims;
    try {
      if (!supplierStmt.get(Number(seg))) return send(404, notFound);
      claims = listOfSupplierStmt.all(Number(seg)).map(toClaimJson);
    } catch (e) {
      console.error('could not list the claims of the supplier, check the suppliers, purchase_orders and claims '
        + `tables in the database: ${e.message}`);
      return send(500, { error: 'could not list the claims of the supplier' });
    }
    send(200, claims);
  }

  // seg is one raw URL segment.
  async function close(req, send, seg) {
    const notFound = { error: `claim ${seg} not found` };
    if (!/^[1-9][0-9]*$/.test(seg)) return send(404, notFound);
    // Read the body first: no await between the UPDATE and the read.
    const body = await readJson(req);
    if (body.error) return send(400, { error: body.error });
    const response = body.value?.response;
    if (typeof response !== 'string' || !response.trim()) {
      return send(400, { error: 'response is required (non-empty text)' });
    }
    let closed;
    let row;
    try {
      closed = Number(closeStmt.run(response.trim(), Number(seg)).changes) === 1;
      // After a refusal, read only to tell an unknown claim from a closed one.
      row = selectStmt.get(Number(seg));
    } catch (e) {
      console.error(`could not close the claim, check the claims table in the database: ${e.message}`);
      return send(500, { error: 'could not close the claim' });
    }
    if (!row) return send(404, notFound);
    if (!closed) return send(409, { error: `cannot close a claim in status ${row.status}` });
    send(200, toClaimJson(row));
  }

  // Claims only /claims (POST, and GET with an optional ?status=), /claims/summary,
  // /claims/:id, /claims/:id/close and /suppliers/:id/claims; returns false for any other URL.
  function handle(req, send) {
    const s = OF_SUPPLIER.exec(req.url);
    if (s) {
      if (req.method !== 'GET') {
        send(405, { error: 'method not allowed, use GET' }, { Allow: 'GET' });
      } else {
        listOfSupplier(send, s[1]);
      }
      return true;
    }
    if (COLLECTION.test(req.url)) {
      if (req.method === 'POST') {
        create(req, send);
      } else if (req.method !== 'GET') {
        send(405, { error: 'method not allowed, use GET or POST' }, { Allow: 'GET, POST' });
      } else {
        // The query is what follows the first "?", empty without one.
        const status = new URLSearchParams(req.url.slice('/claims'.length)).get('status');
        if (status === null) {
          list(send);
        } else if (STATUSES.includes(status)) {
          list(send, status);
        } else {
          send(400, { error: `status must be one of ${STATUSES.join(', ')}` });
        }
      }
      return true;
    }
    const c = CLOSE.exec(req.url);
    if (c) {
      if (req.method !== 'POST') {
        send(405, { error: 'method not allowed, use POST' }, { Allow: 'POST' });
      } else {
        close(req, send, c[1]);
      }
      return true;
    }
    // Before the /:id pattern, which would read "summary" as a claim number.
    if (req.url === '/claims/summary') {
      if (req.method === 'GET') {
        summary(send);
      } else {
        send(405, { error: 'method not allowed, use GET' }, { Allow: 'GET' });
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
