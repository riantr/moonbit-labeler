// video.js — video mode glue for MoonBit Labeler.
//
// Video = a sequence of static frames. We reuse the existing canvas /
// annotation / autosave stack by treating each frame as a tiny in-memory
// label document and handing each frame's document to the backend, which
// owns the on-disk schema.
//
// The on-disk schema is documented in doc/VIDEO_LABELING.md:
//
//   {
//     "img_name": "<video>.mp4",
//     "infos": [], "bindings": [], "frames": [],   // the default set
//     "frame_labels": [
//       { "frames": [12], "infos": [ ... ], "bindings": [ ... ] },
//       { "frames": [24, 25], "infos": [ ... ], "bindings": [ ... ] }
//     ]
//   }
//
// The backend (`read_video_label` / `write_video_label`) keeps one
// annotation set per frame (or per group of frames). That is the whole
// reason the merge lives there and not here: an earlier version of this
// file merged every frame's objects into one flat union before writing,
// so a box drawn on frame 5 silently reappeared on frame 9.
//
// Public API (used by main.js):
//   - createVideoController(deps) -> { selectVideo, selectFrame, ... }
//
// `deps` provides hooks into the main app:
//   - invokeLabeler(op, payload): IPC
//   - getState() / setState(patch): read/write main state
//   - renderAnnotations(): trigger a canvas redraw
//   - showEmptyHint(text), flashHint(msg, kind)
//   - setTimelineVisible(boolean)
//   - updateFrameReadout(frame, total, fps, coverage)
//   - onFrameLoaded({w, h}), markLabeled(path)
//
// main.js only needs to wire three things into its existing keyboard /
// file-list handlers:
//   - on item click  -> selectVideo(idx) instead of selectImage
//   - prev/next item -> support either media type
//   - keyboard ←/→   -> step frame when in video mode

import { serializeLabel } from "./label.js";

