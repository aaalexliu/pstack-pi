"""Film a proof on a fake monitor, so steps run in real Mac apps without touching the screen a person uses.

    with Recorder("out") as r:
        page = r.chrome()
        r.chapter("Open the docs")
        page.goto("https://example.com")
        r.click(page.get_by_role("link"), "More information")

`out/proof.mp4` gets a chapter bar, a red ring on each click and a label for typed text. `out/contact.png` holds a
frame from each chapter and click. Run `python proof_video.py compose out` to draw them again from `out/raw.mkv`.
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
LEAD = 0.6  # a click's ring shows this long before the click lands
PULSE = 0.7  # then grows and fades for this long
TYPE_DELAY = 0.08  # seconds between typed keys
BAR = 56  # height of the chapter bar above the frame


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

    def __init__(self, out, width=1440, height=900):
        self.out = Path(out)
        self.size = (width, height)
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
                {"display": self.display, "stop": stop, "events": self.events}, indent=1))
        if not self.main:
            compose(self.out)
        return False

    # Steps

    def chapter(self, name):
        """Starts a chapter: a new block in the bar along the top of the video."""
        self._log("chapter", name=name)

    def click(self, target, label):
        """Rings the target, then clicks it. `target` is a Playwright locator or an agent-desktop ref."""
        if isinstance(target, str):
            b = self.desktop("get", target, "--property", "bounds")["value"]
            x, y = b["x"] + b["width"] / 2, b["y"] + b["height"] / 2
        else:
            target.scroll_into_view_if_needed()
            b = target.bounding_box()
            left, top = target.page.evaluate("[screenX, screenY + outerHeight - innerHeight]")
            x, y = left + b["x"] + b["width"] / 2, top + b["y"] + b["height"] / 2
        self._log("click", label=label, x=x, y=y)
        time.sleep(LEAD)
        if isinstance(target, str):
            self.desktop("click", target)
        else:
            target.click()
        time.sleep(PULSE)

    def type(self, text, target=None):
        """Types text into a Playwright locator, an agent-desktop ref, or, with no target, the page's focus."""
        event = self._log("type", text=text)
        if isinstance(target, str):
            self.desktop("type", target, text)
        elif target is not None:
            target.press_sequentially(text, delay=TYPE_DELAY * 1000)
        else:
            self.page.keyboard.type(text, delay=TYPE_DELAY * 1000)
        event["end"] = time.time()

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


