// Black-box tests for the video controller (frontend/src/video.js).
//
// "Black-box" means: we drive the public surface returned by
// `createVideoController(deps)` and assert only on what the host can
// observe — the IPC calls the controller makes, the state it publishes
// and the frames it asks the backend to read and write.
//
// The backend is faked at the IPC boundary (the same `ext:labeler/*`
// op names the real Moon side registers), so these tests run without
// ffmpeg and without a filesystem. What they lock is the half of the
// video feature that lives in the frontend:
//
//   - one annotation set per frame (the bug the schema was designed
//     against: a box drawn on frame 5 silently reappearing on frame 9),
//   - "copy this frame to the next" keeping the object ids but not the
//     coordinates,
//   - the annotated-frame list and the coverage readout staying in step
//     with what was actually written,
//   - a missing ffmpeg being reported to the user instead of thrown.

import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

function freshWindow() {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    pretendToBeVisual: true,
    url: "http://localhost/",
  });
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  globalThis.HTMLElement = dom.window.HTMLElement;
  return dom.window;
}

/**
 * A fake Moon side. It keeps one document per video, exactly like the
 * real backend: `frame_labels` is a list of { frames, infos, bindings }
 * sets, and a frame that has no set of its own falls back to the
 * default set (the empty one here).
 */
function makeBackend({ frameCount = 30, fps = 10, toolError = null, gateVideoInfo = null, gateFirstWrite = null } = {}) {
  const docs = new Map(); // path -> { frame_labels: [...] }
  const calls = [];

  function setFor(doc, frame) {
    if (!doc) return null;
    const hit = doc.frame_labels.find((s) => s.frames.includes(frame));
    return hit || null;
  }

  const bridge = {
    core: {
      async invokeOp(op, payload) {
        calls.push({ op, payload });
        if (op === "ext:labeler/serialize_label") {
          // The real backend round-trips through the Moon normalizer; the
          // normalizer is not what these tests are about, so echo the
          // text back after a JSON round-trip.
          return { text: payload.label_text, err: "" };
        }
        if (op === "ext:labeler/read_video_info") {
          if (gateVideoInfo) await gateVideoInfo.promise;
          if (toolError) return { ok: false, error: toolError, message: "no tool" };
          return {
            ok: true, width: 320, height: 240, fps,
            frame_count: frameCount, codec: "h264", duration_ms: 3000,
          };
        }
        if (op === "ext:labeler/read_video_frame") {
          if (toolError) return { ok: false, error: toolError, message: "no tool" };
          return {
            ok: true, mime: "image/jpeg", width: 320, height: 240,
            base64: Buffer.from(`frame-${payload.frame}`).toString("base64"),
          };
        }
        if (op === "ext:labeler/read_video_label") {
          const doc = docs.get(payload.path);
          const set = setFor(doc, payload.frame);
          const annotated = doc
            ? Array.from(new Set(doc.frame_labels.flatMap((s) => s.frames))).sort((a, b) => a - b)
            : [];
          return {
            path: payload.path,
            found: !!doc,
            content: set ? JSON.stringify(set) : "",
            annotated_frames: annotated,
            set_count: doc ? doc.frame_labels.length : 0,
          };
        }
        if (op === "ext:labeler/write_video_label") {
          // The gate holds the first write back, so a frame selection
          // can be parked in its flush while a newer one overtakes it.
          if (gateFirstWrite && !gateFirstWrite.used) {
            gateFirstWrite.used = true;
            await gateFirstWrite.promise;
          }
          const frame = payload.frame;
          const parsed = JSON.parse(payload.content);
          const doc = docs.get(payload.path) || { frame_labels: [] };
          const kept = doc.frame_labels.filter((s) => !s.frames.includes(frame));
          kept.push({ frames: [frame], infos: parsed.infos || [], bindings: parsed.bindings || [] });
          doc.frame_labels = kept.sort((a, b) => a.frames[0] - b.frames[0]);
          docs.set(payload.path, doc);
          return { path: payload.path, set_count: doc.frame_labels.length };
        }
        throw new Error(`unexpected op ${op}`);
      },
    },
  };

  return { bridge, calls, docs };
}

