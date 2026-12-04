import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { clients, shopifyTokenProvider } from './clients.mjs';
import { previewOrder } from './preview.mjs';
import { createPreviewService, openQueue } from './service.mjs';
import { previewTracking, reconcileSupplierOrder } from './tracking.mjs';
import { applyPilotTracking, trackingJournal } from './tracking-pilot.mjs';
import { auditCatalog } from './catalog-audit.mjs';
import { trackingWatcher, trackingWatchStore } from './tracking-watch.mjs';
import { purchaseJournal, submitPurchase } from './purchase-pilot.mjs';

const shop = 'test.myshopify.com';
const secret = 'test-only-webhook-secret';
const id = 'gid://shopify/Order/101';
const line = { sku: 'TEST-100', currentQuantity: 1, requiresShipping: true, product: { handle: 'motorstate-test-100' } };
const order = {
  id, displayFinancialStatus: 'PAID', displayFulfillmentStatus: 'UNFULFILLED', currencyCode: 'USD',
  shippingAddress: { name: 'Test Customer', address1: '1 Test Street', city: 'Chicago', provinceCode: 'IL', zip: '60601', countryCodeV2: 'US' },
  lineItems: { pageInfo: { hasNextPage: false }, nodes: [line, line] },
};
const settings = { shippingMethod: 'TEST-GROUND', cardLast4: '0000' };
const supplier = (total = 500, quantity = 2) => ({
  async products(skus) {
    assert.deepEqual(skus, ['TEST-100']);
    return new Map([['TEST-100', { Found: true, Product: { PartNumber: 'test-100', Quantity: quantity, CustomerPrice: 200, CanDropShip: true } }]]);
  },
  async inquire(request) {
    assert.equal(request.Lines.length, 1);
    assert.equal(request.Lines[0].QuantityShip, 2);
    assert.equal(request.Lines[0].QuantityBackOrder, 0);
    return { HasErrors: false, IsDropShipment: true, InvoiceAmount: total, ShippingMethodCode: 'TEST-GROUND', Lines: [{ ...request.Lines[0], QuantityAvailable: 2 }] };
  },
});

test('requests a Shopify token once for concurrent callers and reuses it', async () => {
  let calls = 0;
  const getToken = shopifyTokenProvider(shop, { clientId: 'test-client', secret }, async (url, request) => {
    calls++;
    assert.equal(url, `https://${shop}/admin/oauth/access_token`);
    assert.equal(request.body.get('grant_type'), 'client_credentials');
    assert.equal(request.body.get('client_id'), 'test-client');
    return { access_token: 'test-token', expires_in: 86_399 };
  });
  assert.deepEqual(await Promise.all([getToken(), getToken()]), ['test-token', 'test-token']);
  assert.equal(await getToken(), 'test-token');
  assert.equal(calls, 1);
});

test('checks the full supplier estimate, exact cap, stock, and paid status', async () => {
  const valid = await previewOrder(shop, order, supplier(), settings);
  assert.equal(valid.status, 'preview');
  assert.equal(valid.quotedCents, 50_000);
  const over = await previewOrder(shop, order, supplier(500.01), settings);
  assert.equal(over.reason, 'Supplier estimate exceeds $500 before tax');
  assert.equal(over.requestId, valid.requestId);
  assert.match((await previewOrder(shop, order, supplier(500, 1), settings)).reason, /Insufficient supplier stock/);
  assert.equal((await previewOrder(shop, { ...order, displayFinancialStatus: 'PENDING' }, {}, settings)).status, 'review');
  assert.equal((await previewOrder(shop, { ...order, test: true }, {}, settings)).status, 'skipped');
  const testPreview = await previewOrder(shop, { ...order, test: true }, supplier(), { allowTestOrder: true });
  assert.equal(testPreview.merchandiseCents, 40_000);
  assert.ok(!Object.hasOwn(testPreview, 'quotedCents'));
  const pendingSettings = await previewOrder(shop, order, supplier());
  assert.equal(pendingSettings.merchandiseCents, 40_000);
  assert.ok(!Object.hasOwn(pendingSettings, 'quotedCents'));
  const incomplete = { ...supplier(), inquire: async () => ({ HasErrors: false, InvoiceAmount: 400 }) };
  assert.equal((await previewOrder(shop, order, incomplete, settings)).status, 'review');
});

test('applies the $500 cap before reported sales tax', async () => {
  const fixture = supplier(525.50);
  async function withTax(tax) {
    return previewOrder(shop, order, {
      ...fixture, async inquire(request) { return { ...await fixture.inquire(request), SalesTaxAmount: tax }; },
    }, settings);
  }
  const atLimit = await withTax(25.50);
  assert.equal(atLimit.status, 'preview');
  assert.equal(atLimit.quotedCents, 52_550);
  assert.equal(atLimit.quotedBeforeTaxCents, 50_000);
  assert.equal((await withTax(25.49)).status, 'review');
  assert.equal((await withTax(-1)).status, 'review');
});

