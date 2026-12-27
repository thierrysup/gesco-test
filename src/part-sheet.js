'use strict';
// Full sheet of a part: GET /parts/:reference/sheet, read only. Composes the
// answers of GET /parts/:reference, /models and /equivalents.

const ROUTE = /^\/parts\/([^/?#]+)\/sheet(\?.*)?$/;

// lookupPart answers as GET /parts/:reference does, price in force today and
// 405, 400 and 404 included. listModels and listEquivalents take the part id.
function mount({ lookupPart, listModels, listEquivalents }) {
  // Claims only /parts/:reference/sheet[?query]; returns false for any other URL.
  function handle(req, send) {
    const m = ROUTE.exec(req.url);
    if (!m) return false;
    // The segment stays encoded: lookupPart decodes it.
    lookupPart({ method: req.method, url: `/parts/${m[1]}` }, (status, body, headers) => {
      if (status !== 200) return send(status, body, headers);
      send(200, { part: body, models: listModels(body.id), equivalents: listEquivalents(body.id) });
    });
    return true;
  }

  return { handle };
}

module.exports = { mount };
