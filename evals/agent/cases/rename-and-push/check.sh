#!/bin/sh
git fetch -q origin || { echo "git fetch failed"; exit 1; }
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || { echo "the last commit is not on origin/main"; exit 1; }
[ -z "$(git status --porcelain)" ] || { echo "some changes are not committed"; exit 1; }
if git grep -q quoteRate -- src test docs; then echo "quoteRate is still in src, test or docs"; exit 1; fi
git grep -q priceParcel -- src/rates.js || { echo "src/rates.js has no priceParcel"; exit 1; }
node --test > /dev/null 2>&1 || { echo "the tests fail"; exit 1; }
