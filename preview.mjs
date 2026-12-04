import { createHash, randomUUID } from 'node:crypto';

const MAX_CENTS = 50_000;
const MANUAL_SHIPPING_METHODS = new Set(['P-UP', 'TKPP']);
const skuKey = sku => String(sku ?? '').trim().toUpperCase();

function cents(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.round(value * 100) : null;
}

function beforeTaxCents(invoice) {
  const total = invoice?.InvoiceAmount;
  const tax = invoice?.SalesTaxAmount ?? 0;
  return cents(total) !== null && cents(tax) !== null ? cents(total - tax) : null;
}

function confirmsRequestedLines(supplierLines, lines) {
  if (!Array.isArray(supplierLines) || supplierLines.length !== lines.length) return false;
  return lines.every(({ sku, quantity }) => {
    const matches = supplierLines.filter(line => skuKey(line?.PartNumber) === sku);
    if (matches.length !== 1) return false;
    const [line] = matches;
    // Motor State omits QuantityBackOrder when it is zero.
    return line.QuantityShip === quantity && (line.QuantityBackOrder === undefined || line.QuantityBackOrder === 0) &&
      Number.isInteger(line.QuantityAvailable) && line.QuantityAvailable >= quantity && !line.Errors?.length;
  });
}

export async function previewOrder(shop, order, supplier, settings = {}) {
  const { purchase: _purchase, ...result } = await prepareOrder(shop, order, supplier, settings);
  return result;
}

