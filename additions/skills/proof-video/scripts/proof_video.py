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
from pathlib import Path

HERE = Path(__file__).resolve().parent
FPS = 30
LEAD = 0.6  # the cursor reaches a click's target this long before the click lands
PULSE = 0.7  # then grows and fades for this long
TYPE_DELAY = 0.08  # seconds between typed keys
BAR = 56  # height of the chapter bar above the frame
HOLD = 1.2  # the zoom stays on a target this long after its click or typing ends
GLIDE = 0.5  # the drawn cursor takes this long to move to the next click
# How compose draws the film. Recorder(...) and `compose --name value` set them.
LOOK = {
    "zoom": 1.8,  # how far the view zooms in on each click and typing target; 1 turns it off
    "cursor": True,  # draw a cursor that glides between clicks and hides while typing
    "cut": True,  # cut stretches where the screen stays still and nothing happens, such as waits for a page
    "keys": True,  # show each r.press key as a badge
    "background": "sea",  # behind the film: a name from BACKGROUNDS, a "#rrggbb" colour, or "none" for no frame
    "padding": 0.04,  # the background's margin around the film, as a share of its width
    "fps": 60,  # frames a second in proof.mp4; the zoom and cursor move at this rate
}
# Two-colour gradients, top left to bottom right.
BACKGROUNDS = {"sea": ((22, 112, 150), (118, 200, 148)), "dusk": ((72, 60, 190), (236, 120, 150)),
               "slate": ((36, 40, 50), (80, 88, 104))}
RADIUS = 12  # the film's rounded corners on a background
STILL = 1.2  # a still stretch this long or longer gets cut
KEEP = 0.3  # a cut keeps this much of the still stretch on each side
BUSY = (0.6, 1.0)  # no cut comes this close before or after an event
LAST = 1.5  # nor this close to the end, so the last frame stays on screen
# How a key badge shows each key name that Playwright or agent-desktop takes.
KEYS = {"enter": "⏎", "return": "⏎", "tab": "⇥", "escape": "esc", "backspace": "⌫", "delete": "⌦",
        "arrowup": "↑", "up": "↑", "arrowdown": "↓", "down": "↓", "arrowleft": "←", "left": "←",
        "arrowright": "→", "right": "→", "meta": "⌘", "cmd": "⌘", "command": "⌘", "control": "⌃",
        "ctrl": "⌃", "alt": "⌥", "option": "⌥", "shift": "⇧"}


def _ffmpeg():
    """The ffmpeg that the imageio-ffmpeg wheel ships, linked only to macOS frameworks, so a fresh VM can run it."""
    import imageio_ffmpeg

    return imageio_ffmpeg.get_ffmpeg_exe()


def _ended(pid, seconds):
    """Waits up to `seconds` for the process to end, and says whether it did."""
    for _ in range(int(seconds * 10)):
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        time.sleep(0.1)
    return False


def _helper():
    """Builds vdisplay.m on first use, cached by its hash."""
    source = HERE / "vdisplay.m"
    binary = Path.home() / ".cache/proof-video" / hashlib.sha256(source.read_bytes()).hexdigest()[:12] / "vdisplay"
    if not binary.exists():
        binary.parent.mkdir(parents=True, exist_ok=True)
        part = binary.with_suffix(".part")
        subprocess.run(["clang", "-fobjc-arc", "-framework", "Foundation", "-framework", "CoreGraphics",
                        str(source), "-o", str(part)], check=True)
        part.rename(binary)
    return binary


