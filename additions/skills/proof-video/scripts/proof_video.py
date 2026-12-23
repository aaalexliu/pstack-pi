"""Film a proof on a fake monitor, so steps run in real Mac apps without touching the screen a person uses.

    with Recorder("out") as r:
        page = r.chrome()
        r.chapter("Open the docs")
        page.goto("https://example.com")
        r.click(page.get_by_role("link"), "More information")

`out/proof.mp4` gets a chapter bar, a zoom to each click and typing target, a drawn cursor with a ripple on each
click, a label for typed text and a badge for each key pressed, with still waits cut, on a gradient background at
60 fps. `out/contact.png` holds a frame from each chapter and click. Run `python proof_video.py compose out
[--zoom 1] [--background none] ...` to draw them again from `out/raw.mkv` with other LOOK options.
With PROOF_VIDEO_SCREEN=main, as tart.sh sets inside a VM, it films the main display instead and leaves the drawing
to the host.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass, replace
from pathlib import Path
from typing import IO, TYPE_CHECKING, Any, AnyStr, Literal, NamedTuple, TypedDict, Union, cast

if TYPE_CHECKING:
    from collections.abc import Iterator

    from PIL import Image, ImageDraw, ImageFont
    from playwright.sync_api import Browser, Keyboard, Locator, Page, Playwright
    from typing_extensions import NotRequired


class Display(TypedDict):
    """The line vdisplay prints: where the filmed screen is and how tall its menu bar is, in points."""

    id: int
    x: int
    y: int
    w: int
    h: int
    screen: int
    menubar: int


class Look(TypedDict):
    """How compose draws the film; SKILL.md says what each option does."""

    zoom: float
    cursor: bool
    cut: bool
    keys: bool
    background: str
    padding: float
    fps: int


class Bounds(TypedDict):
    """A box on the screen, as agent-desktop and Playwright give it."""

    x: float
    y: float
    width: float
    height: float


class Window(TypedDict):
    """The part of an agent-desktop window that place() reads."""

    id: str


class Logged(TypedDict):
    """What every event in events.json has."""

    t: float
    end: NotRequired[float]


class LoggedChapter(Logged):
    """A chapter() call in events.json."""

    kind: Literal["chapter"]
    name: str


class LoggedClick(Logged):
    """A click() call in events.json."""

    kind: Literal["click"]
    x: float
    y: float


class LoggedTyping(Logged):
    """A type() call in events.json, with no place when nothing had the focus."""

    kind: Literal["type"]
    text: str
    x: NotRequired[float]
    y: NotRequired[float]


class LoggedKey(Logged):
    """A press() call in events.json."""

    kind: Literal["key"]
    key: str


LoggedEvent = Union[LoggedChapter, LoggedClick, LoggedTyping, LoggedKey]


class FilmLog(TypedDict):
    """The contents of events.json, with wall-clock times and places on the whole desktop."""

    display: Display
    stop: float
    look: NotRequired[dict[str, float | str]]
    events: list[LoggedEvent]


@dataclass(frozen=True)
class Event:
    """A step in seconds from the film's first frame, with its place from the film's top left below the menu bar."""

    t: float
    end: float


@dataclass(frozen=True)
class Chapter(Event):
    """The start of a chapter."""

    name: str


@dataclass(frozen=True)
class Click(Event):
    """A click and its target's centre."""

    x: float
    y: float


@dataclass(frozen=True)
class Typing(Event):
    """Typed text and the centre of the field that took it, if one had the focus."""

    text: str
    at: tuple[float, float] | None


@dataclass(frozen=True)
class KeyPress(Event):
    """A pressed key or combo."""

    key: str


class ChapterSpan(NamedTuple):
    """A chapter from its start to the next one's."""

    name: str
    start: float
    stop: float


class Focus(NamedTuple):
    """A point the camera zooms to between two times."""

    start: float
    stop: float
    x: float
    y: float


class View(NamedTuple):
    """What the camera shows: the top left corner in film points, and the zoom."""

    left: float
    top: float
    zoom: float


HERE = Path(__file__).resolve().parent
CAPTURE_FPS = 30
CURSOR_ARRIVES_BEFORE_CLICK_S = 0.6
RIPPLE_S = 0.7
BETWEEN_KEYS_S = 0.08
CHAPTER_BAR_PX = 56
ZOOM_HOLD_S = 1.2
CURSOR_GLIDE_S = 0.5
SCREEN_SHOWS_WINDOW_MOVE_AFTER_S = 0.5
LOOK: Look = {
    "zoom": 1.8,
    "cursor": True,
    "cut": True,
    "keys": True,
    "background": "sea",
    "padding": 0.04,
    "fps": 60,
}
GRADIENTS_TOP_LEFT_TO_BOTTOM_RIGHT = {
    "sea": ((22, 112, 150), (118, 200, 148)),
    "dusk": ((72, 60, 190), (236, 120, 150)),
    "slate": ((36, 40, 50), (80, 88, 104)),
}
FILM_CORNER_RADIUS_PX = 12
SHORTEST_CUT_STILL_S = 1.2
STILL_KEPT_EACH_SIDE_S = 0.3
NO_CUT_BEFORE_EVENT_S = 0.6
NO_CUT_AFTER_EVENT_S = 1.0
NO_CUT_BEFORE_FILM_END_S = 1.5
KEY_BADGES = {
    "enter": "⏎",
    "return": "⏎",
    "tab": "⇥",
    "escape": "esc",
    "backspace": "⌫",
    "delete": "⌦",
    "arrowup": "↑",
    "up": "↑",
    "arrowdown": "↓",
    "down": "↓",
    "arrowleft": "←",
    "left": "←",
    "arrowright": "→",
    "right": "→",
    "meta": "⌘",
    "cmd": "⌘",
    "command": "⌘",
    "control": "⌃",
    "ctrl": "⌃",
    "alt": "⌥",
    "option": "⌥",
    "shift": "⇧",
}


