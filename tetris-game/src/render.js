// 职责：俄罗斯方块棋盘的纯 Canvas 2D 绘制函数（主棋盘、幽灵落点、暂存与下一个预览）。
// 边界：只依赖 src/engine.js 的只读查询函数与常量；不持有游戏状态，不调用任何引擎变更函数。
// 核心不变量：board 数字 1..7 与 PIECE_TYPES.indexOf(type)+1 共用同一颜色表；
// 每次绘制按 devicePixelRatio 同步画布像素尺寸并按 CSS 尺寸缩放，避免高分屏模糊与布局抖动。

import { COLS, ROWS, PIECE_TYPES, getCells, getGhostY } from "./engine.js";

// 索引 0 保留给空格；索引 1..7 严格对应 PIECE_TYPES = I, J, L, O, S, T, Z。
const PALETTE = [
  null,
  { base: "#22d3ee", light: "#a5f3fc" }, // I
  { base: "#3b82f6", light: "#bfdbfe" }, // J
  { base: "#f97316", light: "#fed7aa" }, // L
  { base: "#facc15", light: "#fef08a" }, // O
  { base: "#22c55e", light: "#bbf7d0" }, // S
  { base: "#a855f7", light: "#e9d5ff" }, // T
  { base: "#ef4444", light: "#fecaca" }, // Z
];

const BOARD_BG = "#0b1220";
const GRID_LINE = "rgba(148, 163, 184, 0.09)";

function getDpr(options) {
  if (Number.isFinite(options.dpr) && options.dpr > 0) return options.dpr;
  if (typeof window !== "undefined" && Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0) {
    return window.devicePixelRatio;
  }
  return 1;
}

// 设置 canvas.width/height 会清空画布，仅在像素尺寸变化时写入，再按 CSS 尺寸设置变换。
function prepareCanvas(canvas, options) {
  const cssWidth = options.width ?? canvas.clientWidth;
  const cssHeight = options.height ?? canvas.clientHeight;
  if (!(cssWidth > 0) || !(cssHeight > 0)) return null;

  const dpr = getDpr(options);
  const pixelWidth = Math.max(1, Math.round(cssWidth * dpr));
  const pixelHeight = Math.max(1, Math.round(cssHeight * dpr));
  if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
  if (canvas.height !== pixelHeight) canvas.height = pixelHeight;

  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  ctx.setTransform(pixelWidth / cssWidth, 0, 0, pixelHeight / cssHeight, 0, 0);
  ctx.globalAlpha = 1;
  ctx.clearRect(0, 0, cssWidth, cssHeight);
  return { ctx, width: cssWidth, height: cssHeight };
}

function colorForType(type) {
  const index = PIECE_TYPES.indexOf(type);
  return index >= 0 ? PALETTE[index + 1] : null;
}

function roundRectPath(ctx, x, y, width, height, radius) {
  ctx.beginPath();
  const r = Math.min(radius, width / 2, height / 2);
  if (r <= 0) {
    ctx.rect(x, y, width, height);
    return;
  }
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + width, y, x + width, y + height, r);
  ctx.arcTo(x + width, y + height, x, y + height, r);
  ctx.arcTo(x, y + height, x, y, r);
  ctx.arcTo(x, y, x + width, y, r);
  ctx.closePath();
}

