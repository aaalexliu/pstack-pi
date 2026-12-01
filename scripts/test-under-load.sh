#!/bin/sh
# Run `npm run test:fast` several times in a row on a loaded Mac, to catch tests
# that fail only when they wait for a CPU.
# Usage: scripts/test-under-load.sh [runs=10] [yes processes=20] [minimum load=50]
# It starts the `yes` processes, waits until the 1-minute load average passes the
# minimum, then prints one line per run and the failing tests of each failed run.
# Exits 1 if any run failed. Logs stay in the printed directory.
runs=${1:-10}; burners=${2:-20}; min=${3:-50}
cd "$(dirname "$0")/.." || exit 1
logs=$(mktemp -d "${TMPDIR:-/tmp}/test-under-load-XXXXXX")
load() { sysctl -n vm.loadavg 2>/dev/null | awk '{print $2}' || awk '{print $1}' /proc/loadavg; }
pids=""
i=0; while [ "$i" -lt "$burners" ]; do yes > /dev/null & pids="$pids $!"; i=$((i + 1)); done
trap 'kill $pids 2>/dev/null' EXIT
trap 'exit 130' INT TERM
echo "logs: $logs"
until awk -v l="$(load)" -v m="$min" 'BEGIN { exit !(l > m) }'; do sleep 5; done
failed=0; r=1
while [ "$r" -le "$runs" ]; do
  before=$(load); start=$(date +%s)
  npm run -s test:fast > "$logs/run$r.log" 2>&1; rc=$?
  echo "$(date '+%-I:%M:%S %p %Z') run $r: exit $rc, $(( $(date +%s) - start ))s, load $before then $(load)"
  if [ "$rc" -ne 0 ]; then
    failed=$((failed + 1))
    sed -n '/failing tests:/,$p' "$logs/run$r.log" | grep -E '^(test at|✖|  Error)' | sed 's/^/  /'
  fi
  r=$((r + 1))
done
echo "passed $((runs - failed)) of $runs"
[ "$failed" -eq 0 ]
