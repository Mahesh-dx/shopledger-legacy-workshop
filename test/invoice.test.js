const assert = require('node:assert/strict');
const test = require('node:test');

const config = require('../config');
const coupons = require('../lib/coupons');
const invoice = require('../lib/invoice');
const pricing = require('../lib/pricing');
const reports = require('../lib/reports');

function billedOrder(items, coupon = '') {
  // Keep only the aggregate pricing fields that order creation saves.
  const { subtotal, discount, tax, total } = pricing.computeTotals(items, coupon);
  return { id: 1001, date: '28/11/2026', items, coupon, subtotal, discount, tax, total };
}

function discountedOrder() {
  return billedOrder([
    { id: 1, name: 'Rice', hsn: '1006', price: 600, qty: 2 },
    { id: 2, name: 'Ghee', hsn: '0405', price: 800, qty: 1 }
  ], 'SAVE10');
}

test('printed invoice matches the billed total and GST for a mixed-rate discounted order', () => {
  const order = discountedOrder();
  const printed = invoice.computeInvoiceFigures(order);

  assert.deepEqual(
    { total: printed.total, tax: printed.tax, cgst: printed.cgst, sgst: printed.sgst },
    { total: 1994.30, tax: 144.30, cgst: 72.15, sgst: 72.15 }
  );
  assert.deepEqual(printed.rows.map(row => [row.gstPercent, row.lineTax]), [
    [5, 55.50], [12, 88.80]
  ]);
  const html = invoice.render(order);
  assert.match(html, /Total GST\)<\/td><td class="r">₹144\.30/);
  assert.match(html, /Invoice Total<\/td><td class="r">₹1994\.30/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
});

test('checkout apportions the capped discount and applies GST to discounted lines', () => {
  const order = discountedOrder();
  const { lines, ...totals } = pricing.computeTotals(order.items, order.coupon);

  assert.deepEqual(totals, {
    subtotal: 2000, discount: 150, taxable: 1850,
    tax: 144.30, cgst: 72.15, sgst: 72.15, total: 1994.30
  });
  assert.deepEqual(lines, [
    {
      id: 1, name: 'Rice', hsn: '1006', gstPercent: 5,
      gross: 1200, discount: 90, taxable: 1110, tax: 55.50, net: 1165.50
    },
    {
      id: 2, name: 'Ghee', hsn: '0405', gstPercent: 12,
      gross: 800, discount: 60, taxable: 740, tax: 88.80, net: 828.80
    }
  ]);
});

test('invoice warns when current pricing differs from a saved order total', () => {
  const order = discountedOrder();
  const html = invoice.render({ ...order, total: 1994 });

  assert.match(html, /Coupon Discount \(SAVE10\).*?-₹150\.00/);
  assert.match(html, /Invoice computed total \(₹1994\.30\) differs from Order Ledger recorded total \(₹1994\.00\) by \+₹0\.30/);
});

test('invoice and checkout agree on explicit zero, decimal and whole-percentage rates', () => {
  const items = [
    { name: 'Zero rate', price: 1000, qty: 1, gstRate: 0 },
    { name: 'Decimal rate', price: 1000, qty: 1, gstRate: 0.05 },
    { name: 'Whole percentage', price: 1000, qty: 1, gstRate: 5 }
  ];
  const checkout = pricing.computeTotals(items, '');
  const printed = invoice.computeInvoiceFigures({ items });

  assert.deepEqual(checkout.lines.map(line => line.tax), [0, 50, 50]);
  assert.equal(checkout.total, 3100);
  assert.deepEqual(printed.rows.map(row => row.lineTax), [0, 50, 50]);
  assert.equal(printed.total, 3100);
});

test('invoice ignores an expired coupon that checkout rejects', () => {
  const order = billedOrder([{ name: 'Tea', hsn: '0902', price: 2000, qty: 1 }]);
  const coupon = 'DIWALI20';
  const printed = invoice.computeInvoiceFigures({ ...order, coupon });

  assert.equal(coupons.validate(coupon, order.subtotal).valid, false);
  assert.equal(order.discount, 0);
  assert.equal(order.total, 2360);
  assert.equal(printed.discount, 0);
  assert.equal(printed.total, 2360);
});

test('reprinting preserves an earned discount after the coupon is deactivated', t => {
  const order = discountedOrder();
  const coupon = config.coupons.SAVE10;
  const wasActive = coupon.active;
  t.after(() => { coupon.active = wasActive; });
  coupon.active = false;

  assert.equal(coupons.validate(order.coupon, order.subtotal).valid, false);
  const printed = invoice.computeInvoiceFigures(order);
  assert.equal(printed.discount, 150);
  assert.equal(printed.tax, 144.30);
  assert.equal(printed.total, 1994.30);
  assert.deepEqual(printed.rows.map(row => row.lineTax), [55.50, 88.80]);
});

test('invoice GST adds up to the displayed rounded line taxes', () => {
  const order = billedOrder([
    { name: 'Tea', hsn: '0902', price: 0.03, qty: 1 },
    { name: 'Coffee', hsn: '0901', price: 0.03, qty: 1 }
  ]);
  const printed = invoice.computeInvoiceFigures(order);

  assert.equal(order.tax, 0.02);
  assert.equal(order.total, 0.08);
  assert.deepEqual(printed.rows.map(row => row.lineTax), [0.01, 0.01]);
  assert.deepEqual(
    { tax: printed.tax, cgst: printed.cgst, sgst: printed.sgst, total: printed.total },
    { tax: 0.02, cgst: 0.01, sgst: 0.01, total: 0.08 }
  );
});

test('reconciliation flags a tax difference even when the total matches and skips cancellations', () => {
  const order = billedOrder([{ name: 'Tea', hsn: '0902', price: 100, qty: 1 }]);
  const report = reports.getGstReconciliation({
    orders: [
      order,
      { ...order, id: 1002, tax: 17.99 },
      { ...discountedOrder(), id: 1003, status: 'cancelled' }
    ]
  });

  assert.equal(report.totalChecked, 2);
  assert.equal(report.mismatchCount, 1);
  assert.equal(report.totalDelta, 0);
  assert.deepEqual(report.rows.map(row => row.matched), [true, false]);
  assert.equal(report.rows[1].invoiceTax, 18);
  assert.equal(report.rows[1].ledgerTax, 17.99);
});
