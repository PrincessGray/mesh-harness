import test from "node:test";
import assert from "node:assert/strict";
import { readSidebarWidths, saveSidebarWidths, sidebarLayout } from "../src/ui/splitters.mjs";

test("desktop splitters retain the existing defaults and are absent in drawer mode", () => {
  assert.equal(sidebarLayout(360, true), null);
  assert.equal(sidebarLayout(1079, true), null);
  assert.equal(sidebarLayout(1080, true).right, 380);
  assert.equal(sidebarLayout(1280, true).left, 288);
  assert.equal(sidebarLayout(1280, true).right, 397);
  assert.equal(sidebarLayout(1600, true).right, 420);
});

test("splitters clamp both sidebar widths while reserving the middle workspace", () => {
  for (const width of [1080, 1120, 1280, 1580, 2400]) {
    for (const left of [-20, 220, 320, 420, 900]) {
      for (const right of [-20, 320, 500, 700, 4000]) {
        const layout = sidebarLayout(width, true, {left, right});
        assert.ok(layout.left >= 220 && layout.left <= layout.leftMax && layout.leftMax <= 420);
        assert.ok(layout.right >= 320 && layout.right <= layout.rightMax && layout.rightMax <= width * .55);
        assert.ok(width - layout.left - layout.right >= 340);
        assert.ok(width - layout.leftMax - layout.right >= 340);
      }
    }
  }
  assert.equal(sidebarLayout(1080, false, {right: 500}).leftMax, 420);
});

test("persisted preferences survive temporary viewport clamps and individual resets", () => {
  const entries = new Map();
  const storage = { getItem: key => entries.get(key), setItem: (key, value) => entries.set(key, value) };
  saveSidebarWidths(storage, {left: 392, right: 548});
  let saved = readSidebarWidths(storage);
  assert.equal(sidebarLayout(1080, true, saved).right, 348);
  assert.equal(sidebarLayout(1440, true, saved).right, 548);
  delete saved.right;
  saveSidebarWidths(storage, saved);
  saved = readSidebarWidths(storage);
  assert.deepEqual(saved, {left: 392});
  assert.equal(sidebarLayout(1440, true, saved).right, 420);
});

test("missing, corrupt and blocked browser storage leave resizing available", () => {
  assert.deepEqual(readSidebarWidths({getItem: () => "{broken"}), {});
  assert.deepEqual(readSidebarWidths({getItem: () => '{"left":"420","right":360}'}), {right: 360});
  assert.deepEqual(readSidebarWidths(undefined), {});
  assert.doesNotThrow(() => saveSidebarWidths(undefined, {left: 360}));
});
