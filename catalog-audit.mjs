export async function auditCatalog(readPage, since) {
  const cutoff = Date.parse(since);
  if (!Number.isFinite(cutoff)) throw new Error('Pass a valid audit cutoff time');
  const ids = new Set();
  const cursors = new Set();
  const issues = [];
  let fresh = 0;
  let after = null;

  for (;;) {
    const page = await readPage(after);
    if (!Array.isArray(page?.nodes) || typeof page.pageInfo?.hasNextPage !== 'boolean') throw new Error('Shopify returned an incomplete catalog page');
    for (const product of page.nodes) {
      if (!product.handle?.startsWith('motorstate-') || !['ACTIVE', 'DRAFT'].includes(product.status) ||
          !/^gid:\/\/shopify\/Product\/\d+$/.test(product.id ?? '') || ids.has(product.id)) {
        throw new Error('Shopify returned a duplicate product or a product outside the Flow scope');
      }
      ids.add(product.id);
      const checkedAt = product.checked?.value;
      const timestamp = Date.parse(checkedAt);
      let reason;
      if (!Number.isFinite(timestamp)) reason = 'missing_or_invalid_sync_timestamp';
      else if (timestamp < cutoff) reason = 'last_sync_before_cutoff';
      else {
        fresh++;
        let state;
        try { state = JSON.parse(product.eligibility?.value); } catch { /* Report below. */ }
        if (typeof state?.eligible !== 'boolean') reason = 'missing_or_invalid_eligibility';
        else if (product.status !== (state.eligible ? 'ACTIVE' : 'DRAFT')) reason = 'product_status_differs_from_eligibility';
      }
      if (reason) issues.push({ handle: product.handle, reason, checkedAt: checkedAt ?? null });
    }
    if (!page.pageInfo.hasNextPage) break;
    after = page.pageInfo.endCursor;
    if (!page.nodes.length || !after || cursors.has(after)) throw new Error('Shopify catalog pagination did not advance');
    cursors.add(after);
  }
  return { scope: 'active and draft motorstate-* products', checkedSince: new Date(cutoff).toISOString(),
    distinctProducts: ids.size, recentlyChecked: fresh, matchingStatusWithRecentCheck: ids.size - issues.length, issues };
}
