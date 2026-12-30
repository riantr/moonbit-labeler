// End-to-end check of the Proton/CEF video labeling path.
//
// It drives the **packaged** app over CDP, with a real video file and
// the real ffmpeg, and asserts on what ends up on disk:
//
//   1. load a folder that holds a video          (debug hook -> list_images
//                                                 + list_videos + scan_classes)
//   2. click the video in the sidebar            (the real click handler)
//   3. the frame is extracted by ffmpeg and shown (read_video_info +
//                                                 read_video_frame -> data: URL)
//   4. the annotation canvas is sized for the frame (the overlay and the
//      <img> share one rect, so a click maps onto the frame's pixels)
//   5. step to frame 5, draw a rectangle with real mouse events
//   6. step to frame 9 -> the rectangle must be GONE (frame isolation)
//   7. step back to frame 5 and copy its set to frame 6
//   8. save (Ctrl+S) and check the label document on disk
//   9. draw a polygon, a keypoint and a binding on frame 12 -- the other
//      three primitives, because a video frame is just a label document
//  10. a gesture in progress must not survive a frame switch
//  11. undo must not carry another frame's label onto this one
//  12. rename the class and check the document on disk again
//  13. the class list must show the video's own classes -- it is built
//      from the label directory, which for a video dataset is the
//      sibling Label@<name> folder
//
// What it needs
// -------------
//   * the **packaged** app (target/proton-dist/moonbit-labeler) — the
//     bare `moon build` output links against libcef even in --stdio mode,
//     so it exits with STATUS_DLL_NOT_FOUND;
//   * ffmpeg + ffprobe on PATH, or MOONBIT_LABELER_FFMPEG /
//     MOONBIT_LABELER_FFPROBE pointing at them;
//   * the app started with PROTON_REMOTE_DEBUGGING_PORT set.
//
//   $ proton_cli package --release --format app
//   $ PROTON_REMOTE_DEBUGGING_PORT=59951 \
//     MOONBIT_LABELER_FFMPEG=/usr/bin/ffmpeg \
//     MOONBIT_LABELER_FFPROBE=/usr/bin/ffprobe \
//     target/proton-dist/moonbit-labeler/moonbit-labeler.exe &
//   $ node tests/e2e/video_e2e.mjs <datasetRoot> <port>
//
// The app does not have to be up when the harness starts: it waits for
// the DevTools endpoint and then for the page target, both bounded by
// STARTUP_TIMEOUT_MS. That matters on a loaded machine — measured on
// 2026-11-30, a harness launched while a `moon` build was running
// alongside it connected to the endpoint and then waited forever on
// `Target.getTargets`, because the browser had accepted the message but
// was still busy initializing. Before the waits were bounded that showed
// up as node's "unsettled top-level await" and an exit code 128, with
// nothing to say which step had hung.
//
// The dataset root holds the usual sibling folders: the videos live in
// `<datasetRoot>/Video@demo/`, and the app writes the labels next to
// them in `<datasetRoot>/Label@demo/` (that mapping is the backend's
// `video_path_to_label_path`).
import { request as httpRequest } from "node:http";
import { readFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";

const datasetRoot = path.resolve(process.argv[2]);
const port = parseInt(process.argv[3] ?? "59951", 10);

// The folder the app is pointed at, and the label document it writes.
const videoDir = path.join(datasetRoot, "Video@demo");
const videoPath = path.join(videoDir, "clip_001.mp4");
const labelPath = path.join(datasetRoot, "Label@demo", "clip_001.json");

// ---------------------------------------------------------------------------
// The fixture: a real, decodable video. 30 frames of `testsrc` at
// 320x240 / 10 fps — small, but real enough for ffprobe to report a
// frame count and for ffmpeg to extract a different JPEG per frame.
// ---------------------------------------------------------------------------
const ffmpeg = process.env.MOONBIT_LABELER_FFMPEG || "ffmpeg";
if (!existsSync(videoPath)) {
  mkdirSync(videoDir, { recursive: true });
  console.log("building the fixture video: " + videoPath);
  execFileSync(
    ffmpeg,
    [
      "-loglevel", "error",
      "-f", "lavfi",
      "-i", "testsrc=duration=3:size=320x240:rate=10",
      "-pix_fmt", "yuv420p",
      "-y", videoPath,
    ],
    { stdio: "inherit" }
  );
}

// A stale label document would make the disk assertions pass without
// the app having written anything, so start from a clean slate.
if (existsSync(labelPath)) rmSync(labelPath, { force: true });

const httpGetJson = (url) =>
  new Promise((resolve, reject) => {
    const req = httpRequest(url, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => {
        try {
          resolve(JSON.parse(body));
        } catch (e) {
          reject(new Error(body.slice(0, 300)));
        }
      });
    });
    req.on("error", reject);
    req.end();
  });

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// The app needs a moment to come up, and its DevTools HTTP endpoint can
// answer before the browser is ready to serve commands. A single
// unguarded await turns a slow start into node's "unsettled top-level
// await" -- a hang with no diagnostic at all -- so the endpoint is
// polled until a deadline and the failure names the port.
const STARTUP_TIMEOUT_MS = 60000;

async function fetchDebuggerInfo(port) {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      return await httpGetJson(`http://127.0.0.1:${port}/json/version`);
    } catch (e) {
      lastError = e;
      await delay(500);
    }
  }
  throw new Error(
    `the app did not expose a DevTools endpoint on port ${port} within ` +
    `${STARTUP_TIMEOUT_MS} ms: ${lastError && lastError.message}`
  );
}

const info = await fetchDebuggerInfo(port);
const ws = new globalThis.WebSocket(info.webSocketDebuggerUrl);
let nextId = 1;
const pending = new Map();
await new Promise((res, rej) => {
  ws.addEventListener("open", () => res());
  ws.addEventListener("error", () => rej(new Error("ws error")));
});
ws.addEventListener("message", (ev) => {
  const msg = JSON.parse(ev.data.toString());
  if (msg.id != null && pending.has(msg.id)) {
    const p = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
    else p.resolve(msg.result ?? {});
  }
});
// A command that is accepted but never answered must not hang the whole
// run -- the browser can take a message while it is still busy
// initializing. `evaluate` has its own, tighter timeout; this is the
// backstop for everything else.
const COMMAND_TIMEOUT_MS = 90000;