test('chooses the lowest quoted approved shipping service and verifies its invoice estimate', async () => {
  const api = {
    ...supplier(490),
    async shippingEstimate() {
      return { Errors: [], ShippingMethodRates: [
        { ShippingMethodCode: 'TEST-BULK', Rate: 2 },
        { ShippingMethodCode: 'TEST-FAST', Rate: 8, DropShipmentFees: 6 },
        { ShippingMethodCode: 'TEST-GROUND', Rate: 10 },
      ] };
    },
    async inquire(request) {
      assert.equal(request.ShippingMethodCode, 'TEST-GROUND');
      return supplier(490).inquire(request);
    },
  };
  const result = await previewOrder(shop, order, api, { cardLast4: '0000', shippingMethods: ['TEST-FAST', 'TEST-GROUND'] });
  assert.equal(result.status, 'preview');
  assert.equal(result.shippingMethod, 'TEST-GROUND');
  assert.equal(result.quotedCents, 49_000);
});

test('validates an under-limit purchase request without creating a supplier order', async t => {
  const fixture = supplier(490);
  let quoted;
  let validationCalls = 0;
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    validationCalls++;
    assert.equal(input, 'https://api.motorstate.com/api/OrderValidation');
    assert.equal(options.method, 'POST');
    const { RequestId, ...request } = JSON.parse(options.body);
    assert.notEqual(RequestId, quoted.RequestId);
    const { RequestId: _, ...expected } = quoted;
    assert.deepEqual(request, expected);
    return Response.json({ HeaderErrors: [], Warnings: [], IsDropShipment: true, PurchaseOrderNumber: request.PurchaseOrderNumber,
      Lines: request.Lines.map(line => ({ ...line, QuantityAvailable: 5 })) });
  });
  const api = {
    ...fixture,
    validateOrder: clients(shop, async () => 'test-token', 'test-key').supplier.validateOrder,
    async inquire(request) {
      quoted = request;
      return fixture.inquire(request);
    },
  };
  const validated = await previewOrder(shop, { ...order, test: true }, api,
    { ...settings, validatePurchase: true, allowTestOrder: true });
  assert.equal(validated.status, 'validated');
  assert.equal(validated.quotedCents, 49_000);
  assert.match(validated.reason, /Final charge was not verified/);

  const overBudget = await previewOrder(shop, order, { ...api, ...supplier(500.01) }, { ...settings, validatePurchase: true });
  assert.equal(overBudget.status, 'review');
  const unavailable = await previewOrder(shop, order, { ...api, ...supplier(490, 1) }, { ...settings, validatePurchase: true });
  assert.equal(unavailable.status, 'review');
  assert.equal(validationCalls, 1);

  const rejected = await previewOrder(shop, order, {
    ...api, async validateOrder() { return { HeaderErrors: [], Warnings: [{}] }; },
  }, { ...settings, validatePurchase: true });
  assert.equal(rejected.status, 'review');
});

test('submits an approved real order once and records ambiguous attempts for reconciliation', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'purchase-pilot-'));
  const path = join(folder, 'orders.sqlite');
  let db = openQueue(path);
  t.after(async () => {
    db.close();
    await rm(folder, { recursive: true, force: true });
  });
  const fixture = supplier(525);
  const api = {
    ...fixture,
    async inquire(request) { return { ...await fixture.inquire(request), SalesTaxAmount: 25 }; },
    async validateOrder(request) {
      return { HeaderErrors: [], Warnings: [], PurchaseOrderNumber: request.PurchaseOrderNumber, IsDropShipment: true,
        Lines: request.Lines.map(line => ({ ...line, QuantityAvailable: 2 })) };
    },
    async findOrders() { return [{ Found: false }]; },
    submitOrder: clients(shop, async () => 'test-token', 'test-key').supplier.submitOrder,
  };
  let requests = 0;
  let timeout = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.motorstate.com/api/Order');
    assert.equal(options.method, 'POST');
    requests++;
    if (timeout) throw new Error('Simulated timeout after submission');
    const purchase = JSON.parse(options.body);
    assert.match(purchase.RequestId, /^[a-f0-9-]{36}$/);
    assert.equal(purchase.CreditCardLast4, '0000');
    assert.ok(purchase.Lines.every(line => line.QuantityBackOrder === 0));
    return Response.json({ ...purchase, IsDropShipment: true, OrderNumber: '123456' });
  });
  const run = (id, overrides = {}, supplierApi = api) => submitPurchase({
    shop, id, supplier: supplierApi, settings, journal: purchaseJournal(db),
    readOrder: async () => ({ ...order, id, test: false, ...overrides }),
  });
  const testOrder = await run(id, { test: true });
  assert.equal(testOrder.status, 'review');
  assert.equal(purchaseJournal(db).hasSubmitted(shop), false);
  const otherSupplier = await run(id, { lineItems: { ...order.lineItems, nodes: [
    { ...line, product: { handle: 'vicrez-example' } },
  ] } });
  assert.equal(otherSupplier.status, 'skipped');
  const preexisting = await run(id, {}, {
    ...api, async findOrders(po) { return [{ Found: true, Order: { OrderNumber: '555', PurchaseOrderNumber: po, StatusCode: 1 } }]; },
  });
  assert.equal(preexisting.status, 'review');
  assert.equal(requests, 0);
  const concurrent = await Promise.all([run(id), run(id)]);
  const submitted = concurrent.find(result => result.status === 'submitted');
  assert.equal(submitted.supplierOrderNumber, '123456');
  assert.equal(submitted.quotedBeforeTaxCents, 50_000);
  assert.ok(!JSON.stringify(submitted).includes('CreditCardLast4'));
  assert.equal(requests, 1);
  db.close();
  db = openQueue(path);
  assert.equal(purchaseJournal(db).hasSubmitted(shop), true);
  assert.equal((await run(id)).status, 'already_submitted');
  timeout = true;
  const nextId = 'gid://shopify/Order/102';
  assert.equal((await run(nextId)).status, 'review');
  assert.match((await run(nextId)).reason, /previous submission attempt/);
  assert.equal(requests, 2);
});

