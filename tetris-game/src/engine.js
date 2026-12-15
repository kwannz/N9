// 职责：纯函数俄罗斯方块引擎（状态机、SRS 旋转与踢墙、7-bag 随机、重力/锁定延迟、消行计分与暂存）。
// 边界：仅使用标准 ES Module，零第三方依赖；不访问 DOM、时钟或全局随机源，可同时在浏览器与 Node 运行。
// 核心不变量：状态为可 JSON 往返的普通对象，所有导出函数不修改输入，无操作时返回原 state 引用；
// board 恒为 20x10，方块数字为 PIECE_TYPES 索引 + 1，level 恒等于 1 + floor(lines / 10)；
// queue 始终由完整 7-bag 串联且长度 >= 3；y 轴向下，SRS 踢墙表与落点规则均按该坐标系实现。

export const COLS = 10;
export const ROWS = 20;
export const PIECE_TYPES = Object.freeze(["I", "J", "L", "O", "S", "T", "Z"]);
export const LOCK_DELAY_MS = 500;
export const MAX_LOCK_RESETS = 15;

const hasOwn = Object.prototype.hasOwnProperty;
const LINE_SCORES = Object.freeze([0, 100, 300, 500, 800]);

// 出生朝向 rotation=0 的格子偏移，顺序与契约一致。
const BASE_SHAPES = Object.freeze({
  I: Object.freeze([[0, 1], [1, 1], [2, 1], [3, 1]]),
  J: Object.freeze([[0, 0], [0, 1], [1, 1], [2, 1]]),
  L: Object.freeze([[2, 0], [0, 1], [1, 1], [2, 1]]),
  O: Object.freeze([[0, 0], [1, 0], [0, 1], [1, 1]]),
  S: Object.freeze([[1, 0], [2, 0], [0, 1], [1, 1]]),
  T: Object.freeze([[1, 0], [0, 1], [1, 1], [2, 1]]),
  Z: Object.freeze([[0, 0], [1, 0], [1, 1], [2, 1]]),
});

function buildShapes() {
  const table = {};
  for (const type of PIECE_TYPES) {
    const size = type === "I" ? 4 : type === "O" ? 2 : 3;
    let cells = BASE_SHAPES[type].map(([x, y]) => ({ x, y }));
    const rotations = [];
    for (let rotation = 0; rotation < 4; rotation += 1) {
      rotations.push(Object.freeze(cells.map((cell) => Object.freeze({ x: cell.x, y: cell.y }))));
      if (type !== "O") {
        cells = cells.map((cell) => ({ x: size - 1 - cell.y, y: cell.x }));
      }
    }
    table[type] = Object.freeze(rotations);
  }
  return Object.freeze(table);
}

const SHAPES = buildShapes();

// SRS 踢墙表已换算为 y 向下坐标，键为 "from->to"。
const JLSTZ_KICKS = Object.freeze({
  "0->1": Object.freeze([[0, 0], [-1, 0], [-1, -1], [0, 2], [-1, 2]]),
  "1->0": Object.freeze([[0, 0], [1, 0], [1, 1], [0, -2], [1, -2]]),
  "1->2": Object.freeze([[0, 0], [1, 0], [1, 1], [0, -2], [1, -2]]),
  "2->1": Object.freeze([[0, 0], [-1, 0], [-1, -1], [0, 2], [-1, 2]]),
  "2->3": Object.freeze([[0, 0], [1, 0], [1, -1], [0, 2], [1, 2]]),
  "3->2": Object.freeze([[0, 0], [-1, 0], [-1, 1], [0, -2], [-1, -2]]),
  "3->0": Object.freeze([[0, 0], [-1, 0], [-1, 1], [0, -2], [-1, -2]]),
  "0->3": Object.freeze([[0, 0], [1, 0], [1, -1], [0, 2], [1, 2]]),
});

const I_KICKS = Object.freeze({
  "0->1": Object.freeze([[0, 0], [-2, 0], [1, 0], [-2, 1], [1, -2]]),
  "1->0": Object.freeze([[0, 0], [2, 0], [-1, 0], [2, -1], [-1, 2]]),
  "1->2": Object.freeze([[0, 0], [-1, 0], [2, 0], [-1, -2], [2, 1]]),
  "2->1": Object.freeze([[0, 0], [1, 0], [-2, 0], [1, 2], [-2, -1]]),
  "2->3": Object.freeze([[0, 0], [2, 0], [-1, 0], [2, -1], [-1, 2]]),
  "3->2": Object.freeze([[0, 0], [-2, 0], [1, 0], [-2, 1], [1, -2]]),
  "3->0": Object.freeze([[0, 0], [1, 0], [-2, 0], [1, 2], [-2, -1]]),
  "0->3": Object.freeze([[0, 0], [-1, 0], [2, 0], [-1, -2], [2, 1]]),
});