const send = (method, params = {}, sessionId) => {
  const id = nextId++;
  ws.send(JSON.stringify(sessionId ? { id, sessionId, method, params } : { id, method, params }));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error("CDP command timed out: " + method));
    }, COMMAND_TIMEOUT_MS);
    pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
  });
};

// Which step the harness is in, so a failure can name it instead of
// dying with a bare CDP error.
let currentPhase = "startup";
const phase = (name) => {
  currentPhase = name;
  console.log("  [cdp] phase: " + name);
};

// A page navigation fails every command that is in flight with
// "Inspected target navigated or closed". The harness triggers one
// itself (the reload that clears the auto-load state) and the shell can
// navigate once after the attach, so such a failure is transient: the
// command is retried against the new document.
const TRANSIENT_CDP = /navigated or closed|cannot find context|execution context was destroyed|target closed/i;
const isTransient = (err) =>
  TRANSIENT_CDP.test(String((err && err.message) || err));

const sendRetryable = async (method, params = {}, sessionId, attempts = 8) => {
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await send(method, params, sessionId);
    } catch (e) {
      if (!isTransient(e)) throw e;
      lastError = e;
      await delay(300);
    }
  }
  throw lastError;
};

// A CDP error says which command failed, not which step of the run it
// failed in -- and a top-level await rejection is reported by node with
// the stack of the error's *creation*, which is inside the websocket
// handler. So the phase is reported here.
const reportFailure = (what, err) => {
  const message = err && err.message ? err.message : String(err);
  console.error("FAILED during phase '" + currentPhase + "' (" + what + "): " + message);
  if (err && err.stack) console.error(err.stack);
  process.exit(1);
};
process.on("uncaughtException", (e) => reportFailure("uncaught exception", e));
process.on("unhandledRejection", (e) => reportFailure("unhandled rejection", e));

// The browser can expose more than one page target -- an initial
// about:blank and the app's own page -- and their order is not stable.
// Attaching to the wrong one fails later, and in a confusing place: a
// document that is still about:blank has an opaque origin, so reading
// localStorage throws a SecurityError. The app's page is the one whose
// URL is the proton entry (https://proton.localhost/index.html).
let page = null;
const targetDeadline = Date.now() + STARTUP_TIMEOUT_MS;
while (!page && Date.now() < targetDeadline) {
  const targets = await send("Target.getTargets");
  const pages = (targets.targetInfos ?? []).filter((t) => t.type === "page");
  console.log(
    "  [cdp] page targets: " +
      pages.map((t) => (t.url || "(no url)") + " | " + (t.title || "")).join(" ;; ")
  );
  page = pages.find((t) => t.url && !t.url.startsWith("about:")) ?? null;
  if (!page) await delay(500);
}
if (!page) {
  console.error("no page target");
  process.exit(3);
}
phase("attach");
const att = await sendRetryable("Target.attachToTarget", { targetId: page.targetId, flatten: true });
const sid = att.sessionId;
await send("Runtime.enable", {}, sid);
await send("Log.enable", {}, sid);
await send("Page.enable", {}, sid);

// Attaching is not the same as having a loaded document: right after the
// attach the page can still be the provisional about:blank, which has an
// opaque origin and therefore no localStorage. The harness reads
// localStorage (to clear the app's auto-load state) before it drives the
// app, so it waits for the document to be the real page first -- that is
// what makes it safe to drop the fixed startup sleep from the caller.
const documentDeadline = Date.now() + STARTUP_TIMEOUT_MS;
let documentHref = "";
while (Date.now() < documentDeadline) {
  const r = await sendRetryable(
    "Runtime.evaluate",
    { expression: "location.href", returnByValue: true },
    sid
  );
  documentHref = r.result && r.result.value ? r.result.value : "";
  if (documentHref && !documentHref.startsWith("about:")) break;
  await delay(250);
}
if (!documentHref || documentHref.startsWith("about:")) {
  console.error("the app document never left about:blank (last href: " + documentHref + ")");
  process.exit(6);
}
console.log("  [cdp] attached to " + documentHref);

// Collect everything the app logs, so a failure inside a rAF callback
// (which the page swallows) still shows up here.
const consoleLines = [];
const noteConsole = (line) => {
  consoleLines.push(line);
  // Print as it happens: a stall in a later phase must not hide what the
  // app said before it.
  console.log("  [app] " + line);
};
ws.addEventListener("message", (ev) => {
  const msg = JSON.parse(ev.data.toString());
  if (msg.method === "Runtime.consoleAPICalled") {
    const text = (msg.params.args || [])
      .map((a) => (a.value !== undefined ? a.value : a.description ?? a.type))
      .join(" ");
    noteConsole("[" + msg.params.type + "] " + text);
  }
  if (msg.method === "Runtime.exceptionThrown") {
    const d = msg.params.exceptionDetails || {};
    noteConsole(
      "[exception] " + (d.text || "") + " " + (d.exception?.description || "")
    );
  }
  if (msg.method === "Log.entryAdded") {
    const e = msg.params.entry || {};
    noteConsole("[" + (e.level || "log") + "] " + (e.text || ""));
  }
});

// A page evaluate is NOT retried: most of them drive the app (draw,
// step, copy, save, rename), and running one twice applies it twice --
// a second rectangle on the frame, a second copy, a second rename.
// The reads below use `evaluateRead`, which may be retried because
// running a read twice changes nothing.
const evaluate = async (expression, timeoutMs = 60000) => {
  const call = send(
    "Runtime.evaluate",
    { expression, returnByValue: true, awaitPromise: true },
    sid
  );
  const guard = new Promise((_, rej) =>
    setTimeout(() => rej(new Error("page evaluate timed out: " + expression.slice(0, 80))), timeoutMs)
  );
  const r = await Promise.race([call, guard]);
  if (r.exceptionDetails) {
    throw new Error(
      "page exception: " +
        r.exceptionDetails.text +
        " " +
        (r.exceptionDetails.exception?.description ?? "")
    );
  }
  return r.result.value;
};

