'use strict';
// GET /parts/:reference/equivalents: the parts declared equivalent to a part.

const ROUTE = /^\/parts\/([^/?#]+)\/equivalents(\?.*)?$/;

// lookup is server.js's GET /parts/:reference: it owns the 405, 400 and 404
// answers. priceToday(partId, creationCents) comes from prices.js, in cents.
function mount(db, lookup, priceToday) {
  // A pair is stored once, lower id first: read it from both sides. Declared
  // pairs only: equivalents of equivalents are not followed.
  const listStmt = db.prepare(`SELECT p.id, p.reference, p.designation, p.price_cents
    FROM part_equivalences e
    JOIN parts p ON p.id = CASE WHEN e.part_a_id = ?1 THEN e.part_b_id ELSE e.part_a_id END
    WHERE e.part_a_id = ?1 OR e.part_b_id = ?1
    ORDER BY p.reference`);

  // The JSON array of the route; prices in euros, in force today.
  function list(partId) {
    return listStmt.all(partId).map((r) => ({
      reference: r.reference,
      designation: r.designation,
      price: priceToday(r.id, r.price_cents) / 100,
    }));
  }

  // Claims only /parts/:reference/equivalents[?query]; returns false for any other URL.
  function handle(req, send) {
    const m = ROUTE.exec(req.url);
    if (!m) return false;
    // The segment stays encoded: lookup decodes it.
    lookup({ method: req.method, url: `/parts/${m[1]}` }, (status, body, headers) => {
      if (status !== 200) return send(status, body, headers);
      send(200, list(body.id));
    });
    return true;
  }

  return { handle, list };
}

module.exports = { mount };
