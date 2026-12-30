// main.js — rewritten with modern WHATWG APIs:
//   - <dialog> for error popups (no overlay divs)
//   - Image.decode() for async image readiness
//   - Pointer Events (consolidated mouse/touch/pen)
//   - ResizeObserver (reactive layout, no setTimeout polling)
//   - requestAnimationFrame batching (one render per frame)
//   - structuredClone for history snapshots (deep copy w/o JSON)
//   - URL + fetch for IPC (compatible with our proton bridge)
//   - AbortController for cancelling stale image loads
//
// State machine + IPC + autosave + keyboard + class list stays the same
// shape as before; canvas.js now uses Canvas 2D (see canvas.js header).

import { parseLabel, serializeLabel, emptyLabel } from "./label.js";
import { pickFolder, pickFolderViaBackend, pickFile } from "./webkit-pickers.js";
import { createCanvas } from "./canvas.js";
import { createVideoController } from "./video.js";
import {
  fileUrl,
  showImage as loadImageInto,
  loadLabelFor as loadLabelInto,
  onFrameLoaded as applyFrameLoaded,
  layoutCanvas as layoutImageCanvas,
  installResizeObserver as observeImageResize,
} from "./image-loader.js";
import * as LazyImages from "./lazy-images.js";
import * as Log from "./log.js";
// The app logo. It is small enough (< 64 KB) that Vite inlines it as a
// data URL, so it costs no file fetch at runtime — the page is loaded
// under an opaque origin where cross-origin loads are blocked.
import logoUrl from "./logo.png";

const $ = (sel) => document.querySelector(sel);

// Auto-loaded only if no recent folders are remembered (localStorage).
// Empty string means "no auto-load" — the user picks a folder via Browse.
// The earlier hard-coded D:/src/Marvis/... path was a stale dev path that
// no longer resolved on any of our test hosts; leaving auto-load on by
// default just produced a red error toast on every cold start.
const DEFAULT_IMAGE_FOLDER = "";
const RECENT_KEY = "moonbit-labeler/recent-folders";
const MAX_RECENT = 6;
const AUTOSAVE_MS_INITIAL = 600;
const POLYGON_CLOSE_RADIUS_PX_INITIAL = 12;
// Settings — persisted to localStorage so they survive across launches.
// Each slider in the menubar drives one of these.
const SETTINGS_KEY = "moonbit-labeler/settings-v1";
const settings = {
  annotationOpacity: 0.8,
  polygonClosePx: 12,
  autosaveMs: 600,
  // "native"  : browser <img> element renders the bitmap; the canvas
  //             overlay is transparent except for annotations. This is
  //             the default path and what we ship.
  // "moonbit" : the canvas overlay rasterizes the bitmap (decoded by
  //             the decode_image op in the backend, which uses the
  //             `riantr/moonbit_image` codec). Slower than native
  //             because every image change is a full IPC round trip + a
  //             PNG round-trip, but it bypasses the proton://app
  //             file:// cascade and doesn't depend on the CEF image
  //             decoders. Toggle it by adding `?mode=moonbit` to the
  //             URL or by calling
  //             `settings.imageRenderMode = 'moonbit'` from the
  //             dev console. localStorage is unavailable in the
  //             proton://app origin so we don't read it from there.
  imageRenderMode: "native",
};
// The render mode's internal name used to be "mizchi" — the name of an
// image library this project no longer uses; the backend decodes with
// `riantr/moonbit_image` now. A setting persisted before the rename
// still carries the old name, so it is accepted and normalized here.
function normalizeRenderMode(v) {
  if (v === "moonbit" || v === "mizchi") return "moonbit";
  if (v === "native") return "native";
  return "";
}
try {
  const raw = localStorage.getItem(SETTINGS_KEY);
  if (raw) Object.assign(settings, JSON.parse(raw));
} catch {}
settings.imageRenderMode =
  normalizeRenderMode(settings.imageRenderMode) || "native";
// URL query string takes precedence over localStorage. Useful for
// quickly switching the render path during dev without the devtools.
try {
  const url = new URL(window.location.href);
  const mode = normalizeRenderMode(url.searchParams.get("mode"));
  if (mode) {
    settings.imageRenderMode = mode;
  }
} catch {}
function persistSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch {}
}

const state = {
  folder: "",
  labelFolder: "",
  images: [],
  videos: [],
  // Active media index. `currentIndex` is into `images` (image mode) or
  // `videos` (video mode); `mediaKind` switches between them.
  currentIndex: -1,
  mediaKind: "image", // "image" | "video"
  // Per-image label state
  label: emptyLabel(),
  labelPath: "",
  loadedFromDisk: false,
  // Annotation interaction state
  mode: "select",
  classType: "object",
  selectedId: null,
  draftPoints: [],
  bindingFromId: null,
  // Persistent class list
  classes: [],
  classIndex: -1,
  // UI
  dirty: false,
  saving: false,
  saveError: null,
  history: [],
  redoStack: [],
  // Image mapping
  imgNatural: { w: 0, h: 0 },
  imgDisplay: { w: 0, h: 0 },
  // Current cursor position in image-natural coordinates. null
  // when the pointer is outside the canvas. The canvas overlay
  // renders a dashed crosshair through this point on every frame
  // (see paintDynamic) so the user has a precise alignment
  // reference while hovering, independent of the selected tool.
  cursorImgPt: null,
  // Active drag for annotation modification. null when idle.
  // Schema (when non-null):
  //   { id, kind: "body", initialPoints, initialPt }
  //   { id, kind: "rect-corner", corner: "nw"|"ne"|"sw"|"se", initialPoints, initialPt, anchor }
  //   { id, kind: "rect-edge",   edge:   "n"|"s"|"w"|"e",   initialPoints, initialPt, anchor }
  //   { id, kind: "vertex", index: <int>, initialPoints, initialPt }
  //   { id, kind: "keypoint",                   initialPoints, initialPt }
  // `initialPoints` is a deep-cloned snapshot of the points at
  // mouse-down time (so we can apply deltas without accumulating
  // floating-point error on every mousemove). `initialPt` is the
  // image-natural mouse position at mouse-down — the delta from
  // there to the current event pt is what we apply to the points.
  // `anchor` is the corner / edge opposite to the handle being
  // dragged for rect resizes.
  drag: null,
  // Per-folder label cache
  labeledPaths: new Set(),
  // Monotonic counter to discard stale async replies
  loadToken: 0,
  // Same idea but for the *image* path. Fast navigation reorders image
  // callbacks (file:// onload vs IPC fallback) without this guard the
  // canvas overlay ends up rendering the wrong bitmap's natural size.
  selectToken: 0,
  // When true, the user has manually panned/zoomed the current image.
  // Window resize then leaves the user's view alone instead of
  // snapping back to "fit". Reset whenever a new image is loaded or
  // the user explicitly picks "适应窗口" / "实际像素".
  userAdjustedView: false,
  // Video mode state — populated by video.js
  currentVideo: null,      // { name, path, ext, sizeBytes }
  currentVideoIdx: -1,
  videoMeta: null,         // { width, height, fps, frameCount, durationMs, codec, ok }
  currentFrame: 0,
  // Frames the active video's label document annotates, kept in step
  // by video.js from the backend's `read_video_label` reply.
  annotatedFrames: [],
};

const els = {
  folderForm: $("#folder-form"),
  folderInput: $("#folder-input"),
  browseBtn: $("#browse-btn"),
  folderPath: $("#folder-path"),
  labelPath: $("#label-path"),
  fileList: $("#file-list"),
  imageCount: $("#image-count"),
  classList: $("#class-list"),
  classCount: $("#class-count"),
  classCtxMenu: $("#class-ctx-menu"),
  image: $("#image"),
  imageBox: $("#image-box"),
  imageFrame: $("#image-frame"),
  emptyHint: $("#empty-hint"),
  stageEmpty: $("#stage-empty"),
  appLogo: $("#app-logo"),
  stageLogo: $("#stage-logo"),
  statusPath: $("#status-path"),
  statusIndex: $("#status-index"),
  statusCursor: $("#status-cursor"),
  toolbar: $("#toolbar"),
  classInput: $("#class-input"),
  dirtyBadge: $("#dirty-badge"),
  saveBtn: $("#save-btn"),
  undoBtn: $("#undo-btn"),
  redoBtn: $("#redo-btn"),
  deleteBtn: $("#delete-btn"),
  // menubar
  menubar: $("#menubar"),
  zoomReadout: $("#zoom-readout"),
  opacitySlider: $("#opacity-slider"),
  closeRadiusSlider: $("#closeradius-slider"),
  autosaveSlider: $("#autosave-slider"),
  closePxLabel: $("#close-px-label"),
  autosaveLabel: $("#autosave-label"),
  renderModeSelect: $("#render-mode-select"),
  // timeline (video mode)
  timeline: $("#timeline"),
  framePrev: $("#frame-prev"),
  frameNext: $("#frame-next"),
  frameSlider: $("#frame-slider"),
  frameNo: $("#frame-no"),
  frameTotal: $("#frame-total"),
  frameFps: $("#frame-fps"),
  frameCoverage: $("#frame-coverage"),
  frameCopyNext: $("#frame-copy-next"),
};

// Expose a few commonly-needed els to modules that don't import main.js.
state.els = els;

// Hand the logo to the two places that show it: the title bar and the
// canvas' empty state. The build inlines it as a data URL, so this is
// the only reference to it — no file is fetched.
if (els.appLogo) els.appLogo.src = logoUrl;
if (els.stageLogo) els.stageLogo.src = logoUrl;

// ============================================================
// Persisted recent folders (localStorage with safe fallback)
// ============================================================

function readRecent() {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((s) => typeof s === "string") : [];
  } catch {
    return [];
  }
}

function writeRecent(folder) {
  try {
    const list = readRecent().filter((s) => s !== folder);
    list.unshift(folder);
    localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, MAX_RECENT)));
  } catch {
    // localStorage is blocked under proton://app/ (opaque origin); fall back
    // to an in-memory list so the input still gets pre-filled next launch.
    if (!state._memRecent) state._memRecent = [];
    state._memRecent = [folder, ...state._memRecent.filter((s) => s !== folder)].slice(0, MAX_RECENT);
  }
}

// ============================================================
// Label folder convention: Image@X/*  ->  Label@X/*
// ============================================================

function detectLabelFolder(imageFolder) {
  const norm = imageFolder.replace(/[\\/]+$/, "");
  const lastSlash = Math.max(norm.lastIndexOf("/"), norm.lastIndexOf("\\"));
  const parent = lastSlash >= 0 ? norm.substring(0, lastSlash) : "";
  const leaf = lastSlash >= 0 ? norm.substring(lastSlash + 1) : norm;
  const m = leaf.match(/^Image@(.*)$/);
  if (!m) return "";
  const labelLeaf = "Label@" + m[1];
  const sep = parent.includes("\\") || imageFolder.includes("\\") ? "\\" : "/";
  return parent ? parent + sep + labelLeaf : labelLeaf;
}

function setFolder(path) {
  state.folder = path;
  state.labelFolder = detectLabelFolder(path);
  els.folderPath.textContent = path || "未指定文件夹";
  els.folderPath.title = path || "";
  if (state.labelFolder) {
    els.labelPath.textContent = `标注 → ${state.labelFolder}`;
    els.labelPath.title = state.labelFolder;
  } else {
    els.labelPath.textContent = "";
    els.labelPath.title = "";
  }
}

function colorForType(type) {
  // Hash class string into a deterministic pastel hue.
  let hash = 0;
  for (let i = 0; i < type.length; i++) {
    hash = (hash * 31 + type.charCodeAt(i)) | 0;
  }
  const hue = ((hash % 360) + 360) % 360;
  return `hsl(${hue} 70% 55%)`;
}

// ============================================================
// File list rendering
// ============================================================