function normalizeSeed(seed) {
  return Number.isFinite(seed) ? seed >>> 0 : 0x9e3779b9;
}

// mulberry32 的纯函数形式：每次返回新状态与 [0, 1) 浮点数。
function nextRandom(rngState) {
  const state = (rngState + 0x6d2b79f5) >>> 0;
  let t = state;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  const value = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  return { rngState: state, value };
}

// 生成一整袋 7 种方块各一次的乱序数组（Fisher-Yates）。
function shuffleBag(rngState) {
  const pieces = PIECE_TYPES.slice();
  let rng = rngState >>> 0;
  for (let i = pieces.length - 1; i > 0; i -= 1) {
    const rand = nextRandom(rng);
    rng = rand.rngState;
    const j = Math.floor(rand.value * (i + 1));
    const temp = pieces[i];
    pieces[i] = pieces[j];
    pieces[j] = temp;
  }
  return { pieces, rngState: rng };
}

// 追加完整 7-bag 直到长度 >= 3；无需补充时原样返回队列引用。
function ensureQueue(queue, rngState) {
  let nextQueue = queue;
  let rng = rngState >>> 0;
  let copied = false;
  while (nextQueue.length < 3) {
    const bag = shuffleBag(rng);
    rng = bag.rngState;
    if (!copied) {
      nextQueue = nextQueue.slice();
      copied = true;
    }
    for (let i = 0; i < bag.pieces.length; i += 1) nextQueue.push(bag.pieces[i]);
  }
  return { queue: nextQueue, rngState: rng };
}

function takeFromQueue(queue, rngState) {
  const type = queue[0];
  const ensured = ensureQueue(queue.slice(1), rngState);
  return { type, queue: ensured.queue, rngState: ensured.rngState };
}

function emptyBoard() {
  const board = [];
  for (let y = 0; y < ROWS; y += 1) board.push(new Array(COLS).fill(0));
  return board;
}

function makeSpawnActive(type) {
  return { type, rotation: 0, x: type === "O" ? 4 : 3, y: 0 };
}

function canPlace(board, type, rotation, x, y) {
  if (!Array.isArray(board)) return false;
  if (typeof type !== "string" || !hasOwn.call(SHAPES, type)) return false;
  if (!Number.isInteger(rotation) || rotation < 0 || rotation > 3) return false;
  if (!Number.isInteger(x) || !Number.isInteger(y)) return false;
  const cells = SHAPES[type][rotation];
  for (let i = 0; i < cells.length; i += 1) {
    const nx = x + cells[i].x;
    const ny = y + cells[i].y;
    if (nx < 0 || nx >= COLS || ny < 0 || ny >= ROWS) return false;
    const row = board[ny];
    if (!row || row[nx] !== 0) return false;
  }
  return true;
}

function getKicks(type, from, to) {
  let table;
  if (type === "I") table = I_KICKS;
  else if (type === "J" || type === "L" || type === "S" || type === "T" || type === "Z") table = JLSTZ_KICKS;
  else return null;
  return table[`${from}->${to}`] || null;
}

// 水平移动或旋转成功后的落地计时规则；gravityTimer 保持不变。
function applyLandingRule(state, nextActive, groundedBefore) {
  const groundedAfter = !canPlace(
    state.board,
    nextActive.type,
    nextActive.rotation,
    nextActive.x,
    nextActive.y + 1,
  );
  let lockTimer = state.lockTimer;
  let lockResets = state.lockResets;
  if (!groundedAfter || !groundedBefore) {
    lockTimer = 0;
    lockResets = 0;
  } else if (state.lockResets < MAX_LOCK_RESETS) {
    lockTimer = 0;
    lockResets = state.lockResets + 1;
  }
  return { ...state, active: nextActive, lockTimer, lockResets };
}

