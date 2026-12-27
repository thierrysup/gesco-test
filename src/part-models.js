'use strict';
// Compatible models of a part: GET /parts/:reference/models, read only.

const ROUTE = /^\/parts\/([^/?#]+)\/models(\?.*)?$/;

// lookup is server.js's GET /parts/:reference: it answers synchronously and
// owns the 405, 400 and 404 answers, so this route gives the same ones.
function mount(db, lookup) {
  // A stored year can exceed 2^53, and node:sqlite throws when it reads such an
  // INTEGER: the cast to REAL gives back the number that was posted.
  // NULL year_from sorts first; the compatibility id is only the last sort key.
  const listStmt = db.prepare(`SELECT m.id AS model_id, m.brand, m.model,
    CAST(c.year_from AS REAL) AS from_value, CAST(c.year_to AS REAL) AS to_value, c.note
    FROM compatibilities c JOIN models m ON m.id = c.model_id
    WHERE c.part_id = ? ORDER BY m.brand, m.model, c.year_from, c.id`);

  // The models compatible with a part, by numeric part id; [] when there is none.
  function list(partId) {
    return listStmt.all(partId).map((r) => ({
      modelId: Number(r.model_id),
      brand: r.brand,
      model: r.model,
      yearFrom: r.from_value,
      yearTo: r.to_value,
      note: r.note,
    }));
  }

  // Claims only /parts/:reference/models[?query]; returns false for any other URL.
  function handle(req, send) {
    const m = ROUTE.exec(req.url);
    if (!m) return false;
    // The segment stays raw: lookup decodes it.
    lookup({ method: req.method, url: `/parts/${m[1]}` }, (status, body, headers) => {
      if (status !== 200) return send(status, body, headers);
      send(200, list(body.id));
    });
    return true;
  }

  return { handle, list };
}

module.exports = { mount };
