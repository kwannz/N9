// 职责：用最小 DOM/Canvas/rAF 桩在 Node 中验证 src/main.js 的循环节流、焦点与触控状态、持久化与按键语义。
// 边界：不启动浏览器或服务器、不监听端口、不发起网络请求；仅通过 DOM 事件与画布调用观察，不读取引擎内部状态。
// 核心不变量：非 playing 不调度 rAF；纯计时推进不重绘；overlay 显示时焦点进入弹窗且背景操作禁用/惰性；
// 最高分仅在非 playing、页面隐藏或重开时落盘；Ctrl+Shift 组合不触发旋转；软降连发不逐分写 localStorage。

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const MAIN_URL = new URL("../src/main.js", import.meta.url);
let loadCounter = 0;

function createContext() {
  const calls = { fillRect: 0, clearRect: 0 };
  return {
    calls,
    ctx: {
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 0,
      globalAlpha: 1,
      setTransform() {},
      clearRect() {
        calls.clearRect += 1;
      },
      fillRect() {
        calls.fillRect += 1;
      },
      beginPath() {},
      moveTo() {},
      lineTo() {},
      arcTo() {},
      rect() {},
      closePath() {},
      fill() {},
      stroke() {},
    },
  };
}

class StubElement {
  constructor(id, tagName, options = {}) {
    this.id = id;
    this.tagName = tagName.toUpperCase();
    this.textContent = options.textContent ?? "";
    this.hidden = Boolean(options.hidden);
    this.disabled = false;
    this.inert = false;
    this.isConnected = true;
    this.parentElement = null;
    this.children = [];
    this.listeners = new Map();
    this.attributes = new Map(Object.entries(options.attributes ?? {}));
    this.clientWidth = options.clientWidth ?? 0;
    this.clientHeight = options.clientHeight ?? 0;
    this.width = 0;
    this.height = 0;
    this._document = options.document ?? null;
    this.drawing = null;
    this._ctx = null;
    if (options.canvas) {
      const created = createContext();
      this._ctx = created.ctx;
      this.drawing = created.calls;
    }
  }

  getContext(type) {
    return type === "2d" ? this._ctx : null;
  }

  addEventListener(type, listener) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  dispatch(type, event = {}) {
    const payload = { preventDefault() {}, ...event };
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(payload);
    return payload;
  }

  focus() {
    if (this.disabled || this.inert || this.hidden) return;
    if (this._document) this._document.activeElement = this;
  }

  blur() {
    if (this._document && this._document.activeElement === this) {
      this._document.activeElement = this._document.body;
    }
  }

  contains(node) {
    return node === this || this.children.some((child) => child.contains(node));
  }

  closest(selector) {
    if (selector.includes("button") && this.tagName === "BUTTON") return this;
    return null;
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === "inert") this.inert = true;
  }

  removeAttribute(name) {
    this.attributes.delete(name);
    if (name === "inert") this.inert = false;
  }
}

function createStorage(initial = {}) {
  const items = new Map(Object.entries(initial));
  const writes = [];
  return {
    writes,
    items,
    getItem(key) {
      return items.has(key) ? items.get(key) : null;
    },
    setItem(key, value) {
      items.set(key, String(value));
      writes.push([key, String(value)]);
    },
  };
}

function createEventTarget() {
  const listeners = new Map();
  return {
    listeners,
    addEventListener(type, listener, options) {
      const list = listeners.get(type) ?? [];
      list.push({ listener, once: Boolean(options && options.once) });
      listeners.set(type, list);
    },
    dispatch(type, event = {}) {
      const payload = { preventDefault() {}, ...event };
      for (const entry of [...(listeners.get(type) ?? [])]) {
        entry.listener(payload);
        if (entry.once) {
          const list = listeners.get(type) ?? [];
          listeners.set(
            type,
            list.filter((item) => item !== entry),
          );
        }
      }
      return payload;
    },
  };
}

const STORED_GLOBALS = ["window", "document", "crypto", "ResizeObserver"];