test('an unconfirmed first purchase stops further automatic submissions', () => {
  const db = openQueue(':memory:');
  try {
    const journal = purchaseJournal(db);
    const second = 'gid://shopify/Order/102';
    const third = 'gid://shopify/Order/103';
    assert.equal(journal.claim(shop, id, 'first', true), true);
    assert.equal(journal.claim(shop, second, 'second', true), false);
    journal.finish(shop, id, 'review');
    assert.equal(journal.claim(shop, second, 'second', true), false);
    assert.equal(journal.claim(shop, second, 'manual', false), true);
    journal.finish(shop, second, 'submitted', '1002');
    assert.equal(journal.claim(shop, third, 'third', true), true);
  } finally {
    db.close();
  }
});

test('quotes the cheapest eligible home-delivery method with the sole saved card', async () => {
  const card = { Code: 'CREDITCARD', CreditCardLast4: '0000' };
  const account = {
    ShippingMethods: ['P-UP', 'TKPP', 'TEST-GROUND', 'TEST-FAST'].map(Code => ({ Code })),
    PaymentMethods: [card, { Code: 'ONACCOUNT' }],
  };
  const api = {
    ...supplier(490),
    async orderOptions(country) {
      assert.equal(country, 'US');
      return account;
    },
    async shippingEstimate(request) {
      assert.equal(request.PaymentMethodCode, 'CREDITCARD');
      assert.equal(request.CreditCardLast4, '0000');
      assert.equal(request.Lines[0].QuantityBackOrder, 0);
      return { Errors: [], ShippingMethodRates: [
        { ShippingMethodCode: 'P-UP', Rate: 0 },
        { ShippingMethodCode: 'TKPP', Rate: 2 },
        { ShippingMethodCode: 'UNAVAILABLE', Rate: 4 },
        { ShippingMethodCode: 'TEST-FAST', Rate: 8, DropShipmentFees: 5 },
        { ShippingMethodCode: 'TEST-GROUND', Rate: 10, DropShipmentFees: 1.75 },
      ] };
    },
  };
  const result = await previewOrder(shop, order, api, { autoShipping: true });
  assert.equal(result.status, 'preview');
  assert.equal(result.shippingMethod, 'TEST-GROUND');
  assert.equal(result.quotedCents, 49_000);
  assert.ok(!JSON.stringify(result).includes('CreditCardLast4'));

  account.PaymentMethods.push({ ...card, CreditCardLast4: '0001' });
  const ambiguous = await previewOrder(shop, order, api, { autoShipping: true });
  assert.equal(ambiguous.status, 'review');
  assert.match(ambiguous.reason, /exactly one matching saved credit card/);
});

