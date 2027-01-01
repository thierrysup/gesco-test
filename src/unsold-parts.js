'use strict';
// The parts in stock that were never sold: no line in a validated sale. Read only.

const LIST = /^\/unsold-parts(\?.*)?$/;

// Mounted after sales.js and stock.js, which create the tables it reads.
function mount(db, { exactQuantity }) {
  // Draft and cancelled sales are not sales. Returns are not looked at: a returned
  // part was still sold.
  const neverSoldStmt = db.prepare(`SELECT p.id, p.reference, p.designation FROM parts p
    WHERE NOT EXISTS (SELECT 1 FROM sale_lines l JOIN sales s ON s.id = l.sale_id
      WHERE l.part_id = p.id AND s.status = 'VALIDÉE')
    ORDER BY p.reference`);

  function list(send) {
    const parts = [];
    try {
      for (const { id, reference, designation } of neverSoldStmt.all()) {
        // Not an SQL SUM, which can overflow.
        const quantity = exactQuantity(id);
        if (quantity > 0n) parts.push({ reference, designation, quantity: Number(quantity) });
      }
    } catch (e) {
      console.error('could not read the unsold parts, check the parts, sales, sale_lines and '
        + `stock_movements tables in the database: ${e.message}`);
      return send(500, { error: 'could not read the unsold parts' });
    }
    send(200, parts);
  }

  // Claims only /unsold-parts; returns false for any other URL.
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
