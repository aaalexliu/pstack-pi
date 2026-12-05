---
name: proof-video
description: Film a UI proof video on a Mac without the screen a person uses. Adds a fake monitor, opens Mac Chrome (Playwright) or any Mac app (agent-desktop) on it, films only that monitor, and draws a chapter bar, click rings and typed text onto the MP4. Use when a change needs a video or keyframes of a real browser window or Mac app as proof.
---

# Proof video

`scripts/proof_video.py` films a proof on a fake monitor that macOS treats as a real one, made with its private `CGVirtualDisplay` API (the one DeskPad and BetterDisplay use). Apps on it are real Mac apps with their real windows, address bar included, and ffmpeg films only that monitor. You write only the steps.

## Before you start

- macOS with `clang`, `ffmpeg`, `uv` and Google Chrome. agent-desktop only if a step drives a Mac app other than Chrome.
- The process that runs the script needs Screen Recording, and agent-desktop needs Accessibility. A Mac at the lock screen cannot film; check `ioreg -n Root -d1 | grep CGSSessionScreenIsLocked` first.
- If your harness makes screen work take turns, run the script inside it: agent-desktop clicks and keys still go to the one Mac.

## Write the steps

```python
import subprocess
from proof_video import Recorder

with Recorder("out") as r:                     # adds a 1440x900 fake monitor and starts filming it
    r.chapter("Search the docs")               # a new block in the chapter bar
    page = r.chrome()                          # Mac Chrome on the fake monitor, a Playwright page
    page.goto("https://en.wikipedia.org/wiki/Main_Page")
    r.click(page.locator("#searchInput"), "Search")   # red ring, then the click
    r.type("Virtual display")                  # typed into the page, shown as a label
    page.keyboard.press("Enter")
    page.wait_for_url("**search=Virtual*")

    r.chapter("Check the sum")
    subprocess.run(["open", "-g", "-a", "Calculator"], check=True)
    r.place("Calculator")                      # moves its window onto the fake monitor
    seven = r.desktop("find", "--app", "Calculator", "--role", "button", "--name", "7", "--exact")["matches"][0]["ref_id"]
    r.click(seven, "7")                        # an agent-desktop ref clicks through accessibility
```

Run it with the skill's `scripts` folder on the import path. `PYTHONDONTWRITEBYTECODE` keeps Python from writing into the installed skill:

```sh
PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=<this skill>/scripts uv run --with playwright --with pillow python steps.py
```

- `r.click(target, label)` takes a Playwright locator or an agent-desktop ref. It rings the target 0.6 s before it clicks, so the viewer sees where the click lands.
- `r.type(text, target=None)` types into a locator, an agent-desktop ref, or the page's focus.
- `r.chrome(profile=None)` opens Chrome with a new empty profile, removed afterwards. Pass a folder to keep a recording-only profile that a person signed in once. Chrome opens in the background and never takes the keyboard from the person at the Mac.
- `r.desktop(*args)` runs one agent-desktop command and returns its `data`. Check what it did with a `find` or `get`, not its `ok`.
- `r.place(app)` moves the app's first window onto the fake monitor. Use an app window of your own, not one the person is working in.

When the `with` block ends, even on an error, the recorder closes its Chrome, removes the fake monitor and writes:

| File | Holds |
| --- | --- |
| `out/proof.mp4` | The video: chapter bar on top, the macOS menu bar cropped, click rings and typing labels |
| `out/contact.png` | A still from each chapter start, click, typing and the last frame |
| `out/raw.mkv`, `out/events.json` | The plain film and the timed events; `python proof_video.py compose out` draws the video again from them |

## Check it before you show it

Read `contact.png` first. Each ring must sit on the thing clicked, and the last frame must show the result the proof claims. Then cite `proof.mp4` and `contact.png` where the person will see them.

## Limits

- The fake monitor needs an unlocked Mac session. It sits beside the real screen, so a mouse moved off that edge reaches it.
- A step that uses agent-desktop's `--headed` mode moves the real pointer and needs focus. Keep to accessibility actions and Playwright.
- `CGVirtualDisplay` is private Apple API. A macOS update can break it; `scripts/vdisplay.m` then fails with "macOS refused to add the fake monitor".
