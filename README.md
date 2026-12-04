# Motor State order preview

Run local verification with Node.js 24: `node --test motorstate-order-preview/preview.test.mjs` from the workspace root. Tests use synthetic data and a temporary SQLite file.

`node index.mjs` starts the preview service from this directory. Configure `SHOPIFY_SHOP` (the store's myshopify.com domain), `SHOPIFY_CLIENT_ID`, `SHOPIFY_APP_SECRET`, `MOTOR_STATE_API_KEY`, and `PREVIEW_DB_PATH` (an absolute SQLite file path). Install the app in the same Shopify organization as the store for client credentials authentication. It needs `read_orders`, `read_products`, and access to the required protected shipping address fields. For a one-off diagnostic, an existing `SHOPIFY_ADMIN_TOKEN` can replace the client ID. The app secret is still used to verify webhooks.

`PORT` defaults to 3000. The public endpoint is `POST /webhooks/orders-paid` and expects Shopify-signed `orders/paid` deliveries. `GET /health` checks whether the service is responding. A local `node index.mjs preview gid://shopify/Order/123` runs a single preview without starting a listener or subscribing to webhooks. Use an approved test order for this check.

The `render.yaml` Blueprint assumes this directory is the root of the private deployment repository. It provisions one paid web service and a 1 GB disk, with SQLite stored under `/var/data`. Dashboard secret values are supplied at deployment. Run the single-order preview before subscribing to live paid-order events. Deploying the Blueprint creates billable resources.

With `MOTOR_STATE_PREVIEW_AUTO_SHIPPING=true`, the preview checks Motor State's account options and requests rates for the Shopify shipping address. It selects the lowest quoted parcel rate including the drop-ship fee, then verifies the invoice estimate for that service. Pickup and truck freight require manual review. The preview uses the sole saved Motor State credit card if exactly one is available. If several cards are available, set `MOTOR_STATE_PREVIEW_CARD_LAST4` in Render to select the approved card. Shopify's checkout shipping rates are managed in Shopify.

The preview supports USD orders shipped to complete US addresses. It sends unavailable items, mixed-supplier orders, and partially fulfilled orders to review. The supplier request always specifies zero backorder quantity. For manual configuration, leave automatic shipping off and set `MOTOR_STATE_PREVIEW_CARD_LAST4` with either `MOTOR_STATE_PREVIEW_SHIPPING` for a fixed service or `MOTOR_STATE_PREVIEW_ALLOWED_SHIPPING` for a comma-separated list. The supplier invoice response is an estimate and can exclude some fees.

Use `node index.mjs list` with `PREVIEW_DB_PATH` set to inspect the latest results locally. The queue stores the Shopify order ID and preview result rather than the webhook body or shipping address. Receiving the same order again leaves the stored preview in place.

`node index.mjs reconcile gid://shopify/Order/123` looks up the supplier PO (`QA123` in this example) without placing an order. `not_found` only means the purchase order was not visible in that lookup. After a timeout, do not treat it as proof that an order failed. Confirm the result before retrying a purchase.

`node index.mjs tracking gid://shopify/Order/123` reads matched supplier orders, then reads carton details for shipped records and previews Shopify fulfillment inputs. It skips tracking numbers already on the Shopify order and uses the exact shipped quantities. It requires read access to the relevant fulfillment orders. It leaves ambiguous SKU mappings, incomplete carton records, or quantities exceeding the Shopify remainder for review. This command expects the supplier PO lookup to find the matching `QA` order reference. Confirm the real carton format, tracking carrier/link, and Shopify fulfillment permissions during the pilot before enabling fulfillment writes and customer notifications.

The paid-order webhook queues previews. The $500 threshold applies to Motor State's quoted amount before sales tax, including quoted shipping and fees. Subtract sales tax only when Motor State itemizes it in the invoice estimate. The final charge may include additional amounts that are unavailable at quote time.

`node index.mjs validate-purchase gid://shopify/Order/123 --allow-test` checks one test order and sends the selected request to Motor State's `OrderValidation` endpoint. Omit `--allow-test` to validate a regular order. The command checks stock, shipping, and the pre-tax threshold before asking Motor State to validate the purchase request. The command reports validation without creating a purchase.

`node index.mjs submit-purchase-pilot gid://shopify/Order/123 --confirm` submits one approved, paid, non-test Shopify order using the saved Motor State card. Run it with the service's persistent SQLite path. It refreshes the quote and validates the request, checks for a matching supplier PO, and records the attempt before submitting. If the attempt times out or the response is unclear, use `reconcile` and inspect the supplier record. A second run returns the recorded order or sends the attempt to review.

Set `MOTOR_STATE_ORDER_SUBMIT_ENABLED=true` in the Render environment to process purchases for new paid-order events. When no purchase has been attempted, the first eligible order serves as the pilot. Only one supplier submission can be attempted until a successful order is recorded. If its outcome is unclear, check the PO before manually proceeding. Orders already queued as previews continue through the preview path. If the setting is removed, queued purchases are processed as previews. Test orders, Vicrez-only orders, and mixed-supplier orders are excluded from automatic purchases.

### Controlled shipment pilot

The pilot records one explicitly chosen shipment through Shopify's `fulfillmentCreate` mutation. Use a test order with an approved shipment, the applicable Shopify fulfillment write scope, and a persistent `PREVIEW_DB_PATH`. Repeat the read-only `tracking` command first and verify the carrier against the supplier's shipment details. The write command requires `SHOPIFY_TRACKING_WRITE_ENABLED=true` in its process environment. Keep this variable unset in the Render web service.

`node index.mjs apply-tracking gid://shopify/Order/123 TRACKINGNUMBER UPS` creates the fulfillment for the matched shipped items. For a test order with an inbox you control, add `--notify-customer` to exercise Shopify's shipping email. The default leaves customer notification off. The pilot accepts a verified FedEx, UPS, or USPS carrier name so Shopify can generate a tracking link.

`node index.mjs tracking-attempts` lists records from the tracking journal. A pending or review record blocks further writes for that order. A timeout can occur after Shopify records the shipment. Inspect the order and journal before any retry or manual change.

The service automatically enrolls orders with a confirmed purchase in its journal. It matches the Motor State PO to the Shopify order, maps a carrier from the shipped supplier order, and previews fulfillment for the quantities in each package. A service with no identifiable carrier, such as Flat Rate Ground, requires a verified carrier before fulfillment. `node index.mjs tracking-watches` shows the last check for each watch.

Use `node index.mjs watch-tracking gid://shopify/Order/123 UPS` for an existing order or to supply a verified carrier for a watch in review. Add `--notify-customer` for approved Shopify shipping emails. The service polls orders at most once every 15 minutes and stops when Shopify shows the order is fulfilled or cancelled, or when the result requires review. Fulfillment writes stay off with the supplied Blueprint. After a live pilot is verified, `SHOPIFY_TRACKING_WRITE_ENABLED=true` allows the service to record one confirmed shipment per poll and request Shopify's shipping confirmation email where enabled.

### Full catalog audit

`node index.mjs catalog-audit 2026-11-25T04:46:00Z` reads the last sync timestamp and eligibility result from each active or draft Motor State product and reports problems by handle. Replace the example cutoff with the start of the window you're auditing. The command needs Shopify product read access and does not call Motor State. Compare the distinct product count with your expected catalog size. A matching status and timestamp verify the recorded eligibility check. Verify individual inventory and pricing writes with the Shopify Flow run results.
