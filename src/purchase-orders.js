'use strict';
// US-07: purchase orders. Mounted by server.js (D2): mount(db, recordReceipt) creates
// the tables and returns { handle, remainingByPart }, where handle(req, send) claims only
// /purchase-orders, /purchase-orders/... and GET /purchase-orders?...status... and returns
// true when it answered, and
// remainingByPart() gives what is still to be received of each part (reorder.js).
// recordReceipt(orderId, lines) stores the stock movements of a receipt (stock.js). It
// runs inside the transaction of the receipt: it must be synchronous, and throw on failure.

// Status names as in the request (D5), stored as UTF-8. One list for the CHECK.
const STATUSES = ['BROUILLON', 'ENVOYÉE', 'ANNULÉE', 'PARTIELLEMENT_REÇUE', 'REÇUE'];
const CURRENCIES = ['XAF', 'USD', 'CNY', 'EUR', 'NGN'];

function isText(v) {
  return typeof v === 'string' && v.trim() !== '';
}

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// Returns { cents } or { error }; the caller prefixes the error with the line.
function toCents(price) {
  const invalid = { error: 'price must be a number >= 0 with at most 2 decimals' };
  if (typeof price !== 'number' || !Number.isFinite(price) || price < 0) return invalid;
  const cents = Math.round(price * 100);
  if (!Number.isSafeInteger(cents)) {
    return { error: 'price is too large: its value in cents must be a safe integer' };
  }
  if (Math.abs(cents / 100 - price) > 1e-9) return invalid;
  return { cents };
}

// No DB call here: existence is checked by the handler, before any write.
function validateOrder(body) {
  if (!isObject(body)) {
    return { error: 'body must be a JSON object with supplierId, lines' };
  }
  const { supplierId, currency, lines } = body;
  if (!Number.isInteger(supplierId) || supplierId < 1) {
    return { error: 'supplierId must be an integer >= 1' };
  }
  if (currency !== undefined && !CURRENCIES.includes(currency)) {
    return { error: `currency must be one of ${CURRENCIES.join(', ')}` };
  }
  if (!Array.isArray(lines) || lines.length === 0) {
    return { error: 'an order needs at least one line' };
  }
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const at = `lines[${i}]`;
    if (!isObject(l)) return { error: `${at} must be an object` };
    const hasPart = l.partReference !== undefined;
    const hasModel = l.modelId !== undefined;
    if (hasPart === hasModel) {
      return { error: `${at} needs exactly one of partReference and modelId` };
    }
    const line = { partReference: null, modelId: null, color: null };
    if (hasPart) {
      if (!isText(l.partReference)) return { error: `${at}.partReference must be non-empty text` };
      if (l.color !== undefined) return { error: `${at}.color is only for a model line` };
      line.partReference = l.partReference.trim();
    } else {
      if (!Number.isInteger(l.modelId) || l.modelId < 1) {
        return { error: `${at}.modelId must be an integer >= 1` };
      }
      if (!isText(l.color)) return { error: `${at}.color is required for a model line (non-empty text)` };
      line.modelId = l.modelId;
      line.color = l.color.trim();
    }
    if (!Number.isInteger(l.quantity) || l.quantity <= 0) {
      return { error: `${at}.quantity must be an integer > 0` };
    }
    if (!Number.isSafeInteger(l.quantity)) {
      return { error: `${at}.quantity is too large: it must be at most 9007199254740991` };
    }
    line.quantity = l.quantity;
    const { cents, error } = toCents(l.price);
    if (error) return { error: `${at}.${error}` };
    line.cents = cents;
    out.push(line);
  }
  return { order: { supplierId, currency: currency === undefined ? null : currency, lines: out } };
}