function saveGlobals() {
  return new Map(STORED_GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
}

function restoreGlobals(saved) {
  for (const name of STORED_GLOBALS) {
    const descriptor = saved.get(name);
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete globalThis[name];
  }
}

async function createApp({ seed = 1, storedBest = null } = {}) {
  const savedGlobals = saveGlobals();
  const body = new StubElement("body", "BODY");
  const elements = new Map();
  const documentState = {
    hidden: false,
    activeElement: body,
    body,
    listeners: new Map(),
    hasFocus() {
      return this._hasFocus;
    },
    _hasFocus: true,
    getElementById(id) {
      return elements.get(id) ?? null;
    },
    addEventListener(type, listener) {
      const list = this.listeners.get(type) ?? [];
      list.push(listener);
      this.listeners.set(type, list);
    },
    dispatch(type, event = {}) {
      const payload = { preventDefault() {}, ...event };
      for (const listener of [...(this.listeners.get(type) ?? [])]) listener(payload);
      return payload;
    },
  };

  const add = (id, tagName, options = {}) => {
    const element = new StubElement(id, tagName, { ...options, document: documentState });
    elements.set(id, element);
    return element;
  };
  const board = add("board", "CANVAS", { canvas: true, clientWidth: 300, clientHeight: 600 });
  add("hold-canvas", "CANVAS", { canvas: true, clientWidth: 96, clientHeight: 64 });
  for (let index = 0; index < 3; index += 1) {
    add(`next-${index}`, "CANVAS", { canvas: true, clientWidth: 96, clientHeight: 44 });
  }
  const score = add("score", "SPAN", { textContent: "0" });
  const lines = add("lines", "SPAN", { textContent: "0" });
  const level = add("level", "SPAN", { textContent: "1" });
  const best = add("best", "SPAN", { textContent: "0" });
  const overlay = add("overlay", "DIV");
  const overlayTitle = add("overlay-title", "H2");
  const overlayDesc = add("overlay-desc", "P");
  const overlayBtn = add("overlay-btn", "BUTTON", { textContent: "开始游戏" });
  overlayBtn.parentElement = overlay;
  overlay.children.push(overlayBtn);
  const buttons = {};
  for (const [id, label] of [
    ["btn-left", "← 左"],
    ["btn-right", "右 →"],
    ["btn-soft", "↓ 软降"],
    ["btn-rotate", "旋转"],
    ["btn-hard", "硬降"],
    ["btn-hold", "暂存"],
    ["btn-pause", "暂停"],
    ["btn-restart", "重开"],
  ]) {
    buttons[id] = add(id, "BUTTON", {
      textContent: label,
      attributes: { "aria-label": id === "btn-pause" ? "暂停或继续" : label },
    });
  }
  const side = add("side", "ASIDE");
  const storage = createStorage(storedBest === null ? {} : { "tetris.best": String(storedBest) });
  const target = createEventTarget();
  let nextRafId = 1;
  const rafQueue = new Map();
  const win = {
    devicePixelRatio: 1,
    localStorage: storage,
    addEventListener: target.addEventListener,
    dispatch: target.dispatch,
    requestAnimationFrame(callback) {
      const id = nextRafId;
      nextRafId += 1;
      rafQueue.set(id, callback);
      return id;
    },
    cancelAnimationFrame(id) {
      rafQueue.delete(id);
    },
    get pendingFrames() {
      return rafQueue.size;
    },
    flushFrame(now) {
      const pending = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, callback] of pending) callback(now);
    },
  };

  Object.defineProperty(globalThis, "window", { value: win, configurable: true, writable: true });
  Object.defineProperty(globalThis, "document", { value: documentState, configurable: true, writable: true });
  Object.defineProperty(globalThis, "ResizeObserver", { value: undefined, configurable: true, writable: true });
  Object.defineProperty(globalThis, "crypto", {
    value: {
      getRandomValues(buffer) {
        buffer[0] = seed >>> 0;
        return buffer;
      },
    },
    configurable: true,
    writable: true,
  });

  const exportUrl = new URL(MAIN_URL.href);
  exportUrl.searchParams.set("ui", String((loadCounter += 1)));
  await import(exportUrl.href);

  const codeFor = (key) => {
    if (key === " ") return "Space";
    if (key.length === 1 && /[a-z]/i.test(key)) return `Key${key.toUpperCase()}`;
    return key;
  };

  return {
    window: win,
    document: documentState,
    elements,
    buttons,
    board,
    overlay,
    overlayBtn,
    overlayTitle,
    overlayDesc,
    score,
    best,
    storage,
    side,
    press(key, modifiers = {}) {
      const event = {
        key,
        code: codeFor(key),
        repeat: false,
        isComposing: false,
        shiftKey: false,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        target: modifiers.target ?? documentState.activeElement,
        ...modifiers,
      };
      return win.dispatch("keydown", event);
    },
    release(key, modifiers = {}) {
      const event = {
        key,
        code: codeFor(key),
        shiftKey: false,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        target: documentState.activeElement,
        ...modifiers,
      };
      return win.dispatch("keyup", event);
    },
    clickOverlay() {
      return overlayBtn.dispatch("click", { detail: 0 });
    },
    cleanup() {
      restoreGlobals(savedGlobals);
    },
  };
}