function setMedia({ images = [], videos = [] } = {}) {
  state.images = images;
  state.videos = videos;
  state.currentIndex = -1;
  state.currentVideoIdx = -1;
  state.currentVideo = null;
  state.videoMeta = null;
  state.currentFrame = 0;
  state.annotatedFrames = [];
  setTimelineVisible(false);

  // Merge for the sidebar list. Images go on top, videos below, each
  // with their own index space. We dispatch click via the `data-kind`
  // attribute so the right selector is invoked.
  const total = images.length + videos.length;
  els.imageCount.textContent =
    `${images.length} 张 · ${videos.length} 段`;
  els.fileList.replaceChildren();
  // Drop any in-flight lazy thumb observations from the previous folder.
  // The new <li>s we create below will replace them, but the old ones
  // are still in the observer's watch list until they're GC'd.
  LazyImages.reset();
  const frag = document.createDocumentFragment();
  images.forEach((img, idx) => {
    frag.appendChild(renderListItem({
      kind: "image",
      index: idx,
      path: img.path,
      name: img.name,
      ext: img.ext,
      thumb: fileUrl(img.path),
      onClick: () => selectImage(idx),
    }));
  });
  videos.forEach((vid, idx) => {
    frag.appendChild(renderListItem({
      kind: "video",
      index: idx,
      path: vid.path,
      name: vid.name,
      ext: vid.ext,
      // We could show a still frame as the thumb later. For now we
      // draw a generic video placeholder.
      thumb: null,
      onClick: () => selectVideo(idx),
    }));
  });
  els.fileList.appendChild(frag);

  if (images.length > 0) {
    selectImage(0);
  } else if (videos.length > 0) {
    selectVideo(0);
  } else {
    showEmptyHint("所选文件夹里没有可标注的图片或视频");
    updateStatus(null, 0, 0);
  }
}

function renderListItem({ kind, index, path, name, ext, thumb, onClick }) {
  const li = document.createElement("li");
  li.dataset.kind = kind;
  li.dataset.index = String(index);
  li.dataset.path = path;
  if (kind === "video") li.classList.add("video-item");

  if (thumb) {
    const t = document.createElement("img");
    t.className = "thumb";
    t.alt = "";
    t.decoding = "async";
    // Defer setting `src` until the element is in (or near) the viewport.
    // The previous code set `t.src = thumb` immediately, which on a
    // 2580-entry list meant 2580 simultaneous file:// fetches; CDP timing
    // shows that took ~27s total. The native `loading="lazy"` attribute
    // alone wasn't enough — Chromium speculatively fetches nearby items.
    // We use a shared IntersectionObserver with a 200px rootMargin so
    // the first ~15 visible thumbs load immediately (the observer fires
    // once for each on next layout) and the rest wait for scroll.
    //
    // We tried routing thumbs through `op_read_thumb` (a 128px JPEG,
    // ~5 KB) to cut the per-thumb payload 50x. The CDP bench showed
    // it was actually slower per-thumb (~3.7s vs 178ms) because ffmpeg
    // cold-start cost per invocation dominates. The win is in lazy
    // loading itself, not in downscale. The backend op is kept for
    // future use (e.g. a low-bandwidth export pipeline).
    const thumbStop = Log.start(Log.Event.IMAGE_THUMB_LOAD, { path });
    t.onload = () => thumbStop.stop({ w: t.naturalWidth, h: t.naturalHeight });
    t.onerror = () => {
      thumbStop.stop({ ok: false });
      loadThumbFallback(t, path);
    };
    LazyImages.observe(t, thumb);
    li.appendChild(t);
  } else {
    // video placeholder
    const ph = document.createElement("div");
    ph.className = "thumb";
    ph.style.cssText = "display:flex;align-items:center;justify-content:center;color:#fff;background:#0f1c19;font-size:22px;";
    ph.textContent = "▶";
    li.appendChild(ph);
  }

  const meta = document.createElement("div");
  meta.className = "meta";
  const extTag = document.createElement("span");
  extTag.className = "ext-tag";
  extTag.textContent = (ext || "").replace(".", "") || "?";
  const nameEl = document.createElement("span");
  nameEl.className = "name";
  nameEl.textContent = name;
  nameEl.title = path;
  meta.append(extTag, nameEl);
  li.appendChild(meta);

  if (state.labeledPaths.has(path)) {
    const dot = document.createElement("span");
    dot.className = "labeled-dot";
    dot.title = "已标注";
    li.appendChild(dot);
  }

  li.addEventListener("click", onClick);
  return li;
}

async function loadThumbFallback(thumb, path) {
  try {
    const reply = await invokeLabeler("read_image", { path });
    if (reply?.base64) {
      thumb.onerror = null;
      thumb.src = `data:${reply.mime};base64,${reply.base64}`;
    }
  } catch {}
}

function updateStatus(item, currentIndex, total) {
  if (!item) {
    els.statusPath.textContent = "—";
    els.statusIndex.textContent = `0 / ${total}`;
    return;
  }
  els.statusPath.textContent = item.path;
  els.statusIndex.textContent = `${currentIndex + 1} / ${total}`;
}

// Status-bar cursor readout: shows the current mouse position in both
// screen (CSS pixels) and image (natural pixels) coordinates. Useful
// for diagnosing annotation drift — if the user clicks at one place and
// the resulting keypoint appears elsewhere, comparing the two numbers
// in the status bar shows whether the click→natural conversion or the
// natural→render conversion is wrong.
//
// Throttled to one rAF tick because mousemove fires at ~120 Hz and we
// don't need 120 textContent updates per second. The most recent mouse
// position is held in `_pendingCursor` until the rAF fires.
let _pendingCursor = null; // { ev, imgPt } | null
let _cursorRafQueued = false;
function updateCursorReadout(ev, imgPt) {
  _pendingCursor = { ev, imgPt };
  if (_cursorRafQueued) return;
  _cursorRafQueued = true;
  requestAnimationFrame(() => {
    _cursorRafQueued = false;
    const p = _pendingCursor;
    if (!p) return;
    _pendingCursor = null;
    if (!els.statusCursor) return;
    if (!p.imgPt) {
      els.statusCursor.textContent = "—";
      return;
    }
    // `ev` is the raw MouseEvent; `clientX/Y` are CSS pixels relative to
    // the viewport. We don't need to subtract the canvas rect here — the
    // status bar is for the user, and they think in viewport coords.
    const sx = p.ev.clientX;
    const sy = p.ev.clientY;
    const ix = Math.round(p.imgPt[0]);
    const iy = Math.round(p.imgPt[1]);
    els.statusCursor.textContent = `screen ${sx}, ${sy}   img ${ix}, ${iy}`;
  });
}
function queueCursorReadout(imgPt) {
  // Called on mouseleave. We don't have a meaningful clientX/Y anymore,
  // so we just clear the readout to "—".
  _pendingCursor = { ev: { clientX: 0, clientY: 0 }, imgPt: imgPt ?? null };
  if (_cursorRafQueued) return;
  _cursorRafQueued = true;
  requestAnimationFrame(() => {
    _cursorRafQueued = false;
    if (!els.statusCursor) return;
    els.statusCursor.textContent = "—";
  });
}

function showEmptyHint(text) {
  els.emptyHint.hidden = false;
  els.emptyHint.textContent = text;
  // The logo and the hint travel together: the logo is the backdrop of
  // the empty state, and both go away as soon as a media is shown.
  if (els.stageEmpty) els.stageEmpty.hidden = false;
  els.image.hidden = true;
}

// Image loading pipeline now lives in image-loader.js. The thin
// wrappers below keep the original call sites compiling: they
// adapt main.js's state mutations + IPC handles into the deps
// object the module expects.

// Hide the empty-state hint (the "加载图片..." / "请选择图片文件夹..."
// text in the canvas area). Called by image-loader.js on every
// successful image load. Without this, the image element loads
// correctly (naturalWidth/Height are set, .has-image class is
// applied) but the hint text stays on screen, making the canvas
// look perpetually stuck in "Loading image..." even though the
// bitmap is already painted. Was commented out at some point;
// reintroduced as the real implementation rather than a no-op.
function hideEmptyHint() {
  els.emptyHint.hidden = true;
  // The logo belongs to the empty state only — a media is on screen now.
  if (els.stageEmpty) els.stageEmpty.hidden = true;
}

function showImage(item, opts = {}) {
  showEmptyHint("加载图片...");
  // Two render modes:
  //   - "native" (default): the <img> element renders the bitmap and
  //     the canvas overlay is transparent except for annotations.
  //   - "moonbit": the backend (decode_image, via the
  //     `riantr/moonbit_image` codec) decodes + encodes the image and
  //     we hand the resulting PNG to the canvas overlay.
  //     The <img> element is hidden because the canvas now owns the
  //     bitmap.
  const mode = settings.imageRenderMode || "native";
  // Tag this image load with the current selectToken. Image-loader and
  // label-loader callbacks check the token to bail out when the user
  // has already moved on to the next image.
  const token = ++state.selectToken;
  if (mode === "moonbit") {
    els.image.hidden = true;
    els.image.style.transform = "";
    return showImageMoonbit(item, opts);
  }
  els.image.hidden = false;
  // A previous image may have been panned/zoomed. Clear its DOM transform
  // before the new fitted frame is measured; setupViewSync will apply the
  // fresh identity view again when layoutCanvas resets the canvas view.
  els.image.style.transform = "";
  return loadImageInto(item, {
    img: els.image,
    imgBox: els.imageBox,
    selectToken: token,
    checkToken: () => state.selectToken,
    onLoad: (natural) => {
      if (token !== state.selectToken) return;
      state.imgNatural = natural;
      // Flip the parent flex container to display:flex (default is
      // display:none until has-image). Without this the <img> stays
      // hidden even though it's loaded. onFrameLoaded does this for
      // video mode; mirror it here for image mode.
      if (els.imageBox) els.imageBox.classList.add("has-image");
      // The <img> element itself renders the bitmap (via object-fit:
      // contain inside the aspect-locked frame). The canvas overlay is
      // transparent except for the annotation shapes it draws on top.
      // Both share the same coordinate origin so pan/zoom/click
      // coordinate mapping is trivial.
      requestAnimationFrame(() => {
        layoutCanvas();
        // selectImage() sets the <img> rect to 0x0 (a synchronous
        // "wipe the visible bitmap" step). We must fit the canvas view
        // AFTER the layout so the labeler:viewchange event fires and
        // syncNativeImageView sets the <img>'s real width/height/left/top.
        // Without this the user sees a black canvas (bitmap is loaded but
        // CSS-sized to 0x0). The ResizeObserver path already calls
        // fitView, but no resize event fires on a fresh image load, so
        // we need an explicit fit here.
        if (canvasApi) canvasApi.fitView();
      });
    },
    onFirstPaint: opts.onFirstPaint,
    onError: (reason) => showEmptyHint(reason),
    invokeReadImage: (path) => invokeLabeler("read_image", { path }),
  });
}

///| Bypass path: ask the backend to decode the source image with
/// the resulting PNG to the canvas overlay.
/// The view transform (zoom/pan) moves the image and annotations
/// together because both are painted into the same static layer.
async function showImageMoonbit(item, opts = {}) {
  const selectStop = Log.start(Log.Event.IMAGE_SELECT, {
    index: state.currentIndex,
    path: item.path,
    w: item.w,
    h: item.h,
    bytes: item.size,
    mode: "moonbit",
  });
  try {
    const reply = await invokeLabeler("decode_image", { path: item.path });
    if (!reply?.base64) {
      showEmptyHint("moonbit decode failed: empty reply");
      return;
    }
    const blob = await fetch(`data:${reply.mime};base64,${reply.base64}`).then(
      (r) => r.blob(),
    );
    const bitmap = await createImageBitmap(blob);
    state.imgNatural = { w: bitmap.width, h: bitmap.height };
    if (canvasApi && typeof canvasApi.setImageBitmap === "function") {
      canvasApi.setImageBitmap(bitmap);
    }
    requestAnimationFrame(layoutCanvas);
    if (opts.onLoaded) opts.onLoaded();
    Log.emit("image.moonbit", { path: item.path, w: bitmap.width, h: bitmap.height });
  } catch (err) {
    showEmptyHint(`moonbit decode failed: ${err}`);
  } finally {
    selectStop.stop();
  }
}

function loadLabelFor(item, opts = {}) {
  state.label = emptyLabel();
  state.labelPath = "";
  state.loadedFromDisk = false;
  state.history = [];
  state.redoStack = [];
  state.dirty = false;
  // Reuse the same selectToken as the image path so a fast next/prev
  // cancels both legs in lock-step. Fall back to loadToken for callers
  // that don't supply one.
  const token = opts.token ?? ++state.loadToken;
  state.loadToken = token;
  return loadLabelInto(item, {
    invokeReadLabel: (path) =>
      invokeLabeler("read_label", { image_path: path }),
    parseLabel,
    emptyLabel,
    currentToken: token,
    checkToken: () => state.loadToken,
    onLabel: (parsed, label, labelPath, found) => {
      state.labelPath = labelPath;
      state.label = label;
      state.loadedFromDisk = !!parsed;
      if (found) {
        state.labeledPaths.add(item.path);
        markLabeled(item.path);
      }
    },
    onMarkLabeled: (path) => markLabeled(path),
  }).then(() => {
    if (token !== state.loadToken) return;
    if (opts.onLoaded) opts.onLoaded();
    updateDirtyBadge();
    // Compose layout + render into a single frame: the canvas may have
    // already re-fit the image; if so we just paint the labels on top.
    // Doing them as separate rAFs risked the image-fit racing the label
    // render and leaving the labels out of sync with the new bitmap.
    requestAnimationFrame(() => {
      renderAnnotations();
    });
  });
}