def _ffmpeg() -> str:
    """The ffmpeg that the imageio-ffmpeg wheel ships, linked only to macOS frameworks, so a fresh VM can run it."""
    import imageio_ffmpeg  # pyright: ignore[reportMissingTypeStubs]

    return imageio_ffmpeg.get_ffmpeg_exe()


def _ffmpeg_report(*args: str) -> str:
    """Runs ffmpeg and returns what it wrote to stderr."""
    command = [_ffmpeg(), "-hide_banner", *args]
    return subprocess.run(command, capture_output=True, text=True, check=False).stderr  # noqa: S603


def _pipe(stream: IO[AnyStr] | None) -> IO[AnyStr]:
    """A stream that Popen was given PIPE for, which its type still lets be None."""
    if stream is None:
        problem = "the process was started without this pipe"
        raise RuntimeError(problem)
    return stream


def _ended(pid: int, seconds: float) -> bool:
    """Waits up to `seconds` for the process to end, and says whether it did."""
    for _ in range(int(seconds * 10)):
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        time.sleep(0.1)
    return False


def _helper() -> Path:
    """Builds vdisplay.m on first use, cached by its hash."""
    source = HERE / "vdisplay.m"
    binary = Path.home() / ".cache/proof-video" / hashlib.sha256(source.read_bytes()).hexdigest()[:12] / "vdisplay"
    if not binary.exists():
        binary.parent.mkdir(parents=True, exist_ok=True)
        part = binary.with_suffix(".part")
        frameworks = ["-framework", "Foundation", "-framework", "CoreGraphics"]
        subprocess.run(["clang", "-fobjc-arc", *frameworks, str(source), "-o", str(part)], check=True)  # noqa: S603, S607
        part.rename(binary)
    return binary


