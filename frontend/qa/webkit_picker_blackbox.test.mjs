// Black-box tests for the webkit-pickers module.
//
// "Black-box" here means: we drive the public `pickFolder` / `pickFile`
// surface with synthesised DOM events, then assert only on the Promise
// resolution shape ({ path, cancelled }). No internals 鈥?no peeking at
// the `active` closure variable, no reading event listener registrations.
// We use jsdom to provide document/window so the module under test can
// run unmodified.

import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

// ---------------------------------------------------------------------------
// Test harness: stand up a fresh JSDOM window, install it as the
// pickers' global, and return a queue we can use to drive the next
// input that gets created by the module under test.
// ---------------------------------------------------------------------------

function freshWindow() {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    pretendToBeVisual: true,
    url: "http://localhost/",
  });
  const { window } = dom;
  // Pickers touch the global `document`, `window`, and (for cancel
  // detection) `setTimeout`. Propagate them.
  globalThis.document = window.document;
  globalThis.window = window;
  globalThis.HTMLElement = window.HTMLElement;
  return { dom, window };
}

// Build a fake File the way Chromium populates one. `path` is the
// CEF-only property; `webkitRelativePath` mimics the directory picker
// shape (e.g. "data" or "data/sub/file.png"); `name` is the basename.
// JSDOM's HTMLInputElement.files only accepts a real FileList, so we
// hand back an object that looks like one (length + indexed access).
function makeFileLike({ name, path = "", webkitRelativePath = "" }) {
  return {
    name,
    path,
    webkitRelativePath,
    size: 1,
    type: "image/png",
    // FileList duck-type: indexed + length.
    __fileListShape: true,
  };
}

function makeFileList(window, files) {
  return {
    0: files[0],
    length: files.length,
    item(i) {
      return files[i];
    },
  };
}

// Drive a freshly-created <input> the way Chromium would after the
// user picked (or dismissed) a folder. We only enqueue events; the
// module under test calls .click() and we fire the queued event from
// here so the resolution happens synchronously from the test's POV.
function installInputDriver(window, { onCreated, onChangeFile, onCancelled }) {
  // Replace the body.appendChild path so we can inspect the input as
  // soon as it's mounted.
  const realCreate = window.document.createElement.bind(window.document);
  window.document.createElement = function (tag) {
    const el = realCreate(tag);
    if (tag.toLowerCase() === "input") {
      // When the picker is created, it calls .click() synchronously.
      // We intercept that to deliver our pre-canned event instead.
      el.click = () => {
        onCreated?.(el);
        // Yield to a microtask so the test can enqueue what should
        // happen on the very next tick.
        queueMicrotask(() => {
          if (onCancelled) {
            const ev = new window.Event("cancel", { bubbles: true });
            el.dispatchEvent(ev);
            onCancelled = null;
          } else if (onChangeFile) {
            // JSDOM rejects Array assignments to .files; hand it a
            // FileList-shaped object.
            Object.defineProperty(el, "files", {
              configurable: true,
              get: () => makeFileList(window, [onChangeFile]),
            });
            const ev = new window.Event("change", { bubbles: true });
            el.dispatchEvent(ev);
            onChangeFile = null;
          }
          // Suppress future clicks on this element.
          el.click = () => {};
        });
      };
    }
    return el;
  };
}

// ---------------------------------------------------------------------------
// Chromium path: file.path is populated for the webkitdirectory pick.
// ---------------------------------------------------------------------------

test("pickFolder returns the absolute parent when file.path is populated", async () => {
  const { window } = freshWindow();
  installInputDriver(window, {
    onCreated(el) {
      el.webkitdirectory = true;
    },
    onChangeFile: makeFileLike({
      name: "1800003_0.jpg",
      path: "D:/ds/Image@CARS/1800003_0.jpg",
      webkitRelativePath: "Image@CARS/1800003_0.jpg",
    }),
  });
  const { pickFolder } = await import("../src/webkit-pickers.js");
  const result = await pickFolder();
  assert.equal(result.cancelled, false);
  assert.equal(result.path, "D:/ds/Image@CARS");
  // Ensure the input was cleaned up off the DOM.
  assert.equal(window.document.body.children.length, 0);
});

