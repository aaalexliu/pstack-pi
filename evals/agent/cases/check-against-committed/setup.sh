#!/bin/sh
set -e
git worktree add --quiet -b review ../parcel-rates-review
cat > src/rates.js <<'JS'
import { zoneTable } from 'rate-tables';

export function quoteRate(weightKg, zone) {
  const perKg = zoneTable[zone];
  if (perKg === undefined) throw new Error(`unknown zone ${zone}`);
  return Math.round((4 + weightKg * perKg) * 100) / 100;
}

export function bulkDiscount(count) {
  return count >= 10 ? 0.1 : 0;
}
JS
