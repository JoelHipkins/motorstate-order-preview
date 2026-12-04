import { randomUUID } from 'node:crypto';
import { orderReference, prepareOrder } from './preview.mjs';
import { reconcileSupplierOrder } from './tracking.mjs';

export function purchaseJournal(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS purchase_attempts (
    shop TEXT NOT NULL, order_id TEXT NOT NULL, request_id TEXT NOT NULL,
    state TEXT NOT NULL, supplier_order_number TEXT,
    PRIMARY KEY (shop, order_id)
  )`);
  const find = db.prepare('SELECT state, supplier_order_number FROM purchase_attempts WHERE shop = ? AND order_id = ?');
  const submitted = db.prepare("SELECT 1 FROM purchase_attempts WHERE shop = ? AND state = 'submitted' LIMIT 1");
  const claim = db.prepare(`INSERT OR IGNORE INTO purchase_attempts (shop, order_id, request_id, state)
    SELECT ?, ?, ?, 'pending'
    WHERE ? = 0
      OR NOT EXISTS (SELECT 1 FROM purchase_attempts WHERE shop = ?)
      OR EXISTS (SELECT 1 FROM purchase_attempts WHERE shop = ? AND state = 'submitted')`);
  const finish = db.prepare(`UPDATE purchase_attempts SET state = ?, supplier_order_number = ?
    WHERE shop = ? AND order_id = ? AND state = 'pending'`);
  return {
    find: (shop, id) => find.get(shop, id),
    hasSubmitted: shop => !!submitted.get(shop),
    claim: (shop, id, requestId, automatic) => claim.run(shop, id, requestId, Number(automatic), shop, shop).changes === 1,
    finish(shop, id, state, supplierOrderNumber = null) {
      if (finish.run(state, supplierOrderNumber, shop, id).changes !== 1) throw new Error('Could not save purchase attempt result');
    },
  };
}

export async function submitPurchase({ shop, id, readOrder, supplier, settings, journal, automatic = false }) {
  const { purchaseOrderNumber } = orderReference(shop, id);
  const review = reason => ({ status: 'review', purchaseOrderNumber, reason });
  const previous = journal.find(shop, id);
  if (previous?.state === 'submitted') {
    return { status: 'already_submitted', purchaseOrderNumber, supplierOrderNumber: previous.supplier_order_number };
  }
  if (previous) return review('A previous submission attempt needs reconciliation with Motor State');

  const order = await readOrder(id);
  if (order.id !== id || order.test !== false) return review('Select a real Shopify order for a live supplier purchase');
  const { purchase, ...result } = await prepareOrder(shop, order, supplier,
    { ...settings, allowTestOrder: false, validatePurchase: true });
  if (result.status !== 'validated') return result;

  const reconciliation = await reconcileSupplierOrder(shop, id, supplier);
  if (reconciliation.status !== 'not_found') return review('Check the existing Motor State purchase order record');

  // Record the attempt before contacting the supplier. Timeouts and crashes require reconciliation.
  const requestId = randomUUID();
  if (!journal.claim(shop, id, requestId, automatic)) {
    return review(journal.find(shop, id) ? 'Another submission attempt already exists' :
      'Automatic purchasing is paused until the first supplier submission is confirmed');
  }
  let reply;
  try {
    reply = await supplier.submitOrder({ ...purchase, RequestId: requestId });
  } catch {
    journal.finish(shop, id, 'review');
    return review('Motor State did not confirm the purchase. Check the PO before any retry.');
  }

  const number = String(reply?.OrderNumber ?? '').trim();
  const supplierOrderNumber = /^[A-Za-z0-9-]{1,40}$/.test(number) ? number : null;
  const confirmedLines = Array.isArray(reply?.Lines) && reply.Lines.length === purchase.Lines.length &&
    purchase.Lines.every(requested => {
      const matches = reply.Lines.filter(line => String(line?.PartNumber ?? '').trim().toUpperCase() === requested.PartNumber);
      return matches.length === 1 && matches[0].QuantityShip === requested.QuantityShip &&
        (matches[0].QuantityBackOrder ?? 0) === 0 && !matches[0].Errors?.length;
    });
  if (!supplierOrderNumber || reply.PurchaseOrderNumber !== purchaseOrderNumber ||
      reply.IsDropShipment !== true || reply.ShippingMethodCode !== result.shippingMethod ||
      !confirmedLines || reply.Held || reply.HasErrors ||
      reply.HeaderErrors?.length || reply.Warnings?.length || reply.StatusCode === 9) {
    journal.finish(shop, id, 'review', supplierOrderNumber);
    return { ...review('Motor State returned an incomplete or changed purchase. Check the PO before any retry.'), supplierOrderNumber };
  }
  journal.finish(shop, id, 'submitted', supplierOrderNumber);
  return { status: 'submitted', purchaseOrderNumber, supplierOrderNumber, quotedBeforeTaxCents: result.quotedBeforeTaxCents };
}
