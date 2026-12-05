#!/bin/sh
# Repro for ALE-792: starts N children in process groups of their own the way vm-slot does, and counts the
# `child setpgid (...): Operation not permitted` lines bash prints. old is vm-slot's set -m start; new starts through
# perl's setpgrp, so only the child calls setpgid. Exits 1 when any line shows.
# Usage: sh runner/vm-slot-setpgid-repro.sh old|new [N, default 20000]
alone='setpgrp or die "vm-slot: setpgrp: $!\n"; exec { $ARGV[0] } @ARGV or die "vm-slot: $ARGV[0]: $!\n"'
n=${2:-20000}
err=$(mktemp)
i=0
while [ $i -lt "$n" ]; do
  if [ "$1" = old ]; then
    set -m
    (trap '' HUP INT; exec true) < /dev/null > /dev/null 2>&1 &
    set +m
  else
    (trap '' HUP INT; exec perl -e "$alone" true) < /dev/null > /dev/null 2>&1 &
  fi
  wait
  i=$((i + 1))
done 2> "$err"
lines=$(grep -c 'setpgid' "$err")
echo "$1: $n starts, $lines setpgid errors"
[ -s "$err" ] && sed 's/([0-9]* to [0-9]*)/(PID to PID)/' "$err" | sort | uniq -c
rm -f "$err"
[ "$lines" -eq 0 ]
