---
name: proof-video
description: Film a UI proof video on a Mac without the screen a person uses, on a fake monitor or in a Tart VM. Drives Mac Chrome (Playwright) or any Mac app (agent-desktop), films only that screen, and draws a chapter bar, a zoom to each click and typing target, a cursor and typed text onto the MP4. Use when a change needs a video or keyframes of a real browser window or Mac app as proof.
---

# Proof video

`scripts/proof_video.py` films a proof in real Mac apps with their real windows, address bar included. You write only the steps, and the same steps run in either place:

| Where | Pick it when | Run |
| --- | --- | --- |
| A Tart VM | The proof needs nothing from this Mac: a public site, a local server the VM can reach, a fresh app install. Prefer it; it touches nothing on the Mac and works while the Mac is locked. | `TART_VM=<running vm> sh scripts/tart.sh steps.py out` |
| A fake monitor on this Mac | The proof needs this Mac's state: a signed-in profile, an installed app, local files. | `uv run` the steps here (below) |

The fake monitor is a display that macOS treats as real, made with its private `CGVirtualDisplay` API (the one DeskPad and BetterDisplay use). The recorder films only it, never the screen a person uses.

macOS may make the real screen a mirror of the new monitor, so that a film of one shows the other. The script checks for that three times:

1. When the monitor appears, it turns off any mirror between the two. The person's screen may change resolution for about two seconds.
2. Two seconds later, if they still mirror, it exits 1 before filming: `vdisplay: stopped, because the real screen mirrors the fake monitor and the film would show it`.
3. While filming, it looks ten times a second. If a mirror starts, it removes the monitor, and when the `with` block ends it deletes the film and exits 1.

## Before you start

- macOS with `clang`, `uv` and Google Chrome; the ffmpeg comes from the `imageio-ffmpeg` wheel. agent-desktop only if a step drives a Mac app other than Chrome.
- The process that runs the script needs Screen Recording, and agent-desktop needs Accessibility. A Mac at the lock screen cannot film the fake monitor; check `ioreg -n Root -d1 | grep CGSSessionScreenIsLocked` first.
- If your harness makes screen work take turns, run the fake-monitor script inside it: agent-desktop clicks and keys still go to the one Mac.
- For Tart, the VM needs Chrome and agent-desktop installed, Screen Recording and Accessibility granted to `tart-guest-agent`, and the internet. `tart.sh` copies the scripts and the steps in, runs them with `tart exec`, copies the film back and draws the video here.

## Write the steps

```python
import subprocess
from proof_video import Recorder

with Recorder("out") as r:                     # adds a 1440x900 fake monitor, or in a VM takes its screen, and films it
    r.chapter("Search the docs")               # a new block in the chapter bar
    page = r.chrome()                          # Mac Chrome on the fake monitor, a Playwright page
    page.goto("https://en.wikipedia.org/wiki/Main_Page")
    r.click(page.locator("#searchInput"), "Search")   # the cursor glides there, then clicks
    r.type("Virtual display")                  # typed into the page, shown as a label
    r.press("Enter")                           # shown as a ⏎ badge
    page.wait_for_url("**search=Virtual*")

    r.chapter("Check the sum")
    subprocess.run(["open", "-g", "-a", "Calculator"], check=True)
    r.place("Calculator")                      # moves its window onto the fake monitor
    seven = r.desktop("find", "--app", "Calculator", "--role", "button", "--name", "7", "--exact")["matches"][0]["ref_id"]
    r.click(seven, "7")                        # an agent-desktop ref clicks through accessibility
```

Give `Recorder` a relative folder, so `tart.sh` finds it. On the fake monitor, run it with the skill's `scripts` folder on the import path. `PYTHONDONTWRITEBYTECODE` keeps Python from writing into the installed skill:

```sh
PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=<this skill>/scripts uv run --with playwright --with pillow --with imageio-ffmpeg python steps.py
```

- `r.click(target, label)` takes a Playwright locator or an agent-desktop ref. The drawn cursor reaches the target 0.6 s before it clicks, so the viewer sees where the click lands.
- `r.type(text, target=None)` types into a locator, an agent-desktop ref, or the page's focus, and the view zooms to where it types.
- `r.press(key, app=None)` presses a key or combo and shows it as a badge such as ⏎ or ⌘K: a Playwright key (`"Enter"`, `"Meta+K"`) on the page, or with `app` an agent-desktop combo (`"return"`, `"cmd+c"`) sent to that app.
- `r.chrome(profile=None)` opens Chrome with a new empty profile, removed afterwards. Pass a folder to keep a recording-only profile that a person signed in once. On the fake monitor Chrome opens in the background and never takes the keyboard from the person at the Mac.
- `r.desktop(*args)` runs one agent-desktop command and returns its `data`. Check what it did with a `find` or `get`, not its `ok`.
- `r.place(app)` moves the app's first window onto the filmed screen. Use an app window of your own, not one the person is working in.