function drawBlock(ctx, px, py, size, color, alpha = 1) {
  const inset = Math.max(1, size * 0.055);
  const x = px + inset;
  const y = py + inset;
  const s = size - inset * 2;
  if (s <= 0) return;
  const radius = Math.max(2, s * 0.14);

  ctx.globalAlpha = alpha;
  ctx.fillStyle = color.base;
  roundRectPath(ctx, x, y, s, s, radius);
  ctx.fill();

  if (alpha >= 0.99 && s >= 8) {
    ctx.globalAlpha = 0.35;
    ctx.fillStyle = color.light;
    roundRectPath(ctx, x + s * 0.12, y + s * 0.1, s * 0.76, Math.max(1.5, s * 0.14), radius * 0.5);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}

function drawGhostBlock(ctx, px, py, size, color) {
  const inset = Math.max(1, size * 0.055);
  const x = px + inset;
  const y = py + inset;
  const s = size - inset * 2;
  if (s <= 0) return;
  const radius = Math.max(2, s * 0.14);

  ctx.globalAlpha = 0.14;
  ctx.fillStyle = color.base;
  roundRectPath(ctx, x, y, s, s, radius);
  ctx.fill();

  ctx.globalAlpha = 0.68;
  ctx.strokeStyle = color.base;
  ctx.lineWidth = Math.max(1.2, Math.min(2.2, size * 0.07));
  roundRectPath(ctx, x, y, s, s, radius);
  ctx.stroke();
  ctx.globalAlpha = 1;
}

function insideBoard(x, y) {
  return x >= 0 && x < COLS && y >= 0 && y < ROWS;
}

/**
 * 绘制主棋盘：背景网格、已固定方块、幽灵落点与当前方块。
 * 纯绘制：只读取 state，不修改 state 或任何引擎数据。
 */
export function drawBoard(canvas, state, options = {}) {
  if (!canvas || !state) return;
  const prepared = prepareCanvas(canvas, options);
  if (!prepared) return;
  const { ctx, width, height } = prepared;

  const cell = Math.min(width / COLS, height / ROWS);
  if (!(cell > 0)) return;
  const boardWidth = cell * COLS;
  const boardHeight = cell * ROWS;
  const originX = (width - boardWidth) / 2;
  const originY = (height - boardHeight) / 2;

  ctx.fillStyle = BOARD_BG;
  ctx.fillRect(0, 0, width, height);

  if (options.grid !== false) {
    ctx.strokeStyle = GRID_LINE;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let col = 0; col <= COLS; col += 1) {
      const x = originX + col * cell;
      ctx.moveTo(x, originY);
      ctx.lineTo(x, originY + boardHeight);
    }
    for (let row = 0; row <= ROWS; row += 1) {
      const y = originY + row * cell;
      ctx.moveTo(originX, y);
      ctx.lineTo(originX + boardWidth, y);
    }
    ctx.stroke();
  }

  const board = state.board;
  if (Array.isArray(board)) {
    for (let y = 0; y < ROWS; y += 1) {
      const row = board[y];
      if (!row) continue;
      for (let x = 0; x < COLS; x += 1) {
        const id = row[x];
        const color = PALETTE[id];
        if (color) {
          drawBlock(ctx, originX + x * cell, originY + y * cell, cell, color);
        }
      }
    }
  }

  const active = state.active;
  if (active) {
    const color = colorForType(active.type);
    const cells = color ? getCells(active.type, active.rotation) : null;
    if (color && Array.isArray(cells)) {
      const ghostY = options.ghost === false ? null : getGhostY(state);
      if (typeof ghostY === "number" && Number.isFinite(ghostY) && ghostY > active.y) {
        for (const offset of cells) {
          const gx = active.x + offset.x;
          const gy = ghostY + offset.y;
          if (insideBoard(gx, gy)) {
            drawGhostBlock(ctx, originX + gx * cell, originY + gy * cell, cell, color);
          }
        }
      }
      for (const offset of cells) {
        const cx = active.x + offset.x;
        const cy = active.y + offset.y;
        if (insideBoard(cx, cy)) {
          drawBlock(ctx, originX + cx * cell, originY + cy * cell, cell, color);
        }
      }
    }
  }
}

/**
 * 绘制单个方块的出生朝向预览（暂存区或下一个队列）。
 * options.dimmed 为 true 时降低透明度（暂存不可用时）。
 */
export function drawPreview(canvas, type, options = {}) {
  if (!canvas) return;
  const prepared = prepareCanvas(canvas, options);
  if (!prepared) return;
  const { ctx, width, height } = prepared;
  if (!type) return;

  const color = colorForType(type);
  if (!color) return;
  const cells = getCells(type, 0);
  if (!Array.isArray(cells) || cells.length === 0) return;

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const offset of cells) {
    if (offset.x < minX) minX = offset.x;
    if (offset.x > maxX) maxX = offset.x;
    if (offset.y < minY) minY = offset.y;
    if (offset.y > maxY) maxY = offset.y;
  }
  const spanX = maxX - minX + 1;
  const spanY = maxY - minY + 1;
  if (!(spanX > 0) || !(spanY > 0)) return;

  const padding = Math.min(width, height) * 0.12;
  const cell = Math.min((width - padding * 2) / spanX, (height - padding * 2) / spanY);
  if (!(cell > 0)) return;

  const offsetX = (width - spanX * cell) / 2 - minX * cell;
  const offsetY = (height - spanY * cell) / 2 - minY * cell;
  const alpha = options.dimmed ? 0.35 : 1;

  for (const offset of cells) {
    drawBlock(ctx, offsetX + offset.x * cell, offsetY + offset.y * cell, cell, color, alpha);
  }
}
