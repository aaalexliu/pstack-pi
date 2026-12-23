"""Checks that Recorder.chrome() leaves no temp profile behind and keeps a kept one. Needs a Mac with Chrome.

Opens Chrome on the screen at 0,0 in the background, so run it under the runner's screen-lock:

    PYTHONPATH=additions/skills/proof-video/scripts uv run --with playwright python tests/proof-video/profile_check.py

Exits 1 if any case fails.
"""

from __future__ import annotations

import os
import shutil
import signal
import tempfile
import time
from pathlib import Path
from typing import NoReturn

from proof_video import Recorder


class ChromeOnly(Recorder):
    """A Recorder that opens Chrome with no monitor and no film, so it writes nothing to its out folder."""

    def __init__(self, profile: Path | None = None) -> None:
        super().__init__("unused")
        self.display = {"id": 0, "x": 0, "y": 0, "w": 800, "h": 600, "screen": 0, "menubar": 0}
        self.chrome(profile)
        self.folder = self._chrome_dir
        self.pid = int(str((self.folder / "SingletonLock").readlink()).rsplit("-", 1)[1])

    def close(self) -> None:
        """Closes Chrome as leaving the Recorder does."""
        self._close_chrome()

    def quit_chrome(self) -> None:
        """Ends Chrome without telling the Recorder."""
        self._devtools("Browser.close")
        self.wait_until_dead()

    def make_chrome_ignore_close(self) -> None:
        """Makes the Recorder's request to close Chrome fail."""
        if self._chrome is None:
            problem = "Chrome is not open"
            raise RuntimeError(problem)

        def stuck() -> NoReturn:
            problem = "Chrome does not answer"
            raise RuntimeError(problem)

        self._chrome.new_browser_cdp_session = stuck

    def alive(self) -> bool:
        """Whether Chrome's process still runs."""
        try:
            os.kill(self.pid, 0)
        except ProcessLookupError:
            return False
        return True

    def wait_until_dead(self) -> None:
        """Waits for Chrome's process to end."""
        while self.alive():
            time.sleep(0.1)


results: list[bool] = []


def check(name: str, *, ok: bool) -> None:
    """Prints and keeps one case's result."""
    results.append(ok)
    print(("PASS" if ok else "FAIL"), name, flush=True)


for i in range(10):
    r = ChromeOnly()
    r.close()
    time.sleep(10)
    check(f"temp profile run {i + 1}: no folder 10 s after close", ok=not r.folder.exists())

kept = Path(tempfile.mkdtemp()) / "proof-video-chrome-signed-in"
r = ChromeOnly(kept)
r.close()
check("kept profile stays", ok=kept.exists())
r.wait_until_dead()
shutil.rmtree(kept.parent)

r = ChromeOnly()
r.quit_chrome()
r.close()
time.sleep(10)
check("Chrome closed before teardown: no folder 10 s later", ok=not r.folder.exists())

r = ChromeOnly()
r.make_chrome_ignore_close()
r.close()
check("Chrome that does not close: gone before its folder is removed", ok=not r.alive() and not r.folder.exists())
if r.alive():
    os.kill(r.pid, signal.SIGKILL)
    time.sleep(2)
    shutil.rmtree(r.folder, ignore_errors=True)

raise SystemExit(not all(results))