class Recorder:
    """Adds a fake monitor, films only it, and logs chapters, clicks and typing with their times and places."""

    def __init__(self, out, width=1440, height=900, **look):
        unknown = set(look) - set(LOOK)
        if unknown:
            raise TypeError(f"Recorder has no option {', '.join(sorted(unknown))}; it takes {', '.join(LOOK)}")
        self.out = Path(out)
        self.size = (width, height)
        self.look = look
        self.events = []
        self.page = None
        self._chrome = None
        # Inside a VM the whole screen is the proof's own, so no fake monitor is needed.
        self.main = os.environ.get("PROOF_VIDEO_SCREEN") == "main"

    def __enter__(self):
        self.out.mkdir(parents=True, exist_ok=True)
        args = ["main"] if self.main else map(str, self.size)
        self._monitor = subprocess.Popen([_helper(), *args], stdout=subprocess.PIPE, text=True)
        line = self._monitor.stdout.readline()
        if not line:
            raise RuntimeError("vdisplay could not find or add the display to film")
        self.display = json.loads(line)
        # Each frame keeps the wall time it was captured, so compose can place every event on the film exactly.
        self._film = subprocess.Popen(
            [_ffmpeg(), "-hide_banner", "-loglevel", "error", "-f", "avfoundation", "-capture_cursor", "0",
             "-framerate", str(FPS), "-pixel_format", "nv12", "-use_wallclock_as_timestamps", "1",
             "-i", f"Capture screen {self.display['screen']}", "-copyts", "-fps_mode", "passthrough",
             "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
             "-y", str(self.out / "raw.mkv")], stdin=subprocess.PIPE)
        time.sleep(2)
        if self._film.poll() is not None:
            self._monitor.terminate()
            raise RuntimeError("ffmpeg could not film the display; does this process have Screen Recording?")
        return self

    def __exit__(self, *exc):
        time.sleep(1)
        stop = time.time()
        self._film.communicate(b"q", timeout=60)
        try:
            if self._chrome:
                self._close_chrome()
        finally:
            self._monitor.terminate()
            self._monitor.wait()
            (self.out / "events.json").write_text(json.dumps(
                {"display": self.display, "stop": stop, "look": self.look, "events": self.events}, indent=1))
        if not self.main:
            compose(self.out)
        return False

    # Steps

    def chapter(self, name):
        """Starts a chapter: a new block in the bar along the top of the video."""
        self._log("chapter", name=name)

    def click(self, target, label):
        """Moves the cursor to the target, then clicks it. `target` is a Playwright locator or an agent-desktop ref."""
        event = self._log("click", label=label, **self._centre(target))
        time.sleep(LEAD)
        if isinstance(target, str):
            self.desktop("click", target)
        else:
            target.click()
        time.sleep(PULSE)
        event["end"] = time.time()

    def press(self, key, app=None):
        """Presses a key or combo and shows it as a badge.

        Without `app` it goes to the page as a Playwright key, such as "Enter" or "Meta+K". With `app` agent-desktop
        sends it to that app, as a combo such as "return" or "cmd+c".
        """
        event = self._log("key", key=key)
        if app:
            self.desktop("press", "--app", app, key)
        else:
            self.page.keyboard.press(key)
        event["end"] = time.time()

    def type(self, text, target=None):
        """Types text into a Playwright locator, an agent-desktop ref, or, with no target, the page's focus."""
        event = self._log("type", text=text, **self._centre(target))
        if isinstance(target, str):
            self.desktop("type", target, text)
        elif target is not None:
            target.press_sequentially(text, delay=TYPE_DELAY * 1000)
        else:
            self.page.keyboard.type(text, delay=TYPE_DELAY * 1000)
        event["end"] = time.time()

    def _centre(self, target):
        """The screen point at the centre of a locator, an agent-desktop ref, or the page's focused element."""
        if isinstance(target, str):
            b = self.desktop("get", target, "--property", "bounds")["value"]
            return {"x": b["x"] + b["width"] / 2, "y": b["y"] + b["height"] / 2}
        if target is not None:
            target.scroll_into_view_if_needed()
            page, b = target.page, target.bounding_box()
        else:
            page = self.page
            b = page and page.evaluate("""(() => { const e = document.activeElement;
                if (!e || e === document.body) return null;
                const r = e.getBoundingClientRect(); return {x: r.x, y: r.y, width: r.width, height: r.height}; })()""")
            if not b:
                return {}  # nothing focused that the zoom could follow
        left, top = page.evaluate("[screenX, screenY + outerHeight - innerHeight]")
        return {"x": left + b["x"] + b["width"] / 2, "y": top + b["y"] + b["height"] / 2}

    # Apps on the fake monitor

    def chrome(self, profile=None):
        """Opens Mac Chrome on the fake monitor without taking focus, and returns its Playwright page.

        With no `profile` it uses a new empty one. Pass a folder to keep a recording-only profile, signed in once.
        """
        from playwright.sync_api import sync_playwright

        self._temp_profile = profile is None
        self._chrome_dir = Path(tempfile.mkdtemp(prefix="proof-video-chrome-")) if self._temp_profile else Path(profile)
        port_file = self._chrome_dir / "DevToolsActivePort"
        port_file.unlink(missing_ok=True)
        d = self.display
        # Chrome makes itself the front app when it opens a window at launch, and the person at the Mac would type
        # into it. So it starts with no window, and the window opens through DevTools in the background. In a VM
        # nobody else types, and the window comes to the front so the film shows it.
        subprocess.run(["open", *([] if self.main else ["-g"]), "-n", "-a", "Google Chrome", "--args", f"--user-data-dir={self._chrome_dir}",
                        "--remote-debugging-port=0", f"--window-position={d['x']},{d['y'] + d['menubar']}",
                        f"--window-size={d['w']},{d['h'] - d['menubar']}", "--no-first-run",
                        "--no-default-browser-check", "--use-mock-keychain", "--password-store=basic",
                        "--test-type", "--no-startup-window"], check=True)
        for _ in range(300):
            if port_file.exists() and port_file.read_text().strip():
                break
            time.sleep(0.1)
        else:
            raise RuntimeError("Chrome did not open its DevTools port within 30 s; a Gatekeeper or first-run prompt may hold it")
        port = port_file.read_text().split()[0]
        # The profile's lock names Chrome's process as "<host>-<pid>".
        self._chrome_pid = int(os.readlink(self._chrome_dir / "SingletonLock").rsplit("-", 1)[1])
        self._playwright = sync_playwright().start()
        url = f"http://127.0.0.1:{port}"
        self._chrome = self._playwright.chromium.connect_over_cdp(url)
        self._chrome.new_browser_cdp_session().send(
            "Target.createTarget", {"url": "about:blank", "newWindow": True, "background": not self.main})
        # Playwright does not pick up a page made through a raw DevTools session, but it finds it on a new connection.
        self._chrome.close()
        self._chrome = self._playwright.chromium.connect_over_cdp(url)
        self.page = self._chrome.contexts[0].pages[0]
        return self.page

    def _close_chrome(self):
        try:
            self._chrome.new_browser_cdp_session().send("Browser.close")
        except Exception:
            pass  # Chrome ends the connection as it closes.
        self._playwright.stop()
        if not self._temp_profile:
            return
        # Chrome writes the profile until its process ends, even after it removes the lock, so remove it after that.
        if not _ended(self._chrome_pid, 10):
            os.kill(self._chrome_pid, signal.SIGKILL)
            if not _ended(self._chrome_pid, 5):
                raise RuntimeError(f"Chrome {self._chrome_pid} outlived SIGKILL, so its profile stays at {self._chrome_dir}")
        shutil.rmtree(self._chrome_dir)

    def desktop(self, *args):
        """Runs one agent-desktop command and returns its `data`, or raises with its error."""
        run = subprocess.run(["agent-desktop", *map(str, args)], capture_output=True, text=True)
        reply = json.loads(run.stdout or "{}")
        if not reply.get("ok"):
            raise RuntimeError(f"agent-desktop {' '.join(map(str, args))}: {reply.get('error') or run.stderr}")
        return reply["data"]

    def place(self, app):
        """Moves the app's first window onto the fake monitor, below its menu bar. Use a window of your own."""
        d = self.display
        for _ in range(50):
            windows = self.desktop("list-windows", "--app", app)
            if windows:
                break
            time.sleep(0.2)
        else:
            raise RuntimeError(f"{app} has no window to place")
        self.desktop("move-window", "--window-id", windows[0]["id"], f"--x={d['x'] + 40}",
                     f"--y={d['y'] + d['menubar'] + 40}")
        time.sleep(0.5)  # the screen shows the move a moment after agent-desktop confirms it
        return windows[0]["id"]

    def _log(self, kind, **fields):
        event = {"t": time.time(), "kind": kind, **fields}
        self.events.append(event)
        return event


