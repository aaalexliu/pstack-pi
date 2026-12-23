"""Checks that Recorder never keeps a film of the real screen when macOS mirrors it to the fake monitor.

It forces the mirror, which flips the resolution of the Mac's own screen, so run it in a Tart VM:

    runner/vm-slot run KEY -- sh additions/skills/proof-video/scripts/tart.sh tests/proof-video/mirror_check.py out

Exits 1 if any case fails. `out/film/proof.mp4` is the first case's film. A process that changes the displays no
longer sees changes others make, so each change and each look at the displays gets a new process.
"""

from __future__ import annotations

import ctypes
import os
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import proof_video

FAKE_MONITOR_VENDOR = 0xA9E7
CONFIGURE_FOR_SESSION = 1
quartz = ctypes.CDLL("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")


def displays() -> tuple[int | None, int | None]:
    """The fake monitor and the real screen."""
    ids, count = (ctypes.c_uint32 * 32)(), ctypes.c_uint32()
    quartz.CGGetOnlineDisplayList(32, ids, ctypes.byref(count))
    online = list(ids[: count.value])
    fake = [d for d in online if quartz.CGDisplayVendorNumber(d) == FAKE_MONITOR_VENDOR]
    real = [d for d in online if d not in fake]
    return next(iter(fake), None), next(iter(real), None)


def mirrored() -> bool:
    """Whether the fake monitor shows the real screen."""
    return bool(quartz.CGDisplayIsInMirrorSet(displays()[0]))


def mirror() -> None:
    """Waits for the fake monitor, then makes the real screen mirror it, as macOS did on its own."""
    while displays()[0] is None:
        time.sleep(0.05)
    fake, real = displays()
    if not mirrored():
        config = ctypes.c_void_p()
        quartz.CGBeginDisplayConfiguration(ctypes.byref(config))
        quartz.CGConfigureDisplayMirrorOfDisplay(config, real, fake)
        quartz.CGCompleteDisplayConfiguration(config, CONFIGURE_FOR_SESSION)


def start(command: str) -> subprocess.Popen[str]:
    """Runs one of this file's commands in a process group of its own."""
    me = [sys.executable, __file__, command]
    return subprocess.Popen(me, stdout=subprocess.PIPE, text=True, start_new_session=True)  # noqa: S603


def ask(command: str) -> str:
    """Runs one of this file's commands and returns what it prints."""
    return start(command).communicate()[0].strip()


results: list[bool] = []


def check(name: str, *, ok: bool) -> None:
    """Prints and keeps one case's result."""
    results.append(ok)
    print(("PASS" if ok else "FAIL"), name, flush=True)


def leave_drawing_to_tart_sh(_out: str | Path, **_flags: object) -> None:
    """Stands in for compose, which needs Pillow; tart.sh draws the film on the host."""


def mirror_as_the_monitor_appears() -> None:
    """Films with a mirror set once, as macOS did on alex-jxp."""
    mirroring = start("mirror")
    with proof_video.Recorder("film", 1280, 800) as r:
        r.chapter("The real screen was set to mirror this one")
        state = ask("state")
        time.sleep(3)
    mirroring.wait()
    check(f"mirror set as the monitor appears: filmed with the screens {state}", ok=state == "apart")


def mirror_that_comes_back() -> None:
    """Tries to film while something sets the mirror again each time it is turned off."""
    out = Path(tempfile.mkdtemp())
    filming = False
    mirroring = start("keep-mirroring")
    try:
        with proof_video.Recorder(out, 1280, 800):
            filming = True
    except SystemExit:
        pass
    os.killpg(mirroring.pid, signal.SIGKILL)
    check("mirror that comes back: stopped before filming", ok=not filming and not (out / "raw.mkv").exists())


def mirror_during_filming() -> None:
    """Sets the mirror again once filming has begun."""
    out = Path(tempfile.mkdtemp())
    stopped = False
    mirroring = start("mirror")
    try:
        with proof_video.Recorder(out, 1280, 800):
            mirroring.wait()
            ask("mirror")
            time.sleep(3)
    except SystemExit as stop:
        stopped = True
        print(stop, flush=True)
    check(
        "mirror turned off, then set again during filming: film deleted",
        ok=stopped and not (out / "raw.mkv").exists(),
    )


command = sys.argv[1] if len(sys.argv) > 1 else ""
if command == "mirror":
    mirror()
elif command == "keep-mirroring":
    while True:
        ask("mirror")
elif command == "state":
    print("mirrored" if mirrored() else "apart")
else:
    os.environ.pop("PROOF_VIDEO_SCREEN", None)
    proof_video.compose = leave_drawing_to_tart_sh
    mirror_as_the_monitor_appears()
    mirror_that_comes_back()
    mirror_during_filming()
    raise SystemExit(not all(results))
