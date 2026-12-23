#!/bin/sh
set -eu

version=0.3.0
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) target=aarch64-apple-darwin sha=589a0bc4795301273a3d5c973231bf9ed2ced0970f559720eeb91f757f8dc847 ;;
  Linux-aarch64 | Linux-arm64) target=aarch64-unknown-linux-musl sha=566bfd7b111eb9f45a3dba123639e771878624e8ff8042f8c046e00b1afca6fb ;;
  Linux-x86_64) target=x86_64-unknown-linux-musl sha=e14473cc75c707dbfb277cecebc336ba88de27412dfc534da69b24513ac98676 ;;
  *) echo "deslop: no deslop-please $version build for $(uname -s)-$(uname -m)" >&2; exit 1 ;;
esac

cd "$(dirname "$0")/.."
dir=node_modules/.cache/deslop-please-$version
bin=$dir/deslop-please
if [ ! -x "$bin" ]; then
  mkdir -p "$dir"
  archive=$dir/deslop-please.tar.gz
  curl -fsSL -o "$archive" "https://github.com/deterministic-machines/deslop-please/releases/download/v$version/deslop-please-$target-v$version.tar.gz"
  if command -v sha256sum >/dev/null; then actual=$(sha256sum "$archive" | cut -d ' ' -f 1); else actual=$(shasum -a 256 "$archive" | cut -d ' ' -f 1); fi
  if [ "$actual" != "$sha" ]; then echo "deslop: $archive has sha256 $actual, not $sha" >&2; rm -f "$archive"; exit 1; fi
  tar -xzf "$archive" -C "$dir" deslop-please
  rm -f "$archive"
fi

"$bin" --lang ts "$@" && exit
echo 'deslop: fix the structure each finding names; TESTING.md, "Code structure", says how. A finding added to .deslop-please.allow fails CI.' >&2
exit 1