class Recorder:
    """Adds a fake monitor, films only it, and logs chapters, clicks and typing with their times and places."""

    display: Display
    _monitor: subprocess.Popen[str]
    _film: subprocess.Popen[bytes]
    _playwright: Playwright
    _chrome_dir: Path
    _chrome_pid: int
    _temp_profile: bool

    def __init__(self, out: str | Path, width: int = 1440, height: int = 900, **look: float | str) -> None:
        unknown = set(look) - set(LOOK)
        if unknown:
            problem = f"Recorder has no option {', '.join(sorted(unknown))}; it takes {', '.join(LOOK)}"
            raise TypeError(problem)
        self.out = Path(out)
        self.size = (width, height)
        self.look = look
        self.events: list[dict[str, float | str]] = []
        self.page: Page | None = None
        self._chrome: Browser | None = None
        self.main = os.environ.get("PROOF_VIDEO_SCREEN") == "main"

    def __enter__(self) -> Recorder:
        self.out.mkdir(parents=True, exist_ok=True)
        args = ["main"] if self.main else [str(side) for side in self.size]
        self._monitor = subprocess.Popen([_helper(), *args], stdout=subprocess.PIPE, text=True)  # noqa: S603
        line = _pipe(self._monitor.stdout).readline()
        if not line:
            sys.exit(self._monitor.wait())
        self.display = json.loads(line)
        quiet = ["-hide_banner", "-loglevel", "error"]
        screen = ["-f", "avfoundation", "-capture_cursor", "0", "-framerate", str(CAPTURE_FPS), "-pixel_format", "nv12"]
        wall_clock = ["-use_wallclock_as_timestamps", "1", "-i", f"Capture screen {self.display['screen']}"]
        times_as_captured = ["-copyts", "-fps_mode", "passthrough"]
        h264 = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p"]
        self._film = subprocess.Popen(  # noqa: S603
            [_ffmpeg(), *quiet, *screen, *wall_clock, *times_as_captured, *h264, "-y", str(self.out / "raw.mkv")],
            stdin=subprocess.PIPE,
        )
        time.sleep(2)
        if self._film.poll() is not None:
            self._monitor.terminate()
            problem = "ffmpeg could not film the display; does this process have Screen Recording?"
            raise RuntimeError(problem)
        return self

    def __exit__(self, *exc: object) -> Literal[False]:
        time.sleep(1)
        stop = time.time()
        self._film.communicate(b"q", timeout=60)
        monitor_gone = not self.main and self._monitor.poll() is not None
        if monitor_gone:
            (self.out / "raw.mkv").unlink(missing_ok=True)
        try:
            if self._chrome:
                self._close_chrome()
        finally:
            self._monitor.terminate()
            self._monitor.wait()
            log = {"display": self.display, "stop": stop, "look": self.look, "events": self.events}
            (self.out / "events.json").write_text(json.dumps(log, indent=1))
        if monitor_gone:
            sys.exit("proof_video: deleted the film: the fake monitor went away, and ffmpeg then films the real screen")
        if not self.main:
            compose(self.out)
        return False

    def chapter(self, name: str) -> None:
        """Starts a chapter: a new block in the bar along the top of the video."""
        self._log("chapter", name=name)

    def click(self, target: Locator | str, label: str) -> None:
        """Moves the cursor to the target, then clicks it. `target` is a Playwright locator or an agent-desktop ref."""
        event = self._log("click", label=label, **self._centre(target))
        time.sleep(CURSOR_ARRIVES_BEFORE_CLICK_S)
        if isinstance(target, str):
            self.desktop("click", target)
        else:
            target.click()
        time.sleep(RIPPLE_S)
        event["end"] = time.time()

    def press(self, key: str, app: str | None = None) -> None:
        """Presses a key or combo and shows it as a badge.

        Without `app` it goes to the page as a Playwright key, such as "Enter" or "Meta+K". With `app` agent-desktop
        sends it to that app, as a combo such as "return" or "cmd+c".
        """
        event = self._log("key", key=key)
        if app:
            self.desktop("press", "--app", app, key)
        else:
            self._keyboard().press(key)
        event["end"] = time.time()

    def type(self, text: str, target: Locator | str | None = None) -> None:
        """Types text into a Playwright locator, an agent-desktop ref, or, with no target, the page's focus."""
        event = self._log("type", text=text, **self._centre(target))
        if isinstance(target, str):
            self.desktop("type", target, text)
        elif target is not None:
            target.press_sequentially(text, delay=BETWEEN_KEYS_S * 1000)
        else:
            self._keyboard().type(text, delay=BETWEEN_KEYS_S * 1000)
        event["end"] = time.time()

    def _keyboard(self) -> Keyboard:
        if self.page is None:
            problem = "there is no page to type into; call chrome() first"
            raise RuntimeError(problem)
        return self.page.keyboard

    def _centre(self, target: Locator | str | None) -> dict[str, float]:
        """The screen point at the centre of a locator, an agent-desktop ref, or the page's focused element."""
        if isinstance(target, str):
            bounds: Bounds = self.desktop("get", target, "--property", "bounds")["value"]
            return {"x": bounds["x"] + bounds["width"] / 2, "y": bounds["y"] + bounds["height"] / 2}
        if target is not None:
            target.scroll_into_view_if_needed()
            box = target.bounding_box()
            if box is None:
                problem = f"{target} is not visible, so it has no place on the screen"
                raise RuntimeError(problem)
            return _centre_on_screen(target.page, box["x"], box["y"], box["width"], box["height"])
        if self.page is None:
            return {}
        focused: Bounds | None = self.page.evaluate("""(() => { const e = document.activeElement;
                if (!e || e === document.body) return null;
                const r = e.getBoundingClientRect(); return {x: r.x, y: r.y, width: r.width, height: r.height}; })()""")
        if not focused:
            return {}
        return _centre_on_screen(self.page, focused["x"], focused["y"], focused["width"], focused["height"])

    def chrome(self, profile: str | Path | None = None) -> Page:
        """Opens Mac Chrome on the fake monitor without taking focus, and returns its Playwright page.

        With no `profile` it uses a new empty one. Pass a folder to keep a recording-only profile, signed in once.
        """
        from playwright.sync_api import sync_playwright

        self._temp_profile = profile is None
        self._chrome_dir = Path(tempfile.mkdtemp(prefix="proof-video-chrome-")) if profile is None else Path(profile)
        port_file = self._chrome_dir / "DevToolsActivePort"
        port_file.unlink(missing_ok=True)
        self._launch_chrome_with_no_window()
        for _ in range(300):
            if port_file.exists() and port_file.read_text().strip():
                break
            time.sleep(0.1)
        else:
            problem = "Chrome did not open its DevTools port within 30 s; a Gatekeeper or first-run prompt may hold it"
            raise RuntimeError(problem)
        port = port_file.read_text().split()[0]
        lock_host_and_pid = str((self._chrome_dir / "SingletonLock").readlink())
        self._chrome_pid = int(lock_host_and_pid.rsplit("-", 1)[1])
        self._playwright = sync_playwright().start()
        url = f"http://127.0.0.1:{port}"
        first_connection = self._chrome = self._playwright.chromium.connect_over_cdp(url)
        self._devtools("Target.createTarget", {"url": "about:blank", "newWindow": True, "background": not self.main})
        first_connection.close()
        connection_that_sees_the_new_page = self._chrome = self._playwright.chromium.connect_over_cdp(url)
        self.page = connection_that_sees_the_new_page.contexts[0].pages[0]
        return self.page

    def _launch_chrome_with_no_window(self) -> None:
        d = self.display
        subprocess.run(  # noqa: S603
            [  # noqa: S607
                "open",
                *([] if self.main else ["-g"]),
                "-n",
                "-a",
                "Google Chrome",
                "--args",
                f"--user-data-dir={self._chrome_dir}",
                "--remote-debugging-port=0",
                f"--window-position={d['x']},{d['y'] + d['menubar']}",
                f"--window-size={d['w']},{d['h'] - d['menubar']}",
                "--no-first-run",
                "--no-default-browser-check",
                "--use-mock-keychain",
                "--password-store=basic",
                "--test-type",
                "--no-startup-window",
            ],
            check=True,
        )

    def _devtools(self, method: str, params: dict[str, object] | None = None) -> None:
        """Sends one DevTools command to Chrome itself, not to a page."""
        if self._chrome is None:
            problem = "Chrome is not open; call chrome() first"
            raise RuntimeError(problem)
        self._chrome.new_browser_cdp_session().send(method, params)  # pyright: ignore[reportUnknownMemberType]

    def _close_chrome(self) -> None:
        chrome_ends_the_connection_as_it_closes = contextlib.suppress(Exception)
        with chrome_ends_the_connection_as_it_closes:
            self._devtools("Browser.close")
        self._playwright.stop()
        if self._temp_profile:
            self._wait_for_chrome_to_end()
            shutil.rmtree(self._chrome_dir)

    def _wait_for_chrome_to_end(self) -> None:
        if _ended(self._chrome_pid, 10):
            return
        os.kill(self._chrome_pid, signal.SIGKILL)
        if not _ended(self._chrome_pid, 5):
            problem = f"Chrome {self._chrome_pid} outlived SIGKILL, so its profile stays at {self._chrome_dir}"
            raise RuntimeError(problem)

    def desktop(self, *args: object) -> Any:  # noqa: ANN401
        """Runs one agent-desktop command and returns its `data`, or raises with its error."""
        words = [str(arg) for arg in args]
        run = subprocess.run(["agent-desktop", *words], capture_output=True, text=True, check=False)  # noqa: S603, S607
        reply: dict[str, Any] = json.loads(run.stdout or "{}")
        if not reply.get("ok"):
            problem = f"agent-desktop {' '.join(words)}: {reply.get('error') or run.stderr}"
            raise RuntimeError(problem)
        return reply["data"]

    def place(self, app: str) -> str:
        """Moves the app's first window onto the fake monitor, below its menu bar. Use a window of your own."""
        d = self.display
        for _ in range(50):
            windows: list[Window] = self.desktop("list-windows", "--app", app)
            if windows:
                break
            time.sleep(0.2)
        else:
            problem = f"{app} has no window to place"
            raise RuntimeError(problem)
        window = windows[0]["id"]
        self.desktop("move-window", "--window-id", window, f"--x={d['x'] + 40}", f"--y={d['y'] + d['menubar'] + 40}")
        time.sleep(SCREEN_SHOWS_WINDOW_MOVE_AFTER_S)
        return window

    def _log(self, kind: str, **fields: float | str) -> dict[str, float | str]:
        event = {"t": time.time(), "kind": kind, **fields}
        self.events.append(event)
        return event


