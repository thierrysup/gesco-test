'use strict';
// The best customers: total amount of their validated sales. Gross, returns not deducted,
// as validatedTotal of GET /customers/:id/sales. Read only.

const LIST = /^\/best-customers(\?.*)?$/;

// Mounted after sales.js, which creates sales and sale_lines.
function mount(db) {
  const soldStmt = db.prepare(`SELECT c.id, c.name, l.quantity, l.unit_price_cents
    FROM sale_lines l JOIN sales s ON s.id = l.sale_id JOIN customers c ON c.id = s.customer_id
    WHERE s.status = 'VALIDÉE'`);

  // Added up in cents as BigInt: an SQL SUM can overflow, and euros would drift.
  function rank() {
    const customers = new Map();
    for (const { id, name, quantity, unit_price_cents } of soldStmt.all()) {
      const customer = customers.get(id) ?? { customerId: Number(id), name, cents: 0n };
      customer.cents += BigInt(quantity) * BigInt(unit_price_cents);
      customers.set(id, customer);
    }
    // Ties by name in French order, then id, as the customer list.
    return [...customers.values()]
      .sort((a, b) => Number(b.cents > a.cents) - Number(b.cents < a.cents)
        || a.name.localeCompare(b.name, 'fr') || a.customerId - b.customerId)
      .map(({ customerId, name, cents }) => ({ customerId, name, total: Number(cents) / 100 }));
  }

  function list(send) {
    let customers;
    try {
      customers = rank();
    } catch (e) {
      console.error('could not read the best customers, check the customers, sales and sale_lines '
        + `tables in the database: ${e.message}`);
      return send(500, { error: 'could not read the best customers' });
    }
    send(200, customers);
  }

  // Claims only /best-customers; returns false for any other URL.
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