// A read-only evaluate: safe to retry, because it only looks at the
// app's state.
const evaluateRead = async (expression, timeoutMs = 60000) => {
  const call = sendRetryable(
    "Runtime.evaluate",
    { expression, returnByValue: true, awaitPromise: true },
    sid
  );
  const guard = new Promise((_, rej) =>
    setTimeout(() => rej(new Error("page evaluate timed out: " + expression.slice(0, 80))), timeoutMs)
  );
  const r = await Promise.race([call, guard]);
  if (r.exceptionDetails) {
    throw new Error(
      "page exception: " +
        r.exceptionDetails.text +
        " " +
        (r.exceptionDetails.exception?.description ?? "")
    );
  }
  return r.result.value;
};

// Force the compositor to produce a frame: the only way to make the
// suspended requestAnimationFrame run in a hidden page.
let framesForced = 0;
const forceFrame = async () => {
  framesForced++;
  await send(
    "Page.captureScreenshot",
    { format: "jpeg", quality: 1, clip: { x: 0, y: 0, width: 8, height: 8, scale: 1 } },
    sid
  );
  // Give the rAF callbacks a moment to run.
  await new Promise((r) => setTimeout(r, 120));
};

// ---------------------------------------------------------------------------
// Phase 0 — take the app over.
//
// The app auto-loads the last folder from its local storage when it
// starts, and that scan can take minutes on a big dataset -- long
// enough to replace the file list in the middle of the run and to
// derail the drive. So the harness starts from a clean slate: it saves
// the app's local state, clears it and reloads the page, which leaves
// the app with no folder to auto-load. The saved state is put back at
// the end.
// ---------------------------------------------------------------------------
phase("clear the app's auto-load state");
const savedStorage = await evaluateRead(`(() => {
  const data = {};
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    data[k] = localStorage.getItem(k);
  }
  localStorage.clear();
  return JSON.stringify(data);
})()`);

// The reload is a CDP command, not a `location.reload()` scheduled inside
// the page. Scheduling it inside the page left a window in which a
// command in flight was failed with "Inspected target navigated or
// closed"; over CDP the navigation is explicit, and the reading and
// clearing of the storage above is idempotent, so it can simply be
// retried if the page moves under it.
phase("reload");
await sendRetryable("Page.reload", { ignoreCache: false }, sid);

phase("wait for the app to come back");
let booted = false;
for (let i = 0; i < 80 && !booted; i++) {
  await new Promise((r) => setTimeout(r, 500));
  try {
    booted = await evaluate("!!window.__labelerDebug");
  } catch (e) {
    // The execution context is still being replaced.
  }
}
if (!booted) {
  console.error("the app did not come back after the reload");
  process.exit(5);
}