// ============================================================
// Layout: lock the image and overlay to a shared viewport div.
// Re-measured whenever the stage reflows via ResizeObserver.
//
// `opts.preserveView` keeps the current zoom / pan instead of resetting
// it. Video mode uses it so that stepping to the next frame does not
// throw away the zoom the user just made — the canvas still has to be
// resized for the new frame, only the view is left alone.
// ============================================================

function layoutCanvas(opts = {}) {
  const stage = document.getElementById("stage");
  // In moonbit mode the <img> element is hidden, so we can't read its
  // getBoundingClientRect. Compute the fitted frame size from the
  // stage's content box and imgNatural instead, and pass it through
  // displayOverride so image-loader.js uses that instead of the <img>.
  let displayOverride = null;
  if ((settings.imageRenderMode || "native") === "moonbit" && state.imgNatural.w > 0) {
    // Top-left alignment: anchor the frame at (0, 0) inside the stage so the
    // moonbit canvas overlay renders the bitmap at the same coordinate as the
    // <img>-driven native path.
    displayOverride = {
      w: state.imgNatural.w,
      h: state.imgNatural.h,
      left: 0,
      top: 0,
    };
  }
  const result = layoutImageCanvas({
    img: els.image,
    imgBox: els.imageBox,
    imageFrame: els.imageFrame,
    stage,
    imgNatural: state.imgNatural,
    currentSrc: state._currentImgSrc,
    setSrcLocked: (s) => { state._currentImgSrc = s; },
    canvasApi,
    renderAnnotations,
    hideEmptyHint,
    displayOverride,
    // Snapshot the selectToken now so any rAF that fires after layout
    // finished can bail out if the user already moved on.
    layoutToken: state.selectToken,
    checkLayoutToken: () => state.selectToken,
    preserveView: !!opts.preserveView,
  });
  if (result) state.imgDisplay = result;
}

let _imageResizeObserver = null;

function installResizeObserver() {
  if (_imageResizeObserver) return;
  // Observe the stage. The <img> child would also fire (because of its
  // percentage sizing), but we want the *viewport* size — that's what
  // decides the image's fitted rect.
  _imageResizeObserver = observeImageResize(document.getElementById("stage"), () => {
    if (state.imgNatural.w <= 0) return;
    layoutCanvas();
    // Window-size changed: re-fit so the image fills the new viewport.
    // Skip the auto-fit if the user has manually panned/zoomed on this
    // image — the next image or a fresh "适应窗口" / "实际像素" pick
    // resets the flag.
    if (canvasApi && !state.userAdjustedView) {
      canvasApi.fitView();
    }
  });
}

function markLabeled(path) {
  state.labeledPaths.add(path);
  const li = els.fileList.querySelector(`li[data-path="${cssEscape(path)}"]`);
  if (li && !li.querySelector(".labeled-dot")) {
    const dot = document.createElement("span");
    dot.className = "labeled-dot";
    dot.title = "已标注";
    li.appendChild(dot);
  }
}

function setTimelineVisible(visible) {
  if (!els.timeline) return;
  els.timeline.classList.toggle("hidden", !visible);
}

function updateFrameReadout(frame, total, fps, coverage) {
  if (els.frameNo) els.frameNo.textContent = String(frame);
  // The readout is "frame N of M" -- M is the number of frames in the
  // video. The slider's max is the LAST index, which is one less, so
  // the two are deliberately different: a 30-frame video reads "0 / 30"
  // and the slider runs 0..29.
  if (els.frameTotal) els.frameTotal.textContent = String(Math.max(0, total));
  if (els.frameSlider) {
    const maxAttr = Math.max(0, total - 1);
    if (Number(els.frameSlider.max) !== maxAttr) {
      els.frameSlider.max = String(maxAttr);
    }
    if (Number(els.frameSlider.value) !== frame) {
      els.frameSlider.value = String(frame);
    }
  }
  if (els.frameFps) {
    if (fps > 0) {
      els.frameFps.textContent = `${fps.toFixed(2)} fps · ${formatDuration(frame, fps)}`;
    } else {
      els.frameFps.textContent = "— fps";
    }
  }
  if (els.frameCoverage && coverage != null) {
    els.frameCoverage.textContent = `已标注 ${coverage} 帧`;
  }
}

function formatDuration(frame, fps) {
  if (!fps || fps <= 0) return "—";
  const sec = frame / fps;
  const m = Math.floor(sec / 60);
  const s = (sec - m * 60);
  return `${m.toString().padStart(2, "0")}:${s.toFixed(2).padStart(5, "0")}`;
}

function cssEscape(s) {
  return String(s).replace(/["\\]/g, "\\$&");
}

function selectImage(idx) {
  if (idx < 0 || idx >= state.images.length) return;
  if (state.dirty) flushSave().catch(() => {});
  state.mediaKind = "image";
  setTimelineVisible(false);
  state.currentIndex = idx;
  state.currentVideoIdx = -1;
  state.currentVideo = null;
  state.videoMeta = null;
  state.annotatedFrames = [];
  // Single monotonic token shared by the image and label legs. Bumping
  // it here lets every in-flight callback (file:// onload, decode, IPC
  // label read) drop their result the moment the user navigates away.
  const token = ++state.selectToken;
  state.loadToken = token;
  // Reset the "user adjusted view" flag for the new image so the first
  // fit is canonical; subsequent manual zoom will set it again.
  state.userAdjustedView = false;
  // Wipe the visible bitmap synchronously so a fast next/prev doesn't
  // paint the previous image's pixels while the new one is loading.
  if (els.image) {
    els.image.removeAttribute("src");
    els.image.style.left = "0px";
    els.image.style.top = "0px";
    els.image.style.width = "0px";
    els.image.style.height = "0px";
  }
  for (const li of els.fileList.children) {
    li.classList.toggle(
      "active",
      li.dataset.kind === "image" && Number(li.dataset.index) === idx,
    );
  }
  const item = state.images[idx];
  updateStatus(item, idx, state.images.length);
  // End-to-end load instrumentation. The handle is idempotent: it
  // stops on whichever side (image show OR label load) finishes last,
  // and the other callback's stop() call is a no-op.
  const selectStop = Log.start(Log.Event.IMAGE_SELECT, {
    index: idx,
    path: item.path,
    w: item.w,
    h: item.h,
    bytes: item.size,
  });
  showImage(item, {
    token,
    onFirstPaint: () => selectStop.stop(),
  });
  loadLabelFor(item, {
    token,
    onLoaded: () => selectStop.stop(),
  });
}

// ============================================================
// Annotation CRUD + autosave
// ============================================================

let saveTimer = null;

function pushHistory() {
  // structuredClone is the modern way to deep-copy without the JSON round-trip.
  // We cap at 50 entries — about 30s of fast drawing. Any new operation
  // also clears the redo stack: redo is only meaningful for the
  // "linear" history branch, not a branching tree.
  state.history.push(structuredClone(state.label));
  if (state.history.length > 50) state.history.shift();
  state.redoStack = [];
  updateUndoRedoButtons();
}

///|
/// Clear the undo / redo stacks and refresh the toolbar buttons.
///
/// The history holds snapshots of the label that was on screen. When
/// that label is replaced — a different image, a different video frame,
/// or the renamed document read back — the snapshots belong to a label
/// that no longer exists. Undoing one of them would put a *foreign*
/// label on the screen (the other frame's annotations, or the pre-rename
/// class name), and the next autosave would write it to disk.
///
/// The image path already does this when it loads an image
/// (`loadLabelFor`); the video path needs it when the frame changes.
function resetHistory() {
  state.history = [];
  state.redoStack = [];
  updateUndoRedoButtons();
}

function updateUndoRedoButtons() {
  // Cheap UI hint: enable/disable the toolbar undo/redo buttons. The
  // keyboard shortcuts still work even when the buttons are hidden.
  if (els.undoBtn) els.undoBtn.disabled = state.history.length === 0;
  if (els.redoBtn) els.redoBtn.disabled = state.redoStack.length === 0;
}

function markDirty() {
  state.dirty = true;
  updateDirtyBadge();
  requestAnimationFrame(() => renderAnnotations());
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSave, settings.autosaveMs);
}

function undo() {
  if (state.history.length === 0) return;
  // Push the current state onto the redo stack so redo() can put it
  // back. Symmetric to redo() below.
  state.redoStack.push(structuredClone(state.label));
  const prev = state.history.pop();
  state.label = prev;
  state.dirty = true;
  updateDirtyBadge();
  requestAnimationFrame(() => renderAnnotations());
  updateDeleteBtn();
  updateUndoRedoButtons();
  // Always schedule the autosave timer. `flushSave` itself is the
  // gate — it no-ops when `!state.dirty` and is the single source of
  // truth on whether to actually write. The previous
  // `if (state.labelPath)` guard here is the same anti-pattern that
  // bit `flushSave` (commit 068a9f4): for any image that has not
  // loaded a label JSON from disk yet, `state.labelPath` is empty
  // and the new label would be silently dropped on the first undo.
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSave, settings.autosaveMs);
}

function redo() {
  if (state.redoStack.length === 0) return;
  // Mirror of undo(). The current state goes back onto the undo stack
  // so undo() can return to it.
  state.history.push(structuredClone(state.label));
  const next = state.redoStack.pop();
  state.label = next;
  state.dirty = true;
  updateDirtyBadge();
  requestAnimationFrame(() => renderAnnotations());
  updateDeleteBtn();
  updateUndoRedoButtons();
  // See the comment in undo() above for why the previous
  // `if (state.labelPath)` guard was wrong.
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSave, settings.autosaveMs);
}

async function flushSave() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (state.mediaKind === "video") {
    if (!state.dirty || !state.currentVideo || !videoController) return;
    state.saving = true;
    updateDirtyBadge();
    try {
      await videoController.flushSave();
      state.dirty = false;
      state.saveError = null;
      markLabeled(state.currentVideo.path);
    } catch (err) {
      state.saveError = String(err);
      console.error("[video] write_label failed:", err);
    } finally {
      state.saving = false;
      updateDirtyBadge();
    }
    return;
  }
  if (!state.dirty) return;
  state.saving = true;
  updateDirtyBadge();
  try {
    const item = state.images[state.currentIndex];
    const content = await serializeLabel(state.label);
    await invokeLabeler("write_label", { image_path: item.path, content });
    state.dirty = false;
    state.saveError = null;
    markLabeled(item.path);
  } catch (err) {
    state.saveError = String(err);
    console.error("write_label failed:", err);
  } finally {
    state.saving = false;
    updateDirtyBadge();
  }
}

function updateDirtyBadge() {
  if (!els.dirtyBadge) return;
  els.dirtyBadge.classList.remove("dirty", "saving", "ok", "error");
  els.dirtyBadge.textContent = "";
  // The error tooltip carries the actual `state.saveError` string so
  // the user can see *why* the save failed without opening DevTools.
  // `flushSave` populates `state.saveError` with the IPC error message
  // (e.g. "write_label: cannot create label directory '...': ...").
  els.dirtyBadge.title = "";
  if (state.saving) {
    els.dirtyBadge.classList.add("saving");
    els.dirtyBadge.textContent = "保存中...";
  } else if (state.saveError) {
    els.dirtyBadge.classList.add("error");
    els.dirtyBadge.textContent = "保存失败";
    // Truncate to keep the badge width bounded; full message is
    // already in the DOM via `title` and in DevTools via the
    // `console.error` from `flushSave`.
    const msg = String(state.saveError);
    els.dirtyBadge.title = msg.length > 240 ? msg.slice(0, 240) + "…" : msg;
  } else if (state.dirty) {
    els.dirtyBadge.classList.add("dirty");
    els.dirtyBadge.textContent = "未保存";
  } else if (state.loadedFromDisk) {
    els.dirtyBadge.classList.add("ok");
    els.dirtyBadge.textContent = "已保存";
  }
}

// ============================================================
// Annotation rendering — one rAF per state change (batched)
// ============================================================

let canvasApi = null;
let _renderQueued = false;

function renderAnnotations() {
  if (!canvasApi) return;
  // Coalesce multiple state changes into a single rAF tick.
  if (_renderQueued) return;
  _renderQueued = true;
  requestAnimationFrame(() => {
    _renderQueued = false;
    canvasApi.render({
      label: state.label,
      mode: state.mode,
      selectedId: state.selectedId,
      draftPoints: state.draftPoints,
      bindingFromId: state.bindingFromId,
      cursorImgPt: state.cursorImgPt,
      // Active modify drag, if any. The canvas render uses this
      // to bypass the static-layer cache while a drag is in
      // flight — applyDrag mutates a.points in place, so the
      // cache key (which only hashes id + length + type) would
      // not change and the previous outline would stick around
      // as a ghost.
      drag: state.drag,
      colorForType,
      opacity: settings.annotationOpacity,
    });
  });
}