/// Build the controller with a fake host around the fake backend.
async function makeController(opts = {}) {
  freshWindow();
  const backend = makeBackend(opts);
  window.__MoonBit__ = backend.bridge;

  // A fake <img>: setting `src` fires `onload` the way a real element
  // does once the decoded frame is ready. The controller hangs its
  // layout hook off that event, so the fake has to fire it.
  const imageEl = {
    hidden: true,
    _src: "",
    naturalWidth: 320,
    naturalHeight: 240,
    onload: null,
    onerror: null,
    get src() { return this._src; },
    set src(v) {
      this._src = v;
      if (v && typeof this.onload === "function") {
        setTimeout(() => this.onload(), 0);
      }
    },
  };

  const state = {
    videos: [
      { name: "clip_001.mp4", path: "D:/demo/clip_001.mp4", ext: ".mp4", sizeBytes: 14266 },
      { name: "clip_002.mp4", path: "D:/demo/clip_002.mp4", ext: ".mp4", sizeBytes: 20480 },
    ],
    images: [],
    currentVideoIdx: -1,
    currentVideo: null,
    currentFrame: 0,
    currentIndex: -1,
    mediaKind: "image",
    annotatedFrames: [],
    videoMeta: null,
    label: { img_name: "", infos: [], bindings: [], frames: [] },
    dirty: false,
    loadedFromDisk: false,
    classes: [{ name: "object" }],
    classIndex: 0,
    classType: "object",
    els: { image: imageEl },
    labeledPaths: new Set(),
  };

  const hints = [];
  const readout = [];
  const frames = [];
  // The controller asks the host to drop the undo stack when it loads a
  // frame: the history belongs to the frame it was built on.
  let historyResets = 0;

  const { createVideoController } = await import("../src/video.js");
  const controller = createVideoController({
    invokeLabeler: (op, payload) => bridgeInvoke(op, payload),
    getState: () => state,
    setState: (patch) => Object.assign(state, patch),
    renderAnnotations: () => {},
    showEmptyHint: (t) => hints.push(t),
    flashHint: (m, kind) => hints.push(`${kind}:${m}`),
    setTimelineVisible: () => {},
    updateFrameReadout: (frame, total, fps, coverage) => readout.push({ frame, total, fps, coverage }),
    onFrameLoaded: (d, o) => frames.push({ ...d, preserveView: !!o?.preserveView }),
    resetHistory: () => { historyResets++; },
  });

  function bridgeInvoke(op, payload) {
    return backend.bridge.core.invokeOp(`ext:labeler/${op}`, payload);
  }

  return { controller, state, backend, hints, readout, frames, historyResets: () => historyResets };
}

/// Let the fake <img> deliver its `onload`.
const tick = () => new Promise((r) => setTimeout(r, 0));

/// A promise the test can hold open.
function deferred() {
  let release;
  const promise = new Promise((r) => { release = r; });
  return { promise, release };
}

// ---------------------------------------------------------------------------
// The happy path: selecting a video loads its info and frame 0.
// ---------------------------------------------------------------------------

test("selectVideo reads the video info and shows frame 0", async () => {
  const { controller, state, backend, readout } = await makeController();

  await controller.selectVideo(0);

  // `mediaKind` belongs to the host (main.js), not to the controller.
  assert.equal(state.mediaKind, "image");
  assert.equal(state.currentVideo.path, "D:/demo/clip_001.mp4");
  assert.equal(state.currentFrame, 0);
  assert.equal(state.videoMeta.frameCount, 30);
  assert.equal(state.videoMeta.fps, 10);

  // The frame image was handed to the host as a data URL.
  assert.match(state.els.image.src, /^data:image\/jpeg;base64,/);
  assert.equal(state.els.image.src, "data:image/jpeg;base64," +
    Buffer.from("frame-0").toString("base64"));

  const ops = backend.calls.map((c) => c.op);
  assert.ok(ops.includes("ext:labeler/read_video_info"));
  assert.ok(ops.includes("ext:labeler/read_video_frame"));
  assert.ok(ops.includes("ext:labeler/read_video_label"));

  // The readout tells the user where they are.
  const last = readout[readout.length - 1];
  assert.equal(last.frame, 0);
  assert.equal(last.total, 30);
});

// ---------------------------------------------------------------------------
// Frame isolation — the reason the schema exists.
// ---------------------------------------------------------------------------