def _cuts(out, w, h, crop, events, end):
    """The (start, end) spans of the film to cut: still stretches, outside any event, but for KEEP s at each side."""
    # freezedetect finds stretches where the film below the menu bar barely changes; a blinking caret or a
    # loading spinner stays under its threshold, and a toast or a changed word does not.
    log = subprocess.run([_ffmpeg(), "-hide_banner", "-nostats", "-i", str(out / "raw.mkv"), "-vf",
                          f"fps={FPS},scale={w}:{h},crop={w}:{h - crop}:0:{crop},freezedetect=n=0.0003:d={STILL}",
                          "-an", "-f", "null", "-"], capture_output=True, text=True).stderr
    starts = [float(s) for s in re.findall(r"freeze_start: ([\d.]+)", log)]
    ends = [float(s) for s in re.findall(r"freeze_end: ([\d.]+)", log)] + [end]  # a still last stretch has no end
    busy = sorted([(e["t"] - BUSY[0], e["end"] + BUSY[1]) for e in events] + [(end - LAST, end)])
    cuts = []
    for a, b in zip(starts, ends):
        for x, y in busy:
            if x < b and y > a:
                cuts.append((a, x))
                a = y
        cuts.append((a, b))
    return [(a + KEEP, b - KEEP) for a, b in cuts if b - a >= STILL]


