// 职责：装配俄罗斯方块页面：DOM 引用、requestAnimationFrame 循环、键盘/触控输入与最高分持久化。
// 边界：只通过 src/engine.js 导出函数推进状态，只通过 src/render.js 绘制；不直接修改棋盘内部结构。
// 核心不变量：仅当棋盘/当前方块/阶段等可见状态变化时重绘画布，纯计时推进不重绘；非 playing 不发 rAF；
// 非 playing 状态忽略操作输入；失焦或页面隐藏自动暂停；键盘连发由自管 DAS/软降计时驱动（忽略 e.repeat），
// 且不劫持 Ctrl/Meta/Alt 组合快捷键。

import {
  createGame,
  start,
  restart,
  togglePause,
  step,
  move,
  rotate,
  softDrop,
  hardDrop,
  hold,
} from "./engine.js";
import { drawBoard, drawPreview } from "./render.js";

const BEST_KEY = "tetris.best";
const DAS_DELAY_MS = 170;
const DAS_REPEAT_MS = 40;
const SOFT_REPEAT_MS = 45;
const MAX_FRAME_MS = 100;
const MAX_ACTIONS_PER_FRAME = 8;
const CLICK_GUARD_MS = 500;
const GAME_KEY_CODES = new Set([
  "ArrowLeft",
  "ArrowRight",
  "ArrowDown",
  "ArrowUp",
  "KeyX",
  "KeyZ",
  "Space",
  "KeyC",
  "KeyP",
  "KeyR",
]);

function byId(id) {
  const element = document.getElementById(id);
  if (!element) throw new Error(`缺少页面元素 #${id}`);
  return element;
}

const boardCanvas = byId("board");
const holdCanvas = byId("hold-canvas");
const nextCanvases = [byId("next-0"), byId("next-1"), byId("next-2")];
const scoreEl = byId("score");
const linesEl = byId("lines");
const levelEl = byId("level");
const bestEl = byId("best");
const overlayEl = byId("overlay");
const overlayTitleEl = byId("overlay-title");
const overlayDescEl = byId("overlay-desc");
const overlayBtn = byId("overlay-btn");
const btnLeft = byId("btn-left");
const btnRight = byId("btn-right");
const btnSoft = byId("btn-soft");
const btnRotate = byId("btn-rotate");
const btnHard = byId("btn-hard");
const btnHold = byId("btn-hold");
const btnPause = byId("btn-pause");
const btnRestart = byId("btn-restart");
const sideEl = byId("side");
const GAMEPLAY_BUTTONS = [btnLeft, btnRight, btnSoft, btnRotate, btnHard, btnHold];

function randomSeed() {
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    const buffer = new Uint32Array(1);
    globalThis.crypto.getRandomValues(buffer);
    return buffer[0];
  }
  return Math.floor(Math.random() * 0x100000000) >>> 0;
}

function readBestScore() {
  try {
    const value = Number(window.localStorage.getItem(BEST_KEY));
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  } catch {
    return 0;
  }
}

function writeBestScore(value) {
  try {
    window.localStorage.setItem(BEST_KEY, String(value));
  } catch {
    // 隐私模式或存储被禁用时忽略持久化失败，内存中的最高分仍然有效。
  }
}

let state = createGame(randomSeed());
let bestScore = readBestScore();
let bestDirty = false;

// 最高分实时显示在内存中，仅在离开 playing 阶段、重开或页面隐藏时落盘，避免软降期间高频同步写入。
function persistBestScore() {
  if (!bestDirty) return;
  bestDirty = false;
  writeBestScore(bestScore);
}

const held = { left: new Set(), right: new Set(), down: new Set() };
let dasDir = 0;
let dasInitial = true;
let dasTimer = 0;
let softTimer = 0;
let ctrlAlone = false;
let shiftAlone = false;

function resetInputs() {
  held.left.clear();
  held.right.clear();
  held.down.clear();
  dasDir = 0;
  dasInitial = true;
  dasTimer = 0;
  softTimer = 0;
  ctrlAlone = false;
  shiftAlone = false;
}