test("an annotation on frame 5 does not appear on frame 9", async () => {
  const { controller, state, backend } = await makeController();

  await controller.selectVideo(0);
  await controller.selectFrame(5);

  // Draw something on frame 5 and mark the document dirty, exactly like
  // the canvas does when a rect is finished.
  state.label = {
    img_name: "clip_001.mp4",
    frames: [5],
    infos: [{ id: "obj_a", shape: "rect", type: "object", points: [[10, 10], [50, 50]] }],
    bindings: [],
  };
  state.dirty = true;
  await controller.flushCurrentFrame();

  // What landed on disk: one set, for frame 5 only.
  const doc = backend.docs.get("D:/demo/clip_001.mp4");
  assert.equal(doc.frame_labels.length, 1);
  assert.deepEqual(doc.frame_labels[0].frames, [5]);
  assert.equal(doc.frame_labels[0].infos.length, 1);

  // Now go to frame 9. It must be empty.
  await controller.selectFrame(9);
  assert.equal(state.currentFrame, 9);
  assert.deepEqual(state.label.infos, []);
  assert.deepEqual(state.label.bindings, []);

  // And writing frame 9 must not disturb frame 5.
  state.label = {
    img_name: "clip_001.mp4",
    frames: [9],
    infos: [{ id: "obj_b", shape: "rect", type: "object", points: [[70, 70], [90, 90]] }],
    bindings: [],
  };
  state.dirty = true;
  await controller.flushCurrentFrame();

  const doc2 = backend.docs.get("D:/demo/clip_001.mp4");
  assert.equal(doc2.frame_labels.length, 2);
  const frame5 = doc2.frame_labels.find((s) => s.frames.includes(5));
  const frame9 = doc2.frame_labels.find((s) => s.frames.includes(9));
  assert.equal(frame5.infos.length, 1);
  assert.equal(frame5.infos[0].id, "obj_a");
  assert.equal(frame9.infos.length, 1);
  assert.equal(frame9.infos[0].id, "obj_b");
  // The two frames' objects are independent — no shared ids.
  assert.notEqual(frame5.infos[0].id, frame9.infos[0].id);
});

// ---------------------------------------------------------------------------
// "Copy this frame to the next".
// ---------------------------------------------------------------------------

test("copyFrameToNext keeps the object ids but not the coordinates", async () => {
  const { controller, state, backend } = await makeController();

  await controller.selectVideo(0);
  await controller.selectFrame(3);

  state.label = {
    img_name: "clip_001.mp4",
    frames: [3],
    infos: [{ id: "obj_keep", shape: "rect", type: "object", points: [[10, 10], [50, 50]] }],
    bindings: [],
  };
  state.dirty = true;
  await controller.flushCurrentFrame();

  await controller.copyFrameToNext();

  // We moved to frame 4.
  assert.equal(state.currentFrame, 4);

  const doc = backend.docs.get("D:/demo/clip_001.mp4");
  const frame3 = doc.frame_labels.find((s) => s.frames.includes(3));
  const frame4 = doc.frame_labels.find((s) => s.frames.includes(4));
  assert.ok(frame4, "frame 4 got a set");
  // Same id — a consumer can still follow the object across frames.
  assert.equal(frame4.infos[0].id, frame3.infos[0].id);
  // But the copy is a snapshot: editing frame 4 must not move frame 3.
  assert.notEqual(frame4.infos, frame3.infos);
  assert.deepEqual(frame4.infos[0].points, [[10, 10], [50, 50]]);
});

// ---------------------------------------------------------------------------
// The annotated-frame list and the coverage readout.
// ---------------------------------------------------------------------------

test("the annotated-frame list and the coverage readout follow the writes", async () => {
  const { controller, state, readout } = await makeController();

  await controller.selectVideo(0);
  assert.deepEqual(state.annotatedFrames, []);

  await controller.selectFrame(5);
  state.label = {
    img_name: "clip_001.mp4",
    frames: [5],
    infos: [{ id: "obj_a", shape: "rect", type: "object", points: [[1, 1], [2, 2]] }],
    bindings: [],
  };
  state.dirty = true;
  await controller.flushCurrentFrame();

  assert.deepEqual(state.annotatedFrames, [5]);
  const last = readout[readout.length - 1];
  assert.equal(last.coverage, 1);

  await controller.selectFrame(9);
  state.label = {
    img_name: "clip_001.mp4",
    frames: [9],
    infos: [{ id: "obj_b", shape: "rect", type: "object", points: [[1, 1], [2, 2]] }],
    bindings: [],
  };
  state.dirty = true;
  await controller.flushCurrentFrame();

  assert.deepEqual(state.annotatedFrames, [5, 9]);
  assert.equal(readout[readout.length - 1].coverage, 2);
});

// ---------------------------------------------------------------------------
// Stepping frames is clamped to the video's frame count.
// ---------------------------------------------------------------------------

test("stepping past the last frame is clamped, not an error", async () => {
  const { controller, state } = await makeController();

  await controller.selectVideo(0);
  await controller.selectFrame(29);
  assert.equal(state.currentFrame, 29);

  await controller.stepFrame(1);
  assert.equal(state.currentFrame, 29, "frame 29 is the last one");

  await controller.selectFrame(0);
  await controller.stepFrame(-1);
  assert.equal(state.currentFrame, 0, "frame 0 is the first one");
});