def _backdrop(name, size, window):
    """The background image: a gradient or colour with the window's shadow on it."""
    from PIL import Image, ImageDraw, ImageFilter

    if name.startswith("#"):
        image = Image.new("RGB", size, name)
    elif name in BACKGROUNDS:
        a, b = BACKGROUNDS[name]
        ramp = Image.new("L", (2, 2))
        ramp.putdata([0, 128, 128, 255])
        image = Image.composite(Image.new("RGB", size, b), Image.new("RGB", size, a), ramp.resize(size, Image.BILINEAR))
    else:
        raise ValueError(f"background {name!r} is not none, a #rrggbb colour, or one of {', '.join(BACKGROUNDS)}")
    shadow = Image.new("L", size, 0)
    left, top, right, bottom = window
    ImageDraw.Draw(shadow).rounded_rectangle((left, top + 12, right, bottom + 12), RADIUS, fill=120)
    image.paste((0, 0, 0), (0, 0, *size), shadow.filter(ImageFilter.GaussianBlur(24)))
    return image


class Camera:
    """Where the view looks at time t: eases toward each click or typing target, zoomed in, and back out after it.

    A critically damped spring follows the target, so each move starts and ends gently, and a new target
    during a zoom pans to it instead of zooming out and in again.
    """

    AHEAD = 0.5  # the view starts moving this long before the event, so it has arrived when the click lands
    STIFF = 5.0  # the spring's rate; it settles in about 0.9 s

    def __init__(self, focus, w, h, zoom):
        self.focus, self.w, self.h, self.zoom = focus, w, h, zoom
        self.state = [w / 2, h / 2, 1.0]
        self.speed = [0.0, 0.0, 0.0]
        self.last = (w / 2, h / 2)

    def step(self, t, dt):
        """Moves the spring on to time t and returns the view as (left, top, zoom) in film points."""
        target = [*self.last, 1.0]
        for start, stop, x, y in self.focus:
            if start - self.AHEAD <= t < stop:
                self.last = (x, y)
                target = [x, y, self.zoom]
        for i in range(3):
            self.speed[i] += (self.STIFF ** 2 * (target[i] - self.state[i]) - 2 * self.STIFF * self.speed[i]) * dt
            self.state[i] += self.speed[i] * dt
        x, y, z = self.state
        z = max(z, 1.0)
        vw, vh = self.w / z, self.h / z
        return min(max(x - vw / 2, 0), self.w - vw), min(max(y - vh / 2, 0), self.h - vh), z