function setText(element, value) {
  const text = String(value);
  if (element.textContent !== text) element.textContent = text;
}

let overlayKey = "";
let focusBeforeOverlay = null;

function setDisabled(element, disabled) {
  if (element.disabled !== disabled) element.disabled = disabled;
}

function setAttr(element, name, value) {
  if (typeof element.getAttribute === "function" && element.getAttribute(name) !== value) {
    element.setAttribute(name, value);
  }
}

function updateControls() {
  const playing = state.status === "playing";
  const paused = state.status === "paused";
  for (const button of GAMEPLAY_BUTTONS) setDisabled(button, !playing);
  setDisabled(btnPause, !playing && !paused);
  setDisabled(btnRestart, false);
  setText(btnPause, paused ? "继续" : "暂停");
  setAttr(btnPause, "aria-label", paused ? "继续游戏" : "暂停游戏");
  const overlayVisible = !playing;
  if (sideEl.inert !== overlayVisible) sideEl.inert = overlayVisible;
  if (boardCanvas.inert !== overlayVisible) boardCanvas.inert = overlayVisible;
}

function focusOverlayButton() {
  if (overlayEl.hidden || document.hidden) return;
  if (typeof document.hasFocus === "function" && !document.hasFocus()) return;
  if (document.activeElement !== overlayBtn && typeof overlayBtn.focus === "function") {
    overlayBtn.focus({ preventScroll: true });
  }
}

function restoreOverlayFocus() {
  const previous = focusBeforeOverlay;
  focusBeforeOverlay = null;
  const active = document.activeElement;
  if (!active || !overlayEl.contains(active)) return;
  if (
    previous &&
    previous !== document.body &&
    previous.isConnected !== false &&
    typeof previous.focus === "function" &&
    !previous.disabled &&
    !previous.inert
  ) {
    previous.focus({ preventScroll: true });
    return;
  }
  if (typeof active.blur === "function") active.blur();
}

function updateOverlay() {
  const status = state.status;
  const key = status === "over" ? `over:${state.score}` : status;
  if (key === overlayKey) return;
  overlayKey = key;

  if (status === "playing") {
    const wasVisible = !overlayEl.hidden;
    overlayEl.hidden = true;
    if (wasVisible) restoreOverlayFocus();
    return;
  }

  const wasHidden = overlayEl.hidden;
  overlayEl.hidden = false;
  if (
    wasHidden &&
    focusBeforeOverlay === null &&
    document.activeElement &&
    !overlayEl.contains(document.activeElement)
  ) {
    focusBeforeOverlay = document.activeElement;
  }
  if (status === "ready") {
    setText(overlayTitleEl, "俄罗斯方块");
    setText(overlayDescEl, "按 Enter 或点击按钮开始游戏");
    setText(overlayBtn, "开始游戏");
  } else if (status === "paused") {
    setText(overlayTitleEl, "已暂停");
    setText(overlayDescEl, "按 P 或 Enter 继续游戏");
    setText(overlayBtn, "继续游戏");
  } else {
    setText(overlayTitleEl, "游戏结束");
    setText(overlayDescEl, `本局得分 ${state.score}，最高分 ${bestScore}`);
    setText(overlayBtn, "重新开始");
  }
  focusOverlayButton();
}

let previewKey = "";

function renderPreviews(force = false) {
  const key = [
    state.hold ?? "",
    state.canHold ? "1" : "0",
    state.queue[0] ?? "",
    state.queue[1] ?? "",
    state.queue[2] ?? "",
  ].join("|");
  if (!force && key === previewKey) return;
  previewKey = key;

  drawPreview(holdCanvas, state.hold, { dimmed: !state.canHold });
  for (let index = 0; index < nextCanvases.length; index += 1) {
    drawPreview(nextCanvases[index], state.queue[index] ?? null);
  }
}