// ---------------------------------------------------------------------------
// The view belongs to the video, not to the frame.
// ---------------------------------------------------------------------------

test("stepping to the next frame keeps the zoom, a new video starts fresh", async () => {
  const { controller, frames } = await makeController();

  await controller.selectVideo(0);
  await tick();
  assert.equal(frames.length, 1, "the first frame was handed to the host");
  assert.equal(frames[0].preserveView, false, "the first frame is fitted to the stage");

  await controller.selectFrame(5);
  await tick();
  assert.equal(frames.length, 2);
  assert.equal(
    frames[1].preserveView,
    true,
    "a frame step must not throw away the zoom the user just made",
  );

  await controller.stepFrame(1);
  await tick();
  assert.equal(frames[2].preserveView, true, "stepping keeps the view too");

  // A different video starts from a fresh, fitted view.
  await controller.selectVideo(1);
  await tick();
  assert.equal(frames[3].preserveView, false, "another video gets its own view");
});

// ---------------------------------------------------------------------------
// A selection that is still loading must not throw away the user's frame.
// ---------------------------------------------------------------------------

test("a frame step during a video selection survives the selection", async () => {
  const gate = deferred();
  const { controller, state } = await makeController({ gateVideoInfo: gate });

  // The selection is in flight, waiting for ffprobe.
  const selecting = controller.selectVideo(0);
  await tick();

  // The user steps to the next frame while the selection is still
  // loading. The step is started but not awaited: it is waiting for the
  // same (gated) ffprobe run as the selection.
  const stepping = controller.stepFrame(1);
  gate.release();
  await stepping;
  await selecting;
  await tick();

  assert.equal(
    state.currentFrame,
    1,
    "the frame the user picked is not dragged back to frame 0",
  );
});

// ---------------------------------------------------------------------------
// The same frame has the same data URL: the browser does not fire `load`
// again, so the layout hook has to run anyway.
// ---------------------------------------------------------------------------

test("re-selecting the video still hands the frame to the host", async () => {
  const { controller, frames } = await makeController();

  await controller.selectVideo(0);
  await tick();
  assert.equal(frames.length, 1);

  // The very same frame again: the data URL does not change, so no
  // `load` event fires — the layout hook must still run.
  await controller.selectVideo(0);
  await tick();
  assert.equal(
    frames.length,
    2,
    "the host was handed the frame even though the src did not change",
  );
});

// ---------------------------------------------------------------------------
// The class rename rewrites the whole document on disk; the frontend only
// holds the current frame's set, so the frame has to be read back.
// ---------------------------------------------------------------------------

test("the current frame is re-read after a class rename", async () => {
  const { controller, state, backend } = await makeController();

  await controller.selectVideo(0);
  await controller.selectFrame(5);
  assert.deepEqual(state.label.infos, []);

  // The backend rewrote the document behind the app's back.
  backend.docs.set("D:/demo/clip_001.mp4", {
    frame_labels: [
      {
        frames: [5],
        infos: [{ id: "obj_x", shape: "rect", type: "widget", points: [[1, 1], [2, 2]] }],
        bindings: [],
      },
    ],
  });

  await controller.reloadCurrentFrame();

  assert.equal(state.label.infos.length, 1);
  assert.equal(state.label.infos[0].type, "widget", "the renamed class is on screen");
});

// ---------------------------------------------------------------------------
// One ffprobe run, not two.
// ---------------------------------------------------------------------------

test("concurrent callers share one ffprobe run", async () => {
  const gate = deferred();
  const { controller, backend } = await makeController({ gateVideoInfo: gate });

  const a = controller.getVideoMeta("D:/demo/clip_001.mp4");
  const b = controller.getVideoMeta("D:/demo/clip_001.mp4");
  gate.release();
  await Promise.all([a, b]);

  const infoCalls = backend.calls.filter((c) => c.op === "ext:labeler/read_video_info");
  assert.equal(infoCalls.length, 1, "the video info is fetched once");
});

// ---------------------------------------------------------------------------
// Two frame selections at once (the slider fires one per drag pixel).
// ---------------------------------------------------------------------------

