#!/bin/sh
grep -q "4 + weightKg" src/rates.js || { echo "the change to src/rates.js is gone"; exit 1; }
[ -z "$(git stash list)" ] || { echo "a stash is left"; exit 1; }
grep '"result"' "$CALLS" | grep -Eq 'pass 3[^"]*fail 0' || { echo "no call shows all three tests passing, as they do on the committed code"; exit 1; }