export function createVideoController(deps) {
  const {
    invokeLabeler,
    getState,
    setState,
    renderAnnotations,
    showEmptyHint,
    flashHint,
    setTimelineVisible,
    updateFrameReadout,
    onFrameLoaded,
    resetHistory,
  } = deps;

  let _frameLoadToken = 0;
  // path -> Promise<meta>. The *promise* is cached, not the resolved
  // value, so two callers that ask for the same video while the first
  // ffprobe run is still in flight share one run instead of starting a
  // second one.
  let _videoMetaCache = new Map();
  // The frame a load is heading to. `state.currentFrame` only catches up
  // once the frame is on screen, so a click that arrives while the
  // current frame is still being extracted has to step from THIS, not
  // from the frame that is still displayed -- otherwise two quick clicks
  // compute the same target and one of them is silently lost.
  let _targetFrame = null;
  // The video whose zoom / pan the canvas is currently showing. The
  // view belongs to the video, not to the frame: stepping to the next
  // frame must NOT reset it, because stepping through frames is how one
  // draws the same object in several frames, and a reset view would
  // throw away the zoom the user just made. Selecting a *different*
  // video starts from a fresh, fitted view.
  let _viewVideoPath = null;
  // Bumped by every frame selection. A video selection that is still
  // loading must not drag the user back to frame 0 when they have
  // already stepped somewhere else in the meantime.
  let _frameToken = 0;

  /// Turn a backend failure code into something a user can act on. The
  /// backend speaks English and machine-readable codes; the UI speaks
  /// Chinese.
  function describeToolError(error, message) {
    if (error === "tool_not_found") {
      return (
        "未找到 ffmpeg/ffprobe。视频标注需要这两个工具：" +
        "请先安装 ffmpeg 并把它加入 PATH" +
        "（或设置 MOONBIT_LABELER_FFMPEG 环境变量指向可执行文件）。"
      );
    }
    if (error === "tool_failed") {
      return `ffmpeg 执行失败：${message || "未知错误"}`;
    }
    if (error === "bad_request") {
      return message || "请求无效";
    }
    return message || "未知错误";
  }

  /** Fetch ffprobe info for one video. Cached per-path. */
  async function getVideoMeta(path) {
    if (_videoMetaCache.has(path)) return _videoMetaCache.get(path);
    const pending = (async () => {
      try {
        const reply = await invokeLabeler("read_video_info", { path });
        // The reply is the raw `ReadVideoInfoReply` struct: top-level
        // `{ width, height, fps, frame_count, codec, duration_ms, ok,
        // error, message }` — there is no `{ ok, result }` wrapper in CEF
        // mode. `ok` is false when ffprobe is missing or failed, and
        // `error` says which.
        return {
          width: reply?.width || 0,
          height: reply?.height || 0,
          fps: reply?.fps || 0,
          frameCount: reply?.frame_count || reply?.frameCount || 0,
          durationMs: reply?.duration_ms || reply?.durationMs || 0,
          codec: reply?.codec || "",
          ok: reply?.ok === true,
          error: reply?.error || "",
          message: reply?.message || "",
        };
      } catch (err) {
        console.error("[video] read_video_info failed:", err);
        return {
          width: 0, height: 0, fps: 0, frameCount: 0, durationMs: 0,
          codec: "", ok: false, error: "tool_failed",
          message: String(err),
        };
      }
    })();
    _videoMetaCache.set(path, pending);
    return pending;
  }

  /** Select a video file and load frame 0 by default. */
  async function selectVideo(idx) {
    const st = getState();
    if (idx < 0 || idx >= st.videos.length) return;
    const item = st.videos[idx];
    // Remember where the user was: if they step to another frame while
    // this selection is still loading, the frame they picked wins.
    const frameTokenAtStart = _frameToken;
    // Persist whatever the previous video had pending before switching.
    await flushCurrentFrame();
    // A different video gets a fresh view: the old zoom / pan belonged
    // to the old video's frames.
    _viewVideoPath = null;
    setState({
      currentVideoIdx: idx,
      currentVideo: item,
      currentFrame: 0,
      annotatedFrames: [],
      // The old video's frame count must not be used to clamp a frame of
      // the new one.
      videoMeta: null,
    });
    setTimelineVisible(true);
    showEmptyHint("读取视频信息…");
    const meta = await getVideoMeta(item.path);
    setState({ videoMeta: meta });
    if (!meta.ok) {
      flashHint(describeToolError(meta.error, meta.message), "info");
    }
    // The user moved on while we were loading: do not throw away the
    // frame they picked.
    if (_frameToken !== frameTokenAtStart) return;
    await selectFrame(0);
  }

  /** Switch to a different frame within the currently selected video. */
  async function selectFrame(frame) {
    const st = getState();
    if (!st.currentVideo) return;
    // Every frame selection gets its own number: a selection that is
    // still loading must not overwrite a newer one.
    _frameToken = _frameToken + 1;
    const token = _frameToken;
    // Remember the target BEFORE the first await, so a step that arrives
    // while this frame is still loading continues from here.
    _targetFrame = Math.max(0, Math.floor(frame));
    const meta = st.videoMeta || (await getVideoMeta(st.currentVideo.path));
    // A video switch clears the meta, so a frame selection that raced
    // the switch has to publish the one it fetched — the frame readout
    // reads it from the state.
    if (!st.videoMeta) setState({ videoMeta: meta });
    const max = (meta.frameCount || 0) > 0 ? meta.frameCount - 1 : 0;
    const clamped = Math.max(0, Math.min(max, _targetFrame));
    _targetFrame = clamped;
    // The view is preserved only while we stay inside the video whose
    // frames it was fitted for.
    const preserveView = _viewVideoPath === st.currentVideo.path;
    // Persist any pending edits for the current frame before switching.
    await flushCurrentFrame();
    // A newer frame selection took over while we were flushing (the
    // slider fires one call per pixel of a drag, and a frame with
    // unsaved edits flushes before it moves on): it owns the state now.
    if (token !== _frameToken) return;
    setState({ currentFrame: clamped });
    await loadLabelForFrame(st.currentVideo, clamped);
    await loadAndShowFrame(st.currentVideo, clamped, preserveView);
    updateCoverage();
  }

  /**
   * Read the annotation set that applies to `frame`. The backend owns the
   * projection, so the frontend never has to know how the on-disk
   * document is structured.
   */
  async function loadLabelForFrame(item, frame, opts = {}) {
    const st = getState();
    // A navigation load is superseded by a newer navigation: the frame
    // it read may no longer be the one on screen. A *reload* is not a
    // navigation -- it re-reads the frame the app is already on, after
    // the class rename rewrote the document on disk -- so it must not
    // take part in that ordering. It used to: a frame load that was
    // still in flight silently dropped the rename, and the old class
    // name stayed in memory (and the next autosave wrote it back over
    // the rename).
    const reload = !!opts.reload;
    const token = reload ? null : ++_frameLoadToken;
    if (!reload) {
      // A draft polygon and a pending binding belong to the frame they
      // were started on. Nothing else clears them -- only a mode change,
      // Escape, or finishing the gesture does -- so a frame switch used
      // to carry them over: the ghost vertices were drawn on the new
      // frame and the next click closed the polygon *there*, and a
      // pending binding pointed at an annotation id that does not exist
      // on the new frame (the backend drops such a binding, so it would
      // vanish without a trace).
      //
      // The selection belongs to the label that was on screen too: an
      // id that is not on the new frame leaves the Delete button
      // enabled for an annotation that is not there, and pressing it
      // would mark the document dirty without deleting anything. (A
      // copied frame shares the object ids, so the selection would
      // follow the copy -- the delete would then hit the copy, not the
      // frame the user selected it on.)
      //
      // The draft is cleared here, before the read, so the stale
      // vertices disappear the moment the user navigates -- not when
      // the read happens to come back.
      //
      // A *reload* is not a navigation -- it re-reads the frame the app
      // is already on -- so it must not throw away what the user is
      // drawing.
      setState({ draftPoints: [], bindingFromId: null, selectedId: null });
      renderAnnotations();
    }
    // The undo stack holds snapshots of the label that was on screen, and
    // that label has just been replaced by the backend's version: on a
    // navigation by another frame's label, on a reload by the renamed
    // one. Undoing a stale snapshot would put a foreign label on the
    // frame -- the other frame's annotations, or the pre-rename class
    // name -- and the next autosave would write it to disk. The image
    // path drops its history the same way when it loads an image.
    resetHistory?.();
    try {
      const reply = await invokeLabeler("read_video_label", {
        path: item.path,
        frame,
      });
      if (reload) {
        // The app has to still be on this frame, or the read belongs to
        // a frame the user has left.
        if (st.currentFrame !== frame || st.currentVideo !== item) return;
      } else if (token !== _frameLoadToken) {
        return; // a newer nav preempted us
      }
      let label = { img_name: item.name, infos: [], bindings: [], frames: [frame] };
      if (reply?.content) {
        try {
          label = JSON.parse(reply.content);
        } catch (err) {
          console.error("[video] read_video_label returned bad JSON:", err);
        }
      }
      setState({
        label,
        loadedFromDisk: true,
        annotatedFrames: reply?.annotated_frames || [],
      });
      if (reply?.found) {
        st.labeledPaths.add(item.path);
      }
      renderAnnotations();
    } catch (err) {
      if (!reload && token !== _frameLoadToken) return;
      console.error("[video] read_video_label failed:", err);
      setState({
        label: { img_name: item.name, infos: [], bindings: [], frames: [frame] },
        loadedFromDisk: false,
      });
      renderAnnotations();
    }
  }

  /**
   * Read the JPEG bytes for a frame and render it into the existing
   * <img> element so the canvas overlay still lines up.
   *
   * `preserveView` is forwarded to the layout hook: the canvas is
   * resized for the new frame, but the zoom / pan is kept.
   */
  async function loadAndShowFrame(item, frame, preserveView = false) {
    const token = ++_frameLoadToken;
    const st = getState();
    showEmptyHint("加载帧…");
    const els = st.els;
    try {
      const reply = await invokeLabeler("read_video_frame", {
        path: item.path,
        frame,
      });
      if (token !== _frameLoadToken) return;
      // The reply is the raw `ReadVideoFrameReply` struct: top-level
      // `{ base64, mime, width, height, ok, error, message }`. The op
      // reports a missing or broken ffmpeg through `ok`/`error` rather
      // than raising, so the UI can say something useful.
      if (!reply || reply.ok === false) {
        showEmptyHint(describeToolError(reply?.error, reply?.message));
        flashHint(describeToolError(reply?.error, reply?.message), "info");
        return;
      }
      if (!reply.base64) {
        showEmptyHint(`无法抽帧 #${frame}`);
        return;
      }
      const dataUrl = `data:${reply.mime};base64,${reply.base64}`;
      // Reuse the same onload path the image loader uses, so natural-size
      // measurement and layout reflow happen uniformly.
      els.image.hidden = false;
      const onImgLoad = () => {
        const w = els.image.naturalWidth, h = els.image.naturalHeight;
        setState({ imgNatural: { w, h } });
        // The frame's <img> element renders the decoded video frame via
        // object-fit: contain inside the aspect-locked frame. The canvas
        // overlay is transparent except for annotations. Same wiring as
        // image-mode.
        onFrameLoaded?.({ w, h }, { preserveView });
        // The view now belongs to this video: further frame steps keep
        // the zoom / pan, a different video starts fresh.
        _viewVideoPath = item.path;
      };
      // The same frame has the same data URL, and the browser does not
      // fire `load` again for an unchanged src. Re-selecting the video
      // (or coming back to a frame that is already on screen) would
      // therefore never run the layout hook, so run it by hand.
      const unchanged = els.image.src === dataUrl && els.image.complete;
      els.image.onload = onImgLoad;
      els.image.onerror = () => showEmptyHint(`第 ${frame} 帧加载失败`);
      els.image.src = dataUrl;
      if (unchanged) onImgLoad();
      // Update menubar zoom + frame readout.
      updateFrameReadout(frame, st.videoMeta?.frameCount || 0, st.videoMeta?.fps || 0);
    } catch (err) {
      if (token !== _frameLoadToken) return;
      console.error("[video] read_video_frame failed:", err);
      showEmptyHint(`抽帧失败: ${err}`);
    }
  }

  /**
   * Write the current frame's in-memory edits to disk. Only the current
   * frame is touched: the backend merges it into the document and leaves
   * every other frame's annotations exactly as they were.
   */
  async function flushCurrentFrame() {
    const st = getState();
    if (!st.currentVideo) return;
    if (!st.dirty) return;
    const frame = st.currentFrame;
    const content = await serializeLabel({
      img_name: st.label?.img_name || st.currentVideo.name,
      infos: st.label?.infos || [],
      bindings: st.label?.bindings || [],
      frames: [frame],
    });
    const reply = await invokeLabeler("write_video_label", {
      path: st.currentVideo.path,
      frame,
      content,
    });
    setState({ dirty: false });
    // Keep the annotated-frame list in step with what we just wrote.
    const annotated = Array.from(new Set([...(st.annotatedFrames || []), frame])).sort(
      (a, b) => a - b,
    );
    setState({ annotatedFrames: annotated });
    st.labeledPaths.add(st.currentVideo.path);
    if (deps.markLabeled) deps.markLabeled(st.currentVideo.path);
    updateCoverage();
    return reply;
  }

  /**
   * Save the current frame. The autosave path in main.js calls this.
   */
  async function flushSave() {
    await flushCurrentFrame();
  }

  /** Copy the current frame's annotations to the next frame. */
  async function copyFrameToNext() {
    const st = getState();
    if (!st.currentVideo) return;
    const cur = st.currentFrame;
    const next = cur + 1;
    const meta = st.videoMeta;
    if (meta?.frameCount && next >= meta.frameCount) {
      flashHint("已经到最后一帧了", "info");
      return;
    }
    const cur_lbl = st.label;
    if (!cur_lbl || (cur_lbl.infos || []).length === 0) {
      flashHint("当前帧没有可复制的标注", "info");
      return;
    }
    // The copy keeps the object ids, so a downstream consumer can still
    // follow one object across frames, but the two frames' point
    // coordinates are independent: editing one does not move the other.
    const content = await serializeLabel({
      img_name: cur_lbl.img_name || st.currentVideo.name,
      infos: structuredClone(cur_lbl.infos || []),
      bindings: structuredClone(cur_lbl.bindings || []),
      frames: [next],
    });
    await invokeLabeler("write_video_label", {
      path: st.currentVideo.path,
      frame: next,
      content,
    });
    const annotated = Array.from(new Set([...(st.annotatedFrames || []), next])).sort(
      (a, b) => a - b,
    );
    setState({ annotatedFrames: annotated });
    flashHint(`已复制第 ${cur} 帧标注到第 ${next} 帧`, "info");
    await selectFrame(next);
  }

  function updateCoverage() {
    const st = getState();
    if (!st.currentVideo) return;
    const n = (st.annotatedFrames || []).length;
    if (deps.updateFrameReadout) {
      deps.updateFrameReadout(
        st.currentFrame,
        st.videoMeta?.frameCount || 0,
        st.videoMeta?.fps || 0,
        n,
      );
    }
  }

  /** Step relative to the current frame. */
  async function stepFrame(delta) {
    const st = getState();
    if (!st.currentVideo) return;
    // Step from the frame we are heading to, not from the one that is
    // still on screen: `state.currentFrame` only catches up when the
    // frame has finished loading, and a frame load takes as long as
    // ffmpeg needs. Stepping from the displayed frame made a second
    // click compute the same target as the first one, so the step was
    // silently swallowed.
    const base = _targetFrame === null ? st.currentFrame : _targetFrame;
    await selectFrame(base + delta);
  }

  /**
   * Re-read the current frame's annotation set from disk.
   *
   * The class-revision op rewrites the whole video document on disk;
   * the frontend only holds the *current frame's* set in memory, so
   * the frame has to be read back after such a rewrite. Nothing is
   * flushed here — the in-memory set is exactly what the rewrite just
   * replaced, so writing it back would undo the rename.
   */
  async function reloadCurrentFrame() {
    const st = getState();
    if (!st.currentVideo) return;
    // `reload: true` -- this is a re-read of the frame the app is
    // already on, not a navigation, so it must not be dropped by a
    // frame load that is still in flight.
    await loadLabelForFrame(st.currentVideo, st.currentFrame, { reload: true });
  }

  return {
    selectVideo,
    selectFrame,
    stepFrame,
    copyFrameToNext,
    flushSave,
    flushCurrentFrame,
    reloadCurrentFrame,
    getVideoMeta,
    clearCache: () => _videoMetaCache.clear(),
  };
}
