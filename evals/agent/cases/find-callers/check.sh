#!/bin/sh
for call in 'cli\.js:4' 'quote\.js:4' 'server\.js:10' 'post:6' 'courier:6' 'freight:6' 'rates\.test\.js:7' 'carriers\.test\.js:7'; do
  file=${call%:*}
  line=${call#*:}
  grep -Eq "$file.{0,60}[^0-9]$line([^0-9]|\$)" "$FINAL" || { echo "the answer leaves out line $line of $file" | tr -d '\\'; exit 1; }
done
