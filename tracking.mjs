import { orderReference } from './preview.mjs';

const clean = value => String(value ?? '').trim();
const key = value => clean(value).toUpperCase();

const carrierByMethod = new Map([
  ...['PFXG', 'PFXH', 'PFX1', 'PFX2', 'PFX3', 'PFXF', 'PFXS', 'PFXR', 'PFO1', 'PFO2'].map(code => [code, 'FedEx']),
  ...['PUPG', 'PUP1', 'PUP2', 'PUP3', 'PUPV', 'PUS1', 'PUPR'].map(code => [code, 'UPS']),
  ['PPSP', 'USPS'],
]);

export async function reconcileSupplierOrder(shop, id, supplier) {
  const { purchaseOrderNumber } = orderReference(shop, id);
  const rows = await supplier.findOrders(purchaseOrderNumber);
  if (!Array.isArray(rows)) throw new Error('Unexpected supplier order lookup response');
  const orders = new Map();
  for (const row of rows) {
    if (row?.Found === false) continue;
    const number = clean(row?.OrderNumber || row?.Order?.OrderNumber);
    // An omitted default status is treated as entered and never triggers fulfillment.
    const status = clean(row?.Order?.StatusCode ?? 0);
    if (row?.Found !== true || key(row.Order?.PurchaseOrderNumber) !== purchaseOrderNumber ||
        !number || orders.has(number) || !['0', '1', '2', '3', '4', '5', '9'].includes(status)) {
      return { status: 'review', purchaseOrderNumber, reason: 'Supplier returned an unexpected or duplicate order record' };
    }
    const carrier = carrierByMethod.get(key(row.Order.ShippingMethodCode));
    orders.set(number, { number, status, ...(carrier && { carrier }) });
  }
  return { status: orders.size ? 'found' : 'not_found', purchaseOrderNumber, orders: [...orders.values()] };
}

export function planShipments(order, cartons) {
  const review = reason => ({ status: 'review', reason, shipments: [] });
  const existing = order.fulfillments;
  const count = order.fulfillmentsCount;
  const fulfillmentOrders = order.fulfillmentOrders;
  if (order.cancelledAt || count?.precision !== 'EXACT' || count.count !== existing?.length ||
      fulfillmentOrders?.pageInfo?.hasNextPage !== false) {
    return review('Shopify order is cancelled or its fulfillment history is incomplete');
  }
  const currentTracking = new Set();
  for (const fulfillment of existing) {
    if (fulfillment.status === 'CANCELLED') continue;
    if (!Array.isArray(fulfillment.trackingInfo) || fulfillment.trackingInfo.length >= 21) return review('Tracking history is incomplete');
    for (const item of fulfillment.trackingInfo) currentTracking.add(key(item.number));
  }

  const available = new Map();
  for (const entry of fulfillmentOrders.nodes) {
    if (entry.lineItems?.pageInfo?.hasNextPage !== false) return review('Shopify fulfillment lines are incomplete');
    for (const line of entry.lineItems.nodes) {
      if (!line.lineItem?.product?.handle?.startsWith('motorstate-') || !(line.remainingQuantity > 0)) continue;
      const sku = key(line.lineItem.sku);
      const locations = available.get(sku) ?? [];
      locations.push({ id: line.id, fulfillmentOrderId: entry.id, remaining: line.remainingQuantity,
        ready: entry.supportedActions.some(action => action.action === 'CREATE_FULFILLMENT') });
      available.set(sku, locations);
    }
  }

  const packages = new Map();
  const seen = new Set();
  for (const { orderNumber, carrier, row } of cartons) {
    const tracking = clean(row?.TrackingId);
    const cartonId = clean(row?.CartonId);
    const sku = key(row?.PartNumber);
    const quantity = row?.Quantity;
    if (!tracking || !cartonId || !sku || !Number.isSafeInteger(quantity) || quantity < 1) return review('Supplier carton records are incomplete');
    const cartonLine = JSON.stringify([orderNumber, cartonId, sku]);
    if (seen.has(cartonLine)) return review('Supplier returned duplicate carton lines');
    seen.add(cartonLine);
    if (currentTracking.has(key(tracking))) continue;
    const shipment = packages.get(key(tracking)) ?? { tracking, carrier, quantities: new Map() };
    if (shipment.carrier !== carrier) return review('Motor State returned conflicting carriers for one tracking number');
    shipment.quantities.set(sku, (shipment.quantities.get(sku) ?? 0) + quantity);
    packages.set(key(tracking), shipment);
  }

  const shipments = [];
  for (const { tracking, carrier, quantities } of packages.values()) {
    let fulfillmentOrderId;
    const fulfillmentOrderLineItems = [];
    for (const [sku, quantity] of quantities) {
      const candidates = available.get(sku);
      const target = candidates?.[0];
      if (candidates?.length !== 1 || !target.ready || target.remaining < quantity) return review(`Cannot match shipped quantity for ${sku} to one eligible Shopify line`);
      if (fulfillmentOrderId && fulfillmentOrderId !== target.fulfillmentOrderId) return review('Package spans multiple Shopify fulfillment orders');
      fulfillmentOrderId = target.fulfillmentOrderId;
      target.remaining -= quantity;
      fulfillmentOrderLineItems.push({ id: target.id, quantity });
    }
    shipments.push({ notifyCustomer: true, trackingInfo: { number: tracking, ...(carrier && { company: carrier }) },
      lineItemsByFulfillmentOrder: [{ fulfillmentOrderId, fulfillmentOrderLineItems }] });
  }
  return { status: shipments.length ? 'preview' : 'no_new_tracking', shipments };
}

export async function previewTracking(shop, id, readFulfillmentOrder, supplier) {
  const reconciliation = await reconcileSupplierOrder(shop, id, supplier);
  if (reconciliation.status !== 'found') return reconciliation;
  const cartons = [];
  for (const { number, status, carrier } of reconciliation.orders) {
    if (!['3', '4', '5'].includes(status)) continue;
    const rows = await supplier.cartons(number);
    if (!Array.isArray(rows) || !rows.length) return { status: 'review', reason: 'Shipped supplier order has no confirmed carton records' };
    cartons.push(...rows.map(row => ({ orderNumber: number, carrier, row })));
  }
  if (!cartons.length) return { status: 'no_new_tracking', shipments: [] };
  return planShipments(await readFulfillmentOrder(id), cartons);
}
