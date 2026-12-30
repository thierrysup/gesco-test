'use strict';
// GET /parts: every part sorted by reference, each with the fields and the price
// of GET /parts/:reference.

function mount(db, priceToday) {
  const listStmt = db.prepare('SELECT id, reference, designation, price_cents FROM parts ORDER BY reference');

  // Claims only GET on the raw URL '/parts'; returns false for anything else.
  function handle(req, send) {
    if (req.method !== 'GET' || req.url !== '/parts') return false;
    let parts;
    try {
      parts = listStmt.all().map((row) => {
        const id = Number(row.id);
        return { id, reference: row.reference, designation: row.designation, price: priceToday(id, row.price_cents) / 100 };
      });
    } catch (e) {
      console.error(`could not read the parts, check the stored prices in the database: ${e.message}`);
      send(500, { error: 'could not read the parts' });
      return true;
    }
    send(200, parts);
    return true;
  }

  return { handle };
}

module.exports = { mount };
