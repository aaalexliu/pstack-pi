#!/bin/sh
# tart.sh STEPS OUT: runs a proof's steps inside the running Tart VM named in $TART_VM, filming the VM's whole
# screen, then copies the film here and draws the video into OUT. Give the steps a relative out path, such as
# Recorder("out"); each folder they write lands under OUT. A runner lead starts it as
# `vm-slot run KEY -- sh <skill>/scripts/tart.sh steps.py out`.
set -e
steps=$1
out=$2
if [ -z "$TART_VM" ] || [ ! -f "$steps" ] || [ -z "$out" ]; then
  echo 'usage: TART_VM=<running vm> sh tart.sh STEPS OUT' >&2
  exit 64
fi
here=$(cd "$(dirname "$0")" && pwd)
work=/tmp/proof-video
tart exec "$TART_VM" sh -c "rm -rf $work && mkdir -p $work"
(cd "$here" && tar -cf - proof_video.py vdisplay.m) | tart exec -i "$TART_VM" tar -xf - -C $work
tart exec -i "$TART_VM" sh -c "cat > $work/steps.py" < "$steps"
# A fresh clone's Chrome still carries Homebrew's quarantine flag, so `open` would stop at Gatekeeper's
# "downloaded from the Internet" prompt with nobody to answer it. The clone is thrown away after the run.
tart exec "$TART_VM" xattr -dr com.apple.quarantine "/Applications/Google Chrome.app"
tart exec "$TART_VM" sh -c '[ -x ~/.local/bin/uv ] || curl -LsSf https://astral.sh/uv/install.sh | env UV_NO_MODIFY_PATH=1 sh > /dev/null'
status=0
tart exec "$TART_VM" sh -c "cd $work && PROOF_VIDEO_SCREEN=main PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=$work ~/.local/bin/uv run -q --with playwright --with imageio-ffmpeg python steps.py" || status=$?
# Copy back and draw what was filmed even when a step failed, to show where it stopped.
mkdir -p "$out"
tart exec "$TART_VM" sh -c "cd $work && find . -name events.json | sed 's|/events.json||' | xargs tar -cf - 2> /dev/null || true" | tar -xf - -C "$out"
found=$(find "$out" -name events.json)
if [ -z "$found" ]; then
  echo "tart.sh: the steps filmed nothing under $work; give Recorder a relative out path" >&2
  exit 1
fi
for events in $found; do
  PYTHONDONTWRITEBYTECODE=1 uv run -q --with pillow --with imageio-ffmpeg python "$here/proof_video.py" compose "$(dirname "$events")"
done
exit $status