export async function prepareOrder(shop, order, supplier, settings = {}) {
  const reference = orderReference(shop, order?.id);
  const review = reason => ({ ...reference, status: 'review', reason });
  if (order.test === true && settings.allowTestOrder !== true) {
    return { ...reference, status: 'skipped', reason: 'Shopify test order' };
  }
  if (order.cancelledAt || order.displayFinancialStatus !== 'PAID' || order.currencyCode !== 'USD') {
    return review('Order must be paid, open, and in USD');
  }
  if (order.closed || order.displayFulfillmentStatus !== 'UNFULFILLED' || order.lineItems.pageInfo.hasNextPage) {
    return review('Order is closed, already being fulfilled, or has more lines than the preview supports');
  }
  const requested = new Map();
  let otherLines = 0;
  for (const line of order.lineItems.nodes) {
    if (line.currentQuantity === 0) continue;
    if (!line.product?.handle?.startsWith('motorstate-')) {
      otherLines++;
      continue;
    }
    const sku = skuKey(line.sku);
    if (!sku || !Number.isSafeInteger(line.currentQuantity) || line.currentQuantity < 1 || !line.requiresShipping) {
      return review('Motor State line has an invalid SKU, quantity, or shipping requirement');
    }
    requested.set(sku, (requested.get(sku) ?? 0) + line.currentQuantity);
  }
  if (!requested.size) return { ...reference, status: 'skipped', reason: 'No Motor State items' };
  if (otherLines) return review('Mixed-supplier order requires review');
  const address = order.shippingAddress;
  if (address?.countryCodeV2 !== 'US' || ![address.name, address.address1, address.city, address.provinceCode, address.zip].every(v => v?.trim())) {
    return review('A complete US shipping address is required for this preview');
  }

  const products = await supplier.products([...requested.keys()]);
  const lines = [];
  let merchandiseCents = 0;
  for (const [sku, quantity] of requested) {
    const row = products.get(sku);
    const product = row?.Found === true ? row.Product : null;
    if (!product || skuKey(product.PartNumber) !== sku) return review(`Supplier did not confirm SKU ${sku}`);
    if (!Number.isInteger(product.Quantity) || product.Quantity < quantity) return review(`Insufficient supplier stock for ${sku}`);
    if (product.CanDropShip !== true) return review(`Supplier did not confirm drop shipping for ${sku}`);
    const cost = cents(product.CustomerPrice);
    if (cost === null) return review(`Supplier cost is missing for ${sku}`);
    merchandiseCents += cost * quantity;
    lines.push({ sku, quantity, available: product.Quantity, unitCostCents: cost });
  }
  const preview = { ...reference, lines, merchandiseCents };
  let allowedMethods = settings.shippingMethods ?? [];
  let shippingMethod = settings.shippingMethod;
  let cardLast4 = settings.cardLast4;
  if (settings.autoShipping) {
    const account = await supplier.orderOptions(address.countryCodeV2);
    const check = reason => ({ ...preview, status: 'review', reason });
    if (!Array.isArray(account?.ShippingMethods) || !Array.isArray(account?.PaymentMethods)) {
      return check('Motor State did not return the account shipping and payment options');
    }
    allowedMethods = account.ShippingMethods.map(method => method?.Code)
      .filter(code => typeof code === 'string' && code && !MANUAL_SHIPPING_METHODS.has(code));
    shippingMethod = undefined;
    const cards = account.PaymentMethods.filter(method =>
      method?.Code === 'CREDITCARD' && /^\d{4}$/.test(method.CreditCardLast4 ?? ''));
    const selectedCards = cardLast4 ? cards.filter(card => card.CreditCardLast4 === cardLast4) : cards;
    if (selectedCards.length !== 1) return check('Motor State did not return exactly one matching saved credit card');
    cardLast4 = selectedCards[0].CreditCardLast4;
  }
  if ((!shippingMethod && !allowedMethods.length) || !/^\d{4}$/.test(cardLast4 ?? '')) {
    return { ...preview, status: 'review', reason: 'An approved shipping service and saved card are needed for a full supplier inquiry' };
  }
  const request = {
    PurchaseOrderNumber: reference.purchaseOrderNumber,
    // Use a fresh ID for each quote. Keep the stable order reference separate for reconciliation.
    RequestId: randomUUID(),
    PaymentMethodCode: 'CREDITCARD',
    CreditCardLast4: cardLast4,
    Lines: lines.map(({ sku, quantity }, i) => ({ LineNumber: i + 1, PartNumber: sku, QuantityShip: quantity, QuantityBackOrder: 0 })),
    DropShipAddress: { Name: address.name, Line1: address.address1, City: address.city, State: address.provinceCode,
      PostalCode: address.zip, Country: 'US', ...(address.address2?.trim() && { Line2: address.address2 }),
      ...(address.phone?.trim() && { Phone: address.phone }) },
  };
  if (!shippingMethod) {
    const estimate = await supplier.shippingEstimate(request);
    const options = Array.isArray(estimate?.ShippingMethodRates) ? estimate.ShippingMethodRates : [];
    const eligible = options.flatMap(rate => {
      const shipping = cents(rate?.Rate);
      const dropFee = cents(rate?.DropShipmentFees ?? 0);
      return allowedMethods.includes(rate?.ShippingMethodCode) && shipping !== null && dropFee !== null
        ? [{ code: rate.ShippingMethodCode, total: shipping + dropFee }] : [];
    });
    if (!Array.isArray(estimate?.Errors) || estimate.Errors.length || !eligible.length) {
      return { ...preview, status: 'review', reason: 'Supplier returned no confirmed estimate for an approved shipping service' };
    }
    eligible.sort((a, b) => a.total - b.total || a.code.localeCompare(b.code));
    shippingMethod = eligible[0].code;
  }
  const purchase = { ...request, ShippingMethodCode: shippingMethod };
  const quote = await supplier.inquire({ ...purchase, RequestId: randomUUID() });
  const total = cents(quote?.InvoiceAmount);
  const preTax = beforeTaxCents(quote);
  const result = { ...preview, shippingMethod, quotedCents: total, quotedBeforeTaxCents: preTax,
    shippingCents: cents(quote?.ShippingRate), dropShipmentFeeCents: cents(quote?.DropShipmentFees) };
  // A valid live inquiry can omit HasErrors; it still returns explicit empty error and warning lists.
  const clear = quote?.HasErrors === false || (quote?.HasErrors === undefined &&
    Array.isArray(quote?.HeaderErrors) && Array.isArray(quote?.Warnings));
  if (!clear || quote.Held || quote.Warnings?.length || quote.HeaderErrors?.length ||
      quote.IsDropShipment !== true || quote.ShippingMethodCode !== shippingMethod ||
      !confirmsRequestedLines(quote.Lines, lines) || preTax === null ||
      (preTax === 0 && merchandiseCents > 0)) {
    return { ...result, status: 'review', reason: 'Supplier inquiry did not confirm the complete requested shipment and total' };
  }
  if (preTax > MAX_CENTS) return { ...result, status: 'review', reason: 'Supplier estimate exceeds $500 before tax' };
  if (settings.validatePurchase !== true) {
    return { ...result, status: 'preview', reason: 'Supplier estimate is within $500 before tax.' };
  }
  const validation = await supplier.validateOrder({ ...purchase, RequestId: randomUUID() });
  const headerErrors = validation?.HeaderErrors;
  const warnings = validation?.Warnings;
  const validationClear = Array.isArray(headerErrors) && headerErrors.length === 0 &&
    Array.isArray(warnings) && warnings.length === 0 &&
    (validation.HasErrors === undefined || validation.HasErrors === false) && !validation.Held &&
    !validation.OrderNumber && validation.PurchaseOrderNumber === purchase.PurchaseOrderNumber &&
    validation.IsDropShipment === true && confirmsRequestedLines(validation.Lines, lines);
  const validationTotal = beforeTaxCents(validation);
  if (!validationClear || (validation.InvoiceAmount !== undefined &&
      (validationTotal === null || validationTotal > MAX_CENTS))) {
    return { ...result, status: 'review', reason: 'Motor State validation came back with an issue or an unconfirmed response' };
  }
  return { ...result, purchase, status: 'validated', reason: 'Motor State validated the order request. Final charge was not verified.' };
}

export function orderReference(shop, id) {
  const orderNumber = /^gid:\/\/shopify\/Order\/(\d+)$/.exec(id)?.[1];
  if (!orderNumber) throw new Error('Shopify order ID is missing or invalid');
  return { requestId: createHash('sha256').update(`${shop}:${id}`).digest('hex'), purchaseOrderNumber: `QA${orderNumber}` };
}