let drawnBoard = null;
let drawnActive = null;
let drawnStatus = null;

function drawBoardIfNeeded(force = false) {
  if (
    !force &&
    state.board === drawnBoard &&
    state.active === drawnActive &&
    state.status === drawnStatus
  ) {
    return;
  }
  drawBoard(boardCanvas, state);
  drawnBoard = state.board;
  drawnActive = state.active;
  drawnStatus = state.status;
}

function redrawAll() {
  drawBoardIfNeeded(true);
  renderPreviews(true);
}

function renderState() {
  drawBoardIfNeeded();
  renderPreviews();
  setText(scoreEl, state.score);
  setText(linesEl, state.lines);
  setText(levelEl, state.level);
  if (state.score > bestScore) {
    bestScore = state.score;
    bestDirty = true;
  }
  setText(bestEl, bestScore);
  updateControls();
  updateOverlay();
}

function applyState(next) {
  if (!next || next === state) return false;
  const wasPlaying = state.status === "playing";
  const activeBefore = document.activeElement;
  state = next;
  if (wasPlaying && state.status !== "playing") {
    resetInputs();
    focusBeforeOverlay =
      activeBefore && activeBefore !== document.body && !overlayEl.contains(activeBefore)
        ? activeBefore
        : null;
  }
  renderState();
  if (state.status !== "playing") persistBestScore();
  syncFrameLoop();
  return true;
}

function newGame() {
  persistBestScore();
  resetInputs();
  applyState(restart(randomSeed()));
}

function primaryAction() {
  if (state.status === "ready") {
    applyState(start(state));
  } else if (state.status === "paused") {
    applyState(togglePause(state));
  } else if (state.status === "over") {
    newGame();
  }
}

function pauseIfPlaying() {
  resetInputs();
  if (state.status === "playing") {
    applyState(togglePause(state));
  }
}

function processRepeats(dt) {
  const wantDir = held.right.size > 0 ? 1 : held.left.size > 0 ? -1 : 0;
  if (wantDir !== dasDir) {
    const previousDir = dasDir;
    dasDir = wantDir;
    dasInitial = previousDir === 0 || wantDir === 0;
    dasTimer = 0;
  }
  if (dasDir !== 0) {
    dasTimer += dt;
    let threshold = dasInitial ? DAS_DELAY_MS : DAS_REPEAT_MS;
    let guard = MAX_ACTIONS_PER_FRAME;
    while (dasTimer >= threshold && guard > 0 && state.status === "playing") {
      applyState(move(state, dasDir));
      dasTimer -= threshold;
      dasInitial = false;
      threshold = DAS_REPEAT_MS;
      guard -= 1;
    }
    if (dasTimer > threshold) dasTimer = threshold;
  }

  if (held.down.size > 0 && state.status === "playing") {
    softTimer += dt;
    let guard = MAX_ACTIONS_PER_FRAME;
    while (softTimer >= SOFT_REPEAT_MS && guard > 0 && state.status === "playing") {
      applyState(softDrop(state));
      softTimer -= SOFT_REPEAT_MS;
      guard -= 1;
    }
    if (softTimer > SOFT_REPEAT_MS) softTimer = SOFT_REPEAT_MS;
  } else {
    softTimer = 0;
  }
}

let rafId = 0;
let lastFrameTime = null;
let frameRunning = false;

function scheduleFrameLoop() {
  if (rafId !== 0 || frameRunning) return;
  if (state.status !== "playing" || document.hidden) return;
  lastFrameTime = null;
  rafId = window.requestAnimationFrame(frame);
}

function stopFrameLoop() {
  if (rafId !== 0) {
    if (typeof window.cancelAnimationFrame === "function") window.cancelAnimationFrame(rafId);
    rafId = 0;
  }
  lastFrameTime = null;
}

function syncFrameLoop() {
  if (state.status === "playing" && !document.hidden) {
    scheduleFrameLoop();
  } else {
    stopFrameLoop();
  }
}

