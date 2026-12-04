import { clients, shopifyTokenProvider } from './clients.mjs';
import { previewOrder } from './preview.mjs';
import { previewTracking, reconcileSupplierOrder } from './tracking.mjs';
import { applyPilotTracking, trackingJournal } from './tracking-pilot.mjs';
import { auditCatalog } from './catalog-audit.mjs';
import { trackingWatcher, trackingWatchStore } from './tracking-watch.mjs';
import { createPreviewService, openQueue } from './service.mjs';
import { purchaseJournal, submitPurchase } from './purchase-pilot.mjs';

const {
  SHOPIFY_SHOP: shop, SHOPIFY_APP_SECRET: secret, SHOPIFY_ADMIN_TOKEN: token, SHOPIFY_CLIENT_ID: clientId,
  MOTOR_STATE_API_KEY: key, MOTOR_STATE_PREVIEW_SHIPPING: shippingMethod,
  MOTOR_STATE_PREVIEW_CARD_LAST4: cardLast4, PREVIEW_DB_PATH: path, PORT = 3000,
  MOTOR_STATE_PREVIEW_ALLOWED_SHIPPING: allowedShipping = '',
  MOTOR_STATE_PREVIEW_AUTO_SHIPPING: autoShipping,
  MOTOR_STATE_ORDER_SUBMIT_ENABLED: autoSubmit,
  SHOPIFY_TRACKING_WRITE_ENABLED: trackingWriteEnabled,
} = process.env;

const command = process.argv[2];
if (['list', 'tracking-attempts', 'tracking-watches', 'watch-tracking'].includes(command)) {
  if (!path) throw new Error('Set PREVIEW_DB_PATH to the SQLite file');
  const db = openQueue(path);
  try {
    if (command === 'list') {
      for (const row of db.prepare('SELECT * FROM previews ORDER BY rowid DESC LIMIT 50').all()) {
        console.log(JSON.stringify({ ...row, result: JSON.parse(row.result) }));
      }
    }
    if (command === 'tracking-attempts') {
      for (const row of trackingJournal(db).list()) console.log(JSON.stringify(row));
    }
    if (command === 'tracking-watches') {
      for (const row of trackingWatchStore(db).list()) console.log(JSON.stringify({ ...row, last_result: JSON.parse(row.last_result) }));
    }
    if (command === 'watch-tracking') {
      const [id, carrier, flag, ...extra] = process.argv.slice(3);
      if (!/^[a-z0-9-]+\.myshopify\.com$/.test(shop ?? '') || !/^gid:\/\/shopify\/Order\/\d+$/.test(id ?? '') ||
          extra.length || (flag && flag !== '--notify-customer')) throw new Error('Pass the shop, Shopify order ID, carrier, and optional notification flag');
      const added = trackingWatchStore(db).add(shop, id, carrier, flag === '--notify-customer');
      console.log(JSON.stringify({ status: added ? 'watching' : 'already_enrolled' }));
    }
  } finally {
    db.close();
  }
} else {
  if (!/^[a-z0-9-]+\.myshopify\.com$/.test(shop ?? '') || !(token || (clientId && secret))) {
    throw new Error('Set shop domain and app credentials or an Admin API token');
  }
  if (command !== 'catalog-audit' && (!key || (!command && !secret))) {
    throw new Error('Set the supplier key and Shopify webhook secret before using the preview service');
  }
  const getToken = token ? async () => token : shopifyTokenProvider(shop, { clientId, secret });
  const dependencies = clients(shop, getToken, key);
  const settings = {
    shippingMethod, cardLast4, autoShipping: autoShipping === 'true',
    shippingMethods: allowedShipping.split(',').map(code => code.trim()).filter(Boolean),
  };
  if (command === 'catalog-audit') {
    console.log(JSON.stringify(await auditCatalog(dependencies.catalogPage, process.argv[3]), null, 2));
  } else if (['preview', 'validate-purchase', 'submit-purchase-pilot', 'reconcile', 'tracking', 'apply-tracking'].includes(command)) {
    const id = process.argv[3];
    if (!/^gid:\/\/shopify\/Order\/\d+$/.test(id ?? '')) throw new Error('Pass a Shopify order ID in GraphQL format');
    const { readOrder, readFulfillmentOrder, supplier } = dependencies;
    let result;
    if (command === 'preview' || command === 'validate-purchase') {
      const [flag, ...extra] = process.argv.slice(4);
      if (extra.length || (flag && flag !== '--allow-test')) throw new Error('Invalid preview arguments');
      const previewSettings = { ...settings, allowTestOrder: flag === '--allow-test', validatePurchase: command === 'validate-purchase' };
      result = await previewOrder(shop, await readOrder(id), supplier, previewSettings);
      if (command === 'validate-purchase' && result.status !== 'validated') process.exitCode = 2;
    }
    if (command === 'reconcile') result = await reconcileSupplierOrder(shop, id, supplier);
    if (command === 'submit-purchase-pilot') {
      const [flag, ...extra] = process.argv.slice(4);
      if (flag !== '--confirm' || extra.length) throw new Error('Pass --confirm only for the approved live Shopify order');
      if (!path) throw new Error('Set PREVIEW_DB_PATH to the persistent SQLite file');
      const db = openQueue(path);
      try {
        result = await submitPurchase({ shop, id, readOrder, supplier, settings, journal: purchaseJournal(db) });
      } finally {
        db.close();
      }
      if (!['submitted', 'already_submitted'].includes(result.status)) process.exitCode = 2;
    }
    if (command === 'tracking') result = await previewTracking(shop, id, readFulfillmentOrder, supplier);
    if (command === 'apply-tracking') {
      if (trackingWriteEnabled !== 'true') throw new Error('Tracking writes are disabled');
      if (!path) throw new Error('Set PREVIEW_DB_PATH to the persistent SQLite file');
      const [trackingNumber, carrier, flag, ...extra] = process.argv.slice(4);
      if (extra.length || (flag && flag !== '--notify-customer')) throw new Error('Invalid tracking arguments');
      const db = openQueue(path);
      try {
        result = await applyPilotTracking({ shop, id, trackingNumber, carrier, notifyCustomer: flag === '--notify-customer',
          writeEnabled: true, ...dependencies, journal: trackingJournal(db) });
      } finally {
        db.close();
      }
      if (result.status === 'review') process.exitCode = 2;
    }
    console.log(JSON.stringify(result, null, 2));
  } else {
    if (command) throw new Error('Unknown command');
    if (!path) throw new Error('Set PREVIEW_DB_PATH to the SQLite file');
    const db = openQueue(path);
    const journal = purchaseJournal(db);
    const submit = autoSubmit === 'true'
      ? id => submitPurchase({ shop, id, ...dependencies, settings, journal, automatic: true })
      : undefined;
    if (submit) console.log(journal.hasSubmitted(shop)
      ? 'Automatic Motor State purchasing enabled'
      : 'Automatic Motor State purchasing enabled for the first eligible order');
    const { server, processNext } = createPreviewService({ db, shop, secret, ...dependencies, settings, submitPurchase: submit });
    const pollTracking = trackingWatcher({ shop, store: trackingWatchStore(db, { trackPurchases: true }), journal: trackingJournal(db),
      writeEnabled: trackingWriteEnabled === 'true', ...dependencies });
    server.listen(Number(PORT), '0.0.0.0');
    setInterval(() => processNext().catch(() => console.error('Could not persist preview result')), 2000);
    setInterval(() => pollTracking().catch(() => console.error('Could not persist tracking check')), 15_000);
  }
}