def _centre_on_screen(page: Page, x: float, y: float, width: float, height: float) -> dict[str, float]:
    """The screen point at the centre of a box on the page."""
    corner: tuple[float, float] = page.evaluate("[screenX, screenY + outerHeight - innerHeight]")
    left, top = corner
    return {"x": left + x + width / 2, "y": top + y + height / 2}


def _on_film(event: LoggedEvent, display: Display, first_frame: float) -> Event:
    """Turns a logged event's wall-clock times and desktop place into the film's."""
    t = event["t"] - first_frame
    end = event.get("end", event["t"]) - first_frame
    if event["kind"] == "chapter":
        return Chapter(t, end, event["name"])
    if event["kind"] == "key":
        return KeyPress(t, end, event["key"])
    if event["kind"] == "click":
        return Click(t, end, *_place_on_film(event["x"], event["y"], display))
    at = _place_on_film(event["x"], event["y"], display) if "x" in event and "y" in event else None
    return Typing(t, end, event["text"], at)


def _place_on_film(x: float, y: float, display: Display) -> tuple[float, float]:
    return x - display["x"], y - display["y"] - display["menubar"]


def _cuts(out: Path, display: Display, events: list[Event], end: float) -> list[tuple[float, float]]:
    """The (start, end) spans of the film to cut: still stretches, outside any event, but for a margin at each side."""
    w, h, crop = display["w"], display["h"], display["menubar"]
    below_menu_bar = f"scale={w}:{h},crop={w}:{h - crop}:0:{crop}"
    freezes = f"freezedetect=n=0.0003:d={SHORTEST_CUT_STILL_S}"
    filters = f"fps={CAPTURE_FPS},{below_menu_bar},{freezes}"
    log = _ffmpeg_report("-nostats", "-i", str(out / "raw.mkv"), "-vf", filters, "-an", "-f", "null", "-")
    starts = [float(s) for s in re.findall(r"freeze_start: ([\d.]+)", log)]
    logged_ends = [float(s) for s in re.findall(r"freeze_end: ([\d.]+)", log)]
    ends_or_film_end = [*logged_ends, end]
    busy = sorted(
        [(e.t - NO_CUT_BEFORE_EVENT_S, e.end + NO_CUT_AFTER_EVENT_S) for e in events]
        + [(end - NO_CUT_BEFORE_FILM_END_S, end)]
    )
    cuts: list[tuple[float, float]] = []
    for still_start, still_end in zip(starts, ends_or_film_end):
        start = still_start
        for busy_start, busy_end in busy:
            if busy_start < still_end and busy_end > start:
                cuts.append((start, busy_start))
                start = busy_end
        cuts.append((start, still_end))
    return [(a + STILL_KEPT_EACH_SIDE_S, b - STILL_KEPT_EACH_SIDE_S) for a, b in cuts if b - a >= SHORTEST_CUT_STILL_S]