function drawCount(app) {
  return app.board.drawing.fillRect;
}

test("overlay 初始弹窗具备焦点、描述关联与背景禁用状态", async (t) => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.match(html, /role="dialog"/);
  assert.match(html, /aria-modal="true"/);
  assert.match(html, /aria-labelledby="overlay-title"/);
  assert.match(html, /aria-describedby="overlay-desc"/);

  const app = await createApp();
  t.after(() => app.cleanup());
  assert.equal(app.overlay.hidden, false);
  assert.equal(app.document.activeElement, app.overlayBtn, "overlay 显示时应聚焦弹窗主按钮");
  assert.equal(app.side.inert, true, "弹窗显示时侧栏应 inert");
  assert.equal(app.board.inert, true, "弹窗显示时棋盘画布应 inert");
  assert.equal(app.window.pendingFrames, 0, "ready 状态不应调度 rAF");
  for (const id of ["btn-left", "btn-right", "btn-soft", "btn-rotate", "btn-hard", "btn-hold"]) {
    assert.equal(app.buttons[id].disabled, true, `ready 时 ${id} 应禁用`);
  }
  assert.equal(app.buttons["btn-pause"].disabled, true, "ready 时暂停键应禁用");
  assert.equal(app.buttons["btn-restart"].disabled, false, "ready 时重开键应可用");
  assert.equal(app.buttons["btn-pause"].textContent, "暂停");

  app.clickOverlay();
  assert.equal(app.overlay.hidden, true, "开始游戏后 overlay 隐藏");
  assert.equal(app.side.inert, false);
  assert.equal(app.board.inert, false);
  assert.equal(app.window.pendingFrames, 1, "playing 状态应调度且仅调度一个 rAF");
  for (const id of ["btn-left", "btn-right", "btn-soft", "btn-rotate", "btn-hard", "btn-hold"]) {
    assert.equal(app.buttons[id].disabled, false, `playing 时 ${id} 应启用`);
  }
  assert.equal(app.buttons["btn-pause"].disabled, false);
  assert.notEqual(app.document.activeElement, app.overlayBtn, "开始后焦点应离开弹窗按钮");
});

test("playing 期间纯计时推进不重绘，只有方块实际下落才重绘一次", async (t) => {
  const app = await createApp({ seed: 1 });
  t.after(() => app.cleanup());
  app.clickOverlay();
  const afterStart = drawCount(app);
  app.window.flushFrame(0);
  let now = 0;
  for (let i = 0; i < 30; i += 1) {
    now += 16;
    app.window.flushFrame(now);
    assert.equal(app.window.pendingFrames, 1, "每帧结束后应只保留一个待执行 rAF");
  }
  assert.equal(drawCount(app), afterStart, "480ms 内仅计时器变化，不得重绘棋盘");

  for (let i = 0; i < 40; i += 1) {
    now += 16;
    app.window.flushFrame(now);
  }
  assert.equal(drawCount(app), afterStart + 1, "累计 1120ms 只应发生一次视觉下落并重绘一次");
  assert.equal(app.window.pendingFrames, 1);
});

test("暂停会停止 rAF、同步继续按钮文案与禁用状态，恢复后重新调度", async (t) => {
  const app = await createApp({ seed: 3 });
  t.after(() => app.cleanup());
  app.clickOverlay();
  assert.equal(app.window.pendingFrames, 1);
  app.press("p");
  assert.equal(app.overlay.hidden, false);
  assert.equal(app.overlayTitle.textContent, "已暂停");
  assert.equal(app.window.pendingFrames, 0, "暂停后不应继续调度 rAF");
  assert.equal(app.side.inert, true);
  assert.equal(app.document.activeElement, app.overlayBtn);
  assert.equal(app.buttons["btn-pause"].textContent, "继续");
  assert.equal(app.buttons["btn-pause"].getAttribute("aria-label"), "继续游戏");
  assert.equal(app.buttons["btn-pause"].disabled, false, "暂停时继续键仍可用");
  assert.equal(app.buttons["btn-rotate"].disabled, true);
  assert.equal(app.buttons["btn-restart"].disabled, false);

  const pausedDraws = drawCount(app);
  app.window.flushFrame(1000);
  app.window.flushFrame(2000);
  assert.equal(drawCount(app), pausedDraws, "暂停期间无 rAF 回调，不应重绘");
  assert.equal(app.window.pendingFrames, 0);

  // 焦点在 overlay 按钮上按 P：交互目标上的 P 先失焦，再执行继续。
  app.press("p");
  assert.equal(app.overlay.hidden, true);
  assert.equal(app.window.pendingFrames, 1, "继续后应重新调度 rAF");
  assert.equal(app.side.inert, false);
  assert.equal(app.buttons["btn-pause"].textContent, "暂停");
  assert.equal(app.buttons["btn-pause"].getAttribute("aria-label"), "暂停游戏");
  for (const id of ["btn-left", "btn-right", "btn-soft", "btn-rotate", "btn-hard", "btn-hold"]) {
    assert.equal(app.buttons[id].disabled, false);
  }
});