test('accepts the live Motor State shape when false and zero fields are omitted', async () => {
  let requestId;
  const api = { ...supplier(), async inquire({ ShippingMethodCode, Lines, RequestId, DropShipAddress }) {
    assert.match(RequestId, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
    assert.notEqual(RequestId, requestId);
    requestId = RequestId;
    assert.ok(!Object.hasOwn(DropShipAddress, 'Line2'));
    assert.ok(!Object.hasOwn(DropShipAddress, 'Phone'));
    return { IsDropShipment: true, ShippingMethodCode, InvoiceAmount: 439.151607,
      ShippingRate: 19.94, DropShipmentFees: 1.75, HeaderErrors: [], Warnings: [],
      Lines: Lines.map(({ PartNumber, QuantityShip }) => ({ PartNumber, QuantityShip, QuantityAvailable: 12 })) };
  } };
  const result = await previewOrder(shop, order, api, settings);
  assert.equal(result.status, 'preview');
  assert.equal(result.quotedCents, 43915);
  assert.equal(result.shippingCents, 1994);
  assert.equal(result.dropShipmentFeeCents, 175);
  const missingErrors = { ...api, async inquire(request) {
    const quote = await api.inquire(request);
    delete quote.HeaderErrors;
    return quote;
  } };
  assert.equal((await previewOrder(shop, order, missingErrors, settings)).status, 'review');
});

test('routes cancellations, mixed carts, and mismatched supplier quotes to review', async t => {
  for (const [label, changed] of [
    ['cancelled order', { ...order, cancelledAt: '2026-11-27T00:00:00Z' }],
    ['mixed cart', { ...order, lineItems: { ...order.lineItems, nodes: [line, { ...line, product: { handle: 'other-supplier-item' } }] } }],
    ['non-US destination', { ...order, shippingAddress: { ...order.shippingAddress, countryCodeV2: 'CA' } }],
  ]) {
    await t.test(label, async () => {
      const api = { products() { assert.fail('Order must be held before checking the supplier'); } };
      assert.equal((await previewOrder(shop, changed, api, settings)).status, 'review');
    });
  }
  for (const [label, alter] of [
    ['changed quoted service', quote => { quote.ShippingMethodCode = 'OTHER'; }],
    ['supplier hold', quote => { quote.Held = true; }],
    ['supplier warning', quote => { quote.Warnings = [{}]; }],
    ['quantity shortfall after the stock check', quote => { quote.Lines[0].QuantityAvailable = 1; }],
    ['unexpected backorder', quote => { quote.Lines[0].QuantityBackOrder = 1; }],
    ['invalid quoted total', quote => { quote.InvoiceAmount = -10; }],
  ]) {
    await t.test(label, async () => {
      const fixture = supplier();
      const api = { ...fixture, inquire: async request => {
        const quote = await fixture.inquire(request);
        alter(quote);
        return quote;
      } };
      assert.equal((await previewOrder(shop, order, api, settings)).status, 'review');
    });
  }
});

test('supplier product adapter splits requests at the live limit and rejects duplicate rows', async t => {
  const requestSizes = [];
  let duplicate = false;
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    assert.equal(url.origin + url.pathname, 'https://api.motorstate.com/api/Product');
    const skus = url.searchParams.get('partNumbers').split(',');
    requestSizes.push(skus.length);
    const rows = skus.map(PartNumber => ({ PartNumber, Found: true, Product: { PartNumber } }));
    if (duplicate) rows.push(rows[0]);
    return Response.json(rows);
  });
  const { supplier: api } = clients(shop, async () => 'test-token', 'test-key');
  const skus = Array.from({ length: 16 }, (_, i) => `SKU-${i}`);
  assert.equal((await api.products(skus)).size, 16);
  assert.deepEqual(requestSizes, [15, 1]);
  duplicate = true;
  await assert.rejects(api.products(['SKU-0']), /duplicate supplier SKU/);
});

test('authenticates HTTP delivery and deduplicates a Shopify order across restarts', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'order-preview-'));
  const path = join(folder, 'preview.sqlite');
  const raw = JSON.stringify({ admin_graphql_api_id: id, shipping_address: { address1: 'Do not store this' } });
  const signature = createHmac('sha256', secret).update(raw).digest('base64');
  let reads = 0;
  async function run(start, db) {
    const { server, processNext } = createPreviewService({ db, shop, secret, settings, supplier: supplier(), readOrder: async () => { reads++; return order; } });
    const ready = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await ready;
    const send = (hmac, delivery) => fetch(`http://127.0.0.1:${server.address().port}/webhooks/orders-paid`, {
      method: 'POST', body: raw, headers: { 'x-shopify-shop-domain': shop, 'x-shopify-topic': 'orders/paid', 'x-shopify-hmac-sha256': hmac, 'x-shopify-webhook-id': delivery },
    });
    try { await start(send, processNext); }
    finally { await new Promise(resolve => server.close(resolve)); db.close(); }
  }
  try {
    await run(async send => {
      assert.equal((await send('invalid', 'bad')).status, 401);
      assert.equal((await send(signature, 'first')).status, 200);
    }, openQueue(path));
    const db = openQueue(path);
    await run(async (send, processNext) => {
      assert.equal((await send(signature, 'second')).status, 200);
      assert.equal(await processNext(), true);
      assert.equal((await send(signature, 'third')).status, 200);
      assert.equal(await processNext(), false);
      const results = db.prepare('SELECT result FROM previews').all();
      assert.equal(results.length, 1);
      assert.equal(JSON.parse(results[0].result).quotedCents, 50_000);
      assert.ok(!results[0].result.includes('Test Street'));
      assert.equal(reads, 1);
    }, db);
  } finally { await rm(folder, { recursive: true, force: true }); }
});