class Cursor:
    """A drawn cursor that rests on the last click, glides to the next one and dips as it presses."""

    def __init__(self, clicks, w, h):
        self.stops = [(c["t"] + LEAD - 0.1, c["x"], c["y"]) for c in clicks]
        self.home = (w / 2, h / 2)

    def at(self, t):
        x0, y0 = self.home
        left = 0.0
        for arrive, x, y in self.stops:
            go = max(left, arrive - GLIDE)
            if t < go:
                return x0, y0
            if t < arrive:
                k = (t - go) / (arrive - go)
                k = k * k * (3 - 2 * k)
                return x0 + (x - x0) * k, y0 + (y - y0) * k
            x0, y0, left = x, y, arrive + PULSE
        return x0, y0


ARROW = [(0, 0), (0, 17), (4.2, 13.2), (7, 19.6), (10, 18.4), (7.3, 12.2), (12.6, 12.2)]


USAGE = f"usage: proof_video.py compose OUT_DIR [--{' VALUE] [--'.join(LOOK)} VALUE]"


def _parse_flags(args):
    """Turns `--zoom 1.5 --cursor false` into {"zoom": 1.5, "cursor": False}."""
    if len(args) % 2 or any(not a.startswith("--") or a[2:] not in LOOK for a in args[::2]):
        sys.exit(USAGE)
    flags = {}
    for name, value in zip(args[::2], args[1::2]):
        try:
            flags[name[2:]] = json.loads(value)
        except ValueError:
            flags[name[2:]] = value  # a word such as a background name
    return flags


