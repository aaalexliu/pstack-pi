"""Checks that Recorder.chrome() leaves no temp profile behind and keeps a kept one. Needs a Mac with Chrome.

Opens Chrome on the screen at 0,0 in the background, so run it under the runner's screen-lock:

    PYTHONPATH=additions/skills/proof-video/scripts uv run --with playwright python tests/proof-video/profile_check.py

Exits 1 if any case fails.
"""
import os
import shutil
import signal
import tempfile
import time
from pathlib import Path

from proof_video import Recorder


def opened(profile=None):
    r = Recorder("unused")  # chrome() and _close_chrome() write nothing to the out folder
    r.display = {"x": 0, "y": 0, "w": 800, "h": 600, "menubar": 0}
    r.chrome(profile)
    pid = int(os.readlink(r._chrome_dir / "SingletonLock").rsplit("-", 1)[1])
    return r, pid


def alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False


failures = 0


def check(name, ok):
    global failures
    failures += not ok
    print(("PASS" if ok else "FAIL"), name, flush=True)


for i in range(10):
    r, _ = opened()
    r._close_chrome()
    time.sleep(10)
    check(f"temp profile run {i + 1}: no folder 10 s after close", not r._chrome_dir.exists())

kept = Path(tempfile.mkdtemp()) / "proof-video-chrome-signed-in"
r, pid = opened(str(kept))
r._close_chrome()
check("kept profile stays", kept.exists())
while alive(pid):
    time.sleep(0.1)
shutil.rmtree(kept.parent)

r, pid = opened()
r._chrome.new_browser_cdp_session().send("Browser.close")
while alive(pid):
    time.sleep(0.1)
r._close_chrome()
time.sleep(10)
check("Chrome closed before teardown: no folder 10 s later", not r._chrome_dir.exists())

r, pid = opened()


def stuck():
    raise RuntimeError("Chrome does not answer")


r._chrome.new_browser_cdp_session = stuck
r._close_chrome()
check("Chrome that does not close: gone before its folder is removed", not alive(pid) and not r._chrome_dir.exists())
if alive(pid):
    os.kill(pid, signal.SIGKILL)
    time.sleep(2)
    shutil.rmtree(r._chrome_dir, ignore_errors=True)

raise SystemExit(failures > 0)
