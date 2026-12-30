'use strict';
// GET /parts: every part sorted by reference, each with the fields and the price
// of GET /parts/:reference. With ?q=text, only the parts whose reference or
// designation contains the text, ignoring case but not accents.

// NFC so that a composed and a decomposed 'é' compare equal.
const fold = (s) => s.normalize('NFC').toLowerCase();

function mount(db, priceToday) {
  const listStmt = db.prepare('SELECT id, reference, designation, price_cents FROM parts ORDER BY reference');

  // Claims only GET on the raw URL '/parts', or '/parts?...' with a q parameter;
  // returns false for anything else.
  function handle(req, send) {
    if (req.method !== 'GET') return false;
    let search = null;
    if (req.url.startsWith('/parts?')) {
      const q = new URLSearchParams(req.url.slice(req.url.indexOf('?') + 1)).get('q');
      if (q === null) return false;
      search = fold(q.trim());
      if (search === '') {
        send(400, { error: 'q must be a non-empty search text' });
        return true;
      }
    } else if (req.url !== '/parts') {
      return false;
    }
    const matches = (row) =>
      search === null || fold(row.reference).includes(search) || fold(row.designation).includes(search);
    let parts;
    try {
      parts = listStmt.all().filter(matches).map((row) => {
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