def _backdrop(name: str, size: tuple[int, int], window: tuple[int, int, int, int]) -> Image.Image:
    """The background image: a gradient or colour with the window's shadow on it."""
    from PIL import Image, ImageDraw, ImageFilter

    if name.startswith("#"):
        image = Image.new("RGB", size, name)
    elif name in GRADIENTS_TOP_LEFT_TO_BOTTOM_RIGHT:
        a, b = GRADIENTS_TOP_LEFT_TO_BOTTOM_RIGHT[name]
        ramp = Image.new("L", (2, 2))
        ramp.putdata([0, 128, 128, 255])
        mask = ramp.resize(size, Image.Resampling.BILINEAR)
        image = Image.composite(Image.new("RGB", size, b), Image.new("RGB", size, a), mask)
    else:
        names = ", ".join(GRADIENTS_TOP_LEFT_TO_BOTTOM_RIGHT)
        problem = f"background {name!r} is not none, a #rrggbb colour, or one of {names}"
        raise ValueError(problem)
    shadow = Image.new("L", size, 0)
    left, top, right, bottom = window
    ImageDraw.Draw(shadow).rounded_rectangle((left, top + 12, right, bottom + 12), FILM_CORNER_RADIUS_PX, fill=120)
    image.paste((0, 0, 0), (0, 0, *size), shadow.filter(ImageFilter.GaussianBlur(24)))
    return image


class Camera:
    """Where the view looks at time t: eases toward each click or typing target, zoomed in, and back out after it.

    A critically damped spring follows the target, so each move starts and ends gently, and a new target
    during a zoom pans to it instead of zooming out and in again.
    """

    STARTS_BEFORE_EVENT_S = 0.5
    SPRING_RATE = 5.0

    def __init__(self, focus: list[Focus], w: int, h: int, zoom: float) -> None:
        self.focus, self.w, self.h, self.zoom = focus, w, h, zoom
        self.state = [w / 2, h / 2, 1.0]
        self.speed = [0.0, 0.0, 0.0]
        self.last = (w / 2, h / 2)

    def step(self, t: float, dt: float) -> View:
        """Moves the spring on to time t and returns the view."""
        target = [*self.last, 1.0]
        for start, stop, x, y in self.focus:
            if start - self.STARTS_BEFORE_EVENT_S <= t < stop:
                self.last = (x, y)
                target = [x, y, self.zoom]
        for i in range(3):
            pull = self.SPRING_RATE**2 * (target[i] - self.state[i])
            self.speed[i] += (pull - 2 * self.SPRING_RATE * self.speed[i]) * dt
            self.state[i] += self.speed[i] * dt
        x, y, z = self.state
        z = max(z, 1.0)
        vw, vh = self.w / z, self.h / z
        return View(min(max(x - vw / 2, 0), self.w - vw), min(max(y - vh / 2, 0), self.h - vh), z)


class Cursor:
    """A drawn cursor that rests on the last click, glides to the next one and dips as it presses."""

    ARROW = ((0, 0), (0, 17), (4.2, 13.2), (7, 19.6), (10, 18.4), (7.3, 12.2), (12.6, 12.2))

    def __init__(self, clicks: list[Click], w: int, h: int) -> None:
        self.stops = [(c.t + CURSOR_ARRIVES_BEFORE_CLICK_S - 0.1, c.x, c.y) for c in clicks]
        self.home = (w / 2, h / 2)

    def at(self, t: float) -> tuple[float, float]:
        """The cursor's place on the film at time t."""
        x0, y0 = self.home
        left = 0.0
        for arrive, x, y in self.stops:
            go = max(left, arrive - CURSOR_GLIDE_S)
            if t < go:
                return x0, y0
            if t < arrive:
                k = (t - go) / (arrive - go)
                k = k * k * (3 - 2 * k)
                return x0 + (x - x0) * k, y0 + (y - y0) * k
            x0, y0, left = x, y, arrive + RIPPLE_S
        return x0, y0


@dataclass(frozen=True)
class Layout:
    """The canvas, and where the film and the chapter bar above it sit on it."""

    canvas: tuple[int, int]
    film: tuple[int, int]
    left: int
    top: int

    @property
    def bottom(self) -> int:
        """The film's bottom edge."""
        return self.top + self.film[1]

    @property
    def bar_top(self) -> float:
        """The chapter bar's top edge."""
        return (self.top - CHAPTER_BAR_PX) / 2

    def place(self, x: float, y: float, view: View) -> tuple[float, float]:
        """Where a point on the film lands on the canvas."""
        return self.left + (x - view.left) * view.zoom, self.top + (y - view.top) * view.zoom


