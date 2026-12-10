const STORAGE_KEY = "mesh-harness.sidebar-widths.v1";
const sides = ["left", "right"];
const minimum = { left: 220, right: 320 };
const mainMinimum = 340;
const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

export function sidebarLayout(width, open, preferred = {}) {
  if (width < 1080) return null;
  const left = clamp(preferred.left ?? 288, minimum.left, 420);
  const rightMax = Math.min(Math.floor(width * .55), width - left - mainMinimum);
  const defaultRight = clamp(Math.round(width * .31), 380, 420);
  const right = clamp(preferred.right ?? defaultRight, minimum.right, rightMax);
  return {
    left, right,
    leftMax: open ? Math.min(420, width - right - mainMinimum) : 420,
    rightMax,
  };
}

export function readSidebarWidths(storage) {
  try {
    const saved = JSON.parse(storage.getItem(STORAGE_KEY));
    return Object.fromEntries(sides.filter(side => Number.isFinite(saved?.[side])).map(side => [side, saved[side]]));
  } catch { return {}; }
}

export function saveSidebarWidths(storage, widths) {
  try { storage.setItem(STORAGE_KEY, JSON.stringify(widths)); } catch { /* Storage can be unavailable in private browsing. */ }
}

export function mountSplitters(app) {
  const bars = {left: app.querySelector("#leftSplitter"), right: app.querySelector("#rightSplitter")};
  const panel = app.querySelector("#connectionSidebar");
  let storage;
  try { storage = window.localStorage; } catch { /* In-memory resizing remains available. */ }
  const preferred = readSidebarWidths(storage);
  let width = app.clientWidth;
  let layout;
  let drag;

  function render() {
    const split = !panel.hidden && panel.dataset.presentation !== "full";
    layout = sidebarLayout(width, split, preferred);
    if (!layout) {
      if (drag) stop();
      return;
    }
    if (drag?.side === "right" && !split) stop();
    for (const side of sides) {
      app.style.setProperty("--" + side + "-sidebar-width", layout[side] + "px");
      bars[side].setAttribute("aria-valuenow", layout[side]);
      bars[side].setAttribute("aria-valuetext", layout[side] + " 像素");
      bars[side].setAttribute("aria-valuemax", layout[side + "Max"]);
    }
  }

  function adjust(side, width) {
    preferred[side] = clamp(Math.round(width), minimum[side], layout[side + "Max"]);
    render();
  }

  function stop() {
    if (!drag) return;
    const {side, pointerId} = drag;
    drag = null;
    delete app.dataset.resizing;
    if (bars[side].hasPointerCapture(pointerId)) bars[side].releasePointerCapture(pointerId);
    saveSidebarWidths(storage, preferred);
  }

  for (const side of sides) {
    const bar = bars[side];
    const direction = side === "left" ? 1 : -1;
    bar.addEventListener("pointerdown", event => {
      if (!layout || drag || event.button !== 0 || !event.isPrimary) return;
      event.preventDefault();
      bar.focus({preventScroll: true});
      bar.setPointerCapture(event.pointerId);
      drag = {side, pointerId: event.pointerId, x: event.clientX, width: layout[side]};
      app.dataset.resizing = side;
    });
    bar.addEventListener("pointermove", event => {
      if (drag?.side !== side || event.pointerId !== drag.pointerId) return;
      adjust(side, drag.width + direction * (event.clientX - drag.x));
    });
    for (const name of ["pointerup", "pointercancel", "lostpointercapture"]) {
      bar.addEventListener(name, event => {
        if (drag?.side === side && event.pointerId === drag.pointerId) stop();
      });
    }
    bar.addEventListener("dblclick", () => {
      delete preferred[side];
      render();
      saveSidebarWidths(storage, preferred);
    });
    bar.addEventListener("keydown", event => {
      if (!layout || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
      event.preventDefault();
      adjust(side, layout[side] + (event.key === "ArrowRight" ? 8 : -8) * direction);
      saveSidebarWidths(storage, preferred);
    });
  }

  render();
  new ResizeObserver(([entry]) => {
    width = entry.contentRect.width;
    render();
  }).observe(app);
  new MutationObserver(render).observe(panel, {attributes: true, attributeFilter: ["hidden", "data-presentation"]});
}

if (typeof document !== "undefined") mountSplitters(document.querySelector(".app"));