## Set the look

The recorder draws everything after filming, from the times and places it logged, so it never moves the real pointer. Set each option as a `Recorder` argument, or redraw a film with it as a `compose` flag:

| Option | Default | Does |
| --- | --- | --- |
| `zoom` | `1.8` | Eases the view in to each click and typing target, pans between targets close in time, and eases back out 1.2 s after; motion blur while it moves. `1` turns it off. |
| `cursor` | `True` | Draws a cursor that glides to each click, dips as it presses and hides while typing. Each click leaves a ripple. `False` rings the target before the click instead. |
| `cut` | `True` | Cuts each stretch of 1.2 s or more where the screen stays still and no step runs, such as a wait for a page, keeping 0.3 s of each side. `compose` prints each cut. |
| `keys` | `True` | Shows each `r.press` key as a badge at the bottom centre for 1.2 s. |
| `background` | `"sea"` | Sets the film, with rounded corners and a shadow, on a gradient: `"sea"`, `"dusk"` or `"slate"`, or a `"#rrggbb"` colour. The chapter bar sits above the film. `"none"` gives the plain film under a dark chapter bar. |
| `padding` | `0.04` | The background's margin around the film, as a share of the film's width. |
| `fps` | `60` | Frames a second in `proof.mp4`. The screen is filmed at 30; the zoom and cursor move at this rate. |

```python
with Recorder("out", zoom=1.5) as r:
```

```sh
uv run --with pillow --with imageio-ffmpeg python <this skill>/scripts/proof_video.py compose out --zoom 1 --cursor false --cut false --background none --fps 30
```

When the `with` block ends, even on an error, the recorder closes its Chrome, removes the fake monitor and writes the files below. In a VM, `tart.sh` copies them back and draws the video here.

| File | Holds |
| --- | --- |
| `out/proof.mp4` | The video: chapter bar on top, the macOS menu bar cropped, the zoom, cursor, click ripples, typing labels, key badges and background. Each event is drawn on the frame ffmpeg captured at the event's wall time. |
| `out/contact.png` | A still from each chapter start, click, typing and the last frame |
| `out/raw.mkv`, `out/events.json` | The plain film and the timed events; `python proof_video.py compose out [flags]` draws the video again from them |

## Check it before you show it

Read `contact.png` first. Each cursor must sit on the thing clicked, and the last frame must show the result the proof claims. Then cite `proof.mp4` and `contact.png` where the person will see them.

## Before you change the scripts

- **Chrome's launch:** Chrome comes to the front when it opens a window at launch, and a person at the Mac would then type into it. So it starts with no window, and DevTools opens one in the background. In a VM nobody else types, so the window comes to the front, where the film shows it.
- **Chrome's page:** Playwright does not see a page made through a raw DevTools session, so the recorder connects again to find it.
- **Chrome's profile:** Chrome writes to it until its process ends, even after it removes its lock. The recorder waits for the process, then removes the folder. The lock names the process as `<host>-<pid>`.
- **Still stretches:** `freezedetect`'s threshold ignores a blinking caret or a loading spinner, but not a toast or a changed word. No cut comes within 0.6 s before an event, 1 s after it, or 1.5 s of the end, so the last frame stays on screen.
- **Film size:** events are placed in points, so `compose` scales a Retina film down to points. x264's `yuv420p` needs an even width and height, so an odd side gets one more pixel of margin.
- **Camera:** it starts to move 0.5 s before an event, so it has arrived when the click lands; its spring settles in about 0.9 s. Its motion blur averages the film over the second half of each camera move, as a film camera's half-open shutter would.

## Limits

- A Tart VM starts with an empty Chrome, so macOS shows its notification prompt in the top right of the film.
- The fake monitor needs an unlocked Mac session. It sits beside the real screen, so a mouse moved off that edge reaches it.
- A step that uses agent-desktop's `--headed` mode moves the real pointer and needs focus. Keep to accessibility actions and Playwright.
- `CGVirtualDisplay` is private Apple API. A macOS update can break it; `scripts/vdisplay.m` then fails with "macOS refused to add the fake monitor".