function frame(now) {
  rafId = 0;
  frameRunning = true;
  try {
    if (state.status !== "playing" || document.hidden) {
      lastFrameTime = null;
      return;
    }
    if (lastFrameTime === null) {
      lastFrameTime = now;
      return;
    }
    const dt = Math.min(MAX_FRAME_MS, Math.max(0, now - lastFrameTime));
    lastFrameTime = now;
    processRepeats(dt);
    if (state.status !== "playing") return;
    const next = step(state, dt);
    if (next !== state) applyState(next);
  } finally {
    frameRunning = false;
    if (state.status !== "playing" || document.hidden) {
      lastFrameTime = null;
    } else if (rafId === 0) {
      rafId = window.requestAnimationFrame(frame);
    }
  }
}

function isTextEntryTarget(target) {
  if (!target || typeof target.closest !== "function") return false;
  return Boolean(
    target.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])"),
  );
}

function isInteractiveTarget(target) {
  if (!target || typeof target.closest !== "function") return false;
  return Boolean(target.closest("button, a[href], [role='button']"));
}

function normalizeCode(event) {
  if (event.code) return event.code;
  const key = event.key || "";
  if (key === " ") return "Space";
  if (key.length === 1) return `Key${key.toUpperCase()}`;
  return key;
}

function blurIfFocused(target) {
  if (target && typeof target.blur === "function" && typeof target.closest === "function") {
    target.blur();
  }
}

function onKeyDown(event) {
  if (event.isComposing) return;
  if (isTextEntryTarget(event.target)) return;
  if (event.repeat) return;

  const key = event.key;
  const code = normalizeCode(event);
  // 按钮/链接聚焦时保留 Enter 与 Space 的原生激活语义，避免与游戏动作重复触发。
  if (isInteractiveTarget(event.target)) {
    if (key === "Enter" || code === "Space") return;
    if (GAME_KEY_CODES.has(code)) blurIfFocused(event.target);
  }

  if (key === "Control") {
    ctrlAlone = !event.shiftKey && !event.altKey && !event.metaKey;
    shiftAlone = false;
    return;
  }
  if (event.ctrlKey || event.metaKey || event.altKey) {
    ctrlAlone = false;
    shiftAlone = false;
    return;
  }
  if (key === "Shift") {
    shiftAlone = true;
    return;
  }
  if (event.shiftKey) shiftAlone = false;

  if (code === "ArrowLeft") {
    event.preventDefault();
    if (state.status !== "playing") return;
    held.left.add("kbd");
    applyState(move(state, -1));
    return;
  }
  if (code === "ArrowRight") {
    event.preventDefault();
    if (state.status !== "playing") return;
    held.right.add("kbd");
    applyState(move(state, 1));
    return;
  }
  if (code === "ArrowDown") {
    event.preventDefault();
    if (state.status !== "playing") return;
    held.down.add("kbd");
    applyState(softDrop(state));
    return;
  }
  if (code === "ArrowUp" || code === "KeyX") {
    event.preventDefault();
    if (state.status !== "playing") return;
    applyState(rotate(state, 1));
    return;
  }
  if (code === "KeyZ") {
    event.preventDefault();
    if (state.status !== "playing") return;
    applyState(rotate(state, -1));
    return;
  }
  if (code === "Space") {
    event.preventDefault();
    if (state.status !== "playing") return;
    applyState(hardDrop(state));
    return;
  }
  if (code === "KeyC") {
    event.preventDefault();
    if (state.status !== "playing") return;
    applyState(hold(state));
    return;
  }
  if (code === "KeyP") {
    if (state.status === "playing" || state.status === "paused") {
      event.preventDefault();
      applyState(togglePause(state));
    }
    return;
  }
  if (code === "KeyR") {
    event.preventDefault();
    newGame();
    return;
  }
  if (key === "Enter") {
    event.preventDefault();
    primaryAction();
  }
}