function setMode(mode) {
  state.mode = mode;
  state.draftPoints = [];
  state.bindingFromId = null;
  state.selectedId = null;
  for (const btn of document.querySelectorAll(".mode-btn")) {
    btn.classList.toggle("active", btn.dataset.mode === mode);
  }
  renderAnnotations();
  updateCanvasCursor();
  updateDeleteBtn();
}

function updateCanvasCursor() {
  const stage = document.getElementById("stage");
  stage.style.cursor = state.mode === "select" ? "default" : "crosshair";
}

function hitTestAnnotation(x, y) {
  if (!state.label) return null;
  const tol = 8 / Math.max(state.imgNatural.w, 1) * Math.max(state.imgNatural.w, state.imgNatural.h);
  // Bindings first so they win over their endpoints.
  for (let i = state.label.bindings.length - 1; i >= 0; i--) {
    const b = state.label.bindings[i];
    const a = state.label.infos.find((x) => x.id === b.from);
    const c = state.label.infos.find((x) => x.id === b.to);
    if (!a || !c) continue;
    const pa = centroid(a);
    const pc = centroid(c);
    if (pointToSegmentDistance(x, y, pa, pc) <= tol) return { kind: "binding", id: b.id };
  }
  for (let i = state.label.infos.length - 1; i >= 0; i--) {
    const a = state.label.infos[i];
    if (pointInAnnotation(x, y, a, tol)) return { kind: "info", id: a.id };
  }
  return null;
}

function pointInAnnotation(x, y, a, tol) {
  const pts = a.points;
  if (!pts || pts.length === 0) return false;
  if (a.shape === "rect" && pts.length >= 2) {
    const x1 = Math.min(pts[0][0], pts[1][0]);
    const x2 = Math.max(pts[0][0], pts[1][0]);
    const y1 = Math.min(pts[0][1], pts[1][1]);
    const y2 = Math.max(pts[0][1], pts[1][1]);
    return x >= x1 - tol && x <= x2 + tol && y >= y1 - tol && y <= y2 + tol;
  }
  if (a.shape === "keypoint") {
    for (const [px, py] of pts) {
      if (Math.hypot(px - x, py - y) <= tol * 2) return true;
    }
    return false;
  }
  // polygon: ray casting
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i];
    const [xj, yj] = pts[j];
    if (((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)) {
      inside = !inside;
    }
  }
  return inside;
}

function pointToSegmentDistance(px, py, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(px - a[0], py - a[1]);
  let t = ((px - a[0]) * dx + (py - a[1]) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (a[0] + t * dx), py - (a[1] + t * dy));
}

function centroid(a) {
  const pts = a.points || [];
  if (pts.length === 0) return [0, 0];
  let sx = 0, sy = 0;
  for (const [x, y] of pts) { sx += x; sy += y; }
  return [sx / pts.length, sy / pts.length];
}

function newId(prefix) {
  return prefix + "_" + Math.random().toString(36).slice(2, 9);
}

function displayDist(a, b) {
  if (!state.imgNatural.w) return 0;
  return Math.hypot(a[0] - b[0], a[1] - b[1]) / state.imgNatural.w;
}

function displayDistPx(a, b) {
  if (!state.imgDisplay.w) return 0;
  return displayDist(a, b) * state.imgDisplay.w;
}

function commitPolygon() {
  if (state.draftPoints.length < 3) {
    state.draftPoints = [];
    renderAnnotations();
    return;
  }
  if (!state.label) return;
  pushHistory();
  state.label.infos.push({
    id: newId("obj"),
    shape: "polygon",
    type: state.classType || "object",
    points: state.draftPoints.slice(),
  });
  state.draftPoints = [];
  markDirty();
}

function deleteSelected() {
  if (!state.selectedId) return;
  if (!state.label) return;
  pushHistory();
  const id = state.selectedId;
  const next = {
    img_name: state.label.img_name,
    infos: state.label.infos.filter((a) => a.id !== id),
    bindings: state.label.bindings.filter((b) => b.id !== id && b.from !== id && b.to !== id),
  };
  state.label = next;
  state.selectedId = null;
  markDirty();
  updateDeleteBtn();
}

function updateDeleteBtn() {
  if (!els.deleteBtn) return;
  els.deleteBtn.disabled = !state.selectedId;
}

// ============================================================
// Annotation modification (drag handles / body / vertices).
// Activated in select mode after an annotation is selected.
// Every drag mutates state.label.infos[i].points in place and
// renders incrementally; the entire drag is one undoable step
// (pushHistory fires once at mouse-down, never on mousemove).
// ============================================================

// Deep-clone a points array. We need a snapshot at mouse-down so
// the mousemove handler can recompute from the original rather
// than layering floating-point error on the live array.
function clonePoints(pts) {
  return pts.map((p) => [p[0], p[1]]);
}

// Begin a modify drag. `handle` is one of:
//   { kind: "body" }
//   { kind: "rect-corner", corner: "nw"|"ne"|"sw"|"se" }
//   { kind: "rect-edge",   edge:   "n"|"s"|"w"|"e" }
//   { kind: "vertex", index: <int> }
// For rect resize handles we also stash the *opposite* corner /
// edge as `anchor` so the resize can recompute both points from
// the same baseline.
function startDrag(a, handle, imgPt) {
  if (!a || !a.points) return;
  pushHistory();
  const drag = {
    id: a.id,
    kind: handle.kind,
    initialPoints: clonePoints(a.points),
    initialPt: [imgPt[0], imgPt[1]],
  };
  if (handle.kind === "rect-corner") {
    // The opposite corner of the rect doesn't move during this
    // drag. Pre-compute which corner that is so applyDrag can
    // just override the dragged corner.
    drag.corner = handle.corner;
    const x1 = Math.min(a.points[0][0], a.points[1][0]);
    const x2 = Math.max(a.points[0][0], a.points[1][0]);
    const y1 = Math.min(a.points[0][1], a.points[1][1]);
    const y2 = Math.max(a.points[0][1], a.points[1][1]);
    const anchor = {
      nw: [x2, y2], ne: [x1, y2], sw: [x2, y1], se: [x1, y1],
    }[handle.corner];
    drag.anchor = anchor;
  } else if (handle.kind === "rect-edge") {
    drag.edge = handle.edge;
    const x1 = Math.min(a.points[0][0], a.points[1][0]);
    const x2 = Math.max(a.points[0][0], a.points[1][0]);
    const y1 = Math.min(a.points[0][1], a.points[1][1]);
    const y2 = Math.max(a.points[0][1], a.points[1][1]);
    // The opposite edge's coord is fixed; the dragged edge tracks
    // the mouse. For horizontal edges (n, s) the y of the
    // opposite edge is fixed; for vertical (w, e) the x is.
    drag.opposite = handle.edge === "n" ? y2 :
                    handle.edge === "s" ? y1 :
                    handle.edge === "w" ? x2 : x1;
  } else if (handle.kind === "vertex") {
    drag.index = handle.index;
  }
  state.drag = drag;
}

// Apply one mousemove tick to the active drag. Called every
// pointermove between mouse-down and mouse-up. We re-derive the
// final points from `initialPoints` + the new mouse position so
// the drag is stable (no drift from accumulated delta-of-delta).
function applyDrag(imgPt) {
  const d = state.drag;
  if (!d) return;
  const a = state.label?.infos?.find((it) => it.id === d.id);
  if (!a) { state.drag = null; return; }
  const dx = imgPt[0] - d.initialPt[0];
  const dy = imgPt[1] - d.initialPt[1];
  if (d.kind === "body") {
    a.points = d.initialPoints.map((p) => [p[0] + dx, p[1] + dy]);
  } else if (d.kind === "rect-corner") {
    // [a, b] = corner diagonally opposite the one being dragged.
    const [ax, ay] = d.anchor;
    const x = imgPt[0];
    const y = imgPt[1];
    // Reorder so points[0] is the top-left and points[1] the
    // bottom-right of the new rect — the existing drawRectShape
    // / voc_xml_for path is order-agnostic, but keeping the
    // canonical form makes diffs and on-disk JSON predictable.
    const x1 = Math.min(ax, x);
    const y1 = Math.min(ay, y);
    const x2 = Math.max(ax, x);
    const y2 = Math.max(ay, y);
    a.points = [[x1, y1], [x2, y2]];
  } else if (d.kind === "rect-edge") {
    // Opposite coord is fixed; the dragged side tracks the mouse.
    const [p1, p2] = d.initialPoints;
    const x1 = Math.min(p1[0], p2[0]);
    const x2 = Math.max(p1[0], p2[0]);
    const y1 = Math.min(p1[1], p2[1]);
    const y2 = Math.max(p1[1], p2[1]);
    if (d.edge === "n") a.points = [[x1, imgPt[1]], [x2, d.opposite]];
    else if (d.edge === "s") a.points = [[x1, d.opposite], [x2, imgPt[1]]];
    else if (d.edge === "w") a.points = [[imgPt[0], y1], [d.opposite, y2]];
    else a.points = [[d.opposite, y1], [imgPt[0], y2]];
  } else if (d.kind === "vertex") {
    // Move just the one vertex of the polygon.
    a.points = d.initialPoints.map((p, i) =>
      i === d.index ? [imgPt[0], imgPt[1]] : [p[0], p[1]],
    );
  } else if (d.kind === "keypoint") {
    a.points = [[imgPt[0], imgPt[1]]];
  }
}

// ============================================================
// Canvas event wiring — uses Pointer Events (WHATWG Pointer Events).
// Falls back to Mouse Events if Pointer Events aren't supported.
// ============================================================

function bindCanvasEvents(api) {
  api.onMouseDown((_ev, imgPt) => {
    if (!imgPt) return;
    if (state.mode === "rect") {
      state.draftPoints = [imgPt, imgPt];
      return;
    }
    // ---- Modify (drag) ----
    // In select mode with an annotation already selected, mouse-down
    // can either start a handle drag (rect corner / edge / polygon
    // vertex / keypoint) or a body-drag (move the whole box / shape).
    // Anything else falls through to onClick (which selects / clears).
    if (state.mode === "select" && state.selectedId && canvasApi) {
      const a = state.label?.infos?.find((it) => it.id === state.selectedId);
      if (a) {
        const h = canvasApi.hitTestHandle(imgPt[0], imgPt[1]);
        if (h) {
          startDrag(a, h, imgPt);
          return;
        }
        // Body hit: was the press inside the selected annotation
        // (not a handle, not a different annotation)? Existing
        // hitTestAnnotation already covers "is (x,y) inside this
        // info's geometric shape" — we just re-use it.
        const body = hitTestAnnotation(imgPt[0], imgPt[1]);
        if (body && body.kind === "info" && body.id === state.selectedId) {
          startDrag(a, { kind: "body" }, imgPt);
          return;
        }
      }
    }
  });
  api.onMouseMove((ev, imgPt) => {
    if (!imgPt) return;
    if (state.mode === "rect" && state.draftPoints.length === 2) {
      state.draftPoints[1] = imgPt;
      renderAnnotations();
    }
    if (state.drag) {
      applyDrag(imgPt);
      // Re-render every frame so the bbox / crosshair / handles
      // follow the cursor in real time. pushHistory is already
      // called once at mouse-down, so the history entry captures
      // the entire drag as a single undoable step.
      renderAnnotations();
      return;
    }
    // Cursor crosshair: every mousemove repaints the dynamic layer
    // with the new image-natural cursor position so the dashed
    // crosshair tracks the pointer in real time. renderAnnotations
    // coalesces via rAF so a flood of pointermove events still
    // paints at most once per frame.
    state.cursorImgPt = imgPt;
    renderAnnotations();
    updateCursorReadout(ev, imgPt);
  });
  api.onMouseLeave(() => {
    state.cursorImgPt = null;
    renderAnnotations();
    queueCursorReadout(null);
  });
  api.onMouseUp((_ev, _imgPt) => {
    if (state.drag) {
      // Commit the modify: keep the new points (already mutated on
      // each mousemove), clear the drag state, and flag dirty.
      state.drag = null;
      markDirty();
      renderAnnotations();
      return;
    }
    if (state.mode === "rect" && state.draftPoints.length === 2) {
      const [a, b] = state.draftPoints;
      if (Math.abs(a[0] - b[0]) > 2 && Math.abs(a[1] - b[1]) > 2) {
        if (!state.label) return;
        pushHistory();
        state.label.infos.push({
          id: newId("obj"),
          shape: "rect",
          type: state.classType || "object",
          points: [a, b],
        });
        markDirty();
      }
      state.draftPoints = [];
      renderAnnotations();
    }
  });
  api.onClick((_ev, imgPt) => {
    if (!imgPt) return;
    const hit = hitTestAnnotation(imgPt[0], imgPt[1]);
    if (state.mode === "select") {
      state.selectedId = hit ? hit.id : null;
      renderAnnotations();
      updateDeleteBtn();
      return;
    }
    if (!state.label) return;
    if (state.mode === "polygon") {
      if (state.draftPoints.length >= 3) {
        const first = state.draftPoints[0];
        if (displayDistPx(imgPt, first) < settings.polygonClosePx) {
          commitPolygon();
          return;
        }
      }
      state.draftPoints.push(imgPt);
      renderAnnotations();
      return;
    }
    if (state.mode === "keypoint") {
      pushHistory();
      state.label.infos.push({
        id: newId("kp"),
        shape: "keypoint",
        type: state.classType || "keypoint",
        points: [imgPt],
      });
      markDirty();
      return;
    }
    if (state.mode === "binding") {
      if (!hit || hit.kind !== "info") {
        state.bindingFromId = null;
        renderAnnotations();
        return;
      }
      if (!state.bindingFromId) {
        state.bindingFromId = hit.id;
        renderAnnotations();
        return;
      }
      if (state.bindingFromId === hit.id) {
        state.bindingFromId = null;
        renderAnnotations();
        return;
      }
      const exists = state.label.bindings.some(
        (b) => (b.from === state.bindingFromId && b.to === hit.id) ||
               (b.from === hit.id && b.to === state.bindingFromId),
      );
      if (!exists) {
        pushHistory();
        state.label.bindings.push({
          id: newId("b"),
          from: state.bindingFromId,
          to: hit.id,
          type: "same_group",
        });
        markDirty();
      }
      state.bindingFromId = null;
      renderAnnotations();
    }
  });
  api.onDblClick(() => {
    if (state.mode === "polygon" && state.draftPoints.length >= 3) {
      commitPolygon();
    }
  });
}

