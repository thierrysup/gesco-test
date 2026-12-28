'use strict';
// Reorder rule of a part (minimum, quantity to propose, usual supplier), and the parts
// to reorder by supplier. The proposals are never stored: they are computed at each
// read, from the movements (stock.js) and the open orders (purchase-orders.js).

const RULE = /^\/parts\/([^/?#]+)\/reorder-rule(\?.*)?$/;
const PROPOSALS = /^\/reorder-proposals(\?.*)?$/;

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// No DB call here: the supplier is checked by the handler, inside its transaction.
// The upper limit also matters to the proposals: a stock below such a minimum is
// always an exact Number, equal to the one of GET /parts/:reference/stock.
function validateRule(body) {
  if (!isObject(body)) {
    return { error: 'body must be a JSON object with minimum, quantity, supplierId' };
  }
  for (const [field, least] of [['minimum', 0], ['quantity', 1], ['supplierId', 1]]) {
    const value = body[field];
    if (!Number.isInteger(value) || value < least) {
      return { error: `${field} must be an integer >= ${least}` };
    }
    if (!Number.isSafeInteger(value)) {
      return { error: `${field} is too large: it must be at most 9007199254740991` };
    }
  }
  const { minimum, quantity, supplierId } = body;
  return { rule: { minimum, quantity, supplierId } };
}

function toRuleJson(row) {
  return {
    reference: row.reference,
    minimum: Number(row.minimum),
    quantity: Number(row.quantity),
    supplierId: Number(row.supplier_id),
  };
}

// lookup is server.js's GET /parts/:reference, which owns the 400 and 404 answers of a
// part; stock and purchaseOrders are the mounted stock.js and purchase-orders.js.
function mount(db, { lookup, readJson, stock, purchaseOrders }) {
  // The primary key is what gives a part one rule.
  db.exec(`CREATE TABLE IF NOT EXISTS reorder_rules(
    part_id INTEGER PRIMARY KEY REFERENCES parts(id),
    minimum INTEGER NOT NULL CHECK(minimum >= 0),
    quantity INTEGER NOT NULL CHECK(quantity >= 1),
    supplier_id INTEGER NOT NULL REFERENCES suppliers(id))`);
  const selectRuleStmt = db.prepare(`SELECT p.reference, r.minimum, r.quantity, r.supplier_id
    FROM reorder_rules r JOIN parts p ON p.id = r.part_id WHERE r.part_id = ?`);
  const selectSupplierStmt = db.prepare('SELECT id FROM suppliers WHERE id = ?');
  const storeStmt = db.prepare(`INSERT INTO reorder_rules(part_id, minimum, quantity, supplier_id)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(part_id) DO UPDATE SET minimum = excluded.minimum,
      quantity = excluded.quantity, supplier_id = excluded.supplier_id`);
  const listStmt = db.prepare(`SELECT r.part_id, p.reference, p.designation, r.minimum, r.quantity,
    r.supplier_id, s.name AS supplier_name
    FROM reorder_rules r
    JOIN parts p ON p.id = r.part_id
    JOIN suppliers s ON s.id = r.supplier_id
    ORDER BY r.supplier_id, p.reference`);

  function readRule(send, part) {
    let row;
    try {
      row = selectRuleStmt.get(part.id);
    } catch {
      return send(500, { error: 'could not read the reorder rule' });
    }
    if (!row) return send(404, { error: `part ${part.reference} has no reorder rule` });
    send(200, toRuleJson(row));
  }

  async function storeRule(req, send, partId) {
    // The only await: all requests share one connection, so another request could
    // run inside the transaction if anything were awaited between BEGIN and its end.
    const body = await readJson(req);
    if (body.error) return send(400, { error: body.error });
    const v = validateRule(body.value);
    if (v.error) return send(400, { error: v.error });
    const { minimum, quantity, supplierId } = v.rule;
    let isNew;
    let stored;
    try {
      // IMMEDIATE takes the write lock before the reads: no other process can store
      // the rule between the search and the write, so 201 or 200 is always true.
      db.exec('BEGIN IMMEDIATE');
      if (selectSupplierStmt.get(supplierId)) {
        isNew = !selectRuleStmt.get(partId);
        storeStmt.run(partId, minimum, quantity, supplierId);
        // Read before COMMIT: a 500 never follows a stored rule.
        stored = toRuleJson(selectRuleStmt.get(partId));
        db.exec('COMMIT');
      } else {
        db.exec('ROLLBACK');
      }
    } catch {
      try { db.exec('ROLLBACK'); } catch {}
      return send(500, { error: 'could not store the reorder rule' });
    }
    if (!stored) return send(404, { error: `supplier ${supplierId} not found` });
    send(isNew ? 201 : 200, stored);
  }

  // Compared as BigInt, exact above 2^53. Synchronous: the caller owns the transaction.
  function partsToReorder() {
    const remaining = purchaseOrders.remainingByPart();
    const groups = [];
    for (const r of listStmt.all()) {
      const quantity = stock.exactQuantity(r.part_id);
      const onOrder = remaining.get(Number(r.part_id)) ?? 0n;
      if (quantity + onOrder >= BigInt(r.minimum)) continue;
      const supplierId = Number(r.supplier_id);
      // The rows are sorted by supplier: a new one starts a new group.
      if (groups.at(-1)?.supplierId !== supplierId) {
        groups.push({ supplierId, supplierName: r.supplier_name, parts: [] });
      }
      groups.at(-1).parts.push({
        reference: r.reference,
        designation: r.designation,
        stock: Number(quantity),
        onOrder: Number(onOrder),
        minimum: Number(r.minimum),
        proposedQuantity: Number(r.quantity),
      });
    }
    return groups;
  }

  function listProposals(send) {
    let groups;
    try {
      // One read transaction: a receipt stored by another process between two reads
      // would count the same pieces in both the stock and the orders, or in neither.
      db.exec('BEGIN');
      groups = partsToReorder();
      db.exec('COMMIT');
    } catch {
      try { db.exec('ROLLBACK'); } catch {}
      return send(500, { error: 'could not read the reorder proposals' });
    }
    send(200, groups);
  }

  // Claims only the two routes above; returns false for any other URL.
  function handle(req, send) {
    if (PROPOSALS.test(req.url)) {
      if (req.method !== 'GET') {
        send(405, { error: 'method not allowed, use GET' }, { Allow: 'GET' });
      } else {
        listProposals(send);
      }
      return true;
    }
    const m = RULE.exec(req.url);
    if (!m) return false;
    if (req.method !== 'GET' && req.method !== 'PUT') {
      send(405, { error: 'method not allowed, use GET or PUT' }, { Allow: 'GET, PUT' });
      return true;
    }
    // The segment stays encoded: lookup decodes it. Always GET: lookup refuses PUT.
    lookup({ method: 'GET', url: `/parts/${m[1]}` }, (status, body, headers) => {
      if (status !== 200) return send(status, body, headers);
      if (req.method === 'GET') return readRule(send, body);
      storeRule(req, send, body.id);
    });
    return true;
  }

  return { handle };
}

module.exports = { mount };