// 锁定当前方块：写入棋盘、消行计分、切到下一块；可能在出生冲突时结束游戏。
function lockActive(state) {
  const active = state.active;
  const board = state.board.map((row) => row.slice());
  const value = PIECE_TYPES.indexOf(active.type) + 1;
  const cells = SHAPES[active.type][active.rotation];
  for (let i = 0; i < cells.length; i += 1) {
    const nx = active.x + cells[i].x;
    const ny = active.y + cells[i].y;
    board[ny][nx] = value;
  }

  const remainingRows = [];
  let cleared = 0;
  for (let y = 0; y < ROWS; y += 1) {
    const row = board[y];
    let full = true;
    for (let x = 0; x < COLS; x += 1) {
      if (row[x] === 0) {
        full = false;
        break;
      }
    }
    if (full) cleared += 1;
    else remainingRows.push(row);
  }

  let nextBoard = board;
  if (cleared > 0) {
    const topRows = [];
    for (let y = 0; y < cleared; y += 1) topRows.push(new Array(COLS).fill(0));
    nextBoard = topRows.concat(remainingRows);
  }

  const score = state.score + (LINE_SCORES[cleared] ?? 0) * state.level;
  const lines = state.lines + cleared;
  const level = 1 + Math.floor(lines / 10);

  const taken = takeFromQueue(state.queue, state.rngState);
  const nextActive = makeSpawnActive(taken.type);
  const spawned = canPlace(nextBoard, taken.type, 0, nextActive.x, nextActive.y);

  return {
    ...state,
    status: spawned ? "playing" : "over",
    board: nextBoard,
    active: spawned ? nextActive : null,
    queue: taken.queue,
    canHold: true,
    score,
    lines,
    level,
    gravityTimer: 0,
    lockTimer: 0,
    lockResets: 0,
    rngState: taken.rngState,
  };
}

export function createGame(seed) {
  const normalized = normalizeSeed(seed);
  const bag = shuffleBag(normalized);
  return {
    status: "ready",
    board: emptyBoard(),
    active: null,
    queue: bag.pieces,
    hold: null,
    canHold: true,
    score: 0,
    lines: 0,
    level: 1,
    gravityTimer: 0,
    lockTimer: 0,
    lockResets: 0,
    rngState: bag.rngState,
  };
}

export function start(state) {
  if (!state || state.status !== "ready" || !Array.isArray(state.queue) || state.queue.length === 0) {
    return state;
  }
  const taken = takeFromQueue(state.queue, state.rngState);
  const active = makeSpawnActive(taken.type);
  const spawned = canPlace(state.board, taken.type, 0, active.x, active.y);
  return {
    ...state,
    status: spawned ? "playing" : "over",
    active: spawned ? active : null,
    queue: taken.queue,
    canHold: true,
    gravityTimer: 0,
    lockTimer: 0,
    lockResets: 0,
    rngState: taken.rngState,
  };
}

export function restart(seed) {
  return start(createGame(seed));
}

export function togglePause(state) {
  if (!state || typeof state !== "object") return state;
  if (state.status === "playing") return { ...state, status: "paused" };
  if (state.status === "paused") return { ...state, status: "playing" };
  return state;
}

export function move(state, dx) {
  if (!state || state.status !== "playing" || !state.active) return state;
  if (dx !== -1 && dx !== 1) return state;
  const active = state.active;
  const nx = active.x + dx;
  if (!canPlace(state.board, active.type, active.rotation, nx, active.y)) return state;
  const groundedBefore = !canPlace(state.board, active.type, active.rotation, active.x, active.y + 1);
  const nextActive = { type: active.type, rotation: active.rotation, x: nx, y: active.y };
  return applyLandingRule(state, nextActive, groundedBefore);
}

export function rotate(state, dir) {
  if (!state || state.status !== "playing" || !state.active) return state;
  if (dir !== 1 && dir !== -1) return state;
  const active = state.active;
  if (active.type === "O") return state;
  if (!hasOwn.call(SHAPES, active.type)) return state;
  const from = active.rotation;
  if (!Number.isInteger(from) || from < 0 || from > 3) return state;
  const to = (from + (dir === 1 ? 1 : 3)) % 4;
  const kicks = getKicks(active.type, from, to);
  if (!kicks) return state;
  const groundedBefore = !canPlace(state.board, active.type, from, active.x, active.y + 1);
  for (let i = 0; i < kicks.length; i += 1) {
    const nx = active.x + kicks[i][0];
    const ny = active.y + kicks[i][1];
    if (canPlace(state.board, active.type, to, nx, ny)) {
      const nextActive = { type: active.type, rotation: to, x: nx, y: ny };
      return applyLandingRule(state, nextActive, groundedBefore);
    }
  }
  return state;
}