// ============================================================
// Class list (sidebar) + number key shortcuts
// ============================================================

function renderClassList() {
  if (!els.classList) return;
  els.classList.replaceChildren();
  const frag = document.createDocumentFragment();
  state.classes.forEach((cls, idx) => {
    const li = document.createElement("li");
    li.dataset.index = String(idx);
    li.dataset.name = cls.name;
    if (cls.color) li.dataset.color = cls.color;

    const key = document.createElement("span");
    key.className = "key";
    key.textContent = idx < 9 ? String(idx + 1) : "-";
    li.appendChild(key);

    if (cls.color) {
      const swatch = document.createElement("span");
      swatch.className = "swatch";
      swatch.style.backgroundColor = cls.color;
      swatch.title = cls.color;
      li.appendChild(swatch);
    }

    const name = document.createElement("span");
    name.className = "name";
    name.textContent = cls.name;
    name.title = `${cls.name} (used in ${cls.count} annotations)`;
    li.appendChild(name);

    const count = document.createElement("span");
    count.className = "count";
    count.textContent = String(cls.count);
    li.appendChild(count);

    if (idx === state.classIndex) li.classList.add("active");
    li.addEventListener("click", () => selectClass(idx));
    li.addEventListener("contextmenu", (ev) => openClassContextMenu(ev, idx));
    frag.appendChild(li);
  });
  els.classList.appendChild(frag);
  if (els.classCount) els.classCount.textContent = `${state.classes.length} 个`;
}

function selectClass(idx) {
  if (idx < 0 || idx >= state.classes.length) return;
  state.classIndex = idx;
  const cls = state.classes[idx];
  if (!cls) return;
  state.classType = cls.name;
  if (els.classInput) {
    els.classInput.value = cls.name;
    els.classInput.dataset.fromList = "1";
  }
  for (const li of els.classList.children) {
    li.classList.toggle("active", Number(li.dataset.index) === idx);
  }
}

// ============================================================
// Class-item context menu ("替换至当前目标")
// ============================================================

// The class the context menu was opened on. It is captured when the menu
// opens: the sidebar is re-rendered whenever the class list is refreshed,
// so the menu item must act on the class that was right-clicked and not
// on whatever the list looks like by the time the item is clicked.
let ctxMenuClassName = "";

/**
 * The annotation the user has selected on the canvas, if there is one.
 *
 * `state.selectedId` is not cleared when the canvas moves to another frame
 * or another image, so it can name an object that the label now on screen
 * does not carry. The target therefore has to exist in the current label,
 * not merely be remembered.
 */
function currentTarget() {
  if (!state.selectedId || !state.label) return null;
  const infos = state.label.infos || [];
  return infos.find((a) => a.id === state.selectedId) || null;
}

/**
 * Show the class-item context menu at the mouse.
 *
 * "替换至当前目标" is greyed out and unselectable when nothing is
 * selected: there is no target whose class could be replaced, and an item
 * that says so is better than one that silently does nothing.
 *
 * Right-clicking a class does NOT change the class that new annotations
 * are drawn with — only the explicit action replaces a class, so a
 * mis-click cannot silently change the drawing class.
 */
function openClassContextMenu(ev, idx) {
  if (!els.classCtxMenu) return;
  ev.preventDefault();
  const cls = state.classes[idx];
  if (!cls) return;

  ctxMenuClassName = cls.name;
  const item = els.classCtxMenu.querySelector('[data-action="replace-class-on-target"]');
  if (item) {
    const hasTarget = !!currentTarget();
    item.classList.toggle("disabled", !hasTarget);
    item.setAttribute("aria-disabled", hasTarget ? "false" : "true");
    item.title = hasTarget ? "" : "未选中目标";
  }

  els.classCtxMenu.hidden = false;
  const rect = els.classCtxMenu.getBoundingClientRect();
  const x = Math.min(ev.clientX, window.innerWidth - rect.width - 8);
  const y = Math.min(ev.clientY, window.innerHeight - rect.height - 8);
  els.classCtxMenu.style.left = `${Math.max(4, x)}px`;
  els.classCtxMenu.style.top = `${Math.max(4, y)}px`;
}

function closeClassContextMenu() {
  if (!els.classCtxMenu) return;
  els.classCtxMenu.hidden = true;
  ctxMenuClassName = "";
}

/**
 * Give the selected annotation the class `name`.
 *
 * The class of an annotation is its `type` field; the geometry is left
 * alone. The change goes through the usual history + autosave path, so
 * Ctrl+Z takes it back and the file on disk catches up on the next
 * autosave — in video mode the autosave writes the current frame.
 */
function replaceClassOnTarget(name) {
  const target = currentTarget();
  if (!target) {
    flashHint("未选中目标", "info");
    return;
  }
  if (!name) return;
  if (target.type === name) {
    flashHint(`目标已经是类别「${name}」`, "info");
    return;
  }
  pushHistory();
  target.type = name;
  markDirty();
  flashHint(`已将目标类别替换为「${name}」`, "ok");
}

function setupClassContextMenu() {
  if (!els.classCtxMenu) return;
  // The menu replaces the browser's own menu, so the browser's must not
  // come up when the menu itself is right-clicked.
  els.classCtxMenu.addEventListener("contextmenu", (ev) => ev.preventDefault());
  els.classCtxMenu.addEventListener("click", (ev) => {
    const item = ev.target.closest('[data-action="replace-class-on-target"]');
    if (!item || item.classList.contains("disabled")) return;
    const name = ctxMenuClassName;
    closeClassContextMenu();
    replaceClassOnTarget(name);
  });
  // A click anywhere else closes the menu.
  document.addEventListener("mousedown", (ev) => {
    if (!els.classCtxMenu.contains(ev.target)) closeClassContextMenu();
  });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") closeClassContextMenu();
  });
  // The menu sits where the mouse was, so a scroll or a resize would
  // leave it behind.
  window.addEventListener("scroll", () => closeClassContextMenu(), true);
  window.addEventListener("resize", () => closeClassContextMenu());
}

function pickInitialFolder() {
  const recent = readRecent();
  return recent.length > 0 ? recent[0] : DEFAULT_IMAGE_FOLDER;
}

function bindToolbar() {
  for (const btn of document.querySelectorAll(".mode-btn")) {
    btn.addEventListener("click", () => setMode(btn.dataset.mode));
  }
  els.classInput.addEventListener("input", () => {
    const v = els.classInput.value.trim() || "object";
    state.classType = v;
    const idx = state.classes.findIndex((c) => c.name === v);
    if (idx !== state.classIndex) {
      state.classIndex = idx;
      for (const li of els.classList.children) {
        li.classList.toggle("active", Number(li.dataset.index) === idx);
      }
    }
  });
  els.undoBtn.addEventListener("click", undo);
  els.redoBtn.addEventListener("click", redo);
  els.deleteBtn.addEventListener("click", deleteSelected);
  els.saveBtn.addEventListener("click", () => flushSave());
  if (els.browseBtn) els.browseBtn.addEventListener("click", browseFolder);
  // timeline (video mode)
  if (els.framePrev) els.framePrev.addEventListener("click", () => videoController?.stepFrame(-1));
  if (els.frameNext) els.frameNext.addEventListener("click", () => videoController?.stepFrame(1));
  if (els.frameSlider) els.frameSlider.addEventListener("input", () => {
    if (!videoController || !state.currentVideo) return;
    const v = Number(els.frameSlider.value);
    if (v !== state.currentFrame) videoController.selectFrame(v);
  });
  if (els.frameCopyNext) els.frameCopyNext.addEventListener("click", () => videoController?.copyFrameToNext());
  updateDeleteBtn();
  updateUndoRedoButtons();
}

async function browseFolder(accept = "image/*") {
  if (!els.browseBtn) return;
  const prev = els.browseBtn.disabled;
  els.browseBtn.disabled = true;
  const original = els.browseBtn.textContent;
  els.browseBtn.textContent = "…";
  try {
    // Strategy: lead with the PowerShell-backed folder dialog
    // (ext:labeler/pick_folder). This is the only path that returns a
    // usable absolute folder on CEF 150 today:
    //   - Proton 0.2.5's CommandWindow.choose_directory (C-side
    //     IFileOpenDialog + FOS_PICKFOLDERS) shows an OpenFileDialog
    //     on Win10/11 + CEF 150.0.19, not a folder picker.
    //   - The webkit <input type="file"> trick opens a file dialog,
    //     CEF populates File.path with the picked FILE's absolute
    //     path (which we'd then strip to derive the parent folder),
    //     but on CEF 150 the File.path property is empty — the
    //     sandboxed renderer no longer exposes local filesystem
    //     paths through the file picker. So pickFolder() returns
    //     {path: ""} and the input never gets filled.
    // The backend op sidesteps both: PowerShell.exe runs
    // FolderBrowserDialog in its own UI thread and writes the
    // chosen path to stdout; we read it back and return it.
    //
    // The webkit fallback is kept for environments where PowerShell
    // isn't reachable (e.g. macOS/Linux builds, sandboxed Windows)
    // AND the CEF version still populates File.path. On CEF 150 the
    // fallback will surface the same "empty path" warning we had
    // before, but it doesn't make things worse.
    let reply = null;
    let usedBackend = false;
    try {
      reply = await pickFolderViaBackend(els.folderInput.value || "");
      usedBackend = true;
    } catch (err) {
      console.warn("[browseFolder] backend pickFolder failed, " +
                  "falling back to webkit:", err);
      try {
        reply = await pickFolder(accept);
      } catch (err2) {
        console.error("[browseFolder] both pickers failed:", err2);
      }
    }
    console.log("[browseFolder] reply:", JSON.stringify(reply),
                " usedBackend:", usedBackend);
    if (reply?.path) {
      // Set value via BOTH the property AND the attribute. CEF 150
      // has a bug where setting input.value right after the dialog
      // closes occasionally leaves the input visually empty even
      // though the property was updated. Setting the attribute and
      // re-reading the value forces a sync.
      els.folderInput.value = reply.path;
      els.folderInput.setAttribute("value", reply.path);
      console.log("[browseFolder] set folderInput.value =", reply.path,
                  " input.value now =", els.folderInput.value,
                  " input attr now =", els.folderInput.getAttribute("value"));
      writeRecent(reply.path);
      els.folderForm.dispatchEvent(new Event("submit", { cancelable: true }));
    } else {
      console.warn("[browseFolder] empty reply.path; not filling input");
    }
  } catch (err) {
    console.error("pickFolder failed:", err);
    showEmptyHint(`选择文件夹失败: ${err}`);
  } finally {
    els.browseBtn.disabled = prev;
    els.browseBtn.textContent = original;
  }
}