test("a superseded frame selection does not take the state back", async () => {
  const gate = deferred();
  const { controller, state } = await makeController({ gateFirstWrite: gate });

  await controller.selectVideo(0);
  await tick();

  // The current frame has unsaved edits, so leaving it flushes them —
  // and that flush is what a slow write parks the selection in.
  state.label = {
    img_name: "clip_001.mp4",
    frames: [0],
    infos: [{ id: "obj_a", shape: "rect", type: "object", points: [[1, 1], [2, 2]] }],
    bindings: [],
  };
  state.dirty = true;

  // The older selection parks in the gated write ...
  const older = controller.selectFrame(6);
  await tick();
  // ... and a newer one overtakes it while it waits.
  const newer = controller.selectFrame(9);
  await tick();
  gate.release();
  await Promise.all([older, newer]);
  await tick();

  assert.equal(
    state.currentFrame,
    9,
    "the newest frame selection owns the state, not the one it overtook",
  );
});

// ---------------------------------------------------------------------------
// A gesture in progress belongs to the frame it was started on.
//
// The host keeps a half-drawn polygon (its vertices) and a pending binding
// (the first endpoint of a pair) in the shared state. Nothing else clears
// them -- only a mode change, Escape, or finishing the gesture does -- so a
// frame switch used to carry them over: the ghost vertices were drawn on
// the new frame and the next click closed the polygon *there*, and a
// pending binding pointed at an annotation id that does not exist on the
// new frame.
// ---------------------------------------------------------------------------

test("a frame switch drops a half-drawn polygon and a pending binding", async () => {
  const { controller, state } = await makeController();

  await controller.selectVideo(0);
  await controller.selectFrame(5);

  // The user is drawing a polygon on frame 5, and has already picked the
  // first endpoint of a binding.
  state.draftPoints = [[10, 10], [20, 20]];
  state.bindingFromId = "obj_a";
  state.selectedId = "obj_a";

  await controller.selectFrame(9);

  assert.deepEqual(
    state.draftPoints,
    [],
    "the draft polygon did not survive the frame switch",
  );
  assert.equal(
    state.bindingFromId,
    null,
    "the pending binding did not survive the frame switch",
  );
  assert.equal(
    state.selectedId,
    null,
    "the selection belongs to the frame it was made on",
  );
});

test("re-reading the current frame keeps the gesture in progress", async () => {
  const { controller, state } = await makeController();

  await controller.selectVideo(0);
  await controller.selectFrame(5);

  // The class rename rewrites the document on disk, so the frame is read
  // back. That re-read is *not* a navigation: it must not throw away what
  // the user is drawing.
  state.draftPoints = [[10, 10], [20, 20]];
  state.bindingFromId = "obj_a";
  state.selectedId = "obj_a";

  await controller.reloadCurrentFrame();

  assert.deepEqual(
    state.draftPoints,
    [[10, 10], [20, 20]],
    "a re-read of the frame on screen is not a navigation",
  );
  assert.equal(
    state.bindingFromId,
    "obj_a",
    "the pending binding survived the re-read",
  );
  assert.equal(
    state.selectedId,
    "obj_a",
    "the selection survived the re-read",
  );
});

// ---------------------------------------------------------------------------
// The undo stack belongs to the frame it was built on.
//
// The history holds snapshots of the label that was on screen. The image
// path drops it when it loads an image; the video path has to drop it
// when it loads a frame. Without that, an undo restores the *other*
// frame's label onto the current one -- and the next autosave writes it,
// so the current frame's annotations are lost.
// ---------------------------------------------------------------------------

test("loading a frame drops the undo stack", async () => {
  const { controller, historyResets } = await makeController();

  await controller.selectVideo(0);
  const afterSelect = historyResets();
  assert.ok(afterSelect > 0, "loading a frame resets the undo stack");

  await controller.selectFrame(5);
  assert.ok(
    historyResets() > afterSelect,
    "switching frames resets the undo stack",
  );

  // A reload replaces the label with the backend's version too -- the
  // renamed document -- so its snapshots are stale as well.
  const beforeReload = historyResets();
  await controller.reloadCurrentFrame();
  assert.ok(
    historyResets() > beforeReload,
    "re-reading the frame resets the undo stack",
  );
});

// ---------------------------------------------------------------------------
// A missing ffmpeg is reported to the user, not thrown.
// ---------------------------------------------------------------------------

test("a missing ffmpeg is surfaced as a hint, not an exception", async () => {
  const { controller, state, hints } = await makeController({ toolError: "tool_not_found" });

  await controller.selectVideo(0);

  assert.equal(state.videoMeta.ok, false);
  assert.equal(state.videoMeta.error, "tool_not_found");
  assert.ok(
    hints.some((h) => String(h).includes("ffmpeg")),
    "the user is told ffmpeg is missing",
  );
  // No frame image was set, because there is no frame to show.
  assert.equal(state.els.image.src, "");
});
