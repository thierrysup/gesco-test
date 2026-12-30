'use strict';
// GET /models: every model sorted by brand, model, id, each with the fields of
// GET /models/:id. With ?brand=text, only the models of exactly that brand.

function mount(db, toModelJson) {
  // The columns toModelJson reads.
  const select = `SELECT id, brand, model, displacement, type, sold, serial_required,
    colors_json, price_cents, warranty_months FROM models`;
  const listStmt = db.prepare(`${select} ORDER BY brand, model, id`);
  const listByBrandStmt = db.prepare(`${select} WHERE brand = ? ORDER BY brand, model, id`);

  // Claims only GET on the raw URL '/models', or '/models?...' with a brand
  // parameter; returns false for anything else.
  function handle(req, send) {
    if (req.method !== 'GET') return false;
    let brand = null;
    if (req.url.startsWith('/models?')) {
      brand = new URLSearchParams(req.url.slice(req.url.indexOf('?') + 1)).get('brand');
      if (brand === null) return false;
      if (brand.trim() === '') {
        send(400, { error: 'brand must be a non-empty text' });
        return true;
      }
    } else if (req.url !== '/models') {
      return false;
    }
    let models;
    try {
      const rows = brand === null ? listStmt.all() : listByBrandStmt.all(brand);
      models = rows.map(toModelJson);
    } catch (e) {
      console.error(`could not read the models, check the stored models in the database: ${e.message}`);
      send(500, { error: 'could not read the models' });
      return true;
    }
    send(200, models);
    return true;
  }

  return { handle };
}

module.exports = { mount };
