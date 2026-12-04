import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { previewOrder } from './preview.mjs';

export function openQueue(path) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS previews (
      shop TEXT NOT NULL, order_id TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
      result TEXT, PRIMARY KEY (shop, order_id)
    );`);
  return db;
}

export function createPreviewService({ db, shop, secret, readOrder, supplier, settings, submitPurchase }) {
  const insert = db.prepare('INSERT OR IGNORE INTO previews (shop, order_id, state) VALUES (?, ?, ?)');
  const next = db.prepare("SELECT order_id, state FROM previews WHERE shop = ? AND state IN ('pending', 'purchase_pending') ORDER BY rowid LIMIT 1");
  const finish = db.prepare('UPDATE previews SET state = ?, result = ? WHERE shop = ? AND order_id = ?');
  let processing = false;
  async function processNext() {
    if (processing) return false;
    const job = next.get(shop);
    if (!job) return false;
    processing = true;
    try {
      let result;
      try {
        result = job.state === 'purchase_pending' && submitPurchase
          ? await submitPurchase(job.order_id)
          : await previewOrder(shop, await readOrder(job.order_id), supplier, settings);
      } catch {
        result = { status: 'review', reason: 'Order processing failed. Check the supplier PO before retrying.' };
      }
      finish.run(result.status, JSON.stringify(result), shop, job.order_id);
      return true;
    } finally {
      processing = false;
    }
  }
  const server = createServer(async (req, res) => {
    const respond = code => { res.writeHead(code); res.end(); };
    if (req.method === 'GET' && req.url === '/health') return respond(200);
    if (req.method !== 'POST' || req.url !== '/webhooks/orders-paid') return respond(404);
    if (req.headers['x-shopify-shop-domain'] !== shop || req.headers['x-shopify-topic'] !== 'orders/paid') return respond(403);
    if (typeof req.headers['x-shopify-hmac-sha256'] !== 'string') return respond(401);
    const chunks = [];
    let bytes = 0;
    try {
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 2_000_000) return respond(413);
        chunks.push(chunk);
      }
      const raw = Buffer.concat(chunks);
      const signature = Buffer.from(req.headers['x-shopify-hmac-sha256'], 'base64');
      const expected = createHmac('sha256', secret).update(raw).digest();
      if (signature.length !== expected.length || !timingSafeEqual(signature, expected)) return respond(401);
      let id;
      try { id = JSON.parse(raw).admin_graphql_api_id; } catch { return respond(400); }
      if (typeof id !== 'string' || !/^gid:\/\/shopify\/Order\/\d+$/.test(id)) return respond(400);
      insert.run(shop, id, submitPurchase ? 'purchase_pending' : 'pending');
      return respond(200);
    } catch {
      if (!res.headersSent) respond(503);
    }
  });
  return { server, processNext };
}
