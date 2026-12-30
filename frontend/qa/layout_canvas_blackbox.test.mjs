// Black-box tests for the canvas layout (frontend/src/image-loader.js).
//
// The layout is what makes an annotation drawable at all: it hands the
// canvas the frame's natural size and the display rect, and it decides
// whether the user's zoom / pan survives.
//
// The contract under test:
//
//   - a frame with no size is not laid out (nothing to draw on),
//   - a new image starts from a fresh, fitted view,
//   - `preserveView` resizes the canvas for the new frame but keeps the
//     zoom / pan. Video mode needs that: stepping to the next frame
//     must not throw away the zoom the user just made, otherwise one
//     cannot draw the same object across frames.
//
// The canvas API is faked, so the assertions are on the calls the layout
// makes, not on pixels.

import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { layoutCanvas } from "../src/image-loader.js";

function harness({ imgNatural = { w: 320, h: 240 }, currentSrc = "", preserveView = false } = {}) {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    pretendToBeVisual: true,
    url: "http://localhost/",
  });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  // The layout defers the repaint to a rAF callback.
  globalThis.requestAnimationFrame = dom.window.requestAnimationFrame.bind(dom.window);

  const img = { src: "data:image/jpeg;base64,AAAA" };
  const calls = [];
  const canvasApi = {
    resetView: () => calls.push("resetView"),
    fitView: () => calls.push("fitView"),
    resize: (natural, display) => calls.push(["resize", natural, display]),
  };
  const imgBox = { classList: { add: (c) => calls.push(["imgBox.add", c]) } };
  const imageFrame = { style: {} };
  let locked = null;

  const result = layoutCanvas({
    img,
    imgBox,
    imageFrame,
    stage: null,
    imgNatural,
    currentSrc,
    setSrcLocked: (s) => { locked = s; },
    canvasApi,
    renderAnnotations: () => {},
    hideEmptyHint: () => {},
    preserveView,
  });

  return { calls, result, locked };
}

test("a frame without a size is not laid out", () => {
  const { calls, result } = harness({ imgNatural: { w: 0, h: 0 } });
  assert.equal(result, null);
  assert.deepEqual(calls, [], "the canvas API is left alone");
});

test("a new image starts from a fresh, fitted view", () => {
  const { calls, result, locked } = harness();

  assert.deepEqual(result, { w: 320, h: 240, left: 0, top: 0 });
  assert.ok(calls.includes("resetView"), "the old pan / zoom is dropped");
  assert.ok(calls.includes("fitView"), "the new image is fitted to the stage");

  const resize = calls.find((c) => Array.isArray(c) && c[0] === "resize");
  assert.deepEqual(resize[1], { w: 320, h: 240 }, "the canvas gets the natural size");
  assert.deepEqual(resize[2], { w: 320, h: 240, left: 0, top: 0 });
  assert.equal(locked, "data:image/jpeg;base64,AAAA", "the new src is locked in");
});

test("preserving the view resizes the canvas but keeps the zoom", () => {
  const { calls, result } = harness({ preserveView: true });

  assert.deepEqual(result, { w: 320, h: 240, left: 0, top: 0 });
  assert.ok(
    !calls.includes("resetView"),
    "the user's pan / zoom is not thrown away",
  );
  assert.ok(!calls.includes("fitView"), "the view is not re-fitted");

  const resize = calls.find((c) => Array.isArray(c) && c[0] === "resize");
  assert.ok(resize, "the canvas is still resized for the new frame");
  assert.deepEqual(resize[1], { w: 320, h: 240 });
});