test('automated purchases only process orders queued for submission', async () => {
  const db = openQueue(':memory:');
  const insertPreview = db.prepare('INSERT INTO previews (shop, order_id) VALUES (?, ?)');
  insertPreview.run(shop, id);
  const paidId = 'gid://shopify/Order/102';
  const raw = JSON.stringify({ admin_graphql_api_id: paidId });
  const signature = createHmac('sha256', secret).update(raw).digest('base64');
  const sent = [];
  const options = { db, shop, secret, settings, supplier: supplier(), readOrder: async orderId => ({ ...order, id: orderId }) };
  const { server, processNext } = createPreviewService({ ...options, async submitPurchase(orderId) {
    sent.push(orderId);
    return { status: 'submitted' };
  } });
  const ready = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await ready;
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/webhooks/orders-paid`, {
      method: 'POST', body: raw, headers: { 'x-shopify-shop-domain': shop, 'x-shopify-topic': 'orders/paid',
        'x-shopify-hmac-sha256': signature },
    });
    assert.equal(response.status, 200);
    assert.equal(await processNext(), true);
    assert.deepEqual(sent, []);
    assert.equal(await processNext(), true);
    assert.deepEqual(sent, [paidId]);
    const states = db.prepare('SELECT state FROM previews ORDER BY rowid').all().map(row => row.state);
    assert.deepEqual(states, ['preview', 'submitted']);
  } finally {
    await new Promise(resolve => server.close(resolve));
    db.close();
  }
});

test('reconciles the stable purchase order and previews only newly shipped quantities', async () => {
  const supplierOrder = (number, status) => ({ Found: true, OrderNumber: number, Order: { PurchaseOrderNumber: 'QA101', StatusCode: status } });
  const carton = (cartonId, tracking, quantity) => ({ CartonId: cartonId, TrackingId: tracking, PartNumber: 'test-100', Quantity: quantity });
  const supplier = {
    async findOrders(po) {
      assert.equal(po, 'QA101');
      return [supplierOrder('100-0', 3), supplierOrder('100-1', 4), supplierOrder('100-2', 2)];
    },
    async cartons(number) {
      if (number === '100-0') return [carton('C1', 'ALREADY-SENT', 1)];
      assert.equal(number, '100-1');
      return [carton('C2', 'NEW-1', 1), carton('C3', 'NEW-2', 1)];
    },
  };
  const fulfillmentOrder = {
    fulfillmentsCount: { count: 1, precision: 'EXACT' },
    fulfillments: [{ status: 'SUCCESS', trackingInfo: [{ number: 'ALREADY-SENT' }] }],
    fulfillmentOrders: { pageInfo: { hasNextPage: false }, nodes: [{
      id: 'gid://shopify/FulfillmentOrder/1', supportedActions: [{ action: 'CREATE_FULFILLMENT' }],
      lineItems: { pageInfo: { hasNextPage: false }, nodes: [
        { id: 'gid://shopify/FulfillmentOrderLineItem/2', remainingQuantity: 3, lineItem: line },
      ] },
    }] },
  };
  const result = await previewTracking(shop, id, async () => fulfillmentOrder, supplier);
  assert.equal(result.status, 'preview');
  assert.deepEqual(result.shipments.map(s => s.trackingInfo.number), ['NEW-1', 'NEW-2']);
  for (const shipment of result.shipments) {
    assert.equal(shipment.notifyCustomer, true);
    assert.deepEqual(shipment.lineItemsByFulfillmentOrder[0].fulfillmentOrderLineItems, [{ id: 'gid://shopify/FulfillmentOrderLineItem/2', quantity: 1 }]);
  }
  const inconsistent = structuredClone(fulfillmentOrder);
  inconsistent.fulfillmentOrders.nodes[0].lineItems.nodes[0].remainingQuantity = 1;
  assert.deepEqual((await previewTracking(shop, id, async () => inconsistent, supplier)).shipments, []);
  assert.equal((await reconcileSupplierOrder(shop, id, { findOrders: async () => [{ Found: false }] })).status, 'not_found');
  assert.equal((await reconcileSupplierOrder(shop, id, { findOrders: async () => [supplierOrder('100-0', 3), supplierOrder('100-0', 3)] })).status, 'review');
});

test('a failed supplier request goes to review and the next queued order still runs', async () => {
  const db = openQueue(':memory:');
  const anotherOrder = 'gid://shopify\/Order/102';
  try {
    const insert = db.prepare('INSERT INTO previews (shop, order_id) VALUES (?, ?)');
    insert.run(shop, id);
    insert.run(shop, anotherOrder);
    let reads = 0;
    const api = { ...supplier(), async products(skus) {
      if (++reads === 1) throw new DOMException('Simulated timeout', 'TimeoutError');
      return supplier().products(skus);
    } };
    const { processNext } = createPreviewService({ db, shop, secret, settings, supplier: api,
      readOrder: async orderId => ({ ...order, id: orderId }) });
    assert.equal(await processNext(), true);
    assert.equal(await processNext(), true);
    assert.equal(await processNext(), false);
    assert.deepEqual(db.prepare('SELECT state FROM previews ORDER BY rowid').all().map(row => row.state), ['review', 'preview']);
  } finally {
    db.close();
  }
});

test('tracking pilot requires opt-in, records explicit quantities, and preserves the write journal across a restart', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'tracking-pilot-'));
  const path = join(folder, 'pilot.sqlite');
  const fulfillmentId = 'gid://shopify/Fulfillment/10';
  let writes = 0;
  let mode = 'success';
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    assert.equal(input, `https://${shop}/admin/api/2026-10/graphql.json`);
    const { query, variables: { fulfillment } } = JSON.parse(options.body);
    assert.match(query, /fulfillmentCreate\(fulfillment:/);
    assert.equal(fulfillment.notifyCustomer, mode === 'failure');
    assert.equal(fulfillment.trackingInfo.company, 'UPS');
    assert.deepEqual(fulfillment.lineItemsByFulfillmentOrder, [{ fulfillmentOrderId: 'gid://shopify/FulfillmentOrder/1',
      fulfillmentOrderLineItems: [{ id: 'gid://shopify/FulfillmentOrderLineItem/2', quantity: 1 }] }]);
    writes++;
    if (mode === 'failure') throw new DOMException('Simulated lost mutation response', 'TimeoutError');
    return Response.json({ data: { fulfillmentCreate: { userErrors: [], fulfillment: { id: fulfillmentId, status: 'SUCCESS',
      trackingInfo: [{ number: fulfillment.trackingInfo.number, url: 'https://www.ups.com/track?tracknum=TEST-OK' }] } } } });
  });
  const { createFulfillment } = clients(shop, async () => 'test-token', 'test-key');
  const supplier = {
    findOrders: async po => [{ Found: true, OrderNumber: '200-0', Order: { PurchaseOrderNumber: po, StatusCode: 3 } }],
    cartons: async () => [{ CartonId: 'C1', TrackingId: 'TEST-OK', PartNumber: 'TEST-100', Quantity: 1 },
      { CartonId: 'C2', TrackingId: 'TEST-TIMEOUT', PartNumber: 'TEST-100', Quantity: 1 },
      { CartonId: 'C3', TrackingId: 'TEST-PENDING', PartNumber: 'TEST-100', Quantity: 1 }],
  };
  const readFulfillmentOrder = async () => ({
    fulfillmentsCount: { count: 0, precision: 'EXACT' }, fulfillments: [],
    fulfillmentOrders: { pageInfo: { hasNextPage: false }, nodes: [{
      id: 'gid://shopify/FulfillmentOrder/1', supportedActions: [{ action: 'CREATE_FULFILLMENT' }],
      lineItems: { pageInfo: { hasNextPage: false }, nodes: [{ id: 'gid://shopify/FulfillmentOrderLineItem/2', remainingQuantity: 6, lineItem: line }] },
    }] },
  });
  const args = { shop, id, trackingNumber: 'TEST-OK', carrier: 'UPS', supplier, readFulfillmentOrder, createFulfillment };
  let db = openQueue(path);
  try {
    let journal = trackingJournal(db);
    await assert.rejects(applyPilotTracking({ ...args, journal }), /disabled/);
    assert.equal(writes, 0);
    assert.deepEqual(await applyPilotTracking({ ...args, journal, writeEnabled: true }), { status: 'recorded', fulfillmentId });
    mode = 'failure';
    assert.equal((await applyPilotTracking({ ...args, journal, writeEnabled: true, trackingNumber: 'TEST-TIMEOUT', notifyCustomer: true })).status, 'review');
    db.close();
    db = openQueue(path);
    journal = trackingJournal(db);
    assert.equal((await applyPilotTracking({ ...args, journal, writeEnabled: true })).status, 'already_recorded');
    assert.match((await applyPilotTracking({ ...args, journal, writeEnabled: true, trackingNumber: 'TEST-TIMEOUT' })).reason, /previous fulfillment attempt/);
    assert.match((await applyPilotTracking({ ...args, journal, writeEnabled: true, trackingNumber: 'TEST-PENDING' })).reason, /attempt for this order exists/);
    assert.equal(writes, 2);
    assert.deepEqual(journal.list().map(record => record.state), ['review', 'recorded']);
  } finally {
    db.close();
    await rm(folder, { recursive: true, force: true });
  }
});