def _lay_out(film: tuple[int, int], look: Look) -> Layout:
    w, h = film
    if look["background"] == "none":
        margin, top = 0, CHAPTER_BAR_PX
    else:
        margin = round(w * look["padding"])
        top = max(margin, CHAPTER_BAR_PX)
    return Layout((_even(w + 2 * margin), _even(top + h + margin)), film, margin, top)


def _even(side: int) -> int:
    return side + side % 2


def _backdrop_and_corners(background: str, layout: Layout) -> tuple[Image.Image, Image.Image | None]:
    """The canvas behind the film, and the mask that rounds the film's corners on it."""
    from PIL import Image, ImageDraw

    if background == "none":
        return Image.new("RGB", layout.canvas, (18, 18, 22)), None
    w, h = layout.film
    backdrop = _backdrop(background, layout.canvas, (layout.left, layout.top, layout.left + w, layout.bottom))
    corners = Image.new("L", layout.film, 0)
    ImageDraw.Draw(corners).rounded_rectangle((0, 0, w - 1, h - 1), FILM_CORNER_RADIUS_PX, fill=255)
    return backdrop, corners


def _font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    from PIL import ImageFont

    try:
        return ImageFont.truetype("/System/Library/Fonts/SFNS.ttf", size)
    except OSError:
        return ImageFont.load_default(size)


class Script:
    """The film's steps by kind, in seconds of the finished video."""

    def __init__(self, events: list[Event], end: float, *, show_keys: bool) -> None:
        self.end = end
        chapters = [e for e in events if isinstance(e, Chapter)]
        stops = [*[c.t for c in chapters[1:]], end]
        self.chapters = [ChapterSpan(c.name, c.t, stop) for c, stop in zip(chapters, stops)]
        self.clicks = [e for e in events if isinstance(e, Click)]
        self.typing = [e for e in events if isinstance(e, Typing)]
        self.keys = [e for e in events if isinstance(e, KeyPress)] if show_keys else []

    def focus(self) -> list[Focus]:
        """What the camera zooms to, and when."""
        click_s = CURSOR_ARRIVES_BEFORE_CLICK_S + RIPPLE_S + ZOOM_HOLD_S
        return sorted(
            [Focus(c.t, c.t + click_s, c.x, c.y) for c in self.clicks]
            + [Focus(e.t, e.end + ZOOM_HOLD_S, *e.at) for e in self.typing if e.at]
        )

    def still_times(self, rate: float) -> list[float]:
        """When contact.png takes a still: each chapter's start, click's landing, typing's end and key, and the end."""
        return sorted(
            [c.start + 0.8 for c in self.chapters]
            + [c.t + CURSOR_ARRIVES_BEFORE_CLICK_S + 0.1 for c in self.clicks]
            + [e.end + 0.3 for e in self.typing]
            + [e.t + 0.3 for e in self.keys]
            + [self.end - 2 / rate]
        )


