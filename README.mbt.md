![MoonBit Labeler](https://raw.githubusercontent.com/riantr/moonbit-labeler/main/docs/logo.png)

# MoonBit Labeler

A native desktop annotation tool for images and video frames, built on
a MoonBit + Proton native stack (no Electron). Supports 4 annotation
primitives (rectangle, polygon, keypoint, binding), user-defined classes
with per-class colors, custom JSON labels that round-trip both modern and
legacy (CARS-dataset) schemas, and a typed IPC over `ext:labeler/<op>`
that any host can drive.

The tool is domain-independent: the primitives, the class system, and
the on-disk format assume nothing about the imagery. Security X-ray
inspection scanning is one application — it is what the bundled sample
dataset contains — but another dataset only requires a different image
folder and class list. Likewise the CARS legacy schema is one supported
schema variant, not a domain requirement.

## Download the desktop app

**This module is the backend, not the application.** What mooncakes.io
serves here is the MoonBit *source* package: the "Download zip" link in
the sidebar is that source, and `moon add riantr/moonbit_labeler@0.2.21`
compiles it into your own project. The runnable desktop app is a separate
download, produced by the release CI job and attached to the GitHub
release:

| Asset | Size | What it is |
|---|---:|---|
| [`moonbit-labeler-0.2.21-bundle.exe`](https://github.com/riantr/moonbit-labeler/releases/download/v0.2.21/moonbit-labeler-0.2.21-bundle.exe) | 247 MiB | One file. A self-extracting [LunaPack](https://github.com/riantr/LunaPack) bundle: run it and it unpacks itself into a `.lunapack/` cache directory next to the executable. |
| [`moonbit-labeler-0.2.21.zip`](https://github.com/riantr/moonbit-labeler/releases/download/v0.2.21/moonbit-labeler-0.2.21.zip) | 187 MiB | The staged application directory: `moonbit-labeler.exe` plus the CEF runtime beside it. |
| [`checksums.txt`](https://github.com/riantr/moonbit-labeler/releases/download/v0.2.21/checksums.txt) | < 1 KiB | SHA256 checksums of both assets above. |

Release page: <https://github.com/riantr/moonbit-labeler/releases/tag/v0.2.21>

Both are **Windows x86-64** and need nothing installed: unzip (or just run
the bundle) on any Windows 10+ machine and double-click
`moonbit-labeler.exe`. The app finds its frontend through the resource
directory (`<exe dir>/Resources`), so it starts from any working
directory.

### Verify a download

After downloading, check that the file was not corrupted in transit:

```sh
# macOS / Linux:
shasum -a 256 moonbit-labeler-0.2.21.zip
shasum -a 256 moonbit-labeler-0.2.21-bundle.exe

# Windows (PowerShell):
Get-FileHash moonbit-labeler-0.2.21.zip -Algorithm SHA256
Get-FileHash moonbit-labeler-0.2.21-bundle.exe -Algorithm SHA256
```

Compare the output against [`checksums.txt`](https://github.com/riantr/moonbit-labeler/releases/download/v0.2.21/checksums.txt).
The CI pipeline verifies each asset's SHA256 after upload, so a mismatch
means the download was corrupted — re-download and try again.

If you only want the backend, take the module from this page instead — no
CEF runtime, no 187 MiB download:

```sh
moon add riantr/moonbit_labeler@0.2.21
```

## Using the app

### 1. Open a dataset

Launch `moonbit-labeler.exe`, click **📁 Browse**, pick a dataset folder,
then click **载入**. A dataset folder is any
directory of images — `.jpg` / `.png` / `.bmp` — optionally with a
`Label@<name>/` subfolder for existing annotations. The sidebar lists every
image; the canvas shows the selected one.

For **video**, point the browser at a folder of `.mp4` / `.mov` / `.mkv` /
`.avi` / `.webm` / `.m4v` files (or a `Video@<name>/` subfolder). The app
switches to per-frame mode: each frame gets its own annotation set, and
the timeline strip below the canvas scrubs between frames.

### 2. Define classes

Type a class name in the toolbar's class input (or pick one from the
class list in the sidebar), then draw. A class is a name plus a color —
every annotation is drawn in its class color. The class list is saved
with the dataset (`classes.json` next to the labels) so the labels stay
self-describing.

The **工具** menu carries the batch operations: **rename a class** — for
the current image or the whole dataset (rewrites every label that uses it,
including already-saved files) — and **add/remove prefix/suffix**, which
renames classes in bulk (e.g. adding a dataset tag before a merge).
**重新扫描类别** rescans the label files for class names the list has
not seen yet. **设置** saves and loads the class list to a file.

### 3. Annotate

Five tools, all in the toolbar (or hotkeys):

| Tool | Hotkey | What it does |
|---|---|---|
| **Select** | `V` | Move, resize and re-color existing shapes. |
| **Rectangle** | `R` | Drag out a bounding box. |
| **Polygon** | `P` | Click vertices; double-click (or Enter) to close. |
| **Keypoint** | `K` | Click points of interest (eyes, wheels, …). |
| **Binding** | `B` | Link a keypoint to a rectangle — e.g. a keypoint belongs to its bounding box. |

Editing: `Ctrl+Z` undo, `Ctrl+Y` redo, `Ctrl+S` or **保存** writes the
current image immediately, **保存整个文件夹** writes every image at once.
The app also autosaves (debounced — 600 ms by default, adjustable in
**设置**), so an accidental close never loses the last few edits.

### 4. Where labels go

One JSON per image, written **next to the image** — no separate
export step is needed to keep annotating:

```
<dataset>/
├── 1800003_0.jpg
├── 1800003_1.jpg
└── Label@<dataset>/         # or Label/ — the app finds either
    ├── 1800003_0.json
    └── 1800003_1.json
```

```json
{
  "img_name": "1800003_0.jpg",
  "infos": [
    { "id": "obj_abc12", "shape": "polygon", "type": "scissors",
      "points": [[120, 80], [180, 90], [200, 200], [110, 220]] }
  ],
  "bindings": []
}
```

`shape` is `rectangle` / `polygon` / `keypoint`; `type` is the class
name; `points` are pixel coordinates. A **legacy CARS-dataset** label
(string points like `"120,80;180,90;..."`, no `id`, shape inferred from
the point count) loads and saves through the same code path — the
normalizer upgrades it to the modern form on write.

**Video labels** use the same file, with a `frame_labels` array instead of
a flat `infos`:

```json
{
  "img_name": "clip_001.mp4",
  "infos": [],
  "bindings": [],
  "frame_labels": [
    { "frames": [12], "infos": [ … ], "bindings": [ … ] },
    { "frames": [24, 25], "infos": [ … ], "bindings": [ … ] }
  ]
}
```

`⎘ 复制到下一帧` copies the current frame's annotations to the next one —
for tracking a slowly-moving object across a clip.

### 5. Export / import

The **文件** menu (and the `--stdio` bridge) expose the converters:

| Op | Direction | Format |
|---|---|---|
| `export_voc_folder` | out | Pascal VOC XML per image, one folder |
| `export_yolo_folder` | out | YOLO `.txt` per image + `classes.txt` + split layout |
| `import_voc_folder` | in | VOC XML → label JSON |
| `import_yolo_folder` | in | YOLO `.txt` → label JSON |
| `import_coco_file` | in | COCO JSON → label JSON |

YOLO export asks for a train/val/test split ratio and writes
`train.txt` / `val.txt` / `test.txt` index files; COCO import maps
`bbox` + `segmentation` + `keypoints` onto the three shapes.

### 6. Driving it headless (`--stdio`)

The same executable runs without CEF — a JSON-RPC bridge, one JSON object
per line on stdin, one response per line on stdout:

```sh
moonbit-labeler.exe --stdio
```

```json
{"op": "list_images", "payload": {"folder": "D:/dataset"}}
{"op": "save_label", "payload": {"img_name": "1800003_0.jpg", "text": "{\"infos\":[],\"bindings\":[]}"}}
```

All 27 ops are available (`dispatch_op_list()` prints them); the typed
request/response structs live in `extensions/labeler/extension.mbt`. This
is the entry point for automation: a Python/Qt shell, a Go service, or
another MoonBit project can drive the whole pipeline without the UI.
(See [Embedding the backend without CEF](#embedding-the-backend-without-cef)
below for the MoonBit-native path.)

## Build from source

### Prerequisites

- **MoonBit** — `moon 0.1.20261104` is the floor, forced by the
  dependencies: `try?` was removed in that toolchain, so the pinned
  `riantr/moonbit_image@0.3.16` (the release that replaced `try?` with an
  explicit `match`) does not compile on anything older. The tree itself
  compiles under **0.10.22** (what CI pins) and under **1.0.0-rc1** —
  measured on both: `moon fmt --check` exit 0, `moon check --target native`
  exit 0, `moon test` 99/99.
- **Node.js** ≥ 18 with `npm` on PATH (for the Vite frontend)
- **Proton CLI** — `proton_cli` is the wrapper that drives the native
  AOT compile, downloads the CEF runtime, and assembles the exe. It is a
  mooncakes binary package and is installed with:

  ```sh
  moon install moonbit-community/proton_cli@0.12.2
  ```

  which drops it in `~/.moon/bin`. **Pin the version to the one in
  `moon.mod`**: all published Proton modules use one lockstep version, so
  an unpinned install floats to the newest release and silently drifts
  out of lockstep. See <https://github.com/moonbit-community/proton>.

  The lockstep rule extends to the **project-config schema**: Proton 0.12.x
  reads `frontend.before_dev` as `{ "program": ..., "args": [...] }` and
  rejects the 0.10.x shell-string form at parse time, so
  `proton.project.json` and the pinned CLI must move together.

  The CLI is built from source by `moon install`, so run that step on the
  pinned toolchain. **Use MoonBit 0.10.22 for this step**; nothing else in
  the workflow depends on it.
- **PowerShell 5.1** on PATH (Windows-only; the native folder picker
  spawns `powershell.exe -NoProfile -NonInteractive -EncodedCommand`)
- ~850 MB of disk for the first CEF download (`proton_cli setup`)

### Platforms

| Target | Support |
|---|---|
| Desktop app (Proton + CEF) | **Windows x86-64** — the exe, the zip and the LunaPack bundle are built and smoke-tested on `windows-latest` |
| `--stdio` JSON-RPC bridge | Windows x86-64 — the same executable with no CEF window |
| Backend library (`extensions/labeler`) | **Native, any OS** — the published module declares `supported_targets = "+native"`, so it is not published for the `wasm` target at all. CI proves the Linux native case by resolving the package from mooncakes.io and building a consumer against it; macOS is not exercised in CI |

The backend library is the part that is platform-independent: everything
above the `dispatch_op` entry point — the 27 ops, the label schema, the
VOC/YOLO/COCO exporters — is plain MoonBit over `@fs` and `@json`.

### One-time setup

```sh
# From the project root:
moon install moonbit-community/proton_cli@0.12.2  # the CLI itself (needs moon 0.10.22)
moon update                                     # refresh the registry index
proton_cli setup                                 # download the CEF runtime
cd frontend && npm install && cd ..             # Vite + frontend deps
```

`moon update` refreshes the local registry index only — it does not
change the versions pinned in `moon.mod`. To move a dependency, use
`moon add --upgrade <pkg>@<version>` and confirm with
`git diff -- moon.mod`.

`setup` populates `~/.proton/store/<platform>/cef-<sha>-layout-<n>/sdk`,
which is shared by every project on the machine. Set `PROTON_RUNTIME_STORE`
to an absolute path to relocate it. (Proton 0.3.3 moved this out of the
repo — the older `.proton/runtimes/` layout no longer applies.)

If `frontend/node_modules/.bin/vite.cmd` is missing, every subsequent
`proton_cli build` step will fail with `'vite' is not recognized`.
Run the `npm install` line above to recover.

### Build the native executable

```sh
proton_cli build -- --release
# output: the MoonBit build artifact, e.g.
#         _build/native/release/build/app/app.exe
```

`--release` is forwarded to the underlying `moon build app` invocation
and turns on MoonBit's release-mode optimisations. Without it you get a
debug build (roughly an order of magnitude slower). This step alone
produces the executable and nothing else — no CEF runtime beside it, no
frontend staged.

For the staged application, use `proton_cli package`:

```sh
proton_cli package --release --format app
# output: target/proton-dist/moonbit-labeler/moonbit-labeler.exe
#         plus the CEF runtime beside it (libcef.dll, *.pak, ...)
```

`--format app` skips the zip step. The default format list in
`proton.project.json` is `app` + `zip`, and Proton's own zip step does
run on Windows — but it is not the archive you want to ship: it writes
entry names with **backslash** separators (`moonbit-labeler\app.exe`),
which breaks every extractor that is not Windows Explorer.

Zip the staged directory with the bundled script instead:

```sh
python scripts/make_zip.py target/proton-dist/moonbit-labeler \
    target/proton-dist/moonbit-labeler-0.2.21.zip
```

It writes a spec-compliant archive — forward-slash entry names, the
`PK` signature, deflated — and it is **187 MiB** for the same 419 MiB
staged tree.

Do not use `tar -a -cf out.zip dir` for this: Windows' bsdtar ignores
the extension hint and writes a **tar**, so the file starts with a tar
header instead of the `PK` signature and no unzip tool can open it. That
is what the 0.2.17 release shipped.

The app finds its frontend through the resource directory
(`<exe dir>/Resources`), so it starts from any working directory.

### Verify a build

```sh
moon test --target native           # 99 tests (blackbox + unit)
node frontend/qa/webkit_picker_blackbox.test.mjs   # frontend blackbox

# The async half of the IPC (the class rename and the video path) is
# covered by Node scripts that drive the real --stdio bridge. They need an
# executable with the CEF runtime beside it, i.e. the packaged app:
node tests/stdio/class_revision_stdio_blackbox.test.mjs \
     target/proton-dist/moonbit-labeler/moonbit-labeler.exe
node tests/stdio/video_stdio_blackbox.test.mjs \
     target/proton-dist/moonbit-labeler/moonbit-labeler.exe --expect-ffmpeg
```

### Run

```sh
# launch the packaged app (a CEF window):
target/proton-dist/moonbit-labeler/moonbit-labeler.exe
target/proton-dist/moonbit-labeler/moonbit-labeler.exe --debug   # + DevTools

# OR drive the labeler backend over JSON-RPC without launching CEF:
target/proton-dist/moonbit-labeler/moonbit-labeler.exe --stdio
# ...then send one JSON object per line on stdin, read responses on stdout.
```

The exe is fully self-contained: drop the whole
`target/proton-dist/moonbit-labeler/` directory on any Windows 10+
machine and double-click the exe. No installation required — the CEF
runtime (`libcef.dll` and friends) sits beside it in that directory, not
in the system directory.

### Project layout (high-level)

```
.
├── app/                            # runnable entry (CEF + stdio)
├── extensions/labeler/             # 27 IPC ops + label/VOC/YOLO/COCO pipeline
├── frontend/                       # Vite + vanilla-JS UI (built into the exe at pack time)
├── scripts/make_zip.py             # builds the portable zip (a real, deflated ZIP)
├── moon.mod                        # deps: proton@0.12.2, proton_contract@0.12.2, moonbit_image@0.3.16 (async comes from the builtin moonbitlang/core)
├── proton.project.json             # identifier, frontend, package (output dir, formats, version)
└── AGENTS.md                       # setup + commands + smoke-test recipe (read first)
```

## Embedding the backend without CEF

The Moon-side handler set is pure async MoonBit and can be wired into
any IPC layer. `extensions/labeler/dispatch.mbt` exposes a single entry
point:

```mbt nocheck
pub async fn dispatch_op(op : String, payload : Json) -> Json
```

This is what `app/stdio_main.mbt` calls, and what you can call from
your own host (Python Qt shell, Go service, embedded WASM, etc.). The
27 op names and their request/response JSON shapes are listed in
`extensions/labeler/extension.mbt` and the project README.

### Consuming it from another MoonBit project

The backend is published to mooncakes.io, so another MoonBit project can
depend on it without the CEF runtime and without the source tree:

```sh
# From inside an EXISTING MoonBit project (one that already has a
# moon.mod). `moon add` writes the import into that project's moon.mod;
# running it outside a project fails with "not in a Moon project".
# If you do not have one yet, create it first:
#   moon new my_consumer && cd my_consumer
moon add riantr/moonbit_labeler@0.2.21
```

which pins the dependency in `moon.mod`:

```
import {
  "riantr/moonbit_labeler@0.2.21",
}
```

Three details decide whether that actually builds, and all three follow
from how the package is built rather than from any rule of their own:

- **The published module is native-only.** It declares
  `supported_targets = "+native"`, so the consuming package has to
  declare `supported_targets = "native"` as well.
- **The async runtime must be declared.** `dispatch_op` is an async
  function, so an `async fn main` needs `moonbitlang/core/async` in the
  package's `moon.pkg`, together with
  `options("allow-experimental-packages": ["moonbitlang/core/async"])` —
  that package is still flagged experimental upstream.
- **The package goes in `moon.pkg`, and nowhere else.** The `moon.pkg`
  import block is what makes `@labeler` resolvable. There is no file-level
  `import` line, and adding one is a parse error in this toolchain
  (`import <bare path>` is not valid syntax — the path form belongs in
  `moon.pkg`, and the file refers to the package as `@labeler`).

A minimal consumer — the two files are checked in under
`examples/consumer/` in the repository, so this snippet and the CI job
cannot drift apart:

```
# examples/consumer/moon.pkg
import {
  "riantr/moonbit_labeler/extensions/labeler",
  "moonbitlang/core/async",
}

supported_targets = "native"

pkgtype(kind: "executable")

options(
  "allow-experimental-packages": [ "moonbitlang/core/async" ],
)
```

```mbt nocheck
// examples/consumer/main.mbt

///|
async fn main {
  let ops = @labeler.dispatch_op_list()
  println("op count = " + ops.length().to_string())

  // Round-trip a label through the shared normalizer. `parse_label`
  // touches no filesystem, so the result is deterministic.
  //
  // `dispatch_op` is async and raises, so `main` is async and the error
  // is handled at the call site rather than by letting `main` raise.
  let payload = ToJson::to_json(ParsePayload::{
    text: ToJson::to_json(ProbeLabel::{ img_name: "probe.png", }).stringify(),
    fallback_img_name: "probe.png",
  })
  let text = @labeler.dispatch_op("parse_label", payload).stringify() catch {
    _ => "dispatch failed"
  }
  println(text)
}

///|
/// The label the probe round-trips.
#derive(ToJson)
struct ProbeLabel {
  img_name : String
}

///|
/// The `parse_label` request payload.
#derive(ToJson)
struct ParsePayload {
  text : String
  fallback_img_name : String
}
```

Running it prints:

```console
op count = 27
{"label_text":"{\"img_name\":\"probe.png\",\"infos\":[],\"bindings\":[]}","err":""}
```

`moonbitlang/core/json` is only needed if you build payloads out of raw
JSON yourself; the example derives its request structs with
`#derive(ToJson)` instead, which keeps the sample free of nested-JSON
string escaping.

The `catch` suffix — rather than `try expr catch { ... }` — is the
canonical form: `moon fmt` drops a redundant `try` keyword. It also drops
the `raise` qualifier from `async fn main raise { ... }`, so a `main` that
raises is silently rewritten into code that no longer compiles. Handling
the error inside `main` avoids that.

`dispatch_op_list()` returns the 27 op names, and
`parse_label_text(text, fallback_img_name) -> (String, String) raise`
round-trips one label document through the shared normalizer without
touching the filesystem.

## License

MIT — see [LICENSE](https://github.com/riantr/moonbit-labeler/blob/main/LICENSE).

The image codec comes from
[`riantr/moonbit_image@0.3.16`](https://mooncakes.io/riantr/moonbit_image)
(MIT / Apache-2.0, original copyright 2025 lws).