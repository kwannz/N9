// 职责：用最小 Canvas 2D 桩验证 src/render.js 的 DPR 尺寸同步、网格/方块/幽灵绘制与预览居中/置灰。
// 边界：不依赖浏览器、DOM 或 Canvas 实现；只记录绘制调用与样式，不泄漏全局状态。
// 核心不变量：像素尺寸只在变化时写入、CSS 尺寸为零时跳过绘制；board 数字 1..7 映射到固定颜色表；
// 幽灵块使用低透明度填充与描边，预览按包围盒居中绘制。

import test from "node:test";
import assert from "node:assert/strict";
import { createGame } from "../src/engine.js";
import { drawBoard, drawPreview } from "../src/render.js";

function createCanvas({ width = 300, height = 600 } = {}) {
  const ops = [];
  const stats = { widthSets: 0, heightSets: 0, contexts: 0 };
  let pixelWidth = 0;
  let pixelHeight = 0;

  const ctx = {
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 0,
    globalAlpha: 1,
    setTransform(...args) {
      ops.push(["setTransform", ...args]);
    },
    clearRect(...args) {
      ops.push(["clearRect", ...args]);
    },
    fillRect(...args) {
      ops.push(["fillRect", ...args]);
    },
    beginPath() {
      ops.push(["beginPath"]);
    },
    moveTo(...args) {
      ops.push(["moveTo", ...args]);
    },
    lineTo(...args) {
      ops.push(["lineTo", ...args]);
    },
    arcTo(...args) {
      ops.push(["arcTo", ...args]);
    },
    rect(...args) {
      ops.push(["rect", ...args]);
    },
    closePath() {
      ops.push(["closePath"]);
    },
    fill() {
      ops.push(["fill", { fillStyle: this.fillStyle, alpha: this.globalAlpha }]);
    },
    stroke() {
      ops.push(["stroke", { strokeStyle: this.strokeStyle, alpha: this.globalAlpha }]);
    },
  };

  const canvas = {
    clientWidth: width,
    clientHeight: height,
    get width() {
      return pixelWidth;
    },
    set width(value) {
      stats.widthSets += 1;
      pixelWidth = value;
    },
    get height() {
      return pixelHeight;
    },
    set height(value) {
      stats.heightSets += 1;
      pixelHeight = value;
    },
    getContext(type) {
      stats.contexts += 1;
      return type === "2d" ? ctx : null;
    },
  };

  return { canvas, ops, stats };
}

function fills(ops) {
  return ops.filter((op) => op[0] === "fill").map((op) => op[1]);
}

test("drawBoard 按 DPR 同步像素尺寸与变换，尺寸不变时不重复写入", () => {
  const { canvas, ops, stats } = createCanvas({ width: 300, height: 600 });
  const state = createGame(1);

  drawBoard(canvas, state, { dpr: 2 });
  assert.equal(canvas.width, 600);
  assert.equal(canvas.height, 1200);
  assert.equal(stats.widthSets, 1);
  assert.equal(stats.heightSets, 1);
  const transform = ops.find((op) => op[0] === "setTransform");
  assert.deepEqual(transform.slice(1), [2, 0, 0, 2, 0, 0]);

  ops.length = 0;
  drawBoard(canvas, state, { dpr: 2 });
  assert.equal(stats.widthSets, 1, "相同 CSS/DPR 下不得重复写入 canvas.width");
  assert.equal(stats.heightSets, 1);
  assert.equal(ops.filter((op) => op[0] === "fillRect").length, 1, "每次绘制一次棋盘背景");

  drawBoard(canvas, state, { dpr: 1 });
  assert.equal(canvas.width, 300);
  assert.equal(stats.widthSets, 2);
});

test("CSS 尺寸为零时 drawBoard/drawPreview 不获取上下文也不绘制", () => {
  const { canvas, ops, stats } = createCanvas({ width: 0, height: 0 });
  drawBoard(canvas, createGame(1));
  drawPreview(canvas, "T");
  assert.equal(stats.contexts, 0);
  assert.equal(ops.length, 0);
});

test("drawBoard 按颜色表绘制固定方块、当前方块与幽灵块", () => {
  const { canvas, ops } = createCanvas({ width: 100, height: 200 });
  const state = createGame(1);
  const board = state.board.map((row) => row.slice());
  board[19][0] = 1; // I -> #22d3ee
  const playing = {
    ...state,
    status: "playing",
    board,
    active: { type: "T", rotation: 0, x: 3, y: 0 }, // T -> #a855f7
  };

  drawBoard(canvas, playing, { dpr: 1, width: 100, height: 200 });
  const allFills = fills(ops);
  const iBlockFills = allFills.filter((f) => f.fillStyle === "#22d3ee" && f.alpha === 1);
  assert.equal(iBlockFills.length, 1, "固定 I 方块应绘制 1 格");
  const tSolidFills = allFills.filter((f) => f.fillStyle === "#a855f7" && f.alpha === 1);
  assert.equal(tSolidFills.length, 4, "当前 T 方块应绘制 4 格实体");
  const tGhostFills = allFills.filter((f) => f.fillStyle === "#a855f7" && f.alpha === 0.14);
  assert.equal(tGhostFills.length, 4, "幽灵落点应绘制 4 格半透明填充");
  const ghostStrokes = ops.filter(
    (op) => op[0] === "stroke" && op[1].strokeStyle === "#a855f7" && op[1].alpha === 0.68,
  );
  assert.equal(ghostStrokes.length, 4, "幽灵落点应描边 4 格");
  const gridStroke = (list) =>
    list.filter((op) => op[0] === "stroke" && op[1].strokeStyle === "rgba(148, 163, 184, 0.09)");
  assert.equal(gridStroke(ops).length, 1, "默认绘制一次网格线");

  ops.length = 0;
  drawBoard(canvas, playing, { dpr: 1, width: 100, height: 200, ghost: false, grid: false });
  const noGhost = fills(ops);
  assert.equal(noGhost.filter((f) => f.fillStyle === "#a855f7").length, 4, "ghost:false 不绘制幽灵");
  assert.equal(gridStroke(ops).length, 0, "grid:false 不绘制网格线");
});

test("drawPreview 按包围盒居中绘制并支持 dimmed", () => {
  const { canvas, ops } = createCanvas({ width: 96, height: 64 });
  drawPreview(canvas, "O", { dpr: 1 });
  const normal = fills(ops).filter((f) => f.fillStyle === "#facc15" && f.alpha === 1);
  assert.equal(normal.length, 4, "O 预览应绘制 4 格");

  ops.length = 0;
  drawPreview(canvas, "O", { dpr: 1, dimmed: true });
  const dimmed = fills(ops).filter((f) => f.fillStyle === "#facc15" && f.alpha === 0.35);
  assert.equal(dimmed.length, 4, "dimmed 预览应以 0.35 透明度绘制 4 格");
  assert.equal(fills(ops).filter((f) => f.alpha === 1).length, 0);

  ops.length = 0;
  drawPreview(canvas, null, { dpr: 1 });
  assert.equal(ops.filter((op) => op[0] === "clearRect").length, 1, "空预览仍应清空画布");
  assert.equal(fills(ops).length, 0);
});
