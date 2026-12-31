'use strict';
// The parts no supplier offers: those without a usual price. Read only.

const LIST = /^\/unsupplied-parts(\?.*)?$/;

// Mounted after suppliers.js, which creates supplier_part_prices.
function mount(db) {
  // A purchase order line is not an offer: only a usual price is.
  const listStmt = db.prepare(`SELECT p.reference, p.designation FROM parts p
    WHERE NOT EXISTS (SELECT 1 FROM supplier_part_prices sp WHERE sp.part_id = p.id)
    ORDER BY p.reference`);

  function list(send) {
    let parts;
    try {
      parts = listStmt.all().map(({ reference, designation }) => ({ reference, designation }));
    } catch (e) {
      console.error('could not read the unsupplied parts, check the parts and supplier_part_prices '
        + `tables in the database: ${e.message}`);
      return send(500, { error: 'could not read the unsupplied parts' });
    }
    send(200, parts);
  }

  // Claims only /unsupplied-parts; returns false for any other URL.
  function handle(req, send) {
    if (!LIST.test(req.url)) return false;
    if (req.method !== 'GET') {
      send(405, { error: 'method not allowed, use GET' }, { Allow: 'GET' });
    } else {
      list(send);
    }
    return true;
  }

  return { handle };
}

module.exports = { mount };