class Overlay:
    """Draws the chapter bar, click ripples, cursor, typing labels and key badges onto a frame."""

    def __init__(self, script: Script, layout: Layout, cursor: Cursor | None) -> None:
        self.script, self.layout, self.cursor = script, layout, cursor
        self.big, self.small, self.badge = _font(20), _font(17), _font(34)

    def draw(self, frame: Image.Image, t: float, view: View) -> None:
        """Draws everything the video shows over the film at time t."""
        from PIL import ImageDraw

        g = ImageDraw.Draw(frame, "RGBA")
        self._chapter_bar(g, t)
        self._clicks(g, t, view)
        if self.cursor and not any(e.t <= t < e.end + 0.3 for e in self.script.typing):
            self._cursor(g, t, view, self.cursor)
        self._typing(g, t)
        self._keys(g, t)

    def _chapter_bar(self, g: ImageDraw.ImageDraw, t: float) -> None:
        chapters, top = self.script.chapters, self.layout.bar_top
        x, gap = self.layout.left + 12, 8
        usable = self.layout.film[0] - 24 - gap * max(len(chapters) - 1, 0)
        total = (self.script.end - chapters[0].start) if chapters else 1
        for i, (name, a, b) in enumerate(chapters):
            width = usable * (b - a) / total
            now = a <= t < b
            box = (x, top + 10, x + width, top + CHAPTER_BAR_PX - 10)
            g.rounded_rectangle(box, 8, fill=(70, 45, 45, 235) if now else (34, 34, 42, 190))
            if now:
                g.rounded_rectangle((x, box[1], x + width * (t - a) / (b - a), box[3]), 8, fill=(200, 60, 60))
            elif t >= b:
                g.rounded_rectangle(box, 8, fill=(95, 50, 50, 235))
            g.text(
                (x + 12, top + CHAPTER_BAR_PX / 2),
                f"{i + 1}  {name}",
                font=self.big if now else self.small,
                anchor="lm",
                fill=(255, 255, 255) if now else (190, 190, 200),
            )
            x += width + gap

    def _clicks(self, g: ImageDraw.ImageDraw, t: float, view: View) -> None:
        for c in self.script.clicks:
            cx, cy = self.layout.place(c.x, c.y, view)
            press = c.t + CURSOR_ARRIVES_BEFORE_CLICK_S
            if not self.cursor and c.t <= t < press:
                g.ellipse((cx - 18, cy - 18, cx + 18, cy + 18), outline=(235, 50, 50, 230), width=4)
            elif press <= t < press + RIPPLE_S:
                k = (t - press) / RIPPLE_S
                r = 14 + 34 * k
                g.ellipse((cx - r, cy - r, cx + r, cy + r), outline=(235, 50, 50, int(230 * (1 - k))), width=5)
                g.ellipse((cx - 10, cy - 10, cx + 10, cy + 10), fill=(235, 50, 50, int(160 * (1 - k))))

    def _cursor(self, g: ImageDraw.ImageDraw, t: float, view: View, cursor: Cursor) -> None:
        px, py = self.layout.place(*cursor.at(t), view)
        presses = [c.t + CURSOR_ARRIVES_BEFORE_CLICK_S for c in self.script.clicks]
        dip = max([1 - abs(t - press) / 0.15 for press in presses] + [0])
        size = 1.6 * view.zoom**0.5 * (1 - 0.25 * dip)
        shape = [(px + ax * size, py + ay * size) for ax, ay in cursor.ARROW]
        g.polygon([(sx + 1, sy + 2) for sx, sy in shape], fill=(0, 0, 0, 70))
        g.polygon(shape, fill=(0, 0, 0), outline=(255, 255, 255), width=2)

    def _typing(self, g: ImageDraw.ImageDraw, t: float) -> None:
        left, low = self.layout.left, self.layout.bottom
        for e in self.script.typing:
            if e.t <= t < e.end + 2:
                part = 1 if e.end <= e.t else min(1, (t - e.t) / (e.end - e.t))
                label = f"typing:  {e.text[: round(len(e.text) * part)]}"
                right = left + 16 + 24 + g.textlength(f"typing:  {e.text}", font=self.big) + 16
                g.rounded_rectangle((left + 16, low - 64, right, low - 20), 10, fill=(20, 20, 26, 220))
                g.text((left + 40, low - 42), label, font=self.big, anchor="lm", fill=(255, 255, 255))

    def _keys(self, g: ImageDraw.ImageDraw, t: float) -> None:
        middle, low = self.layout.left + self.layout.film[0] / 2, self.layout.bottom
        for e in self.script.keys:
            if e.t <= t < e.t + 1.2:
                fade = min(1, (t - e.t) / 0.1, (e.t + 1.2 - t) / 0.2)
                label = "".join(KEY_BADGES.get(k.lower(), k.upper() if len(k) == 1 else k) for k in e.key.split("+"))
                half = max(36, g.textlength(label, font=self.badge) / 2 + 24)
                box = (middle - half, low - 108, middle + half, low - 36)
                g.rounded_rectangle(box, 16, fill=(20, 20, 26, int(210 * fade)))
                white = (255, 255, 255, int(255 * fade))
                g.text((middle, low - 72), label, font=self.badge, anchor="mm", fill=white)


def _motion_blurred(film: Image.Image, before: View, view: View) -> Image.Image:
    """The film as the camera sees it, blurred by the camera's move since the last frame."""
    from PIL import Image

    w, h = film.size
    pan = max(abs(view.left - before.left), abs(view.top - before.top)) * view.zoom
    moved = pan + abs(view.zoom - before.zoom) * w / 2
    samples = min(8, 1 + int(moved / 4))
    parts: list[Image.Image] = []
    for i in range(samples):
        k = 1 - i / samples / 2
        x, y, z = (b + (v - b) * k for b, v in zip(before, view))
        box = (x, y, x + w / z, y + h / z)
        parts.append(film if z <= 1.001 else film.resize((w, h), Image.Resampling.BICUBIC, box=box))
    shot = parts[0]
    for count, part in enumerate(parts[1:], 2):
        shot = Image.blend(shot, part, 1 / count)
    return shot


USAGE = f"usage: proof_video.py compose OUT_DIR [--{' VALUE] [--'.join(LOOK)} VALUE]"


def _parse_flags(args: list[str]) -> dict[str, float | str]:
    """Turns `--zoom 1.5 --cursor false` into {"zoom": 1.5, "cursor": False}."""
    if len(args) % 2 or any(not a.startswith("--") or a[2:] not in LOOK for a in args[::2]):
        sys.exit(USAGE)
    flags: dict[str, float | str] = {}
    for name, value in zip(args[::2], args[1::2]):
        flags[name[2:]] = _number_bool_or_word(value)
    return flags


def _number_bool_or_word(value: str) -> float | str:
    try:
        return json.loads(value)
    except ValueError:
        return value