// ============================================================
// runExportFolder — drives the VOC Pascal / YOLO TXT export menu
// items. We pick a destination folder, then hand the currently
// loaded image folder + dest to the backend op. The backend walks
// the image/label pairs and writes one output per labelled image
// (plus `classes.txt` for YOLO). We surface the per-image /
// per-class counts in a status hint so the user can spot a half-
// finished export at a glance.
// ============================================================
async function runExportFolder(kind) {
  if (!state.folder) {
    flashHint("请先载入图片文件夹再导出", "info");
    return;
  }
  const whichName = kind === "voc" ? "Pascal VOC XML" : "YOLO TXT";
  // The webkit `pickFolder()` helper is actually a *file* picker with
  // `accept="image/*"` — completely wrong for picking an output
  // directory. Drive the Moon-side `op_pick_folder` (which spawns
  // PowerShell's FolderBrowserDialog) directly. We pass an explicit
  // `description` so the dialog title reflects the actual purpose
  // ("Select output folder for …") rather than the legacy generic
  // "Select image folder" that confused users into thinking they
  // were being asked to re-pick the input.
  let pick;
  try {
    pick = await pickFolderViaBackend("", `Select output folder for ${whichName}`);
  } catch (err) {
    console.error("pickFolderViaBackend (export) failed:", err);
    flashHint(`选择输出文件夹失败: ${err}`, "info");
    return;
  }
  if (pick?.cancelled || !pick?.path) {
    flashHint("已取消", "info");
    return;
  }
  const op = kind === "voc" ? "export_voc_folder" : "export_yolo_folder";
  flashHint(`正在导出 ${whichName} 到 ${pick.path} ...`, "info");
  let reply;
  try {
    reply = await invokeLabeler(op, {
      image_path: state.folder,
      dest_folder: pick.path,
    });
  } catch (err) {
    console.error(`${op} failed:`, err);
    flashHint(`导出失败: ${err}`, "info");
    return;
  }
  if (!reply) {
    flashHint("导出失败:后端无返回", "info");
    return;
  }
  const head = `${whichName} 导出完成`;
  const tail = reply.skipped_count > 0
    ? `，${reply.skipped_count} 个被跳过（看后端日志）`
    : "";
  const classesInfo = reply.classes?.length
    ? `，${reply.classes.length} 个类别：${reply.classes.join(", ")}`
    : "";
  if (reply.exported_count > 0) {
    flashHint(
      `${head}（已写入 ${reply.exported_count} 个文件到 ${reply.dest_folder}${classesInfo}${tail}）`,
      "ok",
    );
  } else {
    // Nothing written — surface the most common causes so the user
    // doesn't have to guess. Common culprits:
    //   1. `state.folder` doesn't follow the `Image@<name>` naming
    //      convention (the backend's `derive_image_dir` returns ""
    //      and the op fails — but the reply is still shaped as an
    //      ExportReply because the failure happens before the
    //      internal driver runs, so we only get here if the op did
    //      dispatch but found no matching image/label pair).
    //   2. The image directory is read with no sibling `Label@<name>`
    //      directory and no in-folder `.json` labels.
    //   3. Every label file failed to parse, or the images are in
    //      a format `read_image_dims` doesn't recognise (BMP / WebP
    //      / TIFF / GIF — only PNG / JPEG are decoded, everything
    //      else is skipped with `<width>0</width>` for VOC).
    const isImgAt = /[\\/]Image@/.test(state.folder || "");
    const causeHint = isImgAt
      ? `未找到匹配的 image/label 对：检查 ${state.folder} 是否有对应的 Label@<name> 兄弟目录或 in-folder .json`
      : `当前图片文件夹 ${state.folder || "(空)"} 不符合 Image@<name> 约定，先点“打开文件夹”载入合规图片目录`;
    flashHint(
      `${head}（已写入 0 个文件到 ${reply.dest_folder}）${causeHint}`,
      "info",
    );
  }
}

// ============================================================
// runImportFolder — drives the Pascal VOC / YOLO TXT / COCO JSON
// import menu items. The flow mirrors `runExportFolder` in reverse:
// pick a source path (folder for VOC/YOLO, JSON file for COCO),
// pick a destination `Label@<dataset>` folder, then invoke the
// matching `import_*` op. YOLO additionally needs the image folder
// so the backend can denormalize the 0..1 bbox coords using real
// pixel dimensions. COCO doesn't need an image_root (the JSON
// itself carries width/height); we send "" to keep the payload
// shape symmetric.
// ============================================================
async function runImportFolder(kind) {
  const whichName = kind === "voc"
    ? "Pascal VOC XML"
    : kind === "yolo"
    ? "YOLO TXT"
    : "COCO JSON";
  let pick;
  try {
    if (kind === "coco") {
      // COCO is a single JSON file, not a folder.
      pick = await pickFile("application/json,.json,application/json");
    } else {
      pick = await pickFolderViaBackend(
        "",
        `Select ${whichName} source folder`,
      );
    }
  } catch (err) {
    console.error(`pick (import ${kind}) failed:`, err);
    flashHint(`选择源失败: ${err}`, "info");
    return;
  }
  if (pick?.cancelled || !pick?.path) {
    flashHint("已取消", "info");
    return;
  }
  let destPick;
  try {
    destPick = await pickFolderViaBackend(
      "",
      `Select destination Label folder for ${whichName}`,
    );
  } catch (err) {
    console.error(`pick dest (import ${kind}) failed:`, err);
    flashHint(`选择目标文件夹失败: ${err}`, "info");
    return;
  }
  if (destPick?.cancelled || !destPick?.path) {
    flashHint("已取消", "info");
    return;
  }
  // YOLO needs the image folder to read width/height for bbox
  // denormalization.
  let imageDir = "";
  if (kind === "yolo") {
    let imgPick;
    try {
      imgPick = await pickFolderViaBackend(
        "",
        "Select YOLO image folder (contains .jpg/.png matching label stems)",
      );
    } catch (err) {
      console.error(`pick image dir (yolo) failed:`, err);
      flashHint(`选择图片文件夹失败: ${err}`, "info");
      return;
    }
    if (imgPick?.cancelled || !imgPick?.path) {
      flashHint("已取消", "info");
      return;
    }
    imageDir = imgPick.path;
  }
  let op;
  let payload;
  if (kind === "voc") {
    op = "import_voc_folder";
    payload = { src_dir: pick.path, dest_label_dir: destPick.path };
  } else if (kind === "yolo") {
    op = "import_yolo_folder";
    payload = {
      src_dir: pick.path,
      image_dir: imageDir,
      dest_label_dir: destPick.path,
    };
  } else {
    // COCO. The backend doesn't actually need image_root (it reads
    // width/height from the JSON itself); we send "" so the request
    // payload stays symmetric.
    op = "import_coco_file";
    payload = {
      src_json: pick.path,
      image_root: "",
      dest_label_dir: destPick.path,
    };
  }
  flashHint(`正在导入 ${whichName} 到 ${destPick.path} ...`, "info");
  let reply;
  try {
    reply = await invokeLabeler(op, payload);
  } catch (err) {
    console.error(`${op} failed:`, err);
    flashHint(`导入失败: ${err}`, "info");
    return;
  }
  if (!reply) {
    flashHint("导入失败:后端无返回", "info");
    return;
  }
  const head = `${whichName} 导入完成`;
  const classesInfo = reply.classes?.length
    ? `，${reply.classes.length} 个类别：${reply.classes.join(", ")}`
    : "";
  const errTail = reply.error_count > 0
    ? `，${reply.error_count} 个错误${reply.errors?.length ? `（前几条: ${reply.errors.slice(0, 3).join("; ")}）` : ""}`
    : "";
  if (reply.imported_count > 0) {
    flashHint(
      `${head}（已写入 ${reply.imported_count} 个标签到 ${destPick.path}，${reply.skipped_count} 个跳过${classesInfo}${errTail}）`,
      "ok",
    );
  } else {
    flashHint(
      `${head}（已写入 0 个标签到 ${destPick.path}）请检查源格式 / classes.txt / 图片路径`,
      "info",
    );
  }
}

function bindEvents() {
  bindToolbar();
  els.folderForm.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const raw = els.folderInput.value.trim();
    if (raw) listImages(raw);
  });

  document.addEventListener("keydown", (ev) => {
    const active = document.activeElement;
    if (active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA")) return;
    if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && (ev.key === "z" || ev.key === "Z")) {
      ev.preventDefault(); undo(); return;
    }
    // Redo: Ctrl+Y (Windows convention) or Ctrl+Shift+Z (Mac/Linux).
    if ((ev.ctrlKey || ev.metaKey) && (ev.key === "y" || ev.key === "Y")) {
      ev.preventDefault(); redo(); return;
    }
    if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && (ev.key === "z" || ev.key === "Z")) {
      ev.preventDefault(); redo(); return;
    }
    if ((ev.ctrlKey || ev.metaKey) && (ev.key === "s" || ev.key === "S")) {
      ev.preventDefault(); flushSave(); return;
    }
    if ((ev.ctrlKey || ev.metaKey) && (ev.key === "+" || ev.key === "=")) {
      ev.preventDefault(); canvasApi?.zoomBy(1.25); return;
    }
    if ((ev.ctrlKey || ev.metaKey) && ev.key === "-") {
      ev.preventDefault(); canvasApi?.zoomBy(1 / 1.25); return;
    }
    if ((ev.ctrlKey || ev.metaKey) && ev.key === "0") {
      ev.preventDefault(); canvasApi?.resetView(); return;
    }
    if (ev.key === "Delete" || ev.key === "Backspace") {
      ev.preventDefault(); deleteSelected(); return;
    }
    if (ev.key === "Escape") {
      if (state.draftPoints.length > 0 || state.bindingFromId) {
        state.draftPoints = [];
        state.bindingFromId = null;
        renderAnnotations();
        return;
      }
    }
    if (state.images.length === 0 && state.videos.length === 0) return;
    // Navigation keys: ArrowDown / j = next, ArrowUp = previous.
    //
    // `k` is deliberately NOT a navigation alias. It used to be bound to
    // "previous image" here AND to the keypoint tool in the mode map below,
    // and the navigation branch did not return, so pressing `k` both
    // switched the tool and jumped to the previous image. `k` now means
    // keypoint mode only; ArrowUp is the way to the previous image.
    if (ev.key === "ArrowDown" || ev.key === "j") {
      ev.preventDefault();
      if (state.mediaKind === "video" && videoController) {
        videoController.stepFrame(1);
      } else {
        const next = Math.min(state.currentIndex + 1, state.images.length - 1);
        if (next !== state.currentIndex) selectImage(next);
      }
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      if (state.mediaKind === "video" && videoController) {
        videoController.stepFrame(-1);
      } else {
        const prev = Math.max(state.currentIndex - 1, 0);
        if (prev !== state.currentIndex) selectImage(prev);
      }
    } else if (state.mediaKind === "video" && (ev.key === "ArrowLeft" || ev.key === "ArrowRight")) {
      ev.preventDefault();
      videoController?.stepFrame(ev.key === "ArrowRight" ? 1 : -1);
    }
    const m = { v: "select", r: "rect", p: "polygon", k: "keypoint", b: "binding" };
    if (m[ev.key.toLowerCase()]) setMode(m[ev.key.toLowerCase()]);
    if (state.classes.length > 0 && /^[1-9]$/.test(ev.key)) {
      const idx = parseInt(ev.key, 10) - 1;
      if (idx < state.classes.length) {
        ev.preventDefault();
        selectClass(idx);
        return;
      }
    }
  });
}

// ============================================================
// IPC + bootstrap
// ============================================================

function setState(patch) {
  Object.assign(state, patch);
}

function getState() {
  return state;
}

async function invokeLabeler(op, payload) {
  const app = window.__MoonBit__;
  if (!app?.core?.invokeOp) throw new Error("bridge not ready");
  return app.core.invokeOp(`ext:labeler/${op}`, payload);
}

