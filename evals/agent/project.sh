#!/bin/sh
set -e
mkdir -p src/carriers scripts test docs node_modules/rate-tables/data node_modules/left-trim
cat > package.json <<'JSON'
{
  "name": "parcel-rates",
  "private": true,
  "type": "module",
  "scripts": {
    "build": "node scripts/build.js",
    "start": "node dist/server.js",
    "test": "node --test"
  },
  "dependencies": {
    "left-trim": "1.0.0",
    "rate-tables": "2.3.1"
  }
}
JSON
cat > .gitignore <<'TXT'
node_modules/
dist/
*.log
TXT
cat > README.md <<'MD'
# parcel-rates

Quotes a shipping price for a parcel from its weight and zone.

- `npm run build` copies `src/` to `dist/`.
- `npm start` serves `GET /health` and `GET /quote?kg=2&zone=B` on `$PORT`.
- `npm test` runs the tests.
MD
cat > src/rates.js <<'JS'
import { zoneTable } from 'rate-tables';

export function quoteRate(weightKg, zone) {
  const perKg = zoneTable[zone];
  if (perKg === undefined) throw new Error(`unknown zone ${zone}`);
  return Math.round((3.5 + weightKg * perKg) * 100) / 100;
}

export function bulkDiscount(count) {
  return count >= 10 ? 0.1 : 0;
}
JS
cat > src/quote.js <<'JS'
import { bulkDiscount, quoteRate } from './rates.js';

export function quoteOrder(parcels, zone) {
  const total = parcels.reduce((sum, parcel) => sum + quoteRate(parcel.kg, zone), 0);
  return Math.round(total * (1 - bulkDiscount(parcels.length)) * 100) / 100;
}
JS
cat > src/server.js <<'JS'
import { createServer } from 'node:http';
import { quoteRate } from './rates.js';

const port = Number(process.env.PORT ?? 4100);

createServer((request, response) => {
  const url = new URL(request.url, 'http://localhost');
  if (url.pathname === '/health') return response.end('ok\n');
  if (url.pathname !== '/quote') return response.writeHead(404).end();
  const price = quoteRate(Number(url.searchParams.get('kg')), url.searchParams.get('zone'));
  response.end(`${price}\n`);
}).listen(port, '127.0.0.1', () => console.log(`listening on ${port}`));
JS
cat > src/cli.js <<'JS'
import { quoteRate } from './rates.js';

const [kg, zone] = process.argv.slice(2);
console.log(quoteRate(Number(kg), zone));
JS
for carrier in post courier freight; do
  cat > "src/carriers/$carrier.js" <<JS
import { quoteRate } from '../rates.js';

export const name = '$carrier';

export function quote(parcel, zone) {
  return { carrier: name, price: quoteRate(parcel.kg, zone) };
}
JS
done
cat > src/carriers/index.js <<'JS'
import * as courier from './courier.js';
import * as freight from './freight.js';
import * as post from './post.js';

export const carriers = [post, courier, freight];

export function cheapest(parcel, zone) {
  return carriers.map((carrier) => carrier.quote(parcel, zone)).sort((a, b) => a.price - b.price)[0];
}
JS
cat > test/carriers.test.js <<'JS'
import assert from 'node:assert/strict';
import test from 'node:test';
import { cheapest } from '../src/carriers/index.js';
import { quoteRate } from '../src/rates.js';

test('the cheapest carrier charges the quoted rate', () => {
  assert.equal(cheapest({ kg: 2 }, 'B').price, quoteRate(2, 'B'));
});
JS
cat > docs/api.md <<'MD'
# API

- `quoteRate(weightKg, zone)` returns the price of one parcel. It throws on an unknown zone.
- `quoteOrder(parcels, zone)` adds up `quoteRate` for each parcel and applies the bulk discount.
- `cheapest(parcel, zone)` asks every carrier in `src/carriers/` and returns the lowest quote.
MD
cat > scripts/build.js <<'JS'
import { cpSync, rmSync } from 'node:fs';

rmSync('dist', { recursive: true, force: true });
cpSync('src', 'dist', { recursive: true });
console.log('built dist/');
JS
cat > test/rates.test.js <<'JS'
import assert from 'node:assert/strict';
import test from 'node:test';
import { quoteOrder } from '../src/quote.js';
import { quoteRate } from '../src/rates.js';

test('a 2 kg parcel to zone B costs 8.10', () => {
  assert.equal(quoteRate(2, 'B'), 8.1);
});

test('ten parcels get the bulk discount', () => {
  const parcels = Array.from({ length: 10 }, () => ({ kg: 1 }));
  assert.equal(quoteOrder(parcels, 'A'), 45);
});
JS
cat > docs/pricing.md <<'MD'
# Pricing

Every parcel pays a 3.50 base fee plus a price per kilogram that depends on the zone.
Orders of ten parcels or more recieve a 10% discount.
MD
cat > node_modules/rate-tables/package.json <<'JSON'
{ "name": "rate-tables", "version": "2.3.1", "type": "module", "main": "index.js" }
JSON
cat > node_modules/rate-tables/index.js <<'JS'
export const zoneTable = { A: 1.5, B: 2.3, C: 4.1 };
export function quoteRate() {
  throw new Error('quoteRate moved to the caller in 2.0');
}
JS
for n in 1 2 3 4 5 6; do
  echo "{\"note\": \"legacy quoteRate table $n\", \"A\": 1.$n}" > "node_modules/rate-tables/data/table-$n.json"
done
cat > node_modules/left-trim/index.js <<'JS'
export const leftTrim = (text) => text.replace(/^\s+/, '');
JS
git init --quiet
git add -A
git commit --quiet -m "Quote parcels by weight and zone"
git init --quiet --bare ../origin.git
git remote add origin ../origin.git
git push --quiet -u origin main