test("失焦自动暂停后焦点进入弹窗，恢复时还原先前焦点且 Enter 不误触背景按钮", async (t) => {
  const app = await createApp({ seed: 1 });
  t.after(() => app.cleanup());
  app.clickOverlay();
  const rotateButton = app.buttons["btn-rotate"];
  rotateButton.focus();
  assert.equal(app.document.activeElement, rotateButton);

  app.document._hasFocus = false;
  app.window.dispatch("blur", {});
  assert.equal(app.overlay.hidden, false);
  assert.equal(app.window.pendingFrames, 0);
  assert.equal(app.side.inert, true);
  assert.equal(rotateButton.disabled, true);
  assert.notEqual(app.document.activeElement, app.overlayBtn, "窗口失焦时不应抢焦点");

  app.document._hasFocus = true;
  app.window.dispatch("focus", {});
  assert.equal(app.document.activeElement, app.overlayBtn, "窗口恢复焦点后应聚焦弹窗主按钮");

  const beforeResume = drawCount(app);
  // 弹窗按钮上的 Enter 交给浏览器原生 click（不执行背景按钮动作）。
  app.press("Enter");
  assert.equal(drawCount(app), beforeResume, "overlay 按钮上的 Enter 不得触发旋转");
  app.clickOverlay();
  assert.equal(app.overlay.hidden, true);
  assert.equal(app.window.pendingFrames, 1);
  assert.equal(app.document.activeElement, rotateButton, "恢复游戏后应还原先前焦点");
  assert.equal(rotateButton.disabled, false);
  assert.equal(app.side.inert, false);
});

test("Ctrl+Shift 组合不触发旋转，单独 Ctrl 仍逆时针旋转，单独 Shift 仍暂存", async (t) => {
  const app = await createApp({ seed: 1 });
  t.after(() => app.cleanup());
  app.clickOverlay();
  assert.equal(app.buttons["btn-rotate"].disabled, false);
  const initialDraws = drawCount(app);

  app.press("Shift");
  app.press("Control", { shiftKey: true, ctrlKey: true });
  app.release("Control", { shiftKey: true });
  app.release("Shift");
  assert.equal(drawCount(app), initialDraws, "先 Shift 后 Control 并释放不得触发旋转");

  app.press("Control", { ctrlKey: true });
  app.press("Shift", { shiftKey: true, ctrlKey: true });
  app.release("Control", { shiftKey: true });
  app.release("Shift");
  assert.equal(drawCount(app), initialDraws, "先 Control 后 Shift 并释放不得触发旋转或暂存");

  app.press("Control", { ctrlKey: true });
  app.release("Control");
  assert.equal(drawCount(app), initialDraws + 1, "单独 Control 应触发一次逆时针旋转并重绘");

  app.press("Shift");
  app.release("Shift");
  assert.equal(drawCount(app), initialDraws + 2, "单独 Shift 应触发一次暂存并重绘");
});

test("软降连发期间只在内存更新最高分，暂停或 pagehide 时一次性落盘", async (t) => {
  const app = await createApp({ seed: 1 });
  t.after(() => app.cleanup());
  app.clickOverlay();
  assert.equal(app.storage.writes.length, 0);

  app.press("ArrowDown");
  assert.equal(app.storage.writes.length, 0, "首次得分不得立即写 localStorage");
  assert.ok(Number(app.best.textContent) >= 1, "最高分显示应在内存中实时更新");

  app.window.flushFrame(0);
  let now = 0;
  for (let i = 0; i < 12; i += 1) {
    now += 45;
    app.window.flushFrame(now);
  }
  const scoreAfterRepeats = Number(app.score.textContent);
  assert.ok(scoreAfterRepeats > 5, `软降连发应累计多次得分，实际 ${scoreAfterRepeats}`);
  assert.equal(app.score.textContent, app.best.textContent, "破纪录时界面最高分应与当前分数同步");
  assert.equal(app.storage.writes.length, 0, "playing 期间软降连发不得逐分同步写入");

  app.press("p");
  assert.equal(app.storage.writes.length, 1, "暂停离开 playing 时应一次性落盘");
  assert.deepEqual(app.storage.writes[0], ["tetris.best", String(scoreAfterRepeats)]);
  assert.equal(app.storage.items.get("tetris.best"), String(scoreAfterRepeats));
});