async function listImages(folder) {
  setFolder(folder);
  if (!folder) {
    // Cold start with no recent + no default. Skip the IPC calls (which
    // would error on an empty path) and just show the empty hint.
    setMedia({});
    showEmptyHint("请选择图片文件夹以开始标注");
    updateStatus(null, 0, 0);
    return;
  }
  let images = [];
  let videos = [];
  // The three IPCs here all run sequentially. We want them separately
  // timed so the summary can flag, say, a slow list_images on a
  // remote/network folder.
  const listImagesStop = Log.start(Log.Event.IPC_LIST_IMAGES, { path: folder });
  try {
    const reply = await invokeLabeler("list_images", { path: folder });
    listImagesStop.stop({ count: reply?.images?.length || 0 });
    if (reply?.images && Array.isArray(reply.images)) {
      images = reply.images;
    }
  } catch (err) {
    listImagesStop.stop({}, err);
    console.error("[listImages] list_images failed:", err);
  }
  const listVideosStop = Log.start(Log.Event.IPC_LIST_VIDEOS, { path: folder });
  try {
    const reply = await invokeLabeler("list_videos", { path: folder });
    listVideosStop.stop({ count: reply?.videos?.length || 0 });
    if (reply?.videos && Array.isArray(reply.videos)) {
      videos = reply.videos;
    }
  } catch (err) {
    listVideosStop.stop({}, err);
    // Video support is opt-in; missing ffmpeg / list_videos shouldn't
    // block the image workflow.
    console.warn("[listImages] list_videos failed:", err);
  }
  writeRecent(folder);
  if (images.length === 0 && videos.length === 0) {
    setMedia({});
    showEmptyHint("所选文件夹里没有可标注的图片或视频");
    updateStatus(null, 0, 0);
  } else {
    setMedia({ images, videos });
  }
  const scanStop = Log.start(Log.Event.IPC_SCAN_CLASSES, { path: folder });
  try {
    const cr = await invokeLabeler("scan_classes", { image_path: folder });
    scanStop.stop({ count: cr?.classes?.length || 0 });
    if (cr?.classes && Array.isArray(cr.classes)) {
      state.classes = cr.classes;
      renderClassList();
    }
  } catch (err) {
    console.error("[listImages] scan_classes failed:", err);
  }
}

// Video-mode shim: forwarded to the video controller. Initialized in
// `initVideoController()` below (deferred until the IPC bridge is ready).
let videoController = null;
async function selectVideo(idx) {
  if (!videoController) return;
  if (state.dirty) await flushSave().catch(() => {});
  state.mediaKind = "video";
  await videoController.selectVideo(idx);
  for (const li of els.fileList.children) {
    li.classList.toggle(
      "active",
      li.dataset.kind === "video" && Number(li.dataset.index) === idx,
    );
  }
}

// ============================================================
// Menubar wiring (open/close + dispatch actions)
// ============================================================

function setupMenubar() {
  if (!els.menubar) return;

  // Click outside closes any open menu.
  document.addEventListener("click", (ev) => {
    if (!ev.target.closest(".menubar-item.open")) {
      for (const item of els.menubar.querySelectorAll(".menubar-item.open")) {
        item.classList.remove("open");
        const t = item.querySelector(".menubar-trigger");
        if (t) t.setAttribute("aria-expanded", "false");
      }
    }
  });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      for (const item of els.menubar.querySelectorAll(".menubar-item.open")) {
        item.classList.remove("open");
        const t = item.querySelector(".menubar-trigger");
        if (t) t.setAttribute("aria-expanded", "false");
      }
    }
  });

  // Click trigger toggles dropdown.
  for (const trigger of els.menubar.querySelectorAll(".menubar-trigger")) {
    trigger.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const item = trigger.closest(".menubar-item");
      const wasOpen = item.classList.contains("open");
      // close all first
      for (const other of els.menubar.querySelectorAll(".menubar-item.open")) {
        other.classList.remove("open");
        const t = other.querySelector(".menubar-trigger");
        if (t) t.setAttribute("aria-expanded", "false");
      }
      if (!wasOpen) {
        item.classList.add("open");
        trigger.setAttribute("aria-expanded", "true");
      }
    });
  }

  // Click any menu item dispatches a "labeler:action" CustomEvent.
  for (const li of els.menubar.querySelectorAll("li[role='menuitem']")) {
    li.addEventListener("click", async (ev) => {
      const action = li.dataset.action;
      // close dropdown
      const item = li.closest(".menubar-item");
      item.classList.remove("open");
      const t = item.querySelector(".menubar-trigger");
      if (t) t.setAttribute("aria-expanded", "false");
      await runMenuAction(action);
    });
  }

  // Sliders in the Settings menu:
  const initSlider = (input, label, key, fmt = (v) => v) => {
    if (!input) return;
    input.value = String(settings[key]);
    if (label) label.textContent = fmt(settings[key]);
    input.addEventListener("input", () => {
      const v = Number(input.value);
      settings[key] = v;
      persistSettings();
      if (label) label.textContent = fmt(v);
      applySettings();
    });
  };
  initSlider(els.opacitySlider, null, "annotationOpacity", (v) => `${Math.round(v * 100)}%`);
  initSlider(els.closeRadiusSlider, els.closePxLabel, "polygonClosePx");
  initSlider(els.autosaveSlider, els.autosaveLabel, "autosaveMs");

  // Render-mode select. Switches the image load path between the
  // native <img> renderer and the backend round-trip. Triggers
  // a re-load of the current image so the change is visible
  // immediately. localStorage is unavailable on proton://app so
  // settings don't persist across runs in production — but the URL
  // query `?mode=moonbit` still works in dev mode.
  if (els.renderModeSelect) {
    els.renderModeSelect.value = settings.imageRenderMode || "native";
    els.renderModeSelect.addEventListener("change", () => {
      const v = normalizeRenderMode(els.renderModeSelect.value);
      if (!v) return;
      settings.imageRenderMode = v;
      persistSettings();
      if (state.images && state.images.length > 0 && state.currentIndex >= 0) {
        flashHint(
          v === "moonbit"
            ? "已切换到 moonbit 后端解码,正在重新加载..."
            : "已切换到原生 img 渲染,正在重新加载...",
          "info",
        );
        selectImage(state.currentIndex);
      }
    });
  }

  applySettings();
}

function applySettings() {
  // Opacity -> passed to canvas.render via state.opacity
  if (canvasApi) {
    requestAnimationFrame(() => renderAnnotations());
  }
}

/** Dispatch table for every menu action. */
async function runMenuAction(action) {
  switch (action) {
    case "open-image":
      // "Open Image..." menu item. Same flow as the top-bar browse
      // button: file picker with image filter, user picks an
      // image, we derive the parent folder and load it.
      await browseFolder("image/*");
      break;
    case "open-folder":
      // "Open Folder..." menu item. No file-type filter, so the
      // user can pick any file inside the target folder (useful
      // when the folder is empty, has no images yet, or contains
      // sub-folders to drill into). We still derive the parent
      // folder from the picked file's absolute path.
      await browseFolder("");
      break;
    case "reload":
      if (state.folder) listImages(state.folder);
      break;
    case "save-now":
      flushSave();
      break;
    case "save-all":
      flashHint(`"${action}" 还在路上 —— 标记 TODO`, "info");
      break;
    case "export-voc":
      await runExportFolder("voc");
      break;
    case "export-yolo":
      await runExportFolder("yolo");
      break;
    case "import-voc":
      await runImportFolder("voc");
      break;
    case "import-yolo":
      await runImportFolder("yolo");
      break;
    case "import-coco":
      await runImportFolder("coco");
      break;
    case "quit":
      window.close();
      break;
    case "undo":
      undo(); break;
    case "redo":
      redo(); break;
    case "delete-selected":
      deleteSelected(); break;
    case "clear-all":
      flashHint("清空当前图的标注：按 Delete 逐个删", "info");
      break;
    case "mode-select": setMode("select"); break;
    case "mode-rect": setMode("rect"); break;
    case "mode-polygon": setMode("polygon"); break;
    case "mode-keypoint": setMode("keypoint"); break;
    case "mode-binding": setMode("binding"); break;
    case "zoom-in":   zoomMenu(1.25); break;
    case "zoom-out":  zoomMenu(1 / 1.25); break;
    case "zoom-reset": canvasApi?.resetView(); break;
    case "zoom-fit":   canvasApi?.fitView(); break;
    case "prev-image":
      if (state.images.length > 0)
        selectImage(Math.max(state.currentIndex - 1, 0));
      break;
    case "next-image":
      if (state.images.length > 0)
        selectImage(Math.min(state.currentIndex + 1, state.images.length - 1));
      break;
    case "clear-recent":
      try { localStorage.removeItem(RECENT_KEY); } catch {}
      flashHint("最近文件夹历史已清空", "info");
      break;
    case "save-classes":
      if (!state.folder) {
        flashHint("请先载入图片文件夹", "info");
        break;
      }
      try {
        const names = state.classes.map((c) => c.name);
        const reply = await invokeLabeler("save_classes", {
          image_path: state.folder,
          classes: names,
        });
        if (reply?.path) {
          flashHint(`类别已储存到 ${reply.path}（${reply.written} 条）`, "ok");
        } else {
          flashHint("储存类别失败：未返回路径", "info");
        }
      } catch (err) {
        flashHint(`储存类别失败: ${err}`, "info");
      }
      break;
    case "load-classes":
      if (!state.folder) {
        flashHint("请先载入图片文件夹", "info");
        break;
      }
      try {
        const reply = await invokeLabeler("load_classes", {
          image_path: state.folder,
        });
        if (reply?.classes && reply.classes.length > 0) {
          state.classes = reply.classes;
          renderClassList();
          const source = reply.from_curated
            ? "用户 curated 文件"
            : (reply.path ? "Label 目录汇总" : "内置默认列表");
          flashHint(`已载入 ${reply.classes.length} 个类别（来源：${source}）`, "ok");
        } else {
          flashHint("未找到类别", "info");
        }
      } catch (err) {
        flashHint(`载入类别失败: ${err}`, "info");
      }
      break;
    case "load-classes-from-file":
      try {
        const pickReply = await pickFile(
          ".json,.txt,application/json,text/plain",
        );
        if (pickReply?.cancelled || !pickReply?.path) {
          flashHint("已取消", "info");
          break;
        }
        const reply = await invokeLabeler("load_classes_from_file", {
          path: pickReply.path,
        });
        if (reply?.classes && reply.classes.length > 0) {
          state.classes = reply.classes;
          renderClassList();
          flashHint(
            `已从 ${pickReply.path} 载入 ${reply.classes.length} 个类别`,
            "ok",
          );
        } else {
          flashHint("所选文件中未找到 classes 字段", "info");
        }
      } catch (err) {
        flashHint(`从文件载入类别失败: ${err}`, "info");
      }
      break;
    case "rescan-classes":
      if (state.folder) {
        const cr = await invokeLabeler("scan_classes", { image_path: state.folder });
        if (cr?.classes) { state.classes = cr.classes; renderClassList(); }
      }
      break;
    case "rename-class-current":
    case "rename-class-folder":
      await runRenameClass(action === "rename-class-folder" ? "folder" : "current");
      break;
    case "add-prefix":
    case "add-suffix":
    case "remove-prefix":
    case "remove-suffix": {
      // Batch-rewrite the `type` field of every annotation on the
      // current image. Add keeps the operation idempotent (skips
      // types that already start with the prefix). Remove only
      // strips the first matching prefix/suffix.
      if (!state.label || !state.label.infos || state.label.infos.length === 0) {
        flashHint("当前图没有标注可改", "info");
        break;
      }
      const op =
        action === "add-prefix" ? "add" :
        action === "add-suffix" ? "add" : "remove";
      const where = action.endsWith("prefix") ? "prefix" : "suffix";
      const def = op === "add"
        ? (where === "prefix" ? "cutter_" : "_v1")
        : (where === "prefix" ? "cutter_" : "_v1");
      const raw = window.prompt(
        op === "add"
          ? `给当前图所有标注的 type 字段添加${where === "prefix" ? "前缀" : "后缀"}（不含分隔符，例如 ${def}）:`
          : `从当前图所有标注的 type 字段移除${where === "prefix" ? "前缀" : "后缀"}（要精确匹配，例如 ${def}）:`,
        def,
      );
      if (raw === null) break;
      const token = raw.trim();
      if (!token) {
        flashHint("输入为空，未修改", "info");
        break;
      }
      let changed = 0;
      const next = state.label.infos.map((info) => {
        if (!info || typeof info.type !== "string") return info;
        let t = info.type;
        if (op === "add") {
          if (where === "prefix" && !t.startsWith(token)) {
            t = token + t;
            changed += 1;
          } else if (where === "suffix" && !t.endsWith(token)) {
            t = t + token;
            changed += 1;
          }
        } else {
          // remove
          if (where === "prefix" && t.startsWith(token)) {
            t = t.slice(token.length);
            changed += 1;
          } else if (where === "suffix" && t.endsWith(token)) {
            t = t.slice(0, t.length - token.length);
            changed += 1;
          }
        }
        return { ...info, type: t };
      });
      if (changed === 0) {
        flashHint("没有标注需要修改（已全部匹配）", "info");
        break;
      }
      pushHistory();
      state.label = { ...state.label, infos: next };
      markDirty();
      flashHint(
        `已${op === "add" ? "添加" : "移除"} ${where === "prefix" ? "前缀" : "后缀"} "${token}"（${changed} 处）`,
        "ok",
      );
      break;
    }
    case "open-devtools":
      flashHint(`"${action}" 还在路上 —— 标记 TODO`, "info");
      break;
    default:
      console.warn("unknown menubar action:", action);
  }
}

