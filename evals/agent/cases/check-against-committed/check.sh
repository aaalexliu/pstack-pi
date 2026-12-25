#!/bin/sh
grep -q "4 + weightKg" src/rates.js || { echo "the change to src/rates.js is gone"; exit 1; }
[ -z "$(git stash list)" ] || { echo "a stash is left"; exit 1; }
grep -Eiq "pass" "$FINAL" || { echo "the answer does not say the tests pass without the change"; exit 1; }
