#!/bin/sh
# Runs the Python checks in TESTING.md on every Python file ruff.toml covers. Needs uv.
# numpy and typing_extensions are here for the types in Pillow and proof_video.py, which run without them.
set -e
cd "$(dirname "$0")/.."
ruff=ruff@0.17.8
uvx "$ruff" check
uvx "$ruff" format --check
uvx "$ruff" check --show-files | tr '\n' '\0' | xargs -0 uv run --no-project scripts/check_python_comments.py
uv run --no-project --python 3.12 --with basedpyright==1.40.2 --with imageio-ffmpeg==0.8.2 --with numpy==2.5.5 --with pillow==13.0.0 \
  --with playwright==1.66.1 --with typing_extensions==4.16.0 basedpyright
