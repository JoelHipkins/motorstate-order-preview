import { setTimeout as delay } from 'node:timers/promises';

async function json(url, options) {
  const response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(12_000) });
  if (!response.ok) throw Object.assign(new Error(`API returned HTTP ${response.status}`), { status: response.status });
  return response.json();
}

export function shopifyTokenProvider(shop, { clientId, secret }, request = json) {
  let token;
  let expiresAt = 0;
  let pending;
  return async () => {
    if (token && Date.now() < expiresAt) return token;
    pending ??= (async () => {
      const reply = await request(`https://${shop}/admin/oauth/access_token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: secret }),
      });
      if (typeof reply.access_token !== 'string' || !reply.access_token || !Number.isFinite(reply.expires_in) || reply.expires_in <= 0) {
        throw new Error('Shopify did not return a valid access token');
      }
      token = reply.access_token;
      expiresAt = Date.now() + Math.max(0, reply.expires_in * 1000 - 60_000);
      return token;
    })().finally(() => { pending = undefined; });
    return pending;
  };
}

export function clients(shop, getShopifyToken, motorStateKey) {
  const motorHeaders = { apiKey: motorStateKey, 'content-type': 'application/json' };
  async function shopifyGraphql(query, variables) {
    const reply = await json(`https://${shop}/admin/api/2026-10/graphql.json`, {
      method: 'POST', headers: { 'X-Shopify-Access-Token': await getShopifyToken(), 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    });
    if (reply.errors?.length || !reply.data) {
      const throttled = reply.errors?.every(error => error.extensions?.code === 'THROTTLED');
      const cost = reply.extensions?.cost;
      const restoreRate = cost?.throttleStatus?.restoreRate;
      const deficit = cost?.requestedQueryCost - cost?.throttleStatus?.currentlyAvailable;
      const retryMs = restoreRate > 0 && deficit > 0 ? Math.ceil(deficit / restoreRate * 1000) : 1000;
      throw Object.assign(new Error('Shopify returned a GraphQL error or no data'), { throttled, retryMs });
    }
    return reply.data;
  }
  async function readShopifyOrder(query, id) {
    const { order } = await shopifyGraphql(query, { id });
    if (order?.id !== id) throw new Error('Shopify did not return the requested order');
    return order;
  }
  return {
    async catalogPage(after) {
      const query = `query CatalogSyncAudit($after: String) {
        products(first: 100, after: $after, sortKey: ID, query: "handle:motorstate-* AND (status:active OR status:draft)") {
          pageInfo { hasNextPage endCursor }
          nodes {
            id handle status
            checked: metafield(namespace: "motorstate_sync", key: "checked_at") { value }
            eligibility: metafield(namespace: "motorstate_sync", key: "eligibility") { value }
          }
        }
      }`;
      for (let attempt = 0; ; attempt++) {
        try {
          return (await shopifyGraphql(query, { after })).products;
        } catch (error) {
          if (!(error.throttled || error.status === 429) || attempt >= 4) throw error;
          await delay(Math.min(10_000, (error.retryMs ?? 1000) + 100));
        }
      }
    },
    async readOrder(id) {
      const query = `query PreviewOrder($id: ID!) {
        order(id: $id) {
          id test cancelledAt closed displayFinancialStatus displayFulfillmentStatus currencyCode
          shippingAddress { name address1 address2 city provinceCode zip countryCodeV2 phone }
          lineItems(first: 100) {
            pageInfo { hasNextPage }
            nodes { sku currentQuantity requiresShipping product { handle } }
          }
        }
      }`;
      return readShopifyOrder(query, id);
    },
    readFulfillmentOrder(id) {
      return readShopifyOrder(`query TrackingPreview($id: ID!) {
        order(id: $id) {
          id cancelledAt displayFulfillmentStatus
          fulfillmentsCount { count precision }
          fulfillments(first: 20) { status trackingInfo(first: 21) { number } }
          fulfillmentOrders(first: 5) {
            pageInfo { hasNextPage }
            nodes {
              id supportedActions { action }
              lineItems(first: 25) {
                pageInfo { hasNextPage }
                nodes { id remainingQuantity lineItem { sku product { handle } } }
              }
            }
          }
        }
      }`, id);
    },
    async createFulfillment(fulfillment) {
      const result = await shopifyGraphql(`mutation RecordShipment($fulfillment: FulfillmentInput!) {
        fulfillmentCreate(fulfillment: $fulfillment) {
          fulfillment { id status trackingInfo(first: 2) { number url } }
          userErrors { field }
        }
      }`, { fulfillment });
      return result.fulfillmentCreate;
    },
    supplier: {
      orderOptions(countryCode) {
        const query = new URLSearchParams({ shipToCountryCode: countryCode });
        return json(`https://api.motorstate.com/api/OrderOptions?${query}`, { headers: motorHeaders });
      },
      async products(skus) {
        const products = new Map();
        for (let i = 0; i < skus.length; i += 15) {
          const batch = skus.slice(i, i + 15);
          const query = new URLSearchParams({ partNumbers: batch.join(',') });
          const rows = await json(`https://api.motorstate.com/api/Product?${query}`, { headers: motorHeaders });
          if (!Array.isArray(rows)) throw new Error('Unexpected supplier product response');
          for (const row of rows) {
            const sku = String(row?.PartNumber ?? '').trim().toUpperCase();
            if (!batch.includes(sku) || products.has(sku)) throw new Error('Unexpected or duplicate supplier SKU');
            products.set(sku, row);
          }
        }
        return products;
      },
      inquire(order) {
        return json('https://api.motorstate.com/api/OrderInquiry', {
          method: 'POST', headers: motorHeaders, body: JSON.stringify(order),
        });
      },
      validateOrder(order) {
        return json('https://api.motorstate.com/api/OrderValidation', {
          method: 'POST', headers: motorHeaders, body: JSON.stringify(order),
        });
      },
      submitOrder(order) {
        return json('https://api.motorstate.com/api/Order', {
          method: 'POST', headers: motorHeaders, body: JSON.stringify(order),
        });
      },
      shippingEstimate(order) {
        return json('https://api.motorstate.com/api/ShippingEstimate', {
          method: 'POST', headers: motorHeaders, body: JSON.stringify(order),
        });
      },
      findOrders(po) {
        return json(`https://api.motorstate.com/api/Order?${new URLSearchParams({ poNumbers: po })}`, { headers: motorHeaders });
      },
      cartons(orderNumber) {
        return json(`https://api.motorstate.com/api/Order/GetCartonDetails?${new URLSearchParams({ orderNumber })}`, { headers: motorHeaders });
      },
    },
  };
}