// ---------------------------------------------------------------------------
// Phase 1 — in the page: load the folder, select the video, wait for the
// first frame, and install the helpers the later phases use.
// ---------------------------------------------------------------------------
const setup = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const dbg = window.__labelerDebug;
  if (!dbg) throw new Error("no __labelerDebug bundle");
  const st = dbg.state;

  const waitFor = async (pred, ms = 25000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (pred()) return true;
      await sleep(80);
    }
    return false;
  };

  const overlay = () => document.querySelector("canvas.annotation-overlay");
  const rectOf = (el) => {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
  };

  // Step to a frame, waiting for the extraction to land on screen.
  const stepTo = async (target) => {
    const log = [];
    for (let guard = 0; guard < 60; guard++) {
      if (st.currentFrame === target) break;
      const dir = st.currentFrame < target ? 1 : -1;
      const before = st.els.image.src;
      document.getElementById(dir > 0 ? "frame-next" : "frame-prev").click();
      const reached = await waitFor(() => st.currentFrame === target, 8000);
      const changed = await waitFor(
        () => st.els.image.src !== before && st.els.image.complete,
        8000,
      );
      log.push({
        guard,
        dir,
        reached,
        changed,
        frame: st.currentFrame,
        srcLen: String(st.els.image.src || "").length,
        complete: st.els.image.complete,
        natW: st.els.image.naturalWidth,
      });
      // Neither the frame counter nor the picture moved: stop instead of
      // spinning for minutes.
      if (!reached && !changed) break;
    }
    return { frame: st.currentFrame, log };
  };

  // The drawing tools live in the toolbar; pick one the way a user does.
  const setMode = (mode) => {
    const btn = document.querySelector('.mode-btn[data-mode="' + mode + '"]');
    if (!btn) throw new Error("no mode button for " + mode);
    btn.click();
    return st.mode;
  };

  // A real mouse gesture on the overlay canvas.
  const drag = (from, to) => {
    const el = overlay();
    const fire = (type, x, y, extra) =>
      el.dispatchEvent(new MouseEvent(type, Object.assign({
        bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0,
      }, extra || {})));
    fire("mousedown", from.x, from.y);
    fire("mousemove", (from.x + to.x) / 2, (from.y + to.y) / 2);
    fire("mousemove", to.x, to.y);
    fire("mouseup", to.x, to.y);
  };

  // Image coordinates -> client coordinates. The canvas is co-located
  // with the <img> and the app divides the client offset by the view
  // zoom, so this is the exact inverse of its own mouseToImg().
  const toClient = (pt) => {
    const r = rectOf(overlay());
    const z = (dbg.canvas && dbg.canvas.view && dbg.canvas.view.zoom) || 1;
    return { x: r.x + pt[0] * z, y: r.y + pt[1] * z };
  };

  // The gesture the polygon, keypoint and binding modes are driven by:
  // one click on the frame.
  const clickAt = (pt) => {
    const el = overlay();
    const p = toClient(pt);
    el.dispatchEvent(new MouseEvent("click", {
      bubbles: true, cancelable: true, clientX: p.x, clientY: p.y, button: 0,
    }));
  };

  // The double click that closes a polygon.
  const dblClickAt = (pt) => {
    const el = overlay();
    const p = toClient(pt);
    el.dispatchEvent(new MouseEvent("dblclick", {
      bubbles: true, cancelable: true, clientX: p.x, clientY: p.y, button: 0,
    }));
  };

  // The rectangle gesture, in image coordinates.
  const dragAt = (from, to) => {
    const el = overlay();
    const a = toClient(from);
    const b = toClient(to);
    const fire = (type, p) =>
      el.dispatchEvent(new MouseEvent(type, {
        bubbles: true, cancelable: true, clientX: p.x, clientY: p.y, button: 0,
      }));
    fire("mousedown", a);
    fire("mousemove", { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
    fire("mousemove", b);
    fire("mouseup", b);
  };

  const zoomIn = (x, y) => {
    const el = overlay();
    el.dispatchEvent(new WheelEvent("wheel", {
      bubbles: true, cancelable: true, clientX: x, clientY: y,
      ctrlKey: true, deltaY: -400,
    }));
  };

  window.__e2e = { sleep, waitFor, stepTo, setMode, drag, zoomIn, toClient, clickAt, dblClickAt, dragAt, overlay, rectOf, dbg, st };

  // Watch the annotation count of the current frame, so a stray extra
  // annotation can be pinned to the moment it appeared.
  window.__e2e.timeline = [];
  {
    let last = -1;
    const t0 = Date.now();
    setInterval(() => {
      const n = (st.label && st.label.infos ? st.label.infos : []).length;
      if (n !== last) {
        window.__e2e.timeline.push({
          t: Date.now() - t0,
          frame: st.currentFrame,
          n,
          dirty: st.dirty,
        });
        last = n;
      }
    }, 100);
  }

  // Log every mouse event the overlay canvas receives, so a duplicate
  // annotation can be traced back to the gesture that produced it.
  window.__e2e.events = [];
  {
    const el = overlay();
    for (const type of ["mousedown", "mousemove", "mouseup", "click"]) {
      el.addEventListener(type, (ev) => {
        window.__e2e.events.push(
          type + "@" + Math.round(ev.clientX) + "," + Math.round(ev.clientY)
        );
      });
    }
  }

  await dbg.loadFolder(${JSON.stringify(videoDir)});
  await sleep(400);

  const item = document.querySelector("#file-list li.video-item");
  if (!item) throw new Error("no video item in the sidebar");
  item.click();
  await waitFor(() => st.els.image.complete && st.els.image.naturalWidth > 0);
  await sleep(200);

  return JSON.stringify({
    images: st.images.length,
    videos: st.videos.length,
    mediaKind: st.mediaKind,
    currentFrame: st.currentFrame,
    frameCount: st.videoMeta && st.videoMeta.frameCount,
    fps: st.videoMeta && st.videoMeta.fps,
    metaOk: st.videoMeta && st.videoMeta.ok,
    imgIsJpeg: String(st.els.image.src || "").startsWith("data:image/jpeg;base64,"),
    imgBytes: String(st.els.image.src || "").length,
    timelineVisible: !document.getElementById("timeline").classList.contains("hidden"),
    frameNo: document.getElementById("frame-no").textContent,
    frameTotal: document.getElementById("frame-total").textContent,
    coverage: document.getElementById("frame-coverage").textContent,
  });
})()`;

phase("setup");
const setupReport = JSON.parse(await evaluate(setup));
console.log("=== setup ===");
console.log(JSON.stringify(setupReport, null, 2));
await forceFrame();

// ---------------------------------------------------------------------------
// Phase 2 — in the page: the geometry after the layout has run.
// ---------------------------------------------------------------------------
const geometry = `(() => {
  const { dbg, st, overlay, rectOf } = window.__e2e;
  const img = document.getElementById("image");
  const el = overlay();
  const r = el ? el.getBoundingClientRect() : null;
  return JSON.stringify({
    canvasNatural: dbg.canvas && dbg.canvas.natural,
    canvasView: dbg.canvas && dbg.canvas.view,
    imgNaturalState: st.imgNatural,
    imgDisplay: st.imgDisplay,
    overlayRect: el ? rectOf(el) : null,
    imgRect: img ? rectOf(img) : null,
    aspectRatio: document.getElementById("image-frame")
      ? document.getElementById("image-frame").style.aspectRatio : null,
    overlayWidthStyle: el ? el.style.width : null,
  });
})()`;

const geoReport = JSON.parse(await evaluate(geometry));
console.log("=== geometry ===");
console.log(JSON.stringify(geoReport, null, 2));

// ---------------------------------------------------------------------------
// Phase 3 — step to frame 5, zoom in, draw a rectangle.
// ---------------------------------------------------------------------------
const step5 = JSON.parse(await evaluate(`(async () => {
  const { stepTo } = window.__e2e;
  const r = await stepTo(5);
  return JSON.stringify(r);
})()`));
console.log("=== stepTo(5) ===");
console.log(JSON.stringify(step5, null, 2));
await forceFrame();

const zoom = JSON.parse(await evaluate(`(() => {
  const { dbg, st, overlay, rectOf, zoomIn } = window.__e2e;
  const el = overlay();
  const r = rectOf(el);
  const before = dbg.canvas.view.zoom;
  // A real ctrl+wheel zoom at the middle of the frame.
  zoomIn(r.x + r.w / 2, r.y + r.h / 2);
  return JSON.stringify({
    frame: st.currentFrame,
    zoomBefore: before,
    zoomAfter: dbg.canvas.view.zoom,
    userAdjustedView: st.userAdjustedView,
    overlayRect: r,
  });
})()`));

await evaluate(`(() => {
  const { drag, overlay, rectOf, setMode, st } = window.__e2e;
  const mode = setMode("rect");
  const r = rectOf(overlay());
  // Draw inside the frame: the overlay is co-located with the <img>, so
  // these are the frame's own pixels.
  drag(
    { x: r.x + r.w * 0.25, y: r.y + r.h * 0.25 },
    { x: r.x + r.w * 0.60, y: r.y + r.h * 0.60 },
  );
  return JSON.stringify({ mode });
})()`);
await forceFrame();

const drawn = JSON.parse(await evaluateRead(`(() => {
  const { st, dbg } = window.__e2e;
  return JSON.stringify({
    frame: st.currentFrame,
    annotations: (st.label && st.label.infos ? st.label.infos : []).length,
    first: (st.label && st.label.infos && st.label.infos[0]) || null,
    draftPoints: st.draftPoints ? st.draftPoints.length : -1,
    dirty: st.dirty,
    zoom: dbg.canvas.view.zoom,
  });
})()`));

// ---------------------------------------------------------------------------
// Phase 4 — step to frame 9: the rectangle must be gone, the zoom must stay.
// ---------------------------------------------------------------------------
const step9 = JSON.parse(await evaluate(`(async () => {
  const { stepTo } = window.__e2e;
  const r = await stepTo(9);
  return JSON.stringify(r);
})()`));
console.log("=== stepTo(9) ===");
console.log(JSON.stringify(step9, null, 2));
await forceFrame();

const frame9 = JSON.parse(await evaluateRead(`(() => {
  const { st, dbg } = window.__e2e;
  return JSON.stringify({
    frame: st.currentFrame,
    annotations: (st.label && st.label.infos ? st.label.infos : []).length,
    zoom: dbg.canvas.view.zoom,
    coverage: document.getElementById("frame-coverage").textContent,
    frameNo: document.getElementById("frame-no").textContent,
  });
})()`));

// ---------------------------------------------------------------------------
// Phase 5 — go back to frame 5, copy it to frame 6, then save.
// ---------------------------------------------------------------------------
const step5b = JSON.parse(await evaluate(`(async () => {
  const { stepTo } = window.__e2e;
  const r = await stepTo(5);
  return JSON.stringify(r);
})()`));
console.log("=== stepTo(5) again ===");
console.log(JSON.stringify(step5b, null, 2));
await forceFrame();

const beforeCopy = JSON.parse(await evaluateRead(`(() => {
  const { st } = window.__e2e;
  return JSON.stringify({
    frame: st.currentFrame,
    annotations: (st.label && st.label.infos ? st.label.infos : []).length,
    id: (st.label && st.label.infos && st.label.infos[0] && st.label.infos[0].id) || null,
    // Every annotation, so a stray extra one can be told apart from
    // the drawn rectangle: a second rectangle with the same points means
    // the gesture was applied twice, a degenerate one means a stray
    // press.
    all: (st.label && st.label.infos ? st.label.infos : []).map((i) => ({
      id: i.id, shape: i.shape, type: i.type, points: i.points,
    })),
  });
})()`));

await evaluate(`(async () => {
  document.getElementById("frame-copy-next").click();
  await window.__e2e.sleep(1200);
  return "1";
})()`);
await forceFrame();

const afterCopy = JSON.parse(await evaluateRead(`(() => {
  const { st } = window.__e2e;
  return JSON.stringify({
    frame: st.currentFrame,
    annotations: (st.label && st.label.infos ? st.label.infos : []).length,
    id: (st.label && st.label.infos && st.label.infos[0] && st.label.infos[0].id) || null,
    coverage: document.getElementById("frame-coverage").textContent,
    annotatedFrames: st.annotatedFrames,
  });
})()`));

await evaluate(`(async () => {
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true }));
  await window.__e2e.sleep(1500);
  return "1";
})()`);
await forceFrame();

const saved = JSON.parse(await evaluateRead(`(() => {
  const { st } = window.__e2e;
  return JSON.stringify({
    dirty: st.dirty,
    annotatedFrames: st.annotatedFrames,
    coverage: document.getElementById("frame-coverage").textContent,
  });
})()`));

// ---------------------------------------------------------------------------
// Phase 6 — the other three primitives on a video frame.
//
// The rectangle is the only primitive the video path was ever exercised
// with, but a video frame is just a label document: the polygon, the
// keypoint and the binding have to work there too. They are driven the
// way a user drives them -- the toolbar picks the mode, the mouse clicks
// on the frame.
//
// The annotations go on frame 12, a frame nothing else touches, so the
// disk assertions can tell them apart from the rectangle on frame 5 and
// its copy on frame 6.
// ---------------------------------------------------------------------------
const primitives = JSON.parse(await evaluate(`(async () => {
  const { stepTo, setMode, clickAt, dblClickAt, dragAt, st } = window.__e2e;
  await stepTo(12);

  // A rectangle in the upper left.
  setMode("rect");
  dragAt([40, 40], [120, 100]);

  // A polygon in the lower right: three vertices, then the double click
  // that closes it.
  setMode("polygon");
  clickAt([200, 140]);
  clickAt([280, 140]);
  clickAt([240, 200]);
  dblClickAt([240, 200]);

  // A keypoint in the lower left.
  setMode("keypoint");
  clickAt([40, 180]);

  // A binding between the keypoint and the rectangle: the first click
  // picks the endpoint, the second one completes it.
  setMode("binding");
  clickAt([40, 180]);
  clickAt([80, 70]);

  await window.__e2e.sleep(200);
  return JSON.stringify({
    frame: st.currentFrame,
    infos: (st.label && st.label.infos ? st.label.infos : []).map((i) => ({
      id: i.id, shape: i.shape, type: i.type, points: i.points,
    })),
    bindings: (st.label && st.label.bindings ? st.label.bindings : []).map((b) => ({
      id: b.id, from: b.from, to: b.to, type: b.type,
    })),
    draftPoints: st.draftPoints ? st.draftPoints.length : -1,
    bindingFromId: st.bindingFromId,
    dirty: st.dirty,
  });
})()`));
await forceFrame();
console.log("=== primitives on frame 12 ===");
console.log(JSON.stringify(primitives, null, 2));

// Put them on disk before the frame switch below.
await evaluate(`(async () => {
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true }));
  await window.__e2e.sleep(1500);
  return "1";
})()`);
await forceFrame();

// ---------------------------------------------------------------------------
// Phase 7 — a gesture in progress belongs to the frame it was started on.
//
// A draft polygon and a pending binding live in the host's state until
// the gesture is finished, and nothing else clears them -- only a mode
// change, Escape, or finishing the gesture does. A frame switch used to
// carry them over: the ghost vertices were drawn on the new frame and
// the next click closed the polygon *there*, and a pending binding
// pointed at an annotation id that does not exist on the new frame.
// ---------------------------------------------------------------------------
const draftLeak = JSON.parse(await evaluate(`(async () => {
  const { stepTo, setMode, clickAt, st } = window.__e2e;

  // A half-drawn polygon on frame 12.
  setMode("polygon");
  clickAt([60, 60]);
  clickAt([120, 60]);
  const before = { frame: st.currentFrame, draftPoints: st.draftPoints.length };

  // Switch to another frame: the draft must not follow.
  await stepTo(13);
  const after = { frame: st.currentFrame, draftPoints: st.draftPoints.length };

  // A pending binding on frame 12: the first click picks the endpoint,
  // the second one is never made.
  //
  // The endpoint is the polygon, not the keypoint: the canvas hit-tests
  // the *bindings* before the annotations ("bindings first so they win
  // over their endpoints"), so an annotation that already is the end of
  // a binding cannot be picked again.
  await stepTo(12);
  setMode("binding");
  const poly = (st.label.infos || []).find((i) => i.shape === "polygon");
  if (!poly) throw new Error("the polygon is gone from frame 12");
  const c = poly.points.reduce(
    (acc, p) => [acc[0] + p[0] / poly.points.length, acc[1] + p[1] / poly.points.length],
    [0, 0],
  );
  clickAt(c);
  const pendingBefore = { bindingFromId: st.bindingFromId };

  // And another frame switch.
  await stepTo(13);
  const pendingAfter = { frame: st.currentFrame, bindingFromId: st.bindingFromId };

  // Back to frame 12: what it carried must still be there.
  await stepTo(12);
  const back = {
    frame: st.currentFrame,
    infos: (st.label && st.label.infos ? st.label.infos : []).length,
    bindings: (st.label && st.label.bindings ? st.label.bindings : []).length,
  };
  return JSON.stringify({ before, after, pendingBefore, pendingAfter, back });
})()`));
await forceFrame();
console.log("=== a gesture in progress must not survive a frame switch ===");
console.log(JSON.stringify(draftLeak, null, 2));

// ---------------------------------------------------------------------------
// Phase 8 — undo must not carry another frame's label onto this one.
//
// The undo stack holds snapshots of the label that was on screen. The
// image path drops it when it loads an image (`loadLabelFor`); the video
// path used to keep it across a frame switch, so an undo restored the
// *other* frame's label onto the current one -- and the next autosave
// wrote it, deleting the current frame's annotations. That is the very
// failure the per-frame schema exists to prevent.
// ---------------------------------------------------------------------------
const undoLeak = JSON.parse(await evaluate(`(async () => {
  const { stepTo, setMode, dragAt, st } = window.__e2e;

  // Draw on frame 13, so the undo stack holds frame 13's label.
  await stepTo(13);
  setMode("rect");
  dragAt([40, 40], [120, 100]);
  await window.__e2e.sleep(200);
  const drawn = { frame: st.currentFrame, annotations: st.label.infos.length };

  // Back to frame 12, which carries three annotations, and undo.
  await stepTo(12);
  const before = {
    frame: st.currentFrame,
    annotations: st.label.infos.length,
    undoDisabled: document.getElementById("undo-btn").disabled,
  };
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true }));
  await window.__e2e.sleep(600);
  const after = {
    frame: st.currentFrame,
    annotations: st.label.infos.length,
    undoDisabled: document.getElementById("undo-btn").disabled,
  };

  // And frame 13 must still carry its own rectangle.
  await stepTo(13);
  const back13 = { frame: st.currentFrame, annotations: st.label.infos.length };
  return JSON.stringify({ drawn, before, after, back13 });
})()`));
await forceFrame();
console.log("=== undo must not carry another frame's label onto this one ===");
console.log(JSON.stringify(undoLeak, null, 2));

// ---------------------------------------------------------------------------
// Phase 9 — the class rename. It rewrites the whole document on disk, so
// every frame's set has to follow, and the current frame has to be read
// back — otherwise the next autosave would write the old class name back
// over the rename.
// ---------------------------------------------------------------------------
const renamed = JSON.parse(await evaluateRead(`(async () => {
  const { st } = window.__e2e;
  // The app asks for the new name and for a confirmation. An automated
  // run answers them the way a user would.
  window.prompt = () => "widget";
  window.confirm = () => true;
  const item = document.querySelector('[data-action="rename-class-current"]');
  if (!item) throw new Error("no rename-class menu item");
  item.click();
  await window.__e2e.sleep(3000);
  return JSON.stringify({
    labelTypes: (st.label && st.label.infos ? st.label.infos : []).map((i) => i.type),
    classes: st.classes.map((c) => c.name),
    // Which class the rename took as its source: the sidebar's selected
    // class, or the class box's value. If the annotation was drawn with
    // one class and the rename used another, nothing is renamed at all.
    classIndex: st.classIndex,
    classType: st.classType,
    dirty: st.dirty,
  });
})()`));
await forceFrame();

// Save once more: a stale in-memory label would put "object" back.
await evaluate(`(async () => {
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true }));
  await window.__e2e.sleep(1500);
  return "1";
})()`);
await forceFrame();

// ---------------------------------------------------------------------------
// Phase 10 — the class list has to show the video's own classes.
//
// The sidebar's class list is built by `scan_classes`, which reads the
// *label* directory. A video dataset keeps its labels in the sibling
// `Label@demo/` folder. When the label-dir derivation did not know the
// `Video@` prefix, the scan read the video folder instead: it holds no
// label documents at all, so the sidebar fell back to the built-in
// seed list and the video's own class never appeared.
//
// The rename above left "widget" on every frame on disk, so a rescan
// has to find it -- and count it.
// ---------------------------------------------------------------------------
const classList = JSON.parse(await evaluateRead(`(async () => {
  const { st } = window.__e2e;
  const item = document.querySelector('[data-action="rescan-classes"]');
  if (!item) throw new Error("no rescan-classes menu item");
  item.click();
  await window.__e2e.sleep(2000);
  return JSON.stringify({
    classes: (st.classes || []).map((c) => ({ name: c.name, count: c.count })),
    sidebar: Array.from(document.querySelectorAll("#class-list li")).map(
      (li) => li.textContent,
    ),
    classCount: document.getElementById("class-count").textContent,
  });
})()`));
await forceFrame();
console.log("=== the class list of a video dataset ===");
console.log(JSON.stringify(classList, null, 2));

const report = {
  setup: setupReport,
  geometry: geoReport,
  zoom: zoom,
  drawn,
  frame9,
  beforeCopy,
  afterCopy,
  saved,
  primitives,
  draftLeak,
  undoLeak,
  renamed,
  classList,
  framesForced,
  events: await evaluateRead(`JSON.stringify(window.__e2e.events || [])`),
  timeline: await evaluateRead(`JSON.stringify(window.__e2e.timeline || [])`),
};
console.log(JSON.stringify(report, null, 2));

// Put the app's local state back (the recent-folder list).
try {
  await evaluate(`(() => {
    const data = ${savedStorage};
    for (const k of Object.keys(data)) localStorage.setItem(k, data[k]);
    return "1";
  })()`);
} catch (e) {
  console.log("could not restore the local storage: " + e.message);
}

console.log("\n=== app console ===");
for (const l of consoleLines) console.log(l);

// ---------------------------------------------------------------------------
// The disk check.
// ---------------------------------------------------------------------------
console.log("\n=== label document on disk ===");
if (!existsSync(labelPath)) {
  console.log("MISSING: " + labelPath);
  process.exit(4);
}
const doc = JSON.parse(readFileSync(labelPath, "utf8"));
console.log("img_name: " + doc.img_name);
console.log("top-level infos: " + (doc.infos || []).length);
console.log("frame_labels: " + (doc.frame_labels || []).length);
for (const s of doc.frame_labels || []) {
  console.log(
    "  frames=" + JSON.stringify(s.frames) +
    " infos=" + (s.infos || []).length +
    " ids=" + JSON.stringify((s.infos || []).map((i) => i.id))
  );
}

const problems = [];
if (setupReport.videos !== 1) problems.push("the folder scan did not find exactly one video");
if (!setupReport.imgIsJpeg) problems.push("frame 0 was not extracted as a JPEG");
if (setupReport.frameCount !== 30) problems.push("ffprobe did not report 30 frames");
if (setupReport.frameTotal !== "30") problems.push("the frame counter shows " + setupReport.frameTotal + " instead of 30");
if (setupReport.mediaKind !== "video") problems.push("the app did not switch to video mode");

// The canvas must be sized for the frame, and the overlay must sit on
// top of the <img> pixel for pixel: the mouse math reads the overlay's
// rect, so a drifting overlay would put the annotation in the wrong
// place.
if (!geoReport.canvasNatural || geoReport.canvasNatural.w !== 320) {
  problems.push("the canvas was not sized for the frame: " + JSON.stringify(geoReport.canvasNatural));
}
if (!geoReport.overlayRect || !geoReport.imgRect) {
  problems.push("the overlay or the <img> has no rect");
} else {
  if (geoReport.overlayRect.x !== geoReport.imgRect.x ||
      geoReport.overlayRect.y !== geoReport.imgRect.y ||
      geoReport.overlayRect.w !== geoReport.imgRect.w ||
      geoReport.overlayRect.h !== geoReport.imgRect.h) {
    problems.push("the overlay and the <img> are not co-located: " +
      JSON.stringify(geoReport.overlayRect) + " vs " + JSON.stringify(geoReport.imgRect));
  }
  const fitZoom = geoReport.canvasView ? geoReport.canvasView.zoom : 0;
  const expected = Math.round(320 * fitZoom);
  if (Math.abs(geoReport.imgRect.w - expected) > 2) {
    problems.push("the <img> is " + geoReport.imgRect.w + " wide, expected " + expected +
      " (the frame at zoom " + fitZoom + ")");
  }
}
if (!geoReport.canvasView || !(geoReport.canvasView.zoom > 0)) {
  problems.push("the view was never fitted");
}

if (drawn.annotations !== 1) problems.push("the rectangle was not added to frame 5");
if (!drawn.first || drawn.first.shape !== "rect") problems.push("the annotation is not a rectangle");
if (!drawn.dirty) problems.push("the document was not marked dirty");
if (!(zoom.zoomAfter > zoom.zoomBefore)) {
  problems.push("the ctrl+wheel zoom did nothing: " + zoom.zoomBefore + " -> " + zoom.zoomAfter);
}

if (frame9.frame !== 9) problems.push("the timeline did not reach frame 9");
if (frame9.annotations !== 0) problems.push("frame 9 still shows frame 5's rectangle");
if (Math.abs(frame9.zoom - zoom.zoomAfter) > 0.001) {
  problems.push("the frame step reset the zoom: " + zoom.zoomAfter + " -> " + frame9.zoom);
}

if (beforeCopy.annotations !== 1) problems.push("frame 5 lost its rectangle");
if (afterCopy.frame !== 6) problems.push("copy-to-next did not move to frame 6");
if (afterCopy.annotations !== 1) problems.push("the copy did not land on frame 6");
if (afterCopy.id !== beforeCopy.id) problems.push("the copy changed the object id");

// The three primitives on frame 12: the polygon, the keypoint and the
// binding all have to work on a video frame, not only the rectangle.
const primShapes = (primitives.infos || []).map((i) => i.shape).sort();
if (primShapes.join(",") !== "keypoint,polygon,rect") {
  problems.push("frame 12 does not carry the three primitives: " + JSON.stringify(primShapes));
}
if (primitives.frame !== 12) problems.push("the primitives were not drawn on frame 12");
if ((primitives.bindings || []).length !== 1) {
  problems.push("frame 12 does not carry the binding");
}
if (primitives.draftPoints !== 0) problems.push("the polygon draft was not committed");
if (primitives.bindingFromId !== null) problems.push("the binding is still pending after it was made");

// A gesture in progress must not survive a frame switch: the draft
// belongs to the frame it was started on, and so does the pending
// binding.
if (draftLeak.before.draftPoints !== 2) problems.push("the polygon draft was not built");
if (draftLeak.after.draftPoints !== 0) {
  problems.push("the draft polygon survived the frame switch: " + draftLeak.after.draftPoints);
}
if (draftLeak.pendingBefore.bindingFromId === null) {
  problems.push("the pending binding was never picked up");
}
if (draftLeak.pendingAfter.bindingFromId !== null) {
  problems.push("the pending binding survived the frame switch");
}
if (draftLeak.back.infos !== 3) problems.push("frame 12 lost its annotations");
if (draftLeak.back.bindings !== 1) problems.push("frame 12 lost its binding");

// Undo must not carry another frame's label onto the current frame.
if (undoLeak.drawn.annotations !== 1) problems.push("the rectangle on frame 13 was not drawn");
if (undoLeak.before.annotations !== 3) problems.push("frame 12 lost its annotations before the undo");
if (undoLeak.after.annotations !== 3) {
  problems.push("the undo carried another frame's label onto frame 12: " + undoLeak.after.annotations);
}
if (!undoLeak.before.undoDisabled) {
  problems.push("the undo button is still enabled after the frame switch");
}
if (undoLeak.back13.annotations !== 1) problems.push("frame 13 lost its rectangle");

const sets = doc.frame_labels || [];
if (sets.length !== 4) problems.push("expected four frame sets on disk, got " + sets.length);
const set5 = sets.find((s) => s.frames.includes(5));
const set6 = sets.find((s) => s.frames.includes(6));
const set12 = sets.find((s) => s.frames.includes(12));
const set13 = sets.find((s) => s.frames.includes(13));
if (!set5) problems.push("frame 5 is not on disk");
if (!set6) problems.push("frame 6 is not on disk");
if (!set12) problems.push("frame 12 is not on disk");
if (!set13) problems.push("frame 13 is not on disk");
if (set5 && (set5.infos || []).length !== 1) problems.push("frame 5 does not carry the rectangle");
if (set6 && (set6.infos || []).length !== 1) problems.push("frame 6 does not carry the copy");
if (set5 && set6 && set5.infos[0].id !== set6.infos[0].id) problems.push("the copy changed the id on disk");
if (set13 && (set13.infos || []).length !== 1) problems.push("frame 13 does not carry its rectangle");
if (set12) {
  const shapes = (set12.infos || []).map((i) => i.shape).sort();
  if (shapes.join(",") !== "keypoint,polygon,rect") {
    problems.push("frame 12 does not carry the three primitives on disk: " + JSON.stringify(shapes));
  }
  const bindings = set12.bindings || [];
  if (bindings.length !== 1) {
    problems.push("frame 12 does not carry the binding on disk");
  } else {
    const ids = new Set((set12.infos || []).map((i) => i.id));
    if (!ids.has(bindings[0].from) || !ids.has(bindings[0].to)) {
      problems.push("the binding points at an annotation the frame does not carry");
    }
  }
}
if (saved.dirty) problems.push("the document is still dirty after Ctrl+S");

// The class rename has to reach every frame of the video, and the frame
// on screen has to be read back — a stale in-memory label would put the
// old class name back on the next save.
const onDiskTypes = sets.flatMap((s) => (s.infos || []).map((i) => i.type));
if (!onDiskTypes.length) problems.push("the rename left no annotations on disk");
else if (onDiskTypes.some((t) => t !== "widget")) {
  problems.push("the rename did not reach every frame: " + JSON.stringify(onDiskTypes));
}
if (!renamed.labelTypes || !renamed.labelTypes.length) {
  problems.push("the current frame has no annotation after the rename");
} else if (renamed.labelTypes.some((t) => t !== "widget")) {
  problems.push("the current frame still shows the old class: " + JSON.stringify(renamed.labelTypes));
}

// The class list is built from the label directory, so a video dataset
// has to show the video's own class -- counted from the document on
// disk, not from the built-in seed list.
const widget = (classList.classes || []).find((c) => c.name === "widget");
if (!widget) {
  problems.push("the class list does not carry the video's own class: " +
    JSON.stringify((classList.classes || []).map((c) => c.name)));
} else if (!(widget.count > 0)) {
  problems.push("the video's class is in the list but its count is 0: " + JSON.stringify(widget));
}
if (!(classList.sidebar || []).some((t) => t.includes("widget"))) {
  problems.push("the sidebar does not render the video's class: " + JSON.stringify(classList.sidebar));
}

if (problems.length) {
  console.log("\nPROBLEMS:");
  for (const p of problems) console.log("  - " + p);
  process.exit(1);
}
console.log("\nPASS: the Proton app labelled a real video frame, the next frame stayed empty, the zoom survived the frame step, the copy landed on disk, all four primitives work on a video frame, a gesture in progress does not survive a frame switch, undo does not carry another frame's label onto this one, and the class list shows the video's own classes.");
ws.close();
process.exit(0);