export function softDrop(state) {
  if (!state || state.status !== "playing" || !state.active) return state;
  const active = state.active;
  const ny = active.y + 1;
  if (!canPlace(state.board, active.type, active.rotation, active.x, ny)) return state;
  return {
    ...state,
    active: { type: active.type, rotation: active.rotation, x: active.x, y: ny },
    score: state.score + 1,
    gravityTimer: 0,
    lockTimer: 0,
    lockResets: 0,
  };
}

export function hardDrop(state) {
  if (!state || state.status !== "playing" || !state.active) return state;
  const active = state.active;
  if (!canPlace(state.board, active.type, active.rotation, active.x, active.y)) return state;
  let distance = 0;
  while (
    distance < ROWS &&
    canPlace(state.board, active.type, active.rotation, active.x, active.y + distance + 1)
  ) {
    distance += 1;
  }
  const dropped = {
    ...state,
    active: { type: active.type, rotation: active.rotation, x: active.x, y: active.y + distance },
    score: state.score + 2 * distance,
  };
  return lockActive(dropped);
}

export function hold(state) {
  if (!state || state.status !== "playing" || !state.active) return state;
  if (!state.canHold) return state;
  const active = state.active;
  const oldType = active.type;
  let nextType;
  let nextHold;
  let nextQueue = state.queue;
  let nextRng = state.rngState;
  if (state.hold === null) {
    if (!Array.isArray(state.queue) || state.queue.length === 0) return state;
    const taken = takeFromQueue(state.queue, state.rngState);
    nextType = taken.type;
    nextQueue = taken.queue;
    nextRng = taken.rngState;
    nextHold = oldType;
  } else {
    nextType = state.hold;
    nextHold = oldType;
  }
  const spawnedActive = makeSpawnActive(nextType);
  const spawned = canPlace(state.board, nextType, 0, spawnedActive.x, spawnedActive.y);
  return {
    ...state,
    status: spawned ? "playing" : "over",
    active: spawned ? spawnedActive : null,
    queue: nextQueue,
    hold: nextHold,
    canHold: false,
    gravityTimer: 0,
    lockTimer: 0,
    lockResets: 0,
    rngState: nextRng,
  };
}

export function step(state, dt) {
  if (!state || state.status !== "playing" || !state.active) return state;
  if (!Number.isFinite(dt) || dt <= 0) return state;
  const active = state.active;
  const board = state.board;
  const groundedAtStart = !canPlace(board, active.type, active.rotation, active.x, active.y + 1);

  if (groundedAtStart) {
    const nextLockTimer = state.lockTimer + dt;
    if (nextLockTimer >= LOCK_DELAY_MS) {
      return lockActive({ ...state, gravityTimer: 0, lockTimer: nextLockTimer });
    }
    return { ...state, gravityTimer: 0, lockTimer: nextLockTimer };
  }

  const interval = gravityInterval(state.level);
  let timer = state.gravityTimer + dt;
  let y = active.y;
  let falls = 0;
  while (timer >= interval && falls < ROWS) {
    if (!canPlace(board, active.type, active.rotation, active.x, y + 1)) break;
    timer -= interval;
    y += 1;
    falls += 1;
  }

  if (falls === 0) {
    return { ...state, gravityTimer: timer, lockTimer: 0 };
  }

  const nextActive = { type: active.type, rotation: active.rotation, x: active.x, y };
  const grounded = !canPlace(board, active.type, active.rotation, active.x, y + 1);
  return {
    ...state,
    active: nextActive,
    gravityTimer: grounded ? 0 : timer,
    lockTimer: 0,
    lockResets: 0,
  };
}

export function getCells(type, rotation) {
  if (typeof type !== "string" || !hasOwn.call(SHAPES, type)) return [];
  if (!Number.isInteger(rotation) || rotation < 0 || rotation > 3) return [];
  return SHAPES[type][rotation].map((cell) => ({ x: cell.x, y: cell.y }));
}

export function getGhostY(state) {
  if (!state || typeof state !== "object") return null;
  const active = state.active;
  const board = state.board;
  if (!active || typeof active !== "object") return null;
  if (!Array.isArray(board) || board.length !== ROWS) return null;
  if (!Number.isInteger(active.x) || !Number.isInteger(active.y)) return null;
  if (!canPlace(board, active.type, active.rotation, active.x, active.y)) return null;
  let ghostY = active.y;
  while (canPlace(board, active.type, active.rotation, active.x, ghostY + 1)) ghostY += 1;
  return ghostY;
}

export function gravityInterval(level) {
  return Math.max(80, 1000 * 0.85 ** (level - 1));
}