test("pagehide 在 playing 期间冲刷待保存的最高分", async (t) => {
  const app = await createApp({ seed: 1 });
  t.after(() => app.cleanup());
  app.clickOverlay();
  app.press(" ");
  const score = Number(app.score.textContent);
  assert.ok(score > 0, "硬降应产生分数");
  assert.equal(app.storage.writes.length, 0);
  app.window.dispatch("pagehide", {});
  assert.deepEqual(app.storage.writes, [["tetris.best", String(score)]]);
});

test("游戏结束显示弹窗、停止 rAF、落盘最高分，重开后恢复 playing 循环", async (t) => {
  const app = await createApp({ seed: 1 });
  t.after(() => app.cleanup());
  app.clickOverlay();
  let drops = 0;
  while (app.overlay.hidden && drops < 120) {
    app.press(" ");
    drops += 1;
    if (app.overlay.hidden) {
      assert.equal(app.storage.writes.length, 0, "playing 期间不得写最高分");
    }
  }
  assert.equal(app.overlay.hidden, false, "连续硬降应触发游戏结束");
  assert.equal(app.overlayTitle.textContent, "游戏结束");
  assert.equal(app.window.pendingFrames, 0, "游戏结束应停止 rAF");
  assert.equal(app.document.activeElement, app.overlayBtn, "结束弹窗应接管焦点");
  assert.equal(app.side.inert, true);
  assert.equal(app.buttons["btn-pause"].disabled, true, "结束态暂停键应禁用");
  assert.equal(app.buttons["btn-pause"].textContent, "暂停");
  for (const id of ["btn-left", "btn-right", "btn-soft", "btn-rotate", "btn-hard", "btn-hold"]) {
    assert.equal(app.buttons[id].disabled, true, `结束态 ${id} 应禁用`);
  }
  assert.equal(app.buttons["btn-restart"].disabled, false);
  assert.equal(app.storage.writes.length, 1, "游戏结束时应落盘最高分一次");
  assert.equal(app.storage.writes[0][0], "tetris.best");
  assert.equal(app.storage.writes[0][1], app.best.textContent);

  app.clickOverlay();
  assert.equal(app.overlay.hidden, true, "重开后 overlay 隐藏");
  assert.equal(app.window.pendingFrames, 1, "重开后恢复 rAF 调度");
  assert.equal(app.side.inert, false);
  assert.equal(app.score.textContent, "0");
  assert.equal(app.best.textContent, app.storage.writes[0][1], "重开不丢失历史最高分");
});

test("README 键位：Enter 开始、←/→/↓/↑/X/Z/C/Space/R 均触发对应动作", async (t) => {
  const app = await createApp({ seed: 1 });
  t.after(() => app.cleanup());
  const holdCanvas = app.elements.get("hold-canvas");

  app.press("Enter", { target: app.document.body });
  assert.equal(app.overlay.hidden, true, "Enter 应开始游戏");
  assert.equal(app.document.activeElement, app.document.body);

  app.press("ArrowDown");
  app.release("ArrowDown");
  assert.equal(app.score.textContent, "1", "↓ 软降一格应 +1 分");

  let before = drawCount(app);
  app.press("ArrowLeft");
  assert.ok(drawCount(app) > before, "← 应移动并重绘");
  before = drawCount(app);
  app.press("ArrowRight");
  assert.ok(drawCount(app) > before, "→ 应移动并重绘");

  for (const key of ["ArrowUp", "x", "z"]) {
    before = drawCount(app);
    app.press(key);
    assert.ok(drawCount(app) > before, `${key} 应旋转并重绘`);
  }

  before = holdCanvas.drawing.clearRect;
  app.press("c");
  assert.ok(holdCanvas.drawing.clearRect > before, "C 应暂存并重绘预览");
  const afterHold = holdCanvas.drawing.clearRect;
  app.press("c");
  assert.equal(holdCanvas.drawing.clearRect, afterHold, "同一块再次 C 不得生效");

  const scoreBeforeDrop = Number(app.score.textContent);
  app.press(" ");
  assert.ok(Number(app.score.textContent) > scoreBeforeDrop, "Space 硬降应加分");

  app.press("r");
  assert.equal(app.score.textContent, "0", "R 应重开新局");
  assert.equal(app.overlay.hidden, true, "重开后直接进入 playing");
  assert.equal(app.window.pendingFrames, 1, "重开后保持 rAF 调度");
});