def compose(out, **flags):
    """Draws the chapter bar, zoom, cursor, click ripples and typing labels onto out/raw.mkv as out/proof.mp4.

    Each LOOK option comes from `flags`, else from the Recorder, else LOOK.
    """
    from PIL import Image, ImageDraw, ImageFont

    out = Path(out)
    log = json.loads((out / "events.json").read_text())
    look = {**LOOK, **log.get("look", {}), **flags}
    d = log["display"]
    w, h, crop = d["w"], d["h"], d["menubar"]
    hc = h - crop  # the film below the macOS menu bar
    probe = subprocess.run([_ffmpeg(), "-hide_banner", "-i", str(out / "raw.mkv")], capture_output=True, text=True).stderr
    first = float(re.search(r"start: ([\d.]+)", probe)[1])  # wall time of the first frame
    # Times count from the first frame; places count from the top left of the film below the menu bar.
    events = [{**e, "t": e["t"] - first, "end": e.get("end", e["t"]) - first,
               **({"x": e["x"] - d["x"], "y": e["y"] - d["y"] - crop} if "x" in e else {})} for e in log["events"]]
    end = log["stop"] - first
    cuts = _cuts(out, w, h, crop, events, end) if look["cut"] else []
    for a, b in cuts:
        print(f"cut {a:.1f}-{b:.1f} s, still and with no step")

    def shift(t):
        """Where a time on the film lands in the video, once the cuts are out."""
        return t - sum(min(max(t, a), b) - a for a, b in cuts)

    events = [{**e, "t": shift(e["t"]), "end": shift(e["end"])} for e in events]
    end = shift(end)
    chapters = [e for e in events if e["kind"] == "chapter"]
    spans = [(c["name"], c["t"], chapters[i + 1]["t"] if i + 1 < len(chapters) else end) for i, c in enumerate(chapters)]
    clicks = [e for e in events if e["kind"] == "click"]
    typing = [e for e in events if e["kind"] == "type"]
    keys = [e for e in events if e["kind"] == "key"] if look["keys"] else []
    focus = sorted([(c["t"], c["t"] + LEAD + PULSE + HOLD, c["x"], c["y"]) for c in clicks]
                   + [(e["t"], e["end"] + HOLD, e["x"], e["y"]) for e in typing if "x" in e])
    camera = Camera(focus, w, hc, look["zoom"])
    cursor = Cursor(clicks, w, hc) if look["cursor"] else None

    def font(size):
        try:
            return ImageFont.truetype("/System/Library/Fonts/SFNS.ttf", size)
        except OSError:
            return ImageFont.load_default(size)

    big, small, badge = font(20), font(17), font(34)
    rate = look["fps"]
    # The film sits at (ox, oy) on a canvas of W x H, with the chapter bar in the band above it. x264's yuv420p needs
    # an even width and height, so an odd one gets one more pixel of margin.
    if look["background"] == "none":
        ox, oy = 0, BAR
        W, H = w + w % 2, oy + hc + (oy + hc) % 2
        backdrop, corners = Image.new("RGB", (W, H), (18, 18, 22)), None
    else:
        pad = round(w * look["padding"])
        ox, oy = pad, max(pad, BAR)
        W, H = w + 2 * pad + w % 2, oy + hc + pad + (oy + hc + pad) % 2
        backdrop = _backdrop(look["background"], (W, H), (ox, oy, ox + w, oy + hc))
        corners = Image.new("L", (w, hc), 0)
        ImageDraw.Draw(corners).rounded_rectangle((0, 0, w - 1, hc - 1), RADIUS, fill=255)
    low = oy + hc  # the film's bottom edge on the canvas
    top = (oy - BAR) / 2  # the chapter bar's top
    # fps= turns the film's wall-clock frame times into a steady rate from its first frame, and scale= brings a
    # Retina film down to the points the event positions use.
    decode = subprocess.Popen([_ffmpeg(), "-v", "error", "-i", str(out / "raw.mkv"), "-vf", f"fps={rate},scale={w}:{h}",
                               "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], stdout=subprocess.PIPE)
    encode = subprocess.Popen([_ffmpeg(), "-v", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}",
                               "-r", str(rate), "-i", "-", "-c:v", "libx264", "-crf", "22", "-pix_fmt", "yuv420p",
                               "-movflags", "+faststart", "-y", str(out / "proof.mp4")], stdin=subprocess.PIPE)
    # A still from each chapter's start, each click's landing, the end of each typing, and the last frame.
    stills = sorted([c["t"] + 0.8 for c in chapters] + [c["t"] + LEAD + 0.1 for c in clicks]
                    + [e["end"] + 0.3 for e in typing] + [e["t"] + 0.3 for e in keys] + [end - 2 / rate])
    kept = []
    n = 0
    view = None
    shot_at = 0  # the film's frame count
    while len(buf := decode.stdout.read(w * h * 3)) == w * h * 3:
        shot_at += 1
        if any(a <= (shot_at - 1) / rate < b for a, b in cuts):
            continue
        t = n / rate
        n += 1
        film = Image.frombytes("RGB", (w, h), buf).crop((0, crop, w, h))
        before, view = view, camera.step(t, 1 / rate)
        before = before or view
        # Motion blur: while the view moves, average the film seen from points along the second half of the move
        # since the last frame, as a film camera's half-open shutter would.
        moved = max(abs(view[0] - before[0]), abs(view[1] - before[1])) * view[2] + abs(view[2] - before[2]) * w / 2
        samples = min(8, 1 + int(moved / 4))
        shot = None
        for i in range(samples):
            k = 1 - i / samples / 2
            x0, y0, z = (b + (v - b) * k for b, v in zip(before, view))
            part = film if z <= 1.001 else film.resize((w, hc), Image.BICUBIC, box=(x0, y0, x0 + w / z, y0 + hc / z))
            shot = part if shot is None else Image.blend(shot, part, 1 / (i + 1))
        x0, y0, z = view

        def place(x, y):
            return ox + (x - x0) * z, oy + (y - y0) * z

        frame = backdrop.copy()
        frame.paste(shot, (ox, oy), corners)
        g = ImageDraw.Draw(frame, "RGBA")

        x, gap = ox + 12, 8
        usable = w - 24 - gap * max(len(spans) - 1, 0)
        total = (end - spans[0][1]) if spans else 1
        for i, (name, a, b) in enumerate(spans):
            width = usable * (b - a) / total
            now = a <= t < b
            box = (x, top + 10, x + width, top + BAR - 10)
            g.rounded_rectangle(box, 8, fill=(70, 45, 45, 235) if now else (34, 34, 42, 190))
            if now:
                g.rounded_rectangle((x, box[1], x + width * (t - a) / (b - a), box[3]), 8, fill=(200, 60, 60))
            elif t >= b:
                g.rounded_rectangle(box, 8, fill=(95, 50, 50, 235))
            g.text((x + 12, top + BAR / 2), f"{i + 1}  {name}", font=big if now else small, anchor="lm",
                   fill=(255, 255, 255) if now else (190, 190, 200))
            x += width + gap

        for c in clicks:
            cx, cy = place(c["x"], c["y"])
            press = c["t"] + LEAD
            if not cursor and c["t"] <= t < press:
                g.ellipse((cx - 18, cy - 18, cx + 18, cy + 18), outline=(235, 50, 50, 230), width=4)
            elif press <= t < press + PULSE:
                k = (t - press) / PULSE
                r = 14 + 34 * k
                g.ellipse((cx - r, cy - r, cx + r, cy + r), outline=(235, 50, 50, int(230 * (1 - k))), width=5)
                g.ellipse((cx - 10, cy - 10, cx + 10, cy + 10), fill=(235, 50, 50, int(160 * (1 - k))))

        if cursor and not any(e["t"] <= t < e["end"] + 0.3 for e in typing):
            px, py = place(*cursor.at(t))
            dip = max([1 - abs(t - c["t"] - LEAD) / 0.15 for c in clicks] + [0])  # 1 at the press, 0 by 0.15 s off
            size = 1.6 * z ** 0.5 * (1 - 0.25 * dip)
            shape = [(px + ax * size, py + ay * size) for ax, ay in ARROW]
            g.polygon([(sx + 1, sy + 2) for sx, sy in shape], fill=(0, 0, 0, 70))
            g.polygon(shape, fill=(0, 0, 0), outline=(255, 255, 255), width=2)

        for e in typing:
            if e["t"] <= t < e["end"] + 2:
                part = 1 if e["end"] <= e["t"] else min(1, (t - e["t"]) / (e["end"] - e["t"]))
                label = f"typing:  {e['text'][:round(len(e['text']) * part)]}"
                right = ox + 16 + 24 + g.textlength(f"typing:  {e['text']}", font=big) + 16
                g.rounded_rectangle((ox + 16, low - 64, right, low - 20), 10, fill=(20, 20, 26, 220))
                g.text((ox + 40, low - 42), label, font=big, anchor="lm", fill=(255, 255, 255))

        for e in keys:
            if e["t"] <= t < e["t"] + 1.2:
                fade = min(1, (t - e["t"]) / 0.1, (e["t"] + 1.2 - t) / 0.2)
                label = "".join(KEYS.get(k.lower(), k.upper() if len(k) == 1 else k) for k in e["key"].split("+"))
                half = max(36, g.textlength(label, font=badge) / 2 + 24)
                g.rounded_rectangle((ox + w / 2 - half, low - 108, ox + w / 2 + half, low - 36), 16,
                                    fill=(20, 20, 26, int(210 * fade)))
                g.text((ox + w / 2, low - 72), label, font=badge, anchor="mm", fill=(255, 255, 255, int(255 * fade)))

        encode.stdin.write(frame.tobytes())
        if stills and t >= stills[0]:
            kept.append(frame.resize((W // 2, H // 2)))
            while stills and t >= stills[0]:
                stills.pop(0)
    encode.stdin.close()
    encode.wait()
    decode.wait()
    if kept:
        cols = min(3, len(kept))
        rows = (len(kept) + cols - 1) // cols
        sheet = Image.new("RGB", (cols * kept[0].width, rows * kept[0].height), (255, 255, 255))
        for i, still in enumerate(kept):
            sheet.paste(still, ((i % cols) * still.width, (i // cols) * still.height))
        sheet.save(out / "contact.png")
    print(f"{out / 'proof.mp4'}: {n / rate:.1f} s, {len(spans)} chapters, {len(clicks)} clicks")


if __name__ == "__main__":
    if len(sys.argv) < 3 or sys.argv[1] != "compose":
        sys.exit(USAGE)
    compose(sys.argv[2], **_parse_flags(sys.argv[3:]))
