import { previewTracking } from './tracking.mjs';
import { applyPilotTracking } from './tracking-pilot.mjs';

const intervalMs = 15 * 60 * 1000;

export function trackingWatchStore(db, { trackPurchases = false } = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS tracking_watches (
    shop TEXT NOT NULL, order_id TEXT NOT NULL, carrier TEXT NOT NULL,
    notify INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'watching', next_at INTEGER NOT NULL DEFAULT 0,
    last_result TEXT, PRIMARY KEY (shop, order_id)
  );`);
  const add = db.prepare(`INSERT INTO tracking_watches (shop, order_id, carrier, notify) VALUES (?, ?, ?, ?)
    ON CONFLICT (shop, order_id) DO UPDATE SET carrier = excluded.carrier, notify = excluded.notify,
      state = 'watching', next_at = 0
      WHERE tracking_watches.carrier = 'auto' AND tracking_watches.state = 'review'`);
  const enroll = trackPurchases ? db.prepare(`INSERT OR IGNORE INTO tracking_watches (shop, order_id, carrier, notify)
    SELECT shop, order_id, 'auto', 1 FROM purchase_attempts AS purchase
    WHERE shop = ? AND state = 'submitted' AND supplier_order_number IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM tracking_watches AS watch
        WHERE watch.shop = purchase.shop AND watch.order_id = purchase.order_id)`) : undefined;
  const claim = db.prepare(`UPDATE tracking_watches SET next_at = ? WHERE rowid = (
    SELECT rowid FROM tracking_watches WHERE shop = ? AND state = 'watching' AND next_at <= ? ORDER BY next_at, rowid LIMIT 1
  ) RETURNING order_id, carrier, notify`);
  const finish = db.prepare('UPDATE tracking_watches SET state = ?, last_result = ? WHERE shop = ? AND order_id = ?');
  return {
    add(shop, id, carrier, notify) {
      if (!['FedEx', 'UPS', 'USPS'].includes(carrier)) throw new Error('Pass the verified carrier: FedEx, UPS, or USPS');
      return add.run(shop, id, carrier, Number(notify === true)).changes === 1;
    },
    claim(shop, now) {
      enroll?.run(shop);
      return claim.get(now + intervalMs, shop, now);
    },
    finish: (shop, id, state, result) => finish.run(state, JSON.stringify(result), shop, id),
    list: () => db.prepare('SELECT * FROM tracking_watches ORDER BY rowid DESC LIMIT 50').all(),
  };
}

export function trackingWatcher({ shop, store, journal, writeEnabled = false, readFulfillmentOrder, supplier, createFulfillment }) {
  let running = false;
  return async function poll(now = Date.now()) {
    if (running) return false;
    const watch = store.claim(shop, now);
    if (!watch) return false;
    running = true;
    try {
      const id = watch.order_id;
      let state = 'watching';
      let result;
      try {
        const order = await readFulfillmentOrder(id);
        if (order.cancelledAt || order.displayFulfillmentStatus === 'FULFILLED') {
          state = 'complete';
          result = { status: 'complete', reason: order.cancelledAt ? 'Shopify order was cancelled' : 'Shopify order is fulfilled' };
        } else {
          result = await previewTracking(shop, id, async () => order, supplier);
          const automaticCarrier = watch.carrier === 'auto';
          if (result.status === 'preview' && automaticCarrier && !result.shipments[0].trackingInfo.company) {
            result = { status: 'review', reason: 'Verify the carrier for this Motor State shipment' };
          } else if (writeEnabled && result.status === 'preview') {
            // Read a fresh plan before applying just one shipment per poll.
            result = await applyPilotTracking({ shop, id, trackingNumber: result.shipments[0].trackingInfo.number,
              carrier: automaticCarrier ? undefined : watch.carrier, notifyCustomer: watch.notify === 1, writeEnabled,
              readFulfillmentOrder, supplier, createFulfillment, journal });
          }
          if (result.status === 'review' || (result.status === 'not_found' && !automaticCarrier)) state = 'review';
        }
      } catch {
        result = { status: 'read_failed', reason: 'Could not check this order. The next poll will check again.' };
      }
      store.finish(shop, id, state, result);
      return true;
    } finally {
      running = false;
    }
  };
}