def compose(out):
    """Draws the chapter bar, click rings and typing labels onto out/raw.mkv as out/proof.mp4."""
    from PIL import Image, ImageDraw, ImageFont

    out = Path(out)
    log = json.loads((out / "events.json").read_text())
    d = log["display"]
    w, h, crop = d["w"], d["h"], d["menubar"]
    probe = subprocess.run([_ffmpeg(), "-hide_banner", "-i", str(out / "raw.mkv")], capture_output=True, text=True).stderr
    first = float(re.search(r"start: ([\d.]+)", probe)[1])  # wall time of the first frame
    events = [{**e, "t": e["t"] - first, "end": e.get("end", e["t"]) - first} for e in log["events"]]
    end = log["stop"] - first
    chapters = [e for e in events if e["kind"] == "chapter"]
    spans = [(c["name"], c["t"], chapters[i + 1]["t"] if i + 1 < len(chapters) else end) for i, c in enumerate(chapters)]
    clicks = [{**e, "x": e["x"] - d["x"], "y": e["y"] - d["y"] - crop + BAR} for e in events if e["kind"] == "click"]
    typing = [e for e in events if e["kind"] == "type"]

    def font(size):
        try:
            return ImageFont.truetype("/System/Library/Fonts/SFNS.ttf", size)
        except OSError:
            return ImageFont.load_default(size)

    big, small = font(20), font(17)
    out_h = BAR + h - crop
    # fps= turns the film's wall-clock frame times into a steady rate from its first frame, and scale= brings a
    # Retina film down to the points the event positions use.
    decode = subprocess.Popen([_ffmpeg(), "-v", "error", "-i", str(out / "raw.mkv"), "-vf", f"fps={FPS},scale={w}:{h}",
                               "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], stdout=subprocess.PIPE)
    encode = subprocess.Popen([_ffmpeg(), "-v", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{w}x{out_h}",
                               "-r", str(FPS), "-i", "-", "-c:v", "libx264", "-crf", "22", "-pix_fmt", "yuv420p",
                               "-movflags", "+faststart", "-y", str(out / "proof.mp4")], stdin=subprocess.PIPE)
    # A still from each chapter's start, each click's landing, the end of each typing, and the last frame.
    stills = sorted([c["t"] + 0.8 for c in chapters] + [c["t"] + LEAD + 0.1 for c in clicks]
                    + [e["end"] + 0.3 for e in typing] + [end - 2 / FPS])
    kept = []
    n = 0
    while len(buf := decode.stdout.read(w * h * 3)) == w * h * 3:
        t = n / FPS
        n += 1
        frame = Image.new("RGB", (w, out_h), (18, 18, 22))
        frame.paste(Image.frombytes("RGB", (w, h), buf).crop((0, crop, w, h)), (0, BAR))
        g = ImageDraw.Draw(frame, "RGBA")

        x, gap = 12, 8
        usable = w - 24 - gap * max(len(spans) - 1, 0)
        total = (end - spans[0][1]) if spans else 1
        for i, (name, a, b) in enumerate(spans):
            width = usable * (b - a) / total
            now = a <= t < b
            g.rounded_rectangle((x, 10, x + width, BAR - 10), 8, fill=(70, 45, 45) if now else (60, 60, 70))
            if now:
                g.rounded_rectangle((x, 10, x + width * (t - a) / (b - a), BAR - 10), 8, fill=(200, 60, 60))
            elif t >= b:
                g.rounded_rectangle((x, 10, x + width, BAR - 10), 8, fill=(95, 50, 50))
            g.text((x + 12, BAR / 2), f"{i + 1}  {name}", font=big if now else small, anchor="lm",
                   fill=(255, 255, 255) if now else (190, 190, 200))
            x += width + gap

        for c in clicks:
            cx, cy = c["x"], c["y"]
            if c["t"] <= t < c["t"] + LEAD:
                g.ellipse((cx - 18, cy - 18, cx + 18, cy + 18), outline=(235, 50, 50, 230), width=4)
            elif c["t"] + LEAD <= t < c["t"] + LEAD + PULSE:
                k = (t - c["t"] - LEAD) / PULSE
                r = 18 + 30 * k
                g.ellipse((cx - r, cy - r, cx + r, cy + r), outline=(235, 50, 50, int(230 * (1 - k))), width=5)
                g.ellipse((cx - 9, cy - 9, cx + 9, cy + 9), fill=(235, 50, 50, int(200 * (1 - k))))

        for e in typing:
            if e["t"] <= t < e["end"] + 2:
                part = 1 if e["end"] <= e["t"] else min(1, (t - e["t"]) / (e["end"] - e["t"]))
                label = f"typing:  {e['text'][:round(len(e['text']) * part)]}"
                right = 16 + 24 + g.textlength(f"typing:  {e['text']}", font=big) + 16
                g.rounded_rectangle((16, out_h - 64, right, out_h - 20), 10, fill=(20, 20, 26, 220))
                g.text((40, out_h - 42), label, font=big, anchor="lm", fill=(255, 255, 255))

        encode.stdin.write(frame.tobytes())
        if stills and t >= stills[0]:
            kept.append(frame.resize((w // 2, out_h // 2)))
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
    print(f"{out / 'proof.mp4'}: {n / FPS:.1f} s, {len(spans)} chapters, {len(clicks)} clicks")


if __name__ == "__main__":
    if len(sys.argv) != 3 or sys.argv[1] != "compose":
        sys.exit("usage: proof_video.py compose OUT_DIR")
    compose(sys.argv[2])