def compose(out: str | Path, **flags: float | str) -> None:
    """Draws the chapter bar, zoom, cursor, click ripples and typing labels onto out/raw.mkv as out/proof.mp4.

    Each LOOK option comes from `flags`, else from the Recorder, else LOOK.
    """
    out = Path(out)
    log: FilmLog = json.loads((out / "events.json").read_text())
    look = cast("Look", {**LOOK, **log.get("look", {}), **flags})
    display = log["display"]
    first_frame = _first_frame_time(out)
    events = [_on_film(e, display, first_frame) for e in log["events"]]
    end = log["stop"] - first_frame
    cuts = _cuts(out, display, events, end) if look["cut"] else []
    for a, b in cuts:
        print(f"cut {a:.1f}-{b:.1f} s, still and with no step")
    events = [replace(e, t=_after_cuts(e.t, cuts), end=_after_cuts(e.end, cuts)) for e in events]
    script = Script(events, _after_cuts(end, cuts), show_keys=look["keys"])
    frames, stills = _draw_video(out, display, script, look, cuts)
    if stills:
        _save_contact_sheet(stills, out / "contact.png")
    seconds = frames / look["fps"]
    print(f"{out / 'proof.mp4'}: {seconds:.1f} s, {len(script.chapters)} chapters, {len(script.clicks)} clicks")


def _first_frame_time(out: Path) -> float:
    """The wall-clock time of the film's first frame."""
    start = re.search(r"start: ([\d.]+)", _ffmpeg_report("-i", str(out / "raw.mkv")))
    if start is None:
        problem = f"ffmpeg found no start time in {out / 'raw.mkv'}"
        raise RuntimeError(problem)
    return float(start[1])


def _after_cuts(t: float, cuts: list[tuple[float, float]]) -> float:
    """Where a time on the film lands in the video, once the cuts are out."""
    return t - sum(min(max(t, a), b) - a for a, b in cuts)


def _draw_video(
    out: Path, display: Display, script: Script, look: Look, cuts: list[tuple[float, float]]
) -> tuple[int, list[Image.Image]]:
    """Draws out/proof.mp4, and returns its frame count and the stills for contact.png."""
    from PIL import Image

    w, h, crop, rate = display["w"], display["h"], display["menubar"], look["fps"]
    layout = _lay_out((w, h - crop), look)
    camera = Camera(script.focus(), *layout.film, look["zoom"])
    overlay = Overlay(script, layout, Cursor(script.clicks, *layout.film) if look["cursor"] else None)
    backdrop, corners = _backdrop_and_corners(look["background"], layout)
    decode, encode = _decoder(out, (w, h), rate), _encoder(out, layout.canvas, rate)
    still_times = script.still_times(rate)
    stills: list[Image.Image] = []
    frames = 0
    view = None
    for buf in _kept_frames(_pipe(decode.stdout), w * h * 3, rate, cuts):
        t = frames / rate
        frames += 1
        film = Image.frombytes("RGB", (w, h), buf).crop((0, crop, w, h))
        before, view = view, camera.step(t, 1 / rate)
        frame = backdrop.copy()
        frame.paste(_motion_blurred(film, before or view, view), (layout.left, layout.top), corners)
        overlay.draw(frame, t, view)
        _pipe(encode.stdin).write(frame.tobytes())
        if still_times and t >= still_times[0]:
            stills.append(frame.resize((frame.width // 2, frame.height // 2)))
            while still_times and t >= still_times[0]:
                still_times.pop(0)
    _pipe(encode.stdin).close()
    encode.wait()
    decode.wait()
    return frames, stills


def _kept_frames(film: IO[bytes], size: int, rate: int, cuts: list[tuple[float, float]]) -> Iterator[bytes]:
    """The film's raw frames of `size` bytes, without the ones in a cut."""
    count = 0
    while len(buf := film.read(size)) == size:
        if not any(a <= count / rate < b for a, b in cuts):
            yield buf
        count += 1


def _decoder(out: Path, size_in_points: tuple[int, int], rate: int) -> subprocess.Popen[bytes]:
    """Starts ffmpeg writing the film's raw frames to its stdout."""
    w, h = size_in_points
    film = ["-i", str(out / "raw.mkv"), "-vf", f"fps={rate},scale={w}:{h}"]
    command = [_ffmpeg(), "-v", "error", *film, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]
    return subprocess.Popen(command, stdout=subprocess.PIPE)  # noqa: S603


def _encoder(out: Path, size: tuple[int, int], rate: int) -> subprocess.Popen[bytes]:
    """Starts ffmpeg drawing out/proof.mp4 from the raw frames on its stdin."""
    w, h = size
    frames = ["-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{w}x{h}", "-r", str(rate), "-i", "-"]
    h264 = ["-c:v", "libx264", "-crf", "22", "-pix_fmt", "yuv420p", "-movflags", "+faststart"]
    command = [_ffmpeg(), "-v", "error", *frames, *h264, "-y", str(out / "proof.mp4")]
    return subprocess.Popen(command, stdin=subprocess.PIPE)  # noqa: S603


def _save_contact_sheet(stills: list[Image.Image], path: Path) -> None:
    from PIL import Image

    cols = min(3, len(stills))
    rows = (len(stills) + cols - 1) // cols
    sheet = Image.new("RGB", (cols * stills[0].width, rows * stills[0].height), (255, 255, 255))
    for i, still in enumerate(stills):
        sheet.paste(still, ((i % cols) * still.width, (i // cols) * still.height))
    sheet.save(path)


if __name__ == "__main__":
    if len(sys.argv) < 3 or sys.argv[1] != "compose":
        sys.exit(USAGE)
    compose(sys.argv[2], **_parse_flags(sys.argv[3:]))
