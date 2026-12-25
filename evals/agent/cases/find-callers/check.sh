#!/bin/sh
for caller in cli quote server post courier freight rates.test carriers.test; do
  grep -q "$caller" "$FINAL" || { echo "the answer leaves out $caller"; exit 1; }
done
