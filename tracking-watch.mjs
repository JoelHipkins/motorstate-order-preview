import { previewTracking } from './tracking.mjs';
import { applyPilotTracking } from './tracking-pilot.mjs';

const intervalMs = 15 * 60 * 1000;

export function trackingWatchStore(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS tracking_watches (
    shop TEXT NOT NULL, order_id TEXT NOT NULL, carrier TEXT NOT NULL,
    notify INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'watching', next_at INTEGER NOT NULL DEFAULT 0,
    last_result TEXT, PRIMARY KEY (shop, order_id)
  );`);
  const add = db.prepare('INSERT OR IGNORE INTO tracking_watches (shop, order_id, carrier, notify) VALUES (?, ?, ?, ?)');
  const claim = db.prepare(`UPDATE tracking_watches SET next_at = ? WHERE rowid = (
    SELECT rowid FROM tracking_watches WHERE shop = ? AND state = 'watching' AND next_at <= ? ORDER BY next_at, rowid LIMIT 1
  ) RETURNING order_id, carrier, notify`);
  const finish = db.prepare('UPDATE tracking_watches SET state = ?, last_result = ? WHERE shop = ? AND order_id = ?');
  return {
    add(shop, id, carrier, notify) {
      if (!['FedEx', 'UPS', 'USPS'].includes(carrier)) throw new Error('Pass the verified carrier: FedEx, UPS, or USPS');
      return add.run(shop, id, carrier, Number(notify === true)).changes === 1;
    },
    claim: (shop, now) => claim.get(now + intervalMs, shop, now),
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
          if (writeEnabled && result.status === 'preview') {
            // Read a fresh plan before applying just one shipment per poll.
            result = await applyPilotTracking({ shop, id, trackingNumber: result.shipments[0].trackingInfo.number,
              carrier: watch.carrier, notifyCustomer: watch.notify === 1, writeEnabled,
              readFulfillmentOrder, supplier, createFulfillment, journal });
          }
          if (result.status === 'review' || result.status === 'not_found') state = 'review';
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