test('catalog audit paginates 2,770 distinct products and reports stale and mismatched records', async t => {
  const fresh = '2026-11-27T03:00:00Z';
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, `https://${shop}/admin/api/2026-10/graphql.json`);
    const { query, variables } = JSON.parse(options.body);
    assert.match(query, /query CatalogSyncAudit/);
    assert.match(query, /motorstate_sync.*checked_at/);
    assert.match(query, /motorstate_sync.*eligibility/);
    const start = Number(variables.after ?? 0);
    const end = Math.min(start + 100, 2770);
    if (requests++ === 0) return Response.json({ errors: [{ extensions: { code: 'THROTTLED' } }],
      extensions: { cost: { requestedQueryCost: 100, throttleStatus: { currentlyAvailable: 99, restoreRate: 100 } } } });
    const nodes = Array.from({ length: end - start }, (_, delta) => {
      const i = start + delta;
      return { id: `gid://shopify/Product/${i + 1}`, handle: `motorstate-test-${i}`, status: i === 88 ? 'DRAFT' : 'ACTIVE',
        checked: i === 42 ? null : { value: i === 2700 ? '2026-11-26T03:00:00Z' : fresh }, eligibility: { value: '{"eligible":true}' } };
    });
    return Response.json({ data: { products: { nodes, pageInfo: { hasNextPage: end < 2770, endCursor: String(end) } } } });
  });
  const { catalogPage } = clients(shop, async () => 'test-token');
  const summary = await auditCatalog(catalogPage, '2026-11-27T00:00:00Z');
  assert.equal(requests, 29);
  assert.equal(summary.distinctProducts, 2770);
  assert.equal(summary.recentlyChecked, 2768);
  assert.equal(summary.matchingStatusWithRecentCheck, 2767);
  assert.deepEqual(summary.issues.map(issue => issue.reason), [
    'missing_or_invalid_sync_timestamp', 'product_status_differs_from_eligibility', 'last_sync_before_cutoff',
  ]);
});