function onKeyUp(event) {
  const key = event.key;
  const code = normalizeCode(event);

  if (code === "ArrowLeft") {
    held.left.delete("kbd");
    return;
  }
  if (code === "ArrowRight") {
    held.right.delete("kbd");
    return;
  }
  if (code === "ArrowDown") {
    held.down.delete("kbd");
    return;
  }
  if (key === "Control") {
    const rotateNow = ctrlAlone && !event.shiftKey && !event.altKey && !event.metaKey;
    ctrlAlone = false;
    if (rotateNow && state.status === "playing") applyState(rotate(state, -1));
    return;
  }
  if (key === "Shift") {
    const holdNow = shiftAlone;
    shiftAlone = false;
    if (holdNow && state.status === "playing") applyState(hold(state));
  }
}

function bindRepeatButton(button, bucket, onPress) {
  const activePointers = new Set();
  let lastPointerTime = -Infinity;

  const release = (event) => {
    if (activePointers.delete(event.pointerId)) {
      bucket.delete(`p${event.pointerId}`);
    }
  };

  button.addEventListener("pointerdown", (event) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.preventDefault();
    lastPointerTime = performance.now();
    if (state.status !== "playing") return;
    activePointers.add(event.pointerId);
    bucket.add(`p${event.pointerId}`);
    onPress();
  });
  button.addEventListener("pointerup", release);
  button.addEventListener("pointercancel", release);
  button.addEventListener("pointerleave", release);
  button.addEventListener("contextmenu", (event) => event.preventDefault());
  button.addEventListener("click", (event) => {
    if (event.detail === 0 && performance.now() - lastPointerTime > CLICK_GUARD_MS) {
      if (state.status === "playing") onPress();
      if (document.activeElement === button) button.blur();
    }
  });
}

function bindActionButton(button, action) {
  let lastPointerTime = -Infinity;

  button.addEventListener("pointerdown", (event) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.preventDefault();
    lastPointerTime = performance.now();
    action();
  });
  button.addEventListener("contextmenu", (event) => event.preventDefault());
  button.addEventListener("click", (event) => {
    if (event.detail === 0 && performance.now() - lastPointerTime > CLICK_GUARD_MS) {
      action();
      if (document.activeElement === button) button.blur();
    }
  });
}

window.addEventListener("keydown", onKeyDown);
window.addEventListener("keyup", onKeyUp);

document.addEventListener(
  "pointerdown",
  () => {
    ctrlAlone = false;
    shiftAlone = false;
  },
  true,
);

overlayBtn.addEventListener("click", () => {
  primaryAction();
  if (overlayEl.hidden && document.activeElement === overlayBtn) overlayBtn.blur();
});

bindRepeatButton(btnLeft, held.left, () => applyState(move(state, -1)));
bindRepeatButton(btnRight, held.right, () => applyState(move(state, 1)));
bindRepeatButton(btnSoft, held.down, () => applyState(softDrop(state)));

bindActionButton(btnRotate, () => applyState(rotate(state, 1)));
bindActionButton(btnHard, () => applyState(hardDrop(state)));
bindActionButton(btnHold, () => applyState(hold(state)));
bindActionButton(btnPause, () => applyState(togglePause(state)));
bindActionButton(btnRestart, newGame);

window.addEventListener("blur", pauseIfPlaying);
window.addEventListener("focus", () => {
  if (!overlayEl.hidden) focusOverlayButton();
});
window.addEventListener("pagehide", persistBestScore);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    pauseIfPlaying();
    syncFrameLoop();
  } else {
    if (!overlayEl.hidden) focusOverlayButton();
    syncFrameLoop();
  }
});

window.addEventListener("resize", redrawAll);
window.addEventListener("load", redrawAll, { once: true });

if (typeof ResizeObserver === "function") {
  const observer = new ResizeObserver(redrawAll);
  observer.observe(boardCanvas);
  observer.observe(holdCanvas);
  for (const canvas of nextCanvases) observer.observe(canvas);
}

renderState();
syncFrameLoop();