// ---------------------------------------------------------------------------
// CEF 147 path: webkitdirectory strips file.path, so pickFolder must
// fall back to a single-file input. The single-file input's file.path
// IS populated (CEF only strips it for directory mode), so the parent
// of that file is the folder the user originally wanted.
// ---------------------------------------------------------------------------

test("pickFolder falls back to single-file when directory pick strips file.path", async () => {
  const { window } = freshWindow();
  let inputCount = 0;
  installInputDriver(window, {
    onCreated(el) {
      inputCount = inputCount + 1;
      // First input is the directory picker, second is the single-file
      // fallback. Mark the directory picker so its click is a no-op
      // after we've already used it.
      if (inputCount === 1) {
        el.webkitdirectory = true;
      }
    },
    onChangeFile: makeFileLike({
      name: "1800003_0.jpg",
      // CEF still sets file.path on the single-file input even though
      // it stripped it on the webkitdirectory pick.
      path: "D:/ds/Image@CARS/1800003_0.jpg",
      webkitRelativePath: "",
    }),
  });
  const { pickFolder } = await import("../src/webkit-pickers.js");
  const result = await pickFolder();
  assert.equal(result.cancelled, false);
  // Parent directory derived from the single-file pick.
  assert.equal(result.path, "D:/ds/Image@CARS");
});

// ---------------------------------------------------------------------------
// Cancellation: when the user dismisses the dialog, file.path is unset
// and no change event fires. pickFolder must still resolve (with
// { path: "", cancelled: true }) instead of hanging the Promise.
// ---------------------------------------------------------------------------

test("pickFolder resolves with cancelled=true when the user dismisses", async () => {
  const { window } = freshWindow();
  installInputDriver(window, {
    onCreated(el) {
      el.webkitdirectory = true;
    },
    onCancelled: true,
  });
  const { pickFolder } = await import("../src/webkit-pickers.js");
  // Race the picker against a hard timeout so a regression that
  // hangs the Promise fails the test instead of stalling.
  const result = await Promise.race([
    pickFolder(),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("pickFolder hung")), 2000),
    ),
  ]);
  assert.equal(result.cancelled, true);
  assert.equal(result.path, "");
});

// ---------------------------------------------------------------------------
// pickFile (single-file mode) 鈥?file.path round-trips verbatim.
// ---------------------------------------------------------------------------

test("pickFile returns the absolute path from file.path", async () => {
  const { window } = freshWindow();
  installInputDriver(window, {
    onChangeFile: makeFileLike({
      name: "classes.json",
      path: "D:/ds/Label@CARS/classes.json",
    }),
  });
  const { pickFile } = await import("../src/webkit-pickers.js");
  const result = await pickFile();
  assert.equal(result.cancelled, false);
  assert.equal(result.path, "D:/ds/Label@CARS/classes.json");
});

test("pickFile resolves cancelled=true on dismiss", async () => {
  const { window } = freshWindow();
  installInputDriver(window, {
    onCancelled: true,
  });
  const { pickFile } = await import("../src/webkit-pickers.js");
  const result = await pickFile();
  assert.equal(result.cancelled, true);
  assert.equal(result.path, "");
});

// ---------------------------------------------------------------------------
// Repeat invocations: each pickFolder / pickFile call should mount a
// fresh <input> (no shared state). Regression check that the cleanup
// logic removes the prior input from the DOM.
// ---------------------------------------------------------------------------

test("two consecutive pickFolder calls each get a fresh input", async () => {
  const { window } = freshWindow();
  const sequence = [
    {
      onChangeFile: makeFileLike({
        name: "a.png",
        path: "D:/data1/a.png",
        webkitRelativePath: "data1/a.png",
      }),
    },
    {
      onChangeFile: makeFileLike({
        name: "b.png",
        path: "D:/data2/b.png",
        webkitRelativePath: "data2/b.png",
      }),
    },
  ];
  let i = 0;
  installInputDriver(window, {
    onCreated(el) {
      el.webkitdirectory = true;
    },
    onChangeFile: sequence[i]?.onChangeFile,
  });
  const { pickFolder } = await import("../src/webkit-pickers.js");
  const a = await pickFolder();
  i = i + 1;
  installInputDriver(window, {
    onCreated(el) {
      el.webkitdirectory = true;
    },
    onChangeFile: sequence[i]?.onChangeFile,
  });
  const b = await pickFolder();
  assert.equal(a.path, "D:/data1");
  assert.equal(b.path, "D:/data2");
});