test('scheduled tracking only checks enrolled orders, previews by default, and stops after fulfillment', async () => {
  const db = openQueue(':memory:');
  try {
    const store = trackingWatchStore(db);
    const journal = trackingJournal(db);
    const quarterHour = 15 * 60 * 1000;
    let reads = 0;
    let writes = 0;
    let fulfilled = false;
    const args = { shop, store, journal,
      readFulfillmentOrder: async orderId => {
        assert.equal(orderId, id);
        reads++;
        return { displayFulfillmentStatus: fulfilled ? 'FULFILLED' : 'UNFULFILLED',
          fulfillmentsCount: { count: 0, precision: 'EXACT' }, fulfillments: [],
          fulfillmentOrders: { pageInfo: { hasNextPage: false }, nodes: [{
            id: 'gid://shopify/FulfillmentOrder/1', supportedActions: [{ action: 'CREATE_FULFILLMENT' }],
            lineItems: { pageInfo: { hasNextPage: false }, nodes: [{ id: 'gid://shopify/FulfillmentOrderLineItem/2', remainingQuantity: 1, lineItem: line }] },
          }] } };
      },
      supplier: {
        findOrders: async po => [{ Found: true, OrderNumber: '200-0', Order: { PurchaseOrderNumber: po, StatusCode: 3 } }],
        cartons: async () => [{ CartonId: 'C1', TrackingId: 'TEST-OK', PartNumber: 'TEST-100', Quantity: 1 }],
      },
      createFulfillment: async payload => {
        writes++;
        assert.equal(payload.notifyCustomer, true);
        assert.equal(payload.trackingInfo.company, 'UPS');
        fulfilled = true;
        return { userErrors: [], fulfillment: { id: 'gid://shopify/Fulfillment/123', status: 'SUCCESS',
          trackingInfo: [{ number: 'TEST-OK', url: 'https://www.ups.com/track?tracknum=TEST-OK' }] } };
      },
    };
    const previewOnly = trackingWatcher(args);
    assert.equal(await previewOnly(0), false);
    assert.equal(store.add(shop, id, 'UPS', true), true);
    assert.equal(store.add(shop, id, 'FedEx', false), false);
    assert.equal(await previewOnly(0), true);
    assert.equal(JSON.parse(store.list()[0].last_result).status, 'preview');
    assert.equal(await previewOnly(1), false);
    assert.equal(reads, 1);
    assert.equal(writes, 0);
    const enabled = trackingWatcher({ ...args, writeEnabled: true });
    assert.equal(await enabled(quarterHour), true);
    assert.equal(JSON.parse(store.list()[0].last_result).status, 'recorded');
    assert.equal(await enabled(2 * quarterHour), true);
    assert.equal(store.list()[0].state, 'complete');
    assert.equal(await enabled(3 * quarterHour), false);
    assert.equal(writes, 1);
  } finally {
    db.close();
  }
});

