import { previewTracking } from './tracking.mjs';

// Pilot carriers supported by Shopify's automatic tracking link generation.
const pilotCarriers = new Set(['FedEx', 'UPS', 'USPS']);

export function trackingJournal(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS tracking_attempts (
    shop TEXT NOT NULL, order_id TEXT NOT NULL, tracking_key TEXT NOT NULL,
    state TEXT NOT NULL, fulfillment_id TEXT, PRIMARY KEY (shop, order_id, tracking_key)
  );`);
  const claim = db.prepare(`INSERT OR IGNORE INTO tracking_attempts (shop, order_id, tracking_key, state)
    SELECT ?, ?, ?, 'pending' WHERE NOT EXISTS (
      SELECT 1 FROM tracking_attempts WHERE shop = ? AND order_id = ? AND state IN ('pending', 'review')
    )`);
  const finish = db.prepare(`UPDATE tracking_attempts SET state = ?, fulfillment_id = ?
    WHERE shop = ? AND order_id = ? AND tracking_key = ? AND state = 'pending'`);
  const find = db.prepare(`SELECT state, fulfillment_id FROM tracking_attempts
    WHERE shop = ? AND order_id = ? AND tracking_key = ?`);
  return {
    find: (shop, id, tracking) => find.get(shop, id, tracking),
    claim: (shop, id, tracking) => claim.run(shop, id, tracking, shop, id).changes === 1,
    finish(shop, id, tracking, state, fulfillmentId = null) {
      if (finish.run(state, fulfillmentId, shop, id, tracking).changes !== 1) throw new Error('Could not save tracking attempt result');
    },
    list: () => db.prepare('SELECT * FROM tracking_attempts ORDER BY rowid DESC LIMIT 50').all(),
  };
}

export async function applyPilotTracking({ shop, id, trackingNumber, carrier, notifyCustomer = false, writeEnabled = false,
  readFulfillmentOrder, supplier, createFulfillment, journal }) {
  if (writeEnabled !== true) throw new Error('Tracking writes are disabled');
  if (!/^[A-Za-z0-9-]{6,64}$/.test(trackingNumber ?? '') || (carrier !== undefined && !pilotCarriers.has(carrier))) {
    throw new Error('Pass one supplier tracking number and, if needed, its verified carrier (FedEx, UPS, or USPS)');
  }
  const trackingKey = trackingNumber.toUpperCase();
  const previous = journal.find(shop, id, trackingKey);
  if (previous?.state === 'recorded') return { status: 'already_recorded', fulfillmentId: previous.fulfillment_id };
  if (previous) return { status: 'review', reason: 'A previous fulfillment attempt needs reconciliation in Shopify' };

  const preview = await previewTracking(shop, id, readFulfillmentOrder, supplier);
  const shipment = preview.shipments?.find(item => item.trackingInfo.number.toUpperCase() === trackingKey);
  if (!shipment) return { status: 'review', reason: preview.reason ?? 'Tracking number is not a new, confirmed shipment on this order' };
  const company = carrier ?? shipment.trackingInfo.company;
  if (!pilotCarriers.has(company)) return { status: 'review', reason: 'Verify the carrier for this Motor State shipment' };
  if (!journal.claim(shop, id, trackingKey)) return { status: 'review', reason: 'A fulfillment attempt for this order exists. Check Shopify before continuing.' };

  let reply;
  try {
    reply = await createFulfillment({ ...shipment, trackingInfo: { ...shipment.trackingInfo, company },
      notifyCustomer: notifyCustomer === true });
  } catch {
    journal.finish(shop, id, trackingKey, 'review');
    return { status: 'review', reason: 'Shopify did not confirm the fulfillment. Check the order before retrying.' };
  }
  const fulfillment = reply?.fulfillment;
  const fulfillmentId = /^gid:\/\/shopify\/Fulfillment\/\d+$/.test(fulfillment?.id ?? '') ? fulfillment.id : null;
  const link = fulfillment?.trackingInfo?.find(item => item.number?.toUpperCase() === trackingKey)?.url;
  if (fulfillmentId && fulfillment.status === 'SUCCESS' && reply.userErrors?.length === 0 && /^https:\/\//i.test(link ?? '')) {
    journal.finish(shop, id, trackingKey, 'recorded', fulfillmentId);
    return { status: 'recorded', fulfillmentId };
  }
  journal.finish(shop, id, trackingKey, 'review', fulfillmentId);
  return { status: 'review', fulfillmentId, reason: 'Shopify returned an incomplete fulfillment result or rejected the update' };
}