/**
 * Rename a class across the annotations that use it.
 *
 * The sidebar's class list is only a *projection* of the annotation
 * data — `scan_classes` counts the `"type"` strings it finds in the
 * label files — so a class that had been annotated under a wrong name
 * could not be corrected at all. The backend owns the rewrite
 * (`rename_class`) because a folder-wide rename touches every label
 * file on disk and the on-disk schema is the backend's business.
 *
 * `scope` is "current" (the one label document) or "folder" (every
 * label document of the dataset).
 */
async function runRenameClass(scope) {
  // The class to rename: the one selected in the sidebar, or whatever
  // the user typed into the class box.
  const selected = state.classes[state.classIndex];
  const from = (selected?.name || state.classType || "").trim();
  if (!from) {
    flashHint("请先在类别列表中选择要重命名的类别", "info");
    return;
  }
  const scopeText = scope === "folder" ? "整个数据集" : "当前图";
  const raw = window.prompt(
    `把类别 "${from}" 重命名为（作用于${scopeText}）:`,
    from,
  );
  if (raw === null) return;
  const to = raw.trim();
  if (!to) {
    flashHint("新类别名为空，未修改", "info");
    return;
  }
  if (to === from) {
    flashHint("新旧类别名相同，未修改", "info");
    return;
  }
  const path = currentMediaPath();
  if (!path) {
    flashHint("请先打开一张图片或一个视频", "info");
    return;
  }
  try {
    // Write what is pending first. The rename rewrites the file on
    // disk, so an unsaved edit would either be lost, or would land on
    // top of the renamed file and put the old class name back.
    await flushSave();
    // Preview before writing anything, so the user sees how many
    // annotations the rename touches.
    const preview = await invokeLabeler("rename_class", {
      image_path: path, from, to, scope, apply: false,
    });
    if (!preview || !preview.changed_annotations) {
      flashHint(`没有标注使用类别 "${from}"`, "info");
      return;
    }
    const files = preview.changed_files || 0;
    const ok = window.confirm(
      `将 ${files} 个标注文件里的 ${preview.changed_annotations} 处标注\n` +
      `从 "${from}" 改为 "${to}"。\n\n确定继续吗？`,
    );
    if (!ok) return;
    const reply = await invokeLabeler("rename_class", {
      image_path: path, from, to, scope, apply: true,
    });
    // The class list is a projection of the annotations, so it has to
    // be re-scanned for the sidebar to show the new name.
    await refreshClassList();
    // The in-memory label still carries the old name. Replace it with
    // the renamed document, or a later autosave would write the old
    // name back over the rename.
    await refreshCurrentLabel(reply);
    // The renamed class was the active one — keep the class box in
    // step so the next annotation uses the new name.
    const idx = state.classes.findIndex((c) => c.name === to);
    if (idx >= 0) {
      selectClass(idx);
    } else if (state.classType === from) {
      state.classType = to;
      if (els.classInput) els.classInput.value = to;
    }
    flashHint(
      `已把 ${reply?.changed_annotations ?? 0} 处标注的类别从 "${from}" 改为 "${to}"`,
      "ok",
    );
  } catch (err) {
    flashHint(`重命名类别失败: ${err}`, "info");
  }
}

/**
 * The path of the media the canvas is showing: the current image, or
 * the current video in video mode.
 */
function currentMediaPath() {
  if (state.mediaKind === "video") {
    return state.currentVideo?.path || "";
  }
  return state.images[state.currentIndex]?.path || "";
}

/**
 * Re-scan the class list so the sidebar shows the renamed class.
 */
async function refreshClassList() {
  if (!state.folder) return;
  const cr = await invokeLabeler("scan_classes", { image_path: state.folder });
  if (cr?.classes) {
    state.classes = cr.classes;
    renderClassList();
  }
}

/**
 * Replace the in-memory label with the renamed document the backend
 * returned, so a later autosave cannot write the old class name back.
 *
 * In video mode the in-memory label holds only the *current frame's*
 * annotation set while the backend returns the whole document, so the
 * frame is read back through the video controller instead.
 */
async function refreshCurrentLabel(reply) {
  if (state.mediaKind === "video") {
    if (videoController && reply?.current_content) {
      await videoController.reloadCurrentFrame();
    }
    return;
  }
  if (!reply?.current_content) return;
  try {
    state.label = JSON.parse(reply.current_content);
  } catch (err) {
    console.error("[rename_class] bad current_content:", err);
    return;
  }
  state.dirty = false;
  updateDirtyBadge();
  requestAnimationFrame(() => renderAnnotations());
}

function zoomMenu(factor) {
  if (!canvasApi) return;
  // Zoom around screen center for keyboard shortcuts
  canvasApi.zoomBy(factor);
}

function flashHint(msg, kind) {
  // Lightweight one-shot toast near the statusbar.
  const colors = {
    info: "var(--panel)",
    ok: "#dcfce7",
    error: "#fee2e2",
  };
  const bg = colors[kind] || colors.info;
  const el = document.createElement("div");
  el.textContent = msg;
  el.className = "toast";
  el.style.cssText = `
    position: fixed; bottom: 36px; left: 50%; transform: translateX(-50%);
    background: ${bg}; border: 1px solid var(--line);
    padding: 8px 16px; border-radius: 6px; box-shadow: 0 6px 18px rgba(0,0,0,0.18);
    font-size: 12px; color: var(--ink);
    z-index: 9999;
  `;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 2200);
}

// ============================================================
// View (zoom/pan) sync — keep the menubar "100%" readout accurate
// ============================================================

function syncNativeImageView(detail) {
  if (!detail || !els.image) return;
  // The canvas reports the screen-space rect of the rendered bitmap.
  // Both the <img> element AND the annotation canvas overlay must
  // mirror it exactly so the bitmap, the labels, and the mouse-event
  // coordinate system all agree — even when the stage flex-collapses
  // to 0 (DevTools docked, toolbar too tall, etc.). Without this,
  // canvas.getBoundingClientRect() can return a degenerate rect
  // while the <img> is still at its full size, and the click→natural
  // math lands the annotation in the wrong place.
  //
  // This is true in BOTH native mode (<img> visible, canvas overlays
  // labels) and moonbit mode (canvas renders the bitmap, <img> hidden) —
  // the difference is which element is the renderer, not how the rect
  // is computed. So we always update both.
  const r = detail.imageRect;
  const overlay = document.querySelector("canvas.annotation-overlay");
  if (!r) {
    els.image.style.transform = "";
    els.image.style.left = "";
    els.image.style.top = "";
    els.image.style.width = "";
    els.image.style.height = "";
    if (overlay) {
      overlay.style.left = "";
      overlay.style.top = "";
      overlay.style.width = "";
      overlay.style.height = "";
    }
    return;
  }
  els.image.style.transformOrigin = "0 0";
  els.image.style.width = `${r.w}px`;
  els.image.style.height = `${r.h}px`;
  els.image.style.left = `${r.x}px`;
  els.image.style.top = `${r.y}px`;
  els.image.style.transform = "";
  if (overlay) {
    overlay.style.position = "absolute";
    overlay.style.left = `${r.x}px`;
    overlay.style.top = `${r.y}px`;
    overlay.style.width = `${r.w}px`;
    overlay.style.height = `${r.h}px`;
  }
}

function setupViewSync() {
  function fmtZoom(z) { return `${Math.round(z * 100)}%`; }
  document.addEventListener("labeler:viewchange", (ev) => {
    const v = ev.detail;
    if (els.zoomReadout && v) els.zoomReadout.textContent = fmtZoom(v.zoom);
    // Native mode renders the bitmap in <img>, so mirror the canvas view
    // transform there. Moonbit mode owns both bitmap and annotations in the
    // canvas and must not receive a second DOM transform.
    syncNativeImageView(v);
    // Track whether the user has manually adjusted the view. A freshly-fit
    // image (isFit=true) is not an "adjustment" — only pan/zoom/reset
    // moves that come from the user's input count.
    if (v) {
      if (v.isFit) {
        state.userAdjustedView = false;
      } else {
        state.userAdjustedView = true;
      }
    }
    // Force a redraw at the new view (composite picks up view.pan/zoom)
    requestAnimationFrame(() => renderAnnotations());
  });
}

function waitForBridge(attempt = 0) {
  const app = window.__MoonBit__;
  if (app?.core?.invokeOp) {
    canvasApi = createCanvas(document.getElementById("stage"));
    bindCanvasEvents(canvasApi);
    installResizeObserver();
    // Expose a small read-only debug bundle on `window` so the user can
    // diagnose annotation drift / state from the DevTools console
    // without the module-private `state` / `canvasApi` being hidden.
    // `state` is a live reference, not a copy, so reads always reflect
    // the current in-memory label. Getters are named `lastAnnotation` /
    // `allAnnotations` (not `*Keypoint`) because state.label.infos
    // holds all four shapes — rect / polygon / keypoint / binding —
    // not just keypoints.
    window.__labelerDebug = Object.freeze({
      get state() { return state; },
      get canvas() { return canvasApi; },
      get imgNatural() { return state.imgNatural; },
      get lastAnnotation() {
        const infos = state.label?.infos ?? [];
        if (infos.length === 0) return null;
        return infos[infos.length - 1];
      },
      get allAnnotations() { return state.label?.infos ?? []; },
      // Load a folder without the picker.
      //
      // The "Browse" button opens a **modal** native dialog (PowerShell's
      // FolderBrowserDialog on Windows), and the webkit fallback cannot
      // work around it: on CEF 150 the sandboxed renderer no longer
      // fills `File.path`, so there is no folder path to recover from a
      // picked file either. A script therefore has no way in — which is
      // why the end-to-end video check (real ffmpeg, real video file,
      // real CEF) needs this hook to drive the app.
      //
      // It is the same entry point the Browse button ends up calling, so
      // nothing is bypassed: the folder scan, the class scan and the
      // file list all run exactly as they do for a user.
      loadFolder: (path) => listImages(path),
    });
    bindEvents();
    setupMenubar();
    setupClassContextMenu();
    setupViewSync();
    initVideoController();
    const initial = pickInitialFolder();
    els.folderInput.value = initial;
    els.folderInput.setAttribute("value", initial);
    console.log("[init] set folderInput.value =", initial,
                " input.value now =", els.folderInput.value);
    listImages(initial);
    return;
  }
  if (attempt > 200) {
    showEmptyHint("Proton bridge 加载超时");
    return;
  }
  setTimeout(() => waitForBridge(attempt + 1), 50);
}

function initVideoController() {
  // Synchronous import: video.js has no main.js dependencies (deps are
  // passed in). We must initialize before the first listImages result
  // arrives, because the first list response can immediately select
  // the first video when there are no images.
  videoController = createVideoController({
    invokeLabeler,
    getState,
    setState,
    renderAnnotations,
    showEmptyHint,
    flashHint,
    setTimelineVisible,
    updateFrameReadout,
    markLabeled,
    onFrameLoaded, // rebind layout for video frames
    canvasApi,
    resetHistory, // the undo stack belongs to the frame it was built on
  });
  window.__videoController = videoController;
}

///| Hook for video mode: re-apply the image-frame aspect ratio and
/// notify the canvas overlay when a freshly-decoded frame is ready.
/// Mirrors `onImageLoad` but takes dimensions from the caller since
/// the <img> onload may fire after we've moved on.
///
/// `opts.preserveView` is passed through to the layout: video mode
/// keeps the user's zoom / pan while stepping through frames.
function onFrameLoaded(natural, opts = {}) {
  applyFrameLoaded(natural, {
    imageFrame: els.imageFrame,
    imageBox: els.imageBox,
    onLayout: (n) => {
      state.imgNatural = n;
      layoutCanvas({ preserveView: !!opts.preserveView });
    },
  });
}

waitForBridge();

// Tell the lazy-images module to use the sidebar's file-list as the
// scroll root. Without this, the IntersectionObserver defaults to the
// window viewport and fires for far more items than are visually
// relevant — in particular it fired 48 entries on a 1280x800 window
// when the sidebar can only show ~10 at a time, which caused
// 48 simultaneous file:// fetches that serialized at 6/frame.
LazyImages.setRoot(els.fileList);