test('a simulated purchase enrolls once and requests a shipping email for each new partial shipment', async () => {
  const db = openQueue(':memory:');
  try {
    const purchases = purchaseJournal(db);
    const store = trackingWatchStore(db, { trackPurchases: true });
    const journal = trackingJournal(db);
    const quarterHour = 15 * 60 * 1000;
    const secondOrder = 'gid://shopify/Order/102';
    const pendingReview = 'gid://shopify/Order/103';
    assert.ok(purchases.claim(shop, pendingReview, 'pending', false));
    purchases.finish(shop, pendingReview, 'review');

    const fixture = supplier(490);
    const recorded = [];
    let visiblePackages = 0;
    const api = {
      ...fixture,
      async validateOrder(request) {
        return { PurchaseOrderNumber: request.PurchaseOrderNumber, IsDropShipment: true, HeaderErrors: [], Warnings: [],
          Lines: request.Lines.map(item => ({ ...item, QuantityAvailable: 2 })) };
      },
      async submitOrder(request) {
        return { ...request, IsDropShipment: true, OrderNumber: '200-0' };
      },
      async findOrders(po) {
        if (po === 'QA102') return [{
          Found: true, OrderNumber: '201-0',
          Order: { PurchaseOrderNumber: po, StatusCode: 3, ShippingMethodCode: 'PGND' },
        }];
        assert.equal(po, 'QA101');
        return [
          { Found: true, OrderNumber: '200-0',
            Order: { PurchaseOrderNumber: po, ...(visiblePackages > 0 && { StatusCode: 3 }), ShippingMethodCode: 'PUPG' } },
          { Found: true, OrderNumber: '200-1',
            Order: { PurchaseOrderNumber: po, StatusCode: visiblePackages > 1 ? 3 : 2, ShippingMethodCode: 'PFXG' } },
        ];
      },
      async cartons(number) {
        return [{ CartonId: number, TrackingId: `TRACK-${number}`, PartNumber: 'TEST-100', Quantity: 1 }];
      },
    };
    const args = { shop, store, journal, supplier: api,
      async readFulfillmentOrder(orderId) {
        const packages = orderId === id ? recorded : [];
        return { displayFulfillmentStatus: packages.length === 2 ? 'FULFILLED' : 'UNFULFILLED',
          fulfillmentsCount: { count: packages.length, precision: 'EXACT' }, fulfillments: packages,
          fulfillmentOrders: { pageInfo: { hasNextPage: false }, nodes: [{
            id: 'gid://shopify/FulfillmentOrder/1', supportedActions: [{ action: 'CREATE_FULFILLMENT' }],
            lineItems: { pageInfo: { hasNextPage: false }, nodes: [
              { id: 'gid://shopify/FulfillmentOrderLineItem/2', remainingQuantity: 2 - packages.length, lineItem: line },
            ] },
          }] } };
      },
      async createFulfillment(payload) {
        assert.equal(payload.notifyCustomer, true);
        assert.deepEqual(payload.lineItemsByFulfillmentOrder[0].fulfillmentOrderLineItems,
          [{ id: 'gid://shopify/FulfillmentOrderLineItem/2', quantity: 1 }]);
        assert.equal(payload.trackingInfo.company, ['UPS', 'FedEx'][recorded.length]);
        const fulfillment = { id: `gid://shopify/Fulfillment/${recorded.length + 1}`, status: 'SUCCESS',
          trackingInfo: [{ ...payload.trackingInfo, url: 'https://example.test/simulated-tracking' }] };
        recorded.push(fulfillment);
        return { userErrors: [], fulfillment };
      },
    };
    const preview = trackingWatcher(args);
    assert.equal(await preview(0), false);
    const purchase = await submitPurchase({ shop, id, settings, journal: purchases,
      readOrder: async () => ({ ...order, test: false }),
      supplier: { ...api, findOrders: async () => [{ Found: false }] } });
    assert.equal(purchase.status, 'submitted');
    assert.equal(await preview(0), true);
    assert.equal(JSON.parse(store.list()[0].last_result).status, 'no_new_tracking');
    visiblePackages = 1;
    assert.equal(await preview(quarterHour), true);
    assert.equal(JSON.parse(store.list()[0].last_result).status, 'preview');
    assert.equal(recorded.length, 0);
    const write = trackingWatcher({ ...args, writeEnabled: true });
    assert.equal(await write(2 * quarterHour), true);
    assert.equal(recorded.length, 1);
    visiblePackages = 2;
    assert.equal(await write(3 * quarterHour), true);
    assert.equal(recorded.length, 2);
    assert.equal(await write(4 * quarterHour), true);
    assert.deepEqual(store.list().map(entry => [entry.order_id, entry.state]), [[id, 'complete']]);
    assert.equal(journal.list().length, 2);

    assert.ok(purchases.claim(shop, secondOrder, 'another', false));
    purchases.finish(shop, secondOrder, 'submitted', '201-0');
    assert.equal(await write(4 * quarterHour), true);
    const review = store.list().find(entry => entry.order_id === secondOrder);
    assert.equal(review.state, 'review');
    assert.match(JSON.parse(review.last_result).reason, /Verify the carrier/);
    assert.equal(recorded.length, 2);
    assert.equal(store.add(shop, secondOrder, 'UPS', true), true);
  } finally {
    db.close();
  }
});