// No DB call here: whether a line belongs to the order is checked by the handler.
function validateReceipt(body) {
  if (!isObject(body)) return { error: 'body must be a JSON object with lines' };
  if (!Array.isArray(body.lines) || body.lines.length === 0) {
    return { error: 'a receipt needs at least one line' };
  }
  const seen = new Set();
  const out = [];
  for (let i = 0; i < body.lines.length; i++) {
    const l = body.lines[i];
    const at = `lines[${i}]`;
    if (!isObject(l)) return { error: `${at} must be an object` };
    const { lineId, quantity } = l;
    if (!Number.isInteger(lineId) || lineId < 1) {
      return { error: `${at}.lineId must be an integer >= 1` };
    }
    if (!Number.isInteger(quantity) || quantity <= 0) {
      return { error: `${at}.quantity must be an integer > 0` };
    }
    if (seen.has(lineId)) return { error: `${at}.lineId ${lineId} is cited twice` };
    seen.add(lineId);
    out.push({ lineId, quantity });
  }
  return { lines: out };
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

// Same body for the POST 201 and the GET 200; remaining is computed, not stored.
function toOrderJson(order, lines) {
  return {
    id: Number(order.id),
    supplierId: Number(order.supplier_id),
    status: order.status,
    currency: order.currency,
    lines: lines.map((l) => ({
      id: Number(l.id),
      partReference: l.reference === null ? null : l.reference,
      modelId: l.model_id === null ? null : Number(l.model_id),
      color: l.color === null ? null : l.color,
      quantityOrdered: Number(l.quantity),
      receivedQuantity: Number(l.received_quantity),
      remaining: Number(l.quantity) - Number(l.received_quantity),
      price: Number(l.price_cents) / 100,
    })),
  };
}

function mount(db, recordReceipt) {
  const statusList = STATUSES.map((s) => `'${s}'`).join(',');
  db.exec(`CREATE TABLE IF NOT EXISTS purchase_orders(
    id INTEGER PRIMARY KEY,
    supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
    status TEXT NOT NULL DEFAULT 'BROUILLON' CHECK(status IN (${statusList})),
    currency TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  db.exec(`CREATE TABLE IF NOT EXISTS purchase_order_lines(
    id INTEGER PRIMARY KEY,
    order_id INTEGER NOT NULL REFERENCES purchase_orders(id),
    part_id INTEGER REFERENCES parts(id),
    model_id INTEGER REFERENCES models(id),
    color TEXT,
    quantity INTEGER NOT NULL CHECK(quantity > 0),
    received_quantity INTEGER NOT NULL DEFAULT 0 CHECK(received_quantity >= 0),
    price_cents INTEGER NOT NULL CHECK(price_cents >= 0),
    CHECK((part_id IS NULL) <> (model_id IS NULL)))`);
  // These read suppliers: server.js mounts this module after suppliers (K3).
  const selectSupplierStmt = db.prepare('SELECT id, currency FROM suppliers WHERE id = ?');
  const selectPartStmt = db.prepare('SELECT id FROM parts WHERE reference = ?');
  const selectModelStmt = db.prepare('SELECT id, sold, colors_json FROM models WHERE id = ?');
  const insertOrderStmt = db.prepare(`INSERT INTO purchase_orders(supplier_id, status, currency)
    VALUES (?, 'BROUILLON', ?)`);
  const insertLineStmt = db.prepare(`INSERT INTO purchase_order_lines(order_id, part_id, model_id, color,
    quantity, price_cents) VALUES (?, ?, ?, ?, ?, ?)`);
  const selectOrderStmt = db.prepare('SELECT id, supplier_id, status, currency FROM purchase_orders WHERE id = ?');
  const selectLinesStmt = db.prepare(`SELECT l.id, p.reference, l.model_id, l.color, l.quantity,
    l.received_quantity, l.price_cents
    FROM purchase_order_lines l LEFT JOIN parts p ON p.id = l.part_id
    WHERE l.order_id = ? ORDER BY l.id`);

  const selectOrderIdsStmt = db.prepare('SELECT id FROM purchase_orders ORDER BY id');
  const selectOrderIdsByStatusStmt = db.prepare('SELECT id FROM purchase_orders WHERE status = ? ORDER BY id');
  const countByStatusStmt = db.prepare('SELECT status, COUNT(*) AS n FROM purchase_orders GROUP BY status');

  // R6 (D5): status transitions. Each transition is ONE conditional UPDATE: the
  // WHERE clause holds the rule, so SQLite checks it and writes in the same
  // statement. A SELECT then an UPDATE would leave a gap where another request
  // could change the order in between (e.g. send and cancel at the same time).
  // `changes` tells the handler the result: 1 = the transition was done,
  // 0 = the rule refused it (or the order does not exist).
  const [, SENT, CANCELLED, PARTIAL, RECEIVED] = STATUSES;

  // Send: BROUILLON -> ENVOYÉE. `status = 'BROUILLON'` makes a second send,
  // or a send after cancel, change nothing (0 rows), hence the 409.
  const sendStmt = db.prepare(`UPDATE purchase_orders SET status = '${SENT}'
    WHERE id = ? AND status = 'BROUILLON'`);

  // Cancel: BROUILLON or ENVOYÉE -> ANNULÉE, only while nothing is received.
  // - `status IN (...)`: an order already cancelled, or moved to a receipt status
  //   by the receive route, is refused.
  // - the sub-query adds up received_quantity over the order's lines
  //   (`purchase_orders.id` is the row being updated); COALESCE turns the SUM of
  //   no line (NULL) into 0. The receive route writes received_quantity and the
  //   status together, so the status already refuses a received order. This guard
  //   is on the quantities: it also covers a BROUILLON or ENVOYÉE order that holds
  //   received quantities, so such an order is never cancelled, whatever its status.
  const cancelStmt = db.prepare(`UPDATE purchase_orders SET status = '${CANCELLED}'
    WHERE id = ? AND status IN ('BROUILLON', '${SENT}')
    AND (SELECT COALESCE(SUM(received_quantity), 0) FROM purchase_order_lines
         WHERE order_id = purchase_orders.id) = 0`);

  // Same sum, read only after a refused cancel, to say why in the 409 message
  // (received quantities rather than a wrong status). It decides nothing.
  const receivedStmt = db.prepare(`SELECT COALESCE(SUM(received_quantity), 0) AS n
    FROM purchase_order_lines WHERE order_id = ?`);

  // Receive: several lines and the order change together, so these run inside the
  // transaction of receive(), after its checks. countIncomplete looks at all the
  // lines of the order, not only at those the receipt names.
  const receiveStmts = {
    addToLine: db.prepare(`UPDATE purchase_order_lines SET received_quantity = received_quantity + ?
      WHERE id = ? AND order_id = ?`),
    countIncomplete: db.prepare(`SELECT COUNT(*) AS n FROM purchase_order_lines
      WHERE order_id = ? AND received_quantity < quantity`),
    setStatus: db.prepare('UPDATE purchase_orders SET status = ? WHERE id = ?'),
  };

  // Model lines have no part. Not summed in SQL: a SUM of large quantities can overflow.
  const openLinesStmt = db.prepare(`SELECT l.part_id, l.quantity, l.received_quantity
    FROM purchase_order_lines l JOIN purchase_orders o ON o.id = l.order_id
    WHERE o.status IN ('${SENT}', '${PARTIAL}') AND l.part_id IS NOT NULL`);

  // Ordered minus received over the orders sent and not fully received, as a Map from
  // part id to BigInt. A part with no such order is absent. Synchronous, and throws on
  // failure: the caller may run it inside its transaction.
  function remainingByPart() {
    const remaining = new Map();
    for (const l of openLinesStmt.all()) {
      const partId = Number(l.part_id);
      const left = BigInt(l.quantity) - BigInt(l.received_quantity);
      remaining.set(partId, (remaining.get(partId) ?? 0n) + left);
    }
    return remaining;
  }

  function readOrder(id) {
    const order = selectOrderStmt.get(id);
    if (!order) return null;
    return toOrderJson(order, selectLinesStmt.all(id));
  }

  // Every order, or those in the given status, each with the same body as the single read.
  function list(send, status) {
    let orders;
    try {
      const rows = status === undefined ? selectOrderIdsStmt.all() : selectOrderIdsByStatusStmt.all(status);
      orders = rows.map((row) => readOrder(Number(row.id)));
    } catch (e) {
      console.error(`could not read the purchase orders, check the stored orders and lines in the database: ${e.message}`);
      return send(500, { error: 'could not read the purchase orders' });
    }
    send(200, orders);
  }

  // Number of orders, in total and in each of the five statuses, zeros included.
  function summary(send) {
    let total = 0;
    const byStatus = Object.fromEntries(STATUSES.map((s) => [s, 0]));
    try {
      for (const { status, n } of countByStatusStmt.all()) {
        byStatus[status] = Number(n);
        total += Number(n);
      }
    } catch (e) {
      console.error(`could not read the purchase order summary, check the purchase_orders table in the database: ${e.message}`);
      return send(500, { error: 'could not read the purchase order summary' });
    }
    send(200, { total, byStatus });
  }

  async function create(req, send) {
    const body = await readJson(req);
    if (body.error) return send(400, { error: body.error });
    const v = validateOrder(body.value);
    if (v.error) return send(400, { error: v.error });
    const o = v.order;
    // Foreign keys are not enforced (K4): check everything before any write.
    const supplier = selectSupplierStmt.get(o.supplierId);
    if (!supplier) return send(404, { error: `supplier ${o.supplierId} not found` });
    const rows = [];
    for (const l of o.lines) {
      if (l.partReference !== null) {
        const part = selectPartStmt.get(l.partReference);
        if (!part) return send(404, { error: `part ${l.partReference} not found` });
        rows.push({ partId: Number(part.id), modelId: null, color: null, ...l });
        continue;
      }
      const model = selectModelStmt.get(l.modelId);
      if (!model) return send(404, { error: `model ${l.modelId} not found` });
      if (model.sold !== 1) return send(400, { error: `model ${l.modelId} is not sold` });
      const colors = model.colors_json === null ? [] : JSON.parse(model.colors_json);
      if (!colors.includes(l.color)) {
        return send(400, { error: `color ${l.color} is not a color of model ${l.modelId}` });
      }
      rows.push({ partId: null, ...l });
    }
    const currency = o.currency === null ? supplier.currency : o.currency;
    let orderId;
    try {
      db.exec('BEGIN');
      orderId = Number(insertOrderStmt.run(o.supplierId, currency).lastInsertRowid);
      for (const r of rows) {
        insertLineStmt.run(orderId, r.partId, r.modelId, r.color, r.quantity, r.cents);
      }
      db.exec('COMMIT');
    } catch {
      try { db.exec('ROLLBACK'); } catch {}
      return send(500, { error: 'could not store the purchase order' });
    }
    send(201, readOrder(orderId));
  }

  function read(req, send, seg) {
    if (req.method !== 'GET') {
      return send(405, { error: 'method not allowed, use GET' }, { Allow: 'GET' });
    }
    const order = /^[1-9][0-9]*$/.test(seg) ? readOrder(Number(seg)) : null;
    if (!order) return send(404, { error: `purchase order ${seg} not found` });
    send(200, order);
  }

  function transition(req, send, seg, action) {
    if (req.method !== 'POST') {
      return send(405, { error: 'method not allowed, use POST' }, { Allow: 'POST' });
    }
    const id = /^[1-9][0-9]*$/.test(seg) ? Number(seg) : null;
    const order = id === null ? null : selectOrderStmt.get(id);
    if (!order) return send(404, { error: `purchase order ${seg} not found` });
    const stmt = action === 'send' ? sendStmt : cancelStmt;
    // 1 row changed: the rule in the WHERE clause held and the status is written.
    if (Number(stmt.run(id).changes) === 1) return send(200, readOrder(id));
    // 0 rows: refused. Re-read the order only to build the 409 message.
    const current = selectOrderStmt.get(id);
    if (action === 'cancel' && ['BROUILLON', SENT].includes(current.status)
        && Number(receivedStmt.get(id).n) > 0) {
      return send(409, { error: 'cannot cancel a purchase order with received quantities' });
    }
    send(409, { error: `cannot ${action} a purchase order in status ${current.status}` });
  }

  // Says why a receipt is refused, as { status, error }, or returns null. Each rule
  // is checked over all lines before the next, so the answer does not depend on
  // the order of the lines.
  function receiptRefusal(order, body, receipt) {
    const error = body.error || receipt.error;
    if (error) return { status: 400, error };
    const byId = new Map(order.lines.map((l) => [l.id, l]));
    for (const { lineId } of receipt.lines) {
      if (!byId.has(lineId)) {
        return { status: 400, error: `line ${lineId} is not a line of purchase order ${order.id}` };
      }
    }
    if (![SENT, PARTIAL].includes(order.status)) {
      return { status: 409, error: `cannot receive a purchase order in status ${order.status}` };
    }
    for (const [i, { lineId, quantity }] of receipt.lines.entries()) {
      const { remaining } = byId.get(lineId);
      if (quantity > remaining) {
        return {
          status: 409,
          error: `lines[${i}].quantity exceeds the remaining quantity ${remaining} of line ${lineId}`,
        };
      }
    }
    return null;
  }

  async function receive(req, send, seg) {
    if (req.method !== 'POST') {
      return send(405, { error: 'method not allowed, use POST' }, { Allow: 'POST' });
    }
    // The only await: all requests share one connection, so another request could
    // run inside the transaction if anything were awaited between BEGIN and its end.
    const body = await readJson(req);
    const notFound = { error: `purchase order ${seg} not found` };
    if (!/^[1-9][0-9]*$/.test(seg)) return send(404, notFound);
    const id = Number(seg);
    const receipt = body.error ? {} : validateReceipt(body.value);
    let refusal;
    let received;
    try {
      // IMMEDIATE takes the write lock before the read: no other process can change
      // the remaining quantities between the checks and the updates.
      db.exec('BEGIN IMMEDIATE');
      const order = readOrder(id);
      refusal = order ? receiptRefusal(order, body, receipt) : { status: 404, ...notFound };
      if (refusal) {
        db.exec('ROLLBACK');
      } else {
        for (const l of receipt.lines) receiveStmts.addToLine.run(l.quantity, l.lineId, id);
        recordReceipt(id, receipt.lines);
        const incomplete = Number(receiveStmts.countIncomplete.get(id).n);
        receiveStmts.setStatus.run(incomplete === 0 ? RECEIVED : PARTIAL, id);
        // Read before COMMIT: a failed read then rolls back, and a 500 never
        // follows a stored receipt.
        received = readOrder(id);
        db.exec('COMMIT');
      }
    } catch {
      try { db.exec('ROLLBACK'); } catch {}
      return send(500, { error: 'could not store the receipt' });
    }
    if (refusal) return send(refusal.status, { error: refusal.error });
    send(200, received);
  }

  // Returns true when the URL is a purchase-order URL (and answers it), false otherwise.
  // A query string is claimed only on GET with a status parameter.
  function handle(req, send) {
    if (req.url === '/purchase-orders') {
      if (req.method === 'GET') {
        list(send);
      } else if (req.method === 'POST') {
        create(req, send);
      } else {
        send(405, { error: 'method not allowed, use GET or POST' }, { Allow: 'GET, POST' });
      }
      return true;
    }
    if (req.method === 'GET' && req.url.startsWith('/purchase-orders?')) {
      const query = new URLSearchParams(req.url.slice(req.url.indexOf('?') + 1));
      if (query.has('status')) {
        const status = query.get('status');
        if (STATUSES.includes(status)) {
          list(send, status);
        } else {
          send(400, { error: `status must be one of ${STATUSES.join(', ')}` });
        }
        return true;
      }
    }
    // Before the /:id pattern, which would read "summary" as an order id.
    if (req.url === '/purchase-orders/summary') {
      if (req.method === 'GET') {
        summary(send);
      } else {
        send(405, { error: 'method not allowed, use GET' }, { Allow: 'GET' });
      }
      return true;
    }
    const m = /^\/purchase-orders\/([^/?#]+)(\/.*)?$/.exec(req.url);
    if (!m) return false;
    if (m[2] === '/send' || m[2] === '/cancel') {
      transition(req, send, m[1], m[2].slice(1));
      return true;
    }
    if (m[2] === '/receive') {
      receive(req, send, m[1]);
      return true;
    }
    if (m[2] !== undefined) {
      send(404, { error: 'not found' });
      return true;
    }
    read(req, send, m[1]);
    return true;
  }

  return { handle, remainingByPart };
}

module.exports = { mount };
