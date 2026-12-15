// 职责：俄罗斯方块引擎 src/engine.js 的单元测试与属性化测试（node:test，零第三方依赖）。
// 边界：只通过公开导出契约断言行为；不读取引擎内部实现，不监听端口、不发网络请求。
// 核心不变量：纯函数不可变与无操作同引用、状态可 JSON 往返、7-bag 与确定性、
// SRS 旋转踢墙、锁定延迟、消行计分与等级、Hold、暂停与游戏结束状态机。

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  COLS,
  ROWS,
  PIECE_TYPES,
  LOCK_DELAY_MS,
  MAX_LOCK_RESETS,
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
  getCells,
  getGhostY,
  gravityInterval,
} from "../src/engine.js";

// ---------- 测试辅助 ----------

const clone = (value) => JSON.parse(JSON.stringify(value));

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

function makeBoard() {
  return Array.from({ length: ROWS }, () => Array(COLS).fill(0));
}

// 用 10 位数字字符串描述行（0 空，1..7 为方块 id），不足 20 行时顶部补空行。
function boardFrom(patterns) {
  const board = makeBoard();
  const startRow = ROWS - patterns.length;
  patterns.forEach((pattern, index) => {
    assert.equal(pattern.length, COLS, `行模式长度必须为 ${COLS}`);
    for (let x = 0; x < COLS; x += 1) {
      board[startRow + index][x] = Number(pattern[x]);
    }
  });
  return board;
}

function setRow(board, y, value = 1, holes = []) {
  board[y] = Array(COLS).fill(value);
  for (const x of holes) board[y][x] = 0;
  return board;
}

function playing(seed = 0x1234abcd) {
  return start(createGame(seed));
}

// 基于一个合法 playing 状态摆出指定 active 与棋盘，其余字段沿用 playing 状态。
function boardState(active, { seed = 0x1234abcd, board = makeBoard(), ...patch } = {}) {
  return { ...playing(seed), status: "playing", active, board, ...patch };
}

function assertInvariants(state, { noFullRows = false } = {}) {
  assert.ok(state && typeof state === "object", "state 必须是普通对象");
  assert.ok(["ready", "playing", "paused", "over"].includes(state.status), "status 合法");
  assert.ok(Array.isArray(state.board) && state.board.length === ROWS, "board 行数");
  for (let y = 0; y < ROWS; y += 1) {
    const row = state.board[y];
    assert.ok(Array.isArray(row) && row.length === COLS, `board 第 ${y} 行列数`);
    for (let x = 0; x < COLS; x += 1) {
      const value = row[x];
      assert.ok(Number.isInteger(value) && value >= 0 && value <= 7, `board[${y}][${x}] 非法`);
    }
    if (noFullRows) assert.ok(row.some((value) => value === 0), `存在未消除满行 ${y}`);
  }
  assert.ok(Array.isArray(state.queue) && state.queue.length >= 3, "queue 至少 3 项");
  for (const type of state.queue) assert.ok(PIECE_TYPES.includes(type), `queue 非法方块 ${type}`);
  assert.ok(state.hold === null || PIECE_TYPES.includes(state.hold), "hold 合法");
  assert.equal(typeof state.canHold, "boolean");
  assert.ok(Number.isInteger(state.score) && state.score >= 0);
  assert.ok(Number.isInteger(state.lines) && state.lines >= 0);
  assert.equal(state.level, 1 + Math.floor(state.lines / 10), "level 公式");
  assert.ok(Number.isFinite(state.gravityTimer) && state.gravityTimer >= 0);
  assert.ok(Number.isFinite(state.lockTimer) && state.lockTimer >= 0);
  assert.ok(
    Number.isInteger(state.lockResets) && state.lockResets >= 0 && state.lockResets <= MAX_LOCK_RESETS,
    "lockResets 范围",
  );
  assert.ok(
    Number.isInteger(state.rngState) && state.rngState >= 0 && state.rngState <= 0xffffffff,
    "rngState 为 uint32",
  );
  if (state.active === null) {
    assert.ok(
      state.status === "ready" || state.status === "over",
      "ready/over 时 active 必须为 null",
    );
  } else {
    assert.ok(
      state.status === "playing" || state.status === "paused",
      "active 非空时 status 必为 playing 或 paused",
    );
    const a = state.active;
    assert.ok(PIECE_TYPES.includes(a.type), "active.type 合法");
    assert.ok(Number.isInteger(a.rotation) && a.rotation >= 0 && a.rotation <= 3);
    assert.ok(Number.isInteger(a.x) && Number.isInteger(a.y), "active 坐标整数");
    const cells = getCells(a.type, a.rotation);
    assert.equal(cells.length, 4);
    for (const cell of cells) {
      const nx = a.x + cell.x;
      const ny = a.y + cell.y;
      assert.ok(nx >= 0 && nx < COLS && ny >= 0 && ny < ROWS, `active 越界 (${nx},${ny})`);
      assert.equal(state.board[ny][nx], 0, `active 与 board 重叠 (${nx},${ny})`);
    }
  }
  if (state.status === "ready" || state.status === "over") assert.equal(state.active, null);
}

// ---------- 1. 常量与初始状态 ----------

test("导出常量符合契约", () => {
  assert.equal(COLS, 10);
  assert.equal(ROWS, 20);
  assert.deepEqual(PIECE_TYPES, ["I", "J", "L", "O", "S", "T", "Z"]);
  assert.equal(LOCK_DELAY_MS, 500);
  assert.equal(MAX_LOCK_RESETS, 15);
});

test("createGame 返回 ready 初始状态与 20x10 空棋盘", () => {
  const state = createGame(42);
  assert.equal(state.status, "ready");
  assert.equal(state.active, null);
  assert.equal(state.board.length, ROWS);
  for (const row of state.board) {
    assert.equal(row.length, COLS);
    assert.ok(row.every((value) => value === 0));
  }
  assert.equal(state.hold, null);
  assert.equal(state.canHold, true);
  assert.equal(state.score, 0);
  assert.equal(state.lines, 0);
  assert.equal(state.level, 1);
  assert.equal(state.gravityTimer, 0);
  assert.equal(state.lockTimer, 0);
  assert.equal(state.lockResets, 0);
  assert.ok(Number.isInteger(state.rngState));
  assert.ok(state.rngState >= 0 && state.rngState <= 0xffffffff);
  assertInvariants(state);
});

test("初始 queue 恰好是一整袋 7 种方块", () => {
  for (const seed of [0, 1, 42, 0xffffffff, "not-a-seed", undefined]) {
    const state = createGame(seed);
    assert.equal(state.queue.length, 7);
    assert.deepEqual([...state.queue].sort(), [...PIECE_TYPES].sort());
    assert.equal(new Set(state.queue).size, 7);
  }
  assertInvariants(createGame(2024));
});

test("seed 归一化与确定性：等价 seed 得到相同初始状态", () => {
  assert.deepEqual(createGame(1), createGame(1));
  assert.deepEqual(createGame(123456789), createGame(123456789));
  // 非有限 seed 归一化为 0x9e3779b9；数字 seed 经 >>> 0 截断。
  assert.deepEqual(createGame(NaN), createGame(0x9e3779b9));
  assert.deepEqual(createGame(undefined), createGame(0x9e3779b9));
  assert.deepEqual(createGame(Infinity), createGame(0x9e3779b9));
  assert.deepEqual(createGame(-1), createGame(0xffffffff));
  assert.deepEqual(createGame(1.9), createGame(1));
});

// ---------- 2. start 与 restart ----------

test("start 从 ready 进入 playing 并取走 queue[0]", () => {
  const ready = createGame(0xabcdef01);
  const firstType = ready.queue[0];
  const next = start(ready);
  assert.notEqual(next, ready);
  assert.equal(next.status, "playing");
  assert.ok(next.active);
  assert.equal(next.active.type, firstType);
  assert.equal(next.active.rotation, 0);
  if (firstType === "O") {
    assert.equal(next.active.x, 4);
  } else {
    assert.equal(next.active.x, 3);
  }
  assert.equal(next.active.y, 0);
  assert.deepEqual(next.queue, ready.queue.slice(1));
  assert.ok(next.queue.length >= 3);
  assert.equal(next.canHold, true);
  assert.equal(next.gravityTimer, 0);
  assert.equal(next.lockTimer, 0);
  assert.equal(next.lockResets, 0);
  assert.equal(ready.status, "ready", "原状态不被修改");
  assertInvariants(next);
});

test("start 仅对 ready 生效，其他状态返回原引用", () => {
  const active = playing(11);
  assert.equal(start(active), active);
  const paused = togglePause(active);
  assert.equal(start(paused), paused);
  const over = { ...playing(11), status: "over", active: null };
  assertInvariants(over);
  assert.equal(start(over), over);
});

test("start 出生位置被占用时进入 over 且 active 为 null", () => {
  const ready = createGame(77);
  // 强制队列首块为 O，出生格为 (4,0),(5,0),(4,1),(5,1)。
  const blockedBoard = makeBoard();
  blockedBoard[0][4] = 5;
  const blocked = { ...ready, queue: ["O", ...PIECE_TYPES.filter((t) => t !== "O")], board: blockedBoard };
  const next = start(blocked);
  assert.equal(next.status, "over");
  assert.equal(next.active, null);
  assertInvariants(next);
});

test("restart 返回 playing 新局且等价于 start(createGame(seed))", () => {
  for (const seed of [1, 7, 0xdeadbeef, -1, NaN]) {
    const state = restart(seed);
    const expected = start(createGame(seed));
    assert.deepEqual(state, expected);
    assert.equal(state.status, "playing");
    assert.equal(state.score, 0);
    assert.equal(state.lines, 0);
    assert.equal(state.level, 1);
    assert.equal(state.hold, null);
    assert.equal(state.canHold, true);
    assert.ok(state.active);
    assert.equal(state.active.type, expected.active.type);
    assert.ok(state.queue.length >= 3);
    assertInvariants(state);
  }
  const old = playing(9);
  const first = restart(9);
  const second = restart(9);
  assert.notEqual(first, old);
  assert.notEqual(first, second, "restart 总是返回新对象");
  assert.deepEqual(first, second, "同 seed 多次 restart 可复现");
  assert.deepEqual(first, playing(9));
});

// ---------- 3. 移动、旋转、踢墙与 getCells ----------

test("move 左右移动成功并返回新对象，不修改原状态", () => {
  const state = boardState(
    { type: "T", rotation: 0, x: 3, y: 0 },
    { gravityTimer: 77, lockTimer: 30, lockResets: 2 },
  );
  const before = clone(state);
  const right = move(state, 1);
  assert.notEqual(right, state);
  assert.equal(right.active.x, 4);
  assert.equal(right.active.y, 0);
  assert.equal(right.active.type, "T");
  assert.equal(right.active.rotation, 0);
  assert.equal(right.status, "playing");
  assert.equal(right.lockTimer, 0);
  assert.equal(right.lockResets, 0);
  assert.equal(right.gravityTimer, 77, "移动不改变 gravityTimer");
  assert.deepEqual(state, before, "输入 state 未被修改");
  assertInvariants(right);

  const left = move(state, -1);
  assert.notEqual(left, state);
  assert.equal(left.active.x, 2);
  assert.equal(left.lockTimer, 0);
  assert.equal(left.lockResets, 0);
  assert.equal(left.gravityTimer, 77);
  assertInvariants(left);
});

test("move 非法 dx 与非 playing 返回同引用", () => {
  const state = boardState({ type: "T", rotation: 0, x: 3, y: 0 });
  for (const dx of [0, 2, -2, 1.5, NaN, Infinity, -Infinity, "1", null, undefined]) {
    assert.equal(move(state, dx), state, `dx=${String(dx)} 应返回原引用`);
  }
  const paused = togglePause(state);
  assert.equal(move(paused, 1), paused);
  assert.equal(move(paused, -1), paused);
  const ready = createGame(8);
  assert.equal(move(ready, 1), ready);
  const over = { ...playing(8), status: "over", active: null };
  assert.equal(move(over, 1), over);
});

test("move 撞墙或被障碍阻挡时返回同引用", () => {
  const leftWall = boardState({ type: "O", rotation: 0, x: 0, y: 0 });
  assertInvariants(leftWall);
  assert.equal(move(leftWall, -1), leftWall);
  assert.equal(move(leftWall, 1).active.x, 1);

  const rightWall = boardState({ type: "O", rotation: 0, x: 8, y: 0 });
  assertInvariants(rightWall);
  assert.equal(move(rightWall, 1), rightWall);
  assert.equal(move(rightWall, -1).active.x, 7);

  const board = makeBoard();
  board[11][6] = 1;
  const blocked = boardState({ type: "T", rotation: 0, x: 3, y: 10 }, { board });
  assertInvariants(blocked);
  assert.equal(move(blocked, 1), blocked, "右侧被 board 占据");
  assert.equal(move(blocked, -1).active.x, 2);
});

test("rotate 顺/逆时针按模 4 改变朝向，非法方向返回同引用", () => {
  for (const type of PIECE_TYPES) {
    const x = type === "O" ? 4 : 3;
    const state = boardState({ type, rotation: 0, x, y: 0 });
    assertInvariants(state);
    if (type === "O") {
      assert.equal(rotate(state, 1), state);
      assert.equal(rotate(state, -1), state);
      continue;
    }
    const cw = rotate(state, 1);
    assert.notEqual(cw, state, `${type} CW 应产生新状态`);
    assert.equal(cw.active.rotation, 1);
    assert.equal(cw.active.type, type);
    assertInvariants(cw);

    const ccw = rotate(state, -1);
    assert.notEqual(ccw, state, `${type} CCW 应产生新状态`);
    assert.equal(ccw.active.rotation, 3);
    assertInvariants(ccw);

    let spin = state;
    for (let i = 1; i <= 4; i += 1) {
      spin = rotate(spin, 1);
      assert.equal(spin.active.rotation, i % 4);
    }
    assert.equal(spin.active.rotation, 0);
    assert.equal(spin.active.x, x, "空棋盘原地旋转四圈回到原位");
    assert.equal(spin.active.y, 0);
    assertInvariants(spin);
  }

  const t = boardState({ type: "T", rotation: 0, x: 3, y: 0 });
  for (const dir of [0, 2, -2, 1.5, NaN, Infinity, "1", null, undefined]) {
    assert.equal(rotate(t, dir), t, `dir=${String(dir)} 应返回原引用`);
  }
  const paused = togglePause(t);
  assert.equal(rotate(paused, 1), paused);
  const ready = createGame(3);
  assert.equal(rotate(ready, 1), ready);
});

test("非 O 方块旋转成功时应用落地计时规则（悬空重置锁计数）", () => {
  const state = boardState(
    { type: "T", rotation: 0, x: 3, y: 4 },
    { gravityTimer: 55, lockTimer: 120, lockResets: 4 },
  );
  const next = rotate(state, 1);
  assert.equal(next.active.rotation, 1);
  assert.equal(next.gravityTimer, 55, "旋转不改变 gravityTimer");
  assert.equal(next.lockTimer, 0);
  assert.equal(next.lockResets, 0);
  assertInvariants(next);
});

test("O 旋转返回同引用且不消耗锁定重置", () => {
  const board = makeBoard();
  const grounded = boardState(
    { type: "O", rotation: 0, x: 4, y: 18 },
    { board, lockTimer: 120, lockResets: 3, gravityTimer: 11 },
  );
  assertInvariants(grounded);
  assert.equal(rotate(grounded, 1), grounded);
  assert.equal(rotate(grounded, -1), grounded);
  assert.equal(grounded.lockResets, 3);
  assert.equal(grounded.lockTimer, 120);
  const airborne = boardState({ type: "O", rotation: 0, x: 4, y: 0 });
  assert.equal(rotate(airborne, 1), airborne);
});

test("JLSTZ 踢墙：左右墙与地板踢墙成功", () => {
  // J 朝向 3 贴右墙 (x=8)：3->0 的 [0,0] 越界，按表走 [-1,0] 到 x=7。
  const rightWall = boardState({ type: "J", rotation: 3, x: 8, y: 0 });
  assertInvariants(rightWall);
  const kickedRight = rotate(rightWall, 1);
  assert.notEqual(kickedRight, rightWall);
  assert.deepEqual(kickedRight.active, { type: "J", rotation: 0, x: 7, y: 0 });
  assertInvariants(kickedRight);

  // J 朝向 1 贴左墙 (x=-1)：1->0 的 [0,0] 越界，按表走 [1,0] 到 x=0。
  const leftWall = boardState({ type: "J", rotation: 1, x: -1, y: 0 });
  assertInvariants(leftWall);
  const kickedLeft = rotate(leftWall, -1);
  assert.notEqual(kickedLeft, leftWall);
  assert.deepEqual(kickedLeft.active, { type: "J", rotation: 0, x: 0, y: 0 });
  assertInvariants(kickedLeft);

  // T 朝向 0 贴地 (y=18)：0->1 的前两个偏移仍越下界，[-1,-1] 到 (2,17) 成功。
  const floor = boardState(
    { type: "T", rotation: 0, x: 3, y: 18 },
    { lockTimer: 200, lockResets: 0, gravityTimer: 89 },
  );
  assertInvariants(floor);
  const kickedFloor = rotate(floor, 1);
  assert.notEqual(kickedFloor, floor);
  assert.deepEqual(kickedFloor.active, { type: "T", rotation: 1, x: 2, y: 17 });
  assert.equal(kickedFloor.lockTimer, 0, "前后都落地时旋转应重置 lockTimer");
  assert.equal(kickedFloor.lockResets, 1, "前后都落地时旋转应递增 lockResets");
  assert.equal(kickedFloor.gravityTimer, 89, "旋转不改变 gravityTimer");
  assertInvariants(kickedFloor);
});

test("I 踢墙：左右墙与地板踢墙成功", () => {
  // I 朝向 1 贴右墙 (x=7)：1->2 的 [0,0] 越界，[-1,0] 到 x=6。
  const rightWall = boardState({ type: "I", rotation: 1, x: 7, y: 0 });
  assertInvariants(rightWall);
  const kickedRight = rotate(rightWall, 1);
  assert.deepEqual(kickedRight.active, { type: "I", rotation: 2, x: 6, y: 0 });
  assertInvariants(kickedRight);

  // I 朝向 1 贴左墙 (x=-2)：1->0 的 [0,0] 越界，[2,0] 到 x=0。
  const leftWall = boardState({ type: "I", rotation: 1, x: -2, y: 0 });
  assertInvariants(leftWall);
  const kickedLeft = rotate(leftWall, -1);
  assert.deepEqual(kickedLeft.active, { type: "I", rotation: 0, x: 0, y: 0 });
  assertInvariants(kickedLeft);

  // I 朝向 0 贴地 (y=18)：0->1 前四个偏移失败，[1,-2] 到 (4,16)。
  const floor = boardState(
    { type: "I", rotation: 0, x: 3, y: 18 },
    { lockTimer: 250, lockResets: 2, gravityTimer: 13 },
  );
  assertInvariants(floor);
  const kickedFloor = rotate(floor, 1);
  assert.deepEqual(kickedFloor.active, { type: "I", rotation: 1, x: 4, y: 16 });
  assert.equal(kickedFloor.lockTimer, 0);
  assert.equal(kickedFloor.lockResets, 3);
  assert.equal(kickedFloor.gravityTimer, 13);
  assertInvariants(kickedFloor);
});

test("角落踢墙：侧墙与地板同时受阻时顺/逆时针的落点与计时符合 SRS", () => {
  const cases = [
    ["I", 0, 0, 1, { type: "I", rotation: 1, x: 1, y: 16 }],
    ["I", 0, 0, -1, { type: "I", rotation: 3, x: -1, y: 16 }],
    ["I", 0, 6, 1, { type: "I", rotation: 1, x: 7, y: 16 }],
    ["I", 0, 6, -1, { type: "I", rotation: 3, x: 5, y: 16 }],
  ];
  for (const type of ["J", "L", "S", "T", "Z"]) {
    cases.push([type, 0, 0, 1, { type, rotation: 1, x: -1, y: 17 }]);
    cases.push([type, 0, 0, -1, { type, rotation: 3, x: 1, y: 17 }]);
    cases.push([type, 0, 7, 1, { type, rotation: 1, x: 6, y: 17 }]);
    cases.push([type, 0, 7, -1, { type, rotation: 3, x: 8, y: 17 }]);
  }
  for (const [type, rotation, x, dir, expected] of cases) {
    const state = boardState(
      { type, rotation, x, y: 18 },
      { board: makeBoard(), gravityTimer: 33, lockTimer: 210, lockResets: 1 },
    );
    assertInvariants(state);
    assert.equal(getGhostY(state), 18, `${type} (${x},18) 角落夹具应已落地`);
    const next = rotate(state, dir);
    assert.notEqual(next, state, `${type} (${x},18) dir=${dir} 应踢墙成功`);
    assert.deepEqual(next.active, expected, `${type} (${x},18) dir=${dir} 落点不符 SRS`);
    assert.equal(next.lockTimer, 0, "角落旋转前后都落地应重置 lockTimer");
    assert.equal(next.lockResets, 2, "角落旋转前后都落地应递增 lockResets");
    assert.equal(next.gravityTimer, 33, "旋转不改变 gravityTimer");
    assertInvariants(next);
  }
});

test("踢墙所有候选位置均非法时旋转返回同引用", () => {
  const fillExcept = (cells) => {
    const board = Array.from({ length: ROWS }, () => Array(COLS).fill(1));
    for (const [x, y] of cells) board[y][x] = 0;
    return board;
  };
  // T 朝向 0 出生格：(4,0),(3,1),(4,1),(5,1)
  const tBoard = fillExcept([[4, 0], [3, 1], [4, 1], [5, 1]]);
  const tState = boardState({ type: "T", rotation: 0, x: 3, y: 0 }, { board: tBoard });
  assertInvariants(tState);
  assert.equal(rotate(tState, 1), tState, "T 顺转全部踢墙候选失败");
  assert.equal(rotate(tState, -1), tState, "T 逆转全部踢墙候选失败");
  // I 朝向 0 出生格：(3,1),(4,1),(5,1),(6,1)
  const iBoard = fillExcept([[3, 1], [4, 1], [5, 1], [6, 1]]);
  const iState = boardState({ type: "I", rotation: 0, x: 3, y: 0 }, { board: iBoard });
  assertInvariants(iState);
  assert.equal(rotate(iState, 1), iState, "I 顺转全部踢墙候选失败");
  assert.equal(rotate(iState, -1), iState, "I 逆转全部踢墙候选失败");
});

const SPAWN_CELLS = {
  J: [[0, 0], [0, 1], [1, 1], [2, 1]],
  L: [[2, 0], [0, 1], [1, 1], [2, 1]],
  S: [[1, 0], [2, 0], [0, 1], [1, 1]],
  T: [[1, 0], [0, 1], [1, 1], [2, 1]],
  Z: [[0, 0], [1, 0], [1, 1], [2, 1]],
  I: [[0, 1], [1, 1], [2, 1], [3, 1]],
  O: [[0, 0], [1, 0], [0, 1], [1, 1]],
};

function expectedCellKeys(type, rotation) {
  const size = type === "I" ? 4 : type === "O" ? 2 : 3;
  let cells = SPAWN_CELLS[type].map(([x, y]) => [x, y]);
  for (let stepIndex = 0; stepIndex < rotation; stepIndex += 1) {
    cells = cells.map(([x, y]) => [size - 1 - y, x]);
  }
  return cells.map(([x, y]) => `${x},${y}`).sort();
}

function cellKeys(cells) {
  return cells.map((cell) => `${cell.x},${cell.y}`).sort();
}

test("getCells 出生朝向与 7 种方块 4 个朝向形状符合 SRS 变换", () => {
  for (const type of PIECE_TYPES) {
    for (let rotation = 0; rotation < 4; rotation += 1) {
      const cells = getCells(type, rotation);
      assert.ok(Array.isArray(cells), `${type}/${rotation} 应返回数组`);
      assert.equal(cells.length, 4, `${type}/${rotation} 应有 4 格`);
      for (const cell of cells) {
        assert.ok(Number.isInteger(cell.x) && Number.isInteger(cell.y), "偏移为整数");
        assert.ok(cell.x >= 0 && cell.y >= 0, "偏移非负");
      }
      assert.deepEqual(
        cellKeys(cells),
        expectedCellKeys(type, rotation),
        `${type}/${rotation} 形状与 SRS 不符`,
      );
      if (rotation === 0) {
        assert.deepEqual(
          cellKeys(cells),
          SPAWN_CELLS[type].map(([x, y]) => `${x},${y}`).sort(),
          `${type} 出生偏移不符`,
        );
      }
    }
    if (type === "O") {
      assert.deepEqual(cellKeys(getCells("O", 1)), cellKeys(getCells("O", 0)));
      assert.deepEqual(cellKeys(getCells("O", 2)), cellKeys(getCells("O", 0)));
      assert.deepEqual(cellKeys(getCells("O", 3)), cellKeys(getCells("O", 0)));
    }
  }
});

test("getCells 非法 type 或 rotation 返回空数组且不抛异常", () => {
  for (const type of ["X", "", "i", null, undefined, 0, {}, []]) {
    assert.deepEqual(getCells(type, 0), [], `type=${String(type)}`);
  }
  for (const rotation of [-1, 4, 1.5, NaN, Infinity, "0", null, undefined, true]) {
    assert.deepEqual(getCells("T", rotation), [], `rotation=${String(rotation)}`);
  }
});

test("getCells 返回值被外部修改不会污染后续结果", () => {
  for (const [type, rotation] of [["I", 1], ["T", 0], ["O", 2]]) {
    const before = clone(getCells(type, rotation));
    const returned = getCells(type, rotation);
    try {
      returned[0].x = 999;
      returned[0].y = -999;
    } catch {
      // 冻结缓存实现会抛错，同样合法。
    }
    try {
      returned.push({ x: 7, y: 7 });
      returned.reverse();
      returned.length = 0;
    } catch {
      // 同上。
    }
    assert.deepEqual(clone(getCells(type, rotation)), before, `${type}/${rotation} 未被污染`);
  }
});

// ---------- 4. softDrop 与 hardDrop ----------

test("softDrop 每格 +1 分并重置 gravity/lock 计时且不立即锁定", () => {
  const board = makeBoard();
  const state = boardState(
    { type: "T", rotation: 0, x: 3, y: 0 },
    { board, score: 5, gravityTimer: 300, lockTimer: 40, lockResets: 2, queue: ["I", "O", "J"] },
  );
  const before = clone(state);
  const next = softDrop(state);
  assert.notEqual(next, state);
  assert.equal(next.active.y, 1);
  assert.equal(next.active.x, 3);
  assert.equal(next.active.type, "T");
  assert.equal(next.active.rotation, 0);
  assert.equal(next.score, 6);
  assert.equal(next.gravityTimer, 0);
  assert.equal(next.lockTimer, 0);
  assert.equal(next.lockResets, 0);
  assert.equal(next.status, "playing");
  assert.deepEqual(next.board, board);
  assert.deepEqual(state, before, "输入 state 未被修改");
  assertInvariants(next);
});

test("softDrop 连续落到地面共 +18 分，触底后返回同引用", () => {
  let state = boardState({ type: "T", rotation: 0, x: 3, y: 0 }, { queue: ["I", "O", "J"] });
  for (let y = 1; y <= 18; y += 1) {
    const previous = state;
    state = softDrop(state);
    assert.notEqual(state, previous);
    assert.equal(state.active.y, y);
    assert.equal(state.score, y);
    assert.equal(state.status, "playing");
    assert.equal(state.board.flat().filter((value) => value !== 0).length, 0);
    assertInvariants(state);
  }
  const grounded = clone(state);
  assert.equal(softDrop(state), state, "已落地时 softDrop 返回原引用");
  assert.deepEqual(state, grounded);

  const blockedBoard = makeBoard();
  blockedBoard[12][3] = 1;
  const blocked = boardState({ type: "T", rotation: 0, x: 3, y: 10 }, { board: blockedBoard });
  assertInvariants(blocked);
  assert.equal(softDrop(blocked), blocked, "下方有障碍时 softDrop 返回原引用");
});

test("hardDrop 按距离 *2 计分、立即锁定写入 board 并出生下一块", () => {
  const state = boardState(
    { type: "T", rotation: 0, x: 3, y: 0 },
    {
      board: makeBoard(),
      queue: ["I", "O", "J"],
      hold: "S",
      canHold: false,
      gravityTimer: 12,
      lockTimer: 100,
      lockResets: 5,
    },
  );
  const before = clone(state);
  const next = hardDrop(state);
  assert.notEqual(next, state);
  assert.equal(next.score, 36, "T 从 y=0 落到 y=18，距离 18 * 2");
  assert.equal(next.lines, 0);
  assert.equal(next.level, 1);
  assert.equal(next.status, "playing");
  assert.deepEqual(next.active, { type: "I", rotation: 0, x: 3, y: 0 });
  assert.deepEqual(next.queue.slice(0, 2), ["O", "J"]);
  assert.equal(next.queue.length, 9, "余 2 项不足 3，追加一整袋 7 项");
  assert.deepEqual([...next.queue.slice(2)].sort(), [...PIECE_TYPES].sort());
  assert.equal(next.hold, "S");
  assert.equal(next.canHold, true);
  assert.equal(next.gravityTimer, 0);
  assert.equal(next.lockTimer, 0);
  assert.equal(next.lockResets, 0);

  const expectedBoard = makeBoard();
  const tId = PIECE_TYPES.indexOf("T") + 1;
  expectedBoard[18][4] = tId;
  expectedBoard[19][3] = tId;
  expectedBoard[19][4] = tId;
  expectedBoard[19][5] = tId;
  assert.deepEqual(next.board, expectedBoard, "board 写入 PIECE_TYPES.indexOf + 1");
  assert.deepEqual(state, before, "输入 state 未被修改");
  assertInvariants(next, { noFullRows: true });
});

test("hardDrop 距离为 0 时仍立即锁定", () => {
  const state = boardState(
    { type: "O", rotation: 0, x: 4, y: 18 },
    { board: makeBoard(), queue: ["J", "L", "S", "Z", "T", "I", "O"], score: 10 },
  );
  assertInvariants(state);
  const next = hardDrop(state);
  assert.notEqual(next, state);
  assert.equal(next.score, 10, "距离 0 不加分");
  assert.equal(next.board[18][4], 4);
  assert.equal(next.board[18][5], 4);
  assert.equal(next.board[19][4], 4);
  assert.equal(next.board[19][5], 4);
  assert.deepEqual(next.active, { type: "J", rotation: 0, x: 3, y: 0 });
  assert.equal(next.queue.length, 6);
  assert.equal(next.canHold, true);
  assertInvariants(next, { noFullRows: true });
});

test("hardDrop 对 7 种方块写入各自正确的 board id", () => {
  for (const type of PIECE_TYPES) {
    const x = type === "O" ? 4 : 3;
    const state = boardState({ type, rotation: 0, x, y: 0 }, {
      board: makeBoard(),
      queue: ["I", "J", "L", "O", "S", "T", "Z"],
    });
    assertInvariants(state);
    const next = hardDrop(state);
    const id = PIECE_TYPES.indexOf(type) + 1;
    const expected = makeBoard();
    for (const [dx, dy] of SPAWN_CELLS[type]) expected[18 + dy][x + dx] = id;
    assert.deepEqual(next.board, expected, `${type} 应写入 id=${id}`);
    assert.equal(next.score, 36);
    assertInvariants(next, { noFullRows: true });
  }
});

test("hardDrop 遇障碍按实际落点距离计分并锁定", () => {
  const board = makeBoard();
  board[18][4] = 2;
  const state = boardState({ type: "T", rotation: 0, x: 3, y: 0 }, {
    board,
    queue: ["I", "O", "J"],
  });
  assertInvariants(state);
  const next = hardDrop(state);
  assert.equal(next.score, 32, "落点 y=16，距离 16 * 2");
  const expected = clone(board);
  expected[16][4] = 6;
  expected[17][3] = 6;
  expected[17][4] = 6;
  expected[17][5] = 6;
  assert.deepEqual(next.board, expected);
  assertInvariants(next, { noFullRows: true });
});

// ---------- 5. 锁定延迟与重力 step ----------

test("落地后 step 累计 <500ms 不锁，达到 500ms 立即锁定", () => {
  const initial = boardState(
    { type: "O", rotation: 0, x: 4, y: 18 },
    {
      board: makeBoard(),
      queue: ["T", "I", "J", "L", "S", "Z", "O"],
      lockTimer: 0,
      lockResets: 2,
      gravityTimer: 321,
    },
  );
  const before = clone(initial);
  assertInvariants(initial);

  const s1 = step(initial, 250);
  assert.notEqual(s1, initial);
  assert.equal(s1.status, "playing");
  assert.equal(s1.lockTimer, 250);
  assert.equal(s1.lockResets, 2);
  assert.equal(s1.gravityTimer, 0, "落地时 step 将 gravityTimer 置 0");
  assert.equal(s1.active.y, 18);
  assert.equal(s1.board.flat().filter(Boolean).length, 0);
  assertInvariants(s1);

  const s2 = step(s1, 249);
  assert.equal(s2.status, "playing");
  assert.equal(s2.lockTimer, 499);
  assert.equal(s2.board.flat().filter(Boolean).length, 0, "499ms 尚未锁定");
  assertInvariants(s2);

  const locked = step(s2, 1);
  assert.notEqual(locked, s2);
  assert.equal(locked.status, "playing");
  assert.equal(locked.lockTimer, 0);
  assert.equal(locked.lockResets, 0);
  assert.equal(locked.board[18][4], 4);
  assert.equal(locked.board[18][5], 4);
  assert.equal(locked.board[19][4], 4);
  assert.equal(locked.board[19][5], 4);
  assert.deepEqual(locked.active, { type: "T", rotation: 0, x: 3, y: 0 });
  assert.deepEqual(locked.queue, ["I", "J", "L", "S", "Z", "O"]);
  assert.equal(locked.score, 0);
  assert.deepEqual(initial, before, "输入 state 未被修改");
  assertInvariants(locked, { noFullRows: true });

  const groundedOnce = boardState({ type: "O", rotation: 0, x: 4, y: 18 });
  const bigStep = step(groundedOnce, 1e7);
  assert.notEqual(bigStep, groundedOnce);
  assert.equal(bigStep.board[18][4], 4, "落地后 dt 很大时一步锁定");
  assert.equal(bigStep.active.type, groundedOnce.queue[0]);
  assertInvariants(bigStep, { noFullRows: true });
});

test("step 对非法 dt、非 playing 或无 active 返回同引用", () => {
  const airborne = boardState({ type: "O", rotation: 0, x: 4, y: 0 });
  for (const dt of [-1, -0.5, 0, -0, NaN, Infinity, -Infinity, "16", null, undefined]) {
    assert.equal(step(airborne, dt), airborne, `airborne dt=${String(dt)}`);
  }
  const grounded = boardState({ type: "O", rotation: 0, x: 4, y: 18 });
  for (const dt of [0, -1, NaN, Infinity, "500"]) {
    assert.equal(step(grounded, dt), grounded, `grounded dt=${String(dt)}`);
  }
  const ready = createGame(1);
  assert.equal(step(ready, 16), ready);
  const paused = togglePause(playing(2));
  assert.equal(step(paused, 16), paused);
  const over = { ...playing(3), status: "over", active: null };
  assert.equal(step(over, 16), over);
});

test("落地时成功水平移动/旋转重置 lockTimer 并递增 lockResets", () => {
  const grounded = boardState(
    { type: "O", rotation: 0, x: 4, y: 18 },
    { lockTimer: 300, lockResets: 2, gravityTimer: 17 },
  );
  assertInvariants(grounded);
  const movedLeft = move(grounded, -1);
  assert.equal(movedLeft.active.x, 3);
  assert.equal(movedLeft.lockTimer, 0);
  assert.equal(movedLeft.lockResets, 3);
  assert.equal(movedLeft.gravityTimer, 17, "移动不改变 gravityTimer");
  assertInvariants(movedLeft);

  const movedRight = move(movedLeft, 1);
  assert.equal(movedRight.active.x, 4);
  assert.equal(movedRight.lockTimer, 0);
  assert.equal(movedRight.lockResets, 4);
  assertInvariants(movedRight);

  const floor = boardState(
    { type: "T", rotation: 0, x: 3, y: 18 },
    { lockTimer: 300, lockResets: 0, gravityTimer: 23 },
  );
  assertInvariants(floor);
  const rotated = rotate(floor, 1);
  assert.deepEqual(rotated.active, { type: "T", rotation: 1, x: 2, y: 17 });
  assert.equal(rotated.lockTimer, 0);
  assert.equal(rotated.lockResets, 1);
  assert.equal(rotated.gravityTimer, 23);
  assertInvariants(rotated);
});

test("刚接触地面或离开支撑时 lockResets 归零而非递增", () => {
  // 悬空时向左移到障碍上方：groundedBefore=false, groundedAfter=true。
  const boardA = makeBoard();
  boardA[18][2] = 1;
  const airborne = boardState(
    { type: "T", rotation: 0, x: 3, y: 16 },
    { board: boardA, lockTimer: 180, lockResets: 4 },
  );
  assertInvariants(airborne);
  const touched = move(airborne, -1);
  assert.equal(touched.active.x, 2);
  assert.equal(touched.lockTimer, 0);
  assert.equal(touched.lockResets, 0, "刚接触地面时重置为 0，不递增");
  assertInvariants(touched);

  // 落地时向左移出支撑：groundedBefore=true, groundedAfter=false。
  const boardB = makeBoard();
  boardB[18][4] = 1;
  const supported = boardState(
    { type: "T", rotation: 0, x: 2, y: 16 },
    { board: boardB, lockTimer: 220, lockResets: 5 },
  );
  assertInvariants(supported);
  const offLedge = move(supported, -1);
  assert.equal(offLedge.active.x, 1);
  assert.equal(offLedge.lockTimer, 0);
  assert.equal(offLedge.lockResets, 0, "移出支撑后重置为 0");
  assertInvariants(offLedge);
});

test("锁定重置最多 15 次，继续移动/旋转仍成功但不重置且 500ms 后强制锁定", () => {
  let state = boardState(
    { type: "O", rotation: 0, x: 4, y: 18 },
    { board: makeBoard(), queue: ["T", "I", "J", "L", "S", "Z", "O"] },
  );
  assertInvariants(state);
  for (let k = 1; k <= 15; k += 1) {
    const timed = step(state, 100);
    assert.equal(timed.status, "playing");
    assert.equal(timed.lockTimer, 100);
    assert.equal(timed.lockResets, k - 1);
    const dir = k % 2 === 1 ? -1 : 1;
    const moved = move(timed, dir);
    assert.notEqual(moved, timed, `第 ${k} 次落地移动应成功`);
    assert.equal(moved.active.x, dir === -1 ? 3 : 4);
    assert.equal(moved.lockTimer, 0, `第 ${k} 次重置应清零 lockTimer`);
    assert.equal(moved.lockResets, k, `第 ${k} 次重置后 lockResets=${k}`);
    assertInvariants(moved);
    state = moved;
  }
  assert.equal(state.lockResets, MAX_LOCK_RESETS);
  assert.equal(state.active.x, 3);

  const capped = step(state, 200);
  assert.equal(capped.lockTimer, 200);
  assert.equal(capped.lockResets, 15);
  const moveAtCap = move(capped, 1);
  assert.notEqual(moveAtCap, capped, "达到上限后移动仍成功");
  assert.equal(moveAtCap.active.x, 4);
  assert.equal(moveAtCap.lockTimer, 200, "达到上限后不重置 lockTimer");
  assert.equal(moveAtCap.lockResets, 15, "达到上限后不递增 lockResets");
  assertInvariants(moveAtCap);

  const almost = step(moveAtCap, 299);
  assert.equal(almost.status, "playing");
  assert.equal(almost.lockTimer, 499);
  assert.equal(almost.lockResets, 15);
  const moveAtCap2 = move(almost, -1);
  assert.notEqual(moveAtCap2, almost, "499ms 时移动仍成功");
  assert.equal(moveAtCap2.active.x, 3);
  assert.equal(moveAtCap2.lockTimer, 499, "不重置时继续累计 lockTimer");
  assert.equal(moveAtCap2.lockResets, 15);
  assertInvariants(moveAtCap2);

  const forced = step(moveAtCap2, 1);
  assert.notEqual(forced, moveAtCap2);
  assert.equal(forced.status, "playing");
  assert.equal(forced.lockTimer, 0);
  assert.equal(forced.lockResets, 0);
  assert.equal(forced.board[18][3], 4);
  assert.equal(forced.board[18][4], 4);
  assert.equal(forced.board[19][3], 4);
  assert.equal(forced.board[19][4], 4);
  assert.deepEqual(forced.active, { type: "T", rotation: 0, x: 3, y: 0 });
  assertInvariants(forced, { noFullRows: true });

  // 达到上限后的旋转同样成功但不重置，累计 500ms 后强制锁定。
  const tCap = boardState(
    { type: "T", rotation: 0, x: 3, y: 18 },
    { board: makeBoard(), lockTimer: 200, lockResets: 15, gravityTimer: 44 },
  );
  assertInvariants(tCap);
  const rotated = rotate(tCap, 1);
  assert.notEqual(rotated, tCap, "达到上限后旋转仍成功");
  assert.deepEqual(rotated.active, { type: "T", rotation: 1, x: 2, y: 17 });
  assert.equal(rotated.lockTimer, 200, "旋转不重置 lockTimer");
  assert.equal(rotated.lockResets, 15);
  assert.equal(rotated.gravityTimer, 44);
  assertInvariants(rotated);
  const forcedT = step(rotated, 300);
  assert.equal(forcedT.status, "playing");
  assert.equal(forcedT.lockTimer, 0);
  assert.equal(forcedT.lockResets, 0);
  assert.equal(forcedT.board[17][3], 6);
  assert.equal(forcedT.board[18][3], 6);
  assert.equal(forcedT.board[18][4], 6);
  assert.equal(forcedT.board[19][3], 6);
  assertInvariants(forcedT, { noFullRows: true });
});

test("gravityInterval 符合公式、随等级递减且下限 80ms", () => {
  assert.equal(gravityInterval(1), 1000);
  let previous = Infinity;
  for (let level = 1; level <= 40; level += 1) {
    const expected = Math.max(80, 1000 * 0.85 ** (level - 1));
    const interval = gravityInterval(level);
    assert.ok(Math.abs(interval - expected) < 1e-9, `level=${level} 公式不符`);
    assert.ok(interval >= 80, "重力间隔不低于 80ms");
    assert.ok(interval <= previous, "重力间隔随等级升高不增");
    previous = interval;
  }
  assert.ok(gravityInterval(16) > 80);
  assert.equal(gravityInterval(17), 80, "高等级触及 80ms 下限");
  assert.equal(gravityInterval(100), 80);
  assert.equal(gravityInterval(1000), 80);
});

test("悬空 step 累积 gravityTimer、按 interval 逐格下落并保留余数", () => {
  const base = boardState(
    { type: "O", rotation: 0, x: 4, y: 0 },
    { gravityTimer: 0, lockTimer: 123 },
  );
  assertInvariants(base);
  const s1 = step(base, 100);
  assert.notEqual(s1, base);
  assert.equal(s1.active.y, 0);
  assert.equal(s1.gravityTimer, 100);
  assert.equal(s1.lockTimer, 0, "悬空未下落时 lockTimer 置 0");
  assert.equal(s1.score, 0, "重力下落不加分");
  assertInvariants(s1);

  const s2 = step(s1, 900);
  assert.equal(s2.active.y, 1, "累计 1000ms 下落一格");
  assert.equal(s2.gravityTimer, 0);
  assert.equal(s2.lockTimer, 0);
  assert.equal(s2.score, 0);
  assertInvariants(s2);

  const multi = boardState(
    { type: "O", rotation: 0, x: 4, y: 0 },
    { gravityTimer: 0, lockTimer: 200, lockResets: 7 },
  );
  assertInvariants(multi);
  const s3 = step(multi, 2500);
  assert.equal(s3.active.y, 2, "2500ms 在 1000ms 间隔下落 2 格");
  assert.equal(s3.gravityTimer, 500, "保留余数 timer");
  assert.equal(s3.lockTimer, 0, "每下落一格 lockTimer 清零");
  assert.equal(s3.lockResets, 0, "每下落一格 lockResets 清零");
  assert.equal(s3.score, 0);
  assertInvariants(s3);

  const hovering = boardState(
    { type: "O", rotation: 0, x: 4, y: 0 },
    { lockTimer: 600, lockResets: 15 },
  );
  const hoverStep = step(hovering, 100);
  assert.equal(hoverStep.status, "playing", "悬空时 lockTimer 再大也不锁定");
  assert.equal(hoverStep.active.y, 0);
  assert.equal(hoverStep.gravityTimer, 100);
  assert.equal(hoverStep.lockTimer, 0);
  assertInvariants(hoverStep);
});

test("step 使用当前等级重力间隔：等级越高下落越快", () => {
  const stateAt = (level) => ({
    ...playing(31),
    lines: (level - 1) * 10,
    level,
    score: 0,
    board: makeBoard(),
    active: { type: "O", rotation: 0, x: 4, y: 0 },
    gravityTimer: 0,
    lockTimer: 0,
    lockResets: 0,
  });

  const level1 = stateAt(1);
  assertInvariants(level1);
  const l1 = step(level1, 1000);
  assert.equal(l1.active.y, 1);
  assert.equal(l1.gravityTimer, 0);

  const level2 = stateAt(2);
  assertInvariants(level2);
  const l2 = step(level2, 1000);
  assert.equal(l2.active.y, 1);
  assert.ok(Math.abs(l2.gravityTimer - (1000 - gravityInterval(2))) < 1e-9);
  assert.ok(Math.abs(l2.gravityTimer - 150) < 1e-9);

  const l10 = step(stateAt(10), 500);
  const interval10 = gravityInterval(10);
  assert.equal(l10.active.y, 2);
  assert.ok(Math.abs(l10.gravityTimer - (500 - 2 * interval10)) < 1e-9);

  const l17 = step(stateAt(17), 161);
  assert.equal(l17.active.y, 2);
  assert.ok(Math.abs(l17.gravityTimer - 1) < 1e-9, "80ms 下限下 161ms 下落 2 格余 1ms");

  const l17exact = step(stateAt(17), 80);
  assert.equal(l17exact.active.y, 1);
  assert.equal(l17exact.gravityTimer, 0);
  assert.equal(l17exact.lockTimer, 0);
});

test("step 触地时丢弃余数、同一步不累计锁延迟，超大 dt 不越界", () => {
  const nearGround = boardState(
    { type: "O", rotation: 0, x: 4, y: 17 },
    { board: makeBoard(), queue: ["T", "I", "J", "L", "S", "Z", "O"], lockResets: 3 },
  );
  assertInvariants(nearGround);
  const landed = step(nearGround, 1000);
  assert.notEqual(landed, nearGround);
  assert.equal(landed.active.y, 18);
  assert.equal(landed.gravityTimer, 0, "触地后丢弃剩余 timer");
  assert.equal(landed.lockTimer, 0, "同一步不累计锁定倒计时");
  assert.equal(landed.lockResets, 0, "下落一格重置 lockResets");
  assert.equal(landed.status, "playing");
  assert.equal(landed.board.flat().filter(Boolean).length, 0, "同一步不立即锁定");
  assertInvariants(landed);

  const almost = step(landed, 499);
  assert.equal(almost.status, "playing");
  assert.equal(almost.lockTimer, 499);
  assert.equal(almost.gravityTimer, 0);
  assertInvariants(almost);
  const locked = step(almost, 1);
  assert.equal(locked.board[18][4], 4);
  assert.equal(locked.board[18][5], 4);
  assert.equal(locked.board[19][4], 4);
  assert.equal(locked.board[19][5], 4);
  assert.deepEqual(locked.active, { type: "T", rotation: 0, x: 3, y: 0 });
  assertInvariants(locked, { noFullRows: true });

  const high = boardState(
    { type: "O", rotation: 0, x: 4, y: 0 },
    { gravityTimer: 0, lockTimer: 0, lockResets: 0 },
  );
  const huge = step(high, 1e7);
  assert.equal(huge.active.y, 18, "最多下落到地面，不越界");
  assert.equal(huge.gravityTimer, 0);
  assert.equal(huge.lockTimer, 0);
  assert.equal(huge.status, "playing");
  assert.equal(huge.board.flat().filter(Boolean).length, 0);
  assertInvariants(huge);
  const huge499 = step(huge, 499);
  assert.equal(huge499.lockTimer, 499);
  assert.equal(huge499.status, "playing");
  const hugeLocked = step(huge499, 1);
  assert.equal(hugeLocked.board[18][4], 4);
  assertInvariants(hugeLocked, { noFullRows: true });
});

// ---------- 6. 消行计分、行数与等级 ----------

const LINE_SCORES = [0, 100, 300, 500, 800];

// 用竖直 I（朝向 1，占第 5 列 4 行）在第 16..19 行补洞，构造恰好消除 cleared 行的落地局面。
function lineSetup(cleared, { seed = 5, lines = 0, score = 0, level, hold = "S", canHold = false } = {}) {
  const board = makeBoard();
  for (let j = 0; j < cleared; j += 1) setRow(board, 16 + j, 2, [5]);
  const actualLevel = level ?? 1 + Math.floor(lines / 10);
  return boardState(
    { type: "I", rotation: 1, x: 3, y: 16 },
    {
      seed,
      board,
      queue: ["O", "T", "J", "L", "S", "Z", "I"],
      lines,
      level: actualLevel,
      score,
      hold,
      canHold,
    },
  );
}

test("消 1/2/3/4 行分别按 100/300/500/800 * 当前等级计分并移除满行补空行", () => {
  for (const level of [1, 3]) {
    for (let cleared = 1; cleared <= 4; cleared += 1) {
      const initialLines = (level - 1) * 10;
      const initialScore = 42;
      const state = lineSetup(cleared, { lines: initialLines, score: initialScore });
      assertInvariants(state);
      const before = clone(state);
      const next = step(state, LOCK_DELAY_MS);
      assert.notEqual(next, state);
      assert.equal(next.status, "playing");
      assert.equal(
        next.score,
        initialScore + LINE_SCORES[cleared] * level,
        `等级 ${level} 消 ${cleared} 行得分`,
      );
      assert.equal(next.lines, initialLines + cleared);
      assert.equal(next.level, 1 + Math.floor(next.lines / 10));
      assert.equal(next.hold, "S", "锁定不改变 hold");
      assert.equal(next.canHold, true, "锁定后恢复暂存");
      assert.equal(next.gravityTimer, 0);
      assert.equal(next.lockTimer, 0);
      assert.equal(next.lockResets, 0);
      assert.deepEqual(next.active, { type: "O", rotation: 0, x: 4, y: 0 });

      const expectedBoard = makeBoard();
      for (let y = 16 + cleared; y < ROWS; y += 1) expectedBoard[y][5] = 1;
      assert.deepEqual(next.board, expectedBoard, `消 ${cleared} 行后的棋盘`);
      for (let y = 0; y < cleared; y += 1) {
        assert.ok(next.board[y].every((value) => value === 0), "顶部补空行");
      }
      assert.deepEqual(state, before, "输入 state 未被修改");
      assertInvariants(next, { noFullRows: true });
    }
  }
});

test("消行按消除前等级计分：lines=9 消 1 行得 100 升 2 级，lines=10 消 1 行得 200", () => {
  const atNine = lineSetup(1, { lines: 9, level: 1, score: 0 });
  const afterNine = step(atNine, LOCK_DELAY_MS);
  assert.equal(afterNine.score, 100, "升级发生在计分之后，用消除前 1 级计分");
  assert.equal(afterNine.lines, 10);
  assert.equal(afterNine.level, 2);
  assertInvariants(afterNine, { noFullRows: true });

  const atTen = lineSetup(1, { lines: 10, level: 2, score: 0 });
  const afterTen = step(atTen, LOCK_DELAY_MS);
  assert.equal(afterTen.score, 200);
  assert.equal(afterTen.lines, 11);
  assert.equal(afterTen.level, 2);
  assertInvariants(afterTen, { noFullRows: true });

  const fourAtNine = lineSetup(4, { lines: 9, level: 1, score: 0 });
  const afterFour = step(fourAtNine, LOCK_DELAY_MS);
  assert.equal(afterFour.score, 800, "4 行消除同样使用消除前 1 级");
  assert.equal(afterFour.lines, 13);
  assert.equal(afterFour.level, 2);
  assert.equal(afterFour.board.flat().filter(Boolean).length, 0, "4 行全消后棋盘为空");
  assertInvariants(afterFour, { noFullRows: true });
});

test("无满行锁定不加分、不增行数且保留已锁定方块", () => {
  const board = makeBoard();
  // 第 19 行缺 0、4、5 三格；O 填上 4、5 后仍缺 0，不构成满行。
  setRow(board, 19, 2, [0, 4, 5]);
  const state = boardState(
    { type: "O", rotation: 0, x: 4, y: 18 },
    { board, score: 7, lines: 0, level: 1, queue: ["T", "I", "J", "L", "S", "Z", "O"] },
  );
  assertInvariants(state);
  const next = step(state, LOCK_DELAY_MS);
  assert.equal(next.score, 7);
  assert.equal(next.lines, 0);
  assert.equal(next.level, 1);
  assert.equal(next.board[18][4], 4);
  assert.equal(next.board[18][5], 4);
  assert.equal(next.board[19][4], 4);
  assert.equal(next.board[19][5], 4);
  assert.equal(next.board[19][0], 0);
  assert.deepEqual(next.active, { type: "T", rotation: 0, x: 3, y: 0 });
  assertInvariants(next, { noFullRows: true });
});

// ---------- 7. Hold 暂存 ----------

test("hold 首次暂存：换入 queue[0]、canHold=false 并重置计时", () => {
  const board = makeBoard();
  board[19][0] = 2;
  const state = boardState(
    { type: "T", rotation: 1, x: 5, y: 7 },
    {
      board,
      queue: ["O", "I", "J"],
      hold: null,
      canHold: true,
      score: 20,
      gravityTimer: 45,
      lockTimer: 60,
      lockResets: 3,
    },
  );
  const before = clone(state);
  assertInvariants(state);
  const next = hold(state);
  assert.notEqual(next, state);
  assert.equal(next.hold, "T");
  assert.equal(next.canHold, false);
  assert.deepEqual(next.active, { type: "O", rotation: 0, x: 4, y: 0 });
  assert.deepEqual(next.queue.slice(0, 2), ["I", "J"]);
  assert.equal(next.queue.length, 9, "队列余 2 项不足 3，追加一整袋");
  assert.deepEqual([...next.queue.slice(2)].sort(), [...PIECE_TYPES].sort());
  assert.equal(next.gravityTimer, 0);
  assert.equal(next.lockTimer, 0);
  assert.equal(next.lockResets, 0);
  assert.equal(next.score, 20);
  assert.deepEqual(next.board, board);
  assert.equal(next.status, "playing");
  assert.deepEqual(state, before, "输入 state 未被修改");
  assertInvariants(next);

  const nonO = boardState(
    { type: "T", rotation: 2, x: 4, y: 5 },
    { queue: ["I", "O", "J", "L", "S", "Z"], hold: null, canHold: true },
  );
  assertInvariants(nonO);
  const heldNonO = hold(nonO);
  assert.deepEqual(heldNonO.active, { type: "I", rotation: 0, x: 3, y: 0 });
  assert.deepEqual(heldNonO.queue, ["O", "J", "L", "S", "Z"]);
  assert.equal(heldNonO.hold, "T");
  assert.equal(heldNonO.canHold, false);
  assertInvariants(heldNonO);
});

test("锁定后恢复暂存；非空 hold 交换并重置旋转/出生位置", () => {
  const state = boardState(
    { type: "O", rotation: 0, x: 4, y: 18 },
    {
      board: makeBoard(),
      queue: ["I", "J", "L", "S", "Z", "O"],
      hold: null,
      canHold: true,
      gravityTimer: 11,
      lockTimer: 22,
      lockResets: 3,
    },
  );
  assertInvariants(state);
  const held = hold(state);
  assert.equal(held.hold, "O");
  assert.equal(held.canHold, false);
  assert.deepEqual(held.active, { type: "I", rotation: 0, x: 3, y: 0 });
  assert.equal(hold(held), held, "canHold=false 时再次 hold 返回同引用");

  const dropped = hardDrop(held);
  assert.notEqual(dropped, held);
  assert.equal(dropped.score, 36);
  assert.equal(dropped.hold, "O");
  assert.equal(dropped.canHold, true, "锁定后恢复可暂存");
  assert.deepEqual(dropped.active, { type: "J", rotation: 0, x: 3, y: 0 });
  assert.equal(dropped.board[19][3], 1);
  assertInvariants(dropped, { noFullRows: true });

  const swapped = hold(dropped);
  assert.notEqual(swapped, dropped);
  assert.deepEqual(swapped.active, { type: "O", rotation: 0, x: 4, y: 0 });
  assert.equal(swapped.hold, "J");
  assert.equal(swapped.canHold, false);
  assert.deepEqual(swapped.queue, dropped.queue, "hold 非空时 queue 不变");
  assert.equal(swapped.score, 36);
  assert.deepEqual(swapped.board, dropped.board);
  assert.equal(swapped.gravityTimer, 0);
  assert.equal(swapped.lockTimer, 0);
  assert.equal(swapped.lockResets, 0);
  assert.equal(swapped.status, "playing");
  assertInvariants(swapped);
});

test("hold 非空时交换：新 active 为旧 hold，朝向与位置为出生态", () => {
  const board = makeBoard();
  board[19][0] = 3;
  const state = boardState(
    { type: "L", rotation: 2, x: 5, y: 6 },
    {
      board,
      hold: "S",
      canHold: true,
      queue: ["I", "O", "J", "L"],
      score: 15,
      gravityTimer: 30,
      lockTimer: 40,
      lockResets: 2,
    },
  );
  const before = clone(state);
  assertInvariants(state);
  const next = hold(state);
  assert.notEqual(next, state);
  assert.deepEqual(next.active, { type: "S", rotation: 0, x: 3, y: 0 });
  assert.equal(next.hold, "L");
  assert.equal(next.canHold, false);
  assert.deepEqual(next.queue, state.queue, "非空 hold 不改变 queue");
  assert.equal(next.score, 15);
  assert.deepEqual(next.board, board);
  assert.equal(next.gravityTimer, 0);
  assert.equal(next.lockTimer, 0);
  assert.equal(next.lockResets, 0);
  assert.deepEqual(state, before);
  assertInvariants(next);

  const oSwap = boardState(
    { type: "L", rotation: 2, x: 5, y: 6 },
    { hold: "O", canHold: true, queue: ["I", "O", "J", "L"] },
  );
  assertInvariants(oSwap);
  const oNext = hold(oSwap);
  assert.deepEqual(oNext.active, { type: "O", rotation: 0, x: 4, y: 0 });
  assert.equal(oNext.hold, "L");
  assert.deepEqual(oNext.queue, oSwap.queue);
  assertInvariants(oNext);
});

test("hold 新方块出生非法时进入 over 并保留计分、棋盘、hold 与 canHold", () => {
  const boardA = makeBoard();
  boardA[1][5] = 2;
  boardA[19][0] = 2;
  const stateA = boardState(
    { type: "T", rotation: 0, x: 3, y: 10 },
    {
      board: boardA,
      queue: ["O", "I", "J"],
      hold: null,
      canHold: true,
      score: 30,
      gravityTimer: 9,
      lockTimer: 9,
      lockResets: 2,
    },
  );
  assertInvariants(stateA);
  const overA = hold(stateA);
  assert.notEqual(overA, stateA);
  assert.equal(overA.status, "over");
  assert.equal(overA.active, null);
  assert.equal(overA.hold, "T");
  assert.equal(overA.canHold, false);
  assert.equal(overA.score, 30);
  assert.deepEqual(overA.board, boardA);
  assert.ok(overA.queue.length >= 3);
  assertInvariants(overA);

  const boardB = makeBoard();
  boardB[0][4] = 5;
  const stateB = boardState(
    { type: "L", rotation: 1, x: 5, y: 10 },
    {
      board: boardB,
      queue: ["I", "J", "L", "S", "Z", "O"],
      hold: "O",
      canHold: true,
      score: 18,
    },
  );
  assertInvariants(stateB);
  const overB = hold(stateB);
  assert.equal(overB.status, "over");
  assert.equal(overB.active, null);
  assert.equal(overB.hold, "L");
  assert.equal(overB.canHold, false);
  assert.equal(overB.score, 18);
  assert.deepEqual(overB.board, boardB);
  assert.deepEqual(overB.queue, stateB.queue);
  assertInvariants(overB);
});

// ---------- 8. 暂停状态机 ----------

test("togglePause 在 playing 与 paused 间切换并保留全部状态", () => {
  const board = makeBoard();
  board[19][0] = 2;
  const playingState = boardState(
    { type: "T", rotation: 1, x: 4, y: 5 },
    {
      board,
      queue: ["O", "S", "Z", "L", "J", "T"],
      hold: "I",
      canHold: false,
      score: 90,
      lines: 10,
      level: 2,
      gravityTimer: 123,
      lockTimer: 456,
      lockResets: 7,
    },
  );
  assertInvariants(playingState);
  const paused = togglePause(playingState);
  assert.notEqual(paused, playingState);
  assert.equal(paused.status, "paused");
  const expectedPaused = clone(playingState);
  expectedPaused.status = "paused";
  assert.deepEqual(paused, expectedPaused, "暂停保留 active、计时器与棋盘");
  assertInvariants(paused);

  const resumed = togglePause(paused);
  assert.notEqual(resumed, paused);
  assert.equal(resumed.status, "playing");
  assert.deepEqual(resumed, playingState, "继续后状态与暂停前一致");
  assertInvariants(resumed);
});

test("暂停时所有动作与 step 返回同引用且不推进时间", () => {
  const playingState = boardState(
    { type: "T", rotation: 0, x: 3, y: 4 },
    { gravityTimer: 200, lockTimer: 30, lockResets: 2, queue: ["I", "O", "J"] },
  );
  const paused = togglePause(playingState);
  const before = clone(paused);
  const actions = [
    ["move(-1)", (s) => move(s, -1)],
    ["move(1)", (s) => move(s, 1)],
    ["rotate(1)", (s) => rotate(s, 1)],
    ["rotate(-1)", (s) => rotate(s, -1)],
    ["softDrop", (s) => softDrop(s)],
    ["hardDrop", (s) => hardDrop(s)],
    ["hold", (s) => hold(s)],
    ["step(16)", (s) => step(s, 16)],
    ["step(1e6)", (s) => step(s, 1e6)],
  ];
  for (const [label, action] of actions) {
    assert.equal(action(paused), paused, `暂停时 ${label} 应返回原引用`);
  }
  assert.deepEqual(paused, before, "暂停期间状态不变");

  const ready = createGame(4);
  for (const [, action] of actions) assert.equal(action(ready), ready, "ready 下动作返回原引用");
  assert.equal(togglePause(ready), ready, "ready 下 togglePause 返回原引用");

  const over = { ...playing(5), status: "over", active: null };
  assertInvariants(over);
  for (const [, action] of actions) assert.equal(action(over), over, "over 下动作返回原引用");
  assert.equal(togglePause(over), over, "over 下 togglePause 返回原引用");
});

test("togglePause 保留计时器：暂停不消耗锁定延迟，继续后照常推进", () => {
  const grounded = boardState(
    { type: "O", rotation: 0, x: 4, y: 18 },
    { board: makeBoard(), lockTimer: 200, gravityTimer: 55 },
  );
  const paused = togglePause(grounded);
  assert.equal(step(paused, 10000), paused);
  const resumed = togglePause(paused);
  assert.equal(resumed.lockTimer, 200);
  assert.equal(resumed.gravityTimer, 55);
  const almost = step(resumed, 299);
  assert.equal(almost.status, "playing");
  assert.equal(almost.lockTimer, 499);
  const locked = step(almost, 1);
  assert.equal(locked.board[18][4], 4);
  assertInvariants(locked, { noFullRows: true });
});

// ---------- 9. 游戏结束 ----------

test("锁定后新方块出生点被占用时 status=over、active=null", () => {
  const board = makeBoard();
  board[0][4] = 2;
  board[1][5] = 3;
  const state = boardState(
    { type: "T", rotation: 0, x: 3, y: 18 },
    {
      board,
      queue: ["O", "I", "J", "L", "S", "Z", "T"],
      hold: "S",
      canHold: false,
      score: 40,
      lines: 0,
      level: 1,
      gravityTimer: 12,
      lockTimer: 0,
      lockResets: 2,
    },
  );
  assertInvariants(state);
  const before = clone(state);
  const over = step(state, LOCK_DELAY_MS);
  assert.notEqual(over, state);
  assert.equal(over.status, "over");
  assert.equal(over.active, null);
  assert.equal(over.score, 40);
  assert.equal(over.lines, 0);
  assert.equal(over.level, 1);
  assert.equal(over.hold, "S");
  assert.equal(over.canHold, true, "锁定后先恢复 canHold，再判定出生失败");
  assert.equal(over.gravityTimer, 0);
  assert.equal(over.lockTimer, 0);
  assert.equal(over.lockResets, 0);
  assert.deepEqual(over.queue, ["I", "J", "L", "S", "Z", "T"]);

  const expectedBoard = clone(board);
  expectedBoard[18][4] = 6;
  expectedBoard[19][3] = 6;
  expectedBoard[19][4] = 6;
  expectedBoard[19][5] = 6;
  assert.deepEqual(over.board, expectedBoard, "已锁定的方块保留在棋盘上");
  assert.deepEqual(state, before, "输入 state 未被修改");
  assertInvariants(over, { noFullRows: true });
});

test("over 状态拒绝所有动作，restart 可恢复新局", () => {
  const board = makeBoard();
  board[0][4] = 2;
  board[1][5] = 3;
  const state = boardState(
    { type: "T", rotation: 0, x: 3, y: 18 },
    { board, queue: ["O", "I", "J", "L", "S", "Z", "T"], score: 40 },
  );
  const over = step(state, LOCK_DELAY_MS);
  assert.equal(over.status, "over");
  const actions = [
    ["move(-1)", (s) => move(s, -1)],
    ["move(1)", (s) => move(s, 1)],
    ["rotate(1)", (s) => rotate(s, 1)],
    ["rotate(-1)", (s) => rotate(s, -1)],
    ["softDrop", (s) => softDrop(s)],
    ["hardDrop", (s) => hardDrop(s)],
    ["hold", (s) => hold(s)],
    ["step(16)", (s) => step(s, 16)],
    ["togglePause", (s) => togglePause(s)],
    ["start", (s) => start(s)],
  ];
  for (const [label, action] of actions) {
    assert.equal(action(over), over, `over 后 ${label} 应返回原引用`);
  }

  const recovered = restart(0x2468ace0);
  assert.notEqual(recovered, over);
  assert.equal(recovered.status, "playing");
  assert.ok(recovered.active);
  assert.equal(recovered.score, 0);
  assert.equal(recovered.lines, 0);
  assert.equal(recovered.level, 1);
  assert.equal(recovered.hold, null);
  assert.equal(recovered.canHold, true);
  assert.ok(recovered.board.flat().every((value) => value === 0));
  assert.deepEqual(recovered, start(createGame(0x2468ace0)));
  assertInvariants(recovered);
});

// ---------- 10. getGhostY ----------

function shapeCells(type, rotation) {
  const size = type === "I" ? 4 : type === "O" ? 2 : 3;
  let cells = SPAWN_CELLS[type].map(([x, y]) => ({ x, y }));
  for (let index = 0; index < rotation; index += 1) {
    cells = cells.map(({ x, y }) => ({ x: size - 1 - y, y: x }));
  }
  return cells;
}

// 用独立几何计算期望落点，不依赖引擎的 getCells/getGhostY。
function expectedGhostY(state) {
  if (!state || !state.active) return null;
  const { active } = state;
  const cells = shapeCells(active.type, active.rotation);
  let y = active.y;
  for (;;) {
    const nextY = y + 1;
    const legal = cells.every((cell) => {
      const nx = active.x + cell.x;
      const ny = nextY + cell.y;
      return nx >= 0 && nx < COLS && ny >= 0 && ny < ROWS && state.board[ny][nx] === 0;
    });
    if (!legal) return y;
    y = nextY;
  }
}

function assertGhostIsLowest(state, ghost) {
  const moved = { ...state, active: { ...state.active, y: ghost } };
  assertInvariants(moved);
  const cells = shapeCells(state.active.type, state.active.rotation);
  const blocked = cells.some((cell) => {
    const ny = ghost + 1 + cell.y;
    return ny >= ROWS || state.board[ny][state.active.x + cell.x] !== 0;
  });
  assert.ok(blocked, "ghost 再向下 1 格应非法");
}

test("getGhostY 空棋盘返回最低合法 y，悬空与贴地均正确", () => {
  for (const type of PIECE_TYPES) {
    for (let rotation = 0; rotation < 4; rotation += 1) {
      const x = type === "O" ? 4 : 3;
      const state = boardState({ type, rotation, x, y: 0 });
      assertInvariants(state);
      const before = clone(state);
      const ghost = getGhostY(state);
      assert.equal(ghost, expectedGhostY(state), `${type}/${rotation} 幽灵落点`);
      assert.ok(ghost >= state.active.y);
      assertGhostIsLowest(state, ghost);
      assert.deepEqual(state, before, "getGhostY 不修改 state");
    }
  }
  const o = boardState({ type: "O", rotation: 0, x: 4, y: 0 });
  assert.equal(getGhostY(o), 18);
  const tFlat = boardState({ type: "T", rotation: 0, x: 3, y: 0 });
  assert.equal(getGhostY(tFlat), 18);
  const tRight = boardState({ type: "T", rotation: 1, x: 3, y: 0 });
  assert.equal(getGhostY(tRight), 17);
  const iVertical = boardState({ type: "I", rotation: 1, x: 3, y: 0 });
  assert.equal(getGhostY(iVertical), 16);
  const iFlat = boardState({ type: "I", rotation: 2, x: 3, y: 0 });
  assert.equal(getGhostY(iFlat), 17);

  const groundedO = boardState({ type: "O", rotation: 0, x: 4, y: 18 });
  assertInvariants(groundedO);
  assert.equal(getGhostY(groundedO), groundedO.active.y);
  assert.equal(getGhostY(groundedO), 18);
  const groundedT = boardState({ type: "T", rotation: 1, x: 3, y: 17 });
  assertInvariants(groundedT);
  assert.equal(getGhostY(groundedT), groundedT.active.y);
  assert.equal(getGhostY(groundedT), 17);
});

test("getGhostY 正确受 board 阻挡并停在障碍上方", () => {
  const boardA = makeBoard();
  boardA[10][4] = 2;
  const branch = boardState({ type: "T", rotation: 0, x: 3, y: 0 }, { board: boardA });
  assertInvariants(branch);
  const ghostBranch = getGhostY(branch);
  assert.equal(ghostBranch, 8);
  assert.equal(ghostBranch, expectedGhostY(branch));
  assertGhostIsLowest(branch, ghostBranch);

  const boardSide = makeBoard();
  boardSide[10][0] = 2;
  const side = boardState({ type: "T", rotation: 0, x: 3, y: 0 }, { board: boardSide });
  assertInvariants(side);
  assert.equal(getGhostY(side), 18, "不在下落路径上的障碍不影响落点");
  assert.equal(getGhostY(side), expectedGhostY(side));

  const boardO = makeBoard();
  boardO[19][5] = 2;
  const oState = boardState({ type: "O", rotation: 0, x: 4, y: 0 }, { board: boardO });
  assertInvariants(oState);
  assert.equal(getGhostY(oState), 17);
  assertGhostIsLowest(oState, 17);

  const boardI = makeBoard();
  boardI[19][5] = 2;
  const iState = boardState({ type: "I", rotation: 1, x: 3, y: 0 }, { board: boardI });
  assertInvariants(iState);
  assert.equal(getGhostY(iState), 15);
  assertGhostIsLowest(iState, 15);

  const stacked = makeBoard();
  stacked[15][3] = 2;
  stacked[16][4] = 1;
  stacked[17][5] = 3;
  const stackState = boardState({ type: "T", rotation: 0, x: 3, y: 0 }, { board: stacked });
  assertInvariants(stackState);
  const before = clone(stackState);
  const ghostStack = getGhostY(stackState);
  assert.equal(ghostStack, 13);
  assert.equal(ghostStack, expectedGhostY(stackState));
  assertGhostIsLowest(stackState, ghostStack);
  assert.deepEqual(stackState, before, "getGhostY 不修改 state");
});

test("getGhostY 无 active 或非法 state 返回 null", () => {
  assert.equal(getGhostY(createGame(9)), null);
  assert.equal(getGhostY({ ...playing(9), status: "over", active: null }), null);
  assert.equal(getGhostY({ ...playing(9), active: null }), null);
  assert.equal(getGhostY(null), null);
  assert.equal(getGhostY(undefined), null);
  assert.equal(getGhostY({}), null);
});

// ---------- 11. 纯函数、不可变性与可序列化 ----------

test("deepFreeze 输入后所有动作不抛错且原状态保持不变", () => {
  let state = deepFreeze(restart(0x0badf00d));
  const operations = [
    ["move", (s) => move(s, -1)],
    ["rotate", (s) => rotate(s, 1)],
    ["softDrop", (s) => softDrop(s)],
    ["step", (s) => step(s, 100)],
    ["hold", (s) => hold(s)],
    ["rotate-ccw", (s) => rotate(s, -1)],
    ["hardDrop", (s) => hardDrop(s)],
    ["togglePause", (s) => togglePause(s)],
    ["step-paused", (s) => step(s, 100)],
    ["toggleResume", (s) => togglePause(s)],
    ["step-small", (s) => step(s, 30)],
    ["move-invalid", (s) => move(s, 0)],
  ];
  for (const [name, operation] of operations) {
    const before = clone(state);
    let next;
    assert.doesNotThrow(() => {
      next = operation(deepFreeze(state));
    }, `${name} 不得修改冻结输入`);
    assert.deepEqual(state, before, `${name} 后原 state 保持不变`);
    assert.ok(next && typeof next === "object");
    assertInvariants(next, { noFullRows: true });
    state = next;
  }

  const frozenReady = deepFreeze(createGame(0x0badf00d));
  const started = start(frozenReady);
  assert.equal(started.status, "playing");
  assertInvariants(started);
  const frozenPaused = deepFreeze(togglePause(started));
  const resumed = togglePause(frozenPaused);
  assert.equal(resumed.status, "playing");
  assertInvariants(resumed);
  assert.equal(getGhostY(deepFreeze(started)), expectedGhostY(started));
  assert.equal(getGhostY(deepFreeze(createGame(1))), null);
});

test("JSON 往返后的状态执行相同操作序列结果一致", () => {
  const script = [
    (s) => step(s, 500),
    (s) => move(s, -1),
    (s) => rotate(s, 1),
    (s) => softDrop(s),
    (s) => step(s, 1500),
    (s) => hold(s),
    (s) => move(s, 1),
    (s) => rotate(s, -1),
    (s) => hardDrop(s),
    (s) => step(s, 100),
    (s) => togglePause(s),
    (s) => togglePause(s),
    (s) => step(s, 300),
    (s) => softDrop(s),
    (s) => hardDrop(s),
  ];
  for (const seed of [1, 42, 0xfeedbeef]) {
    let direct = restart(seed);
    let viaJson = JSON.parse(JSON.stringify(restart(seed)));
    assert.deepEqual(viaJson, direct);
    for (let index = 0; index < script.length; index += 1) {
      const operation = script[index];
      direct = operation(direct);
      viaJson = operation(JSON.parse(JSON.stringify(viaJson)));
      assert.deepEqual(
        JSON.parse(JSON.stringify(viaJson)),
        JSON.parse(JSON.stringify(direct)),
        `seed=${seed} 第 ${index} 步 JSON 往返后结果不一致`,
      );
      assertInvariants(direct, { noFullRows: true });
      assertInvariants(viaJson, { noFullRows: true });
    }
  }
  const ready = createGame(2024);
  const readyRoundTrip = JSON.parse(JSON.stringify(ready));
  assert.deepEqual(start(readyRoundTrip), start(ready));
});

function assertPlainJson(value, path = "state") {
  if (value === null) return;
  const type = typeof value;
  if (type === "number") {
    assert.ok(Number.isFinite(value), `${path} 必须是有限数字`);
    return;
  }
  if (type === "string" || type === "boolean") return;
  assert.equal(type, "object", `${path} 类型非法：${type}`);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      assertPlainJson(value[index], `${path}[${index}]`);
    }
    return;
  }
  assert.equal(Object.getPrototypeOf(value), Object.prototype, `${path} 必须是普通对象`);
  for (const key of Object.keys(value)) {
    assertPlainJson(value[key], `${path}.${key}`);
  }
}

test("状态仅由普通可 JSON 序列化数据组成（无 Map/Set/class/undefined/函数）", () => {
  const ready = createGame(123);
  const active = playing(123);
  const paused = togglePause(active);
  const locked = hardDrop(boardState({ type: "O", rotation: 0, x: 4, y: 18 }));
  const over = { ...active, status: "over", active: null };
  for (const [label, state] of [
    ["ready", ready],
    ["playing", active],
    ["paused", paused],
    ["locked", locked],
    ["over", over],
  ]) {
    assertPlainJson(state, label);
    assert.deepEqual(JSON.parse(JSON.stringify(state)), state, `${label} JSON 往返无损`);
    assertInvariants(state, { noFullRows: label !== "over" });
  }
});

test("无操作与被拒绝动作严格返回原引用", () => {
  const state = playing(0x13579bdf);
  assert.equal(start(state), state);
  assert.equal(move(state, 0), state);
  assert.equal(move(state, 2), state);
  assert.equal(rotate(state, 0), state);
  assert.equal(rotate(state, 2), state);
  assert.equal(step(state, 0), state);
  assert.equal(step(state, -100), state);
  assert.equal(step(state, NaN), state);
  const parsed = JSON.parse(JSON.stringify(state));
  assert.equal(move(parsed, 0), parsed, "JSON 往返后的状态同样保持无操作同引用");

  const ready = createGame(77);
  assert.equal(togglePause(ready), ready);
  assert.equal(move(ready, 1), ready);
  assert.equal(hold(ready), ready);

  const holdLocked = boardState({ type: "T", rotation: 0, x: 3, y: 4 }, { canHold: false });
  assertInvariants(holdLocked);
  assert.equal(hold(holdLocked), holdLocked);

  const grounded = boardState({ type: "O", rotation: 0, x: 4, y: 18 });
  assertInvariants(grounded);
  assert.equal(softDrop(grounded), grounded);
  assert.equal(rotate(grounded, 1), grounded);

  const pawned = boardState({ type: "T", rotation: 0, x: 0, y: 0 });
  assertInvariants(pawned);
  assert.equal(move(pawned, -1), pawned);
});

// ---------- 12. 7-bag、确定性与属性测试 ----------

test("连放多块时流出顺序严格按 7-bag 分组，每组恰好 7 种", () => {
  const sortedPieces = [...PIECE_TYPES].sort();
  for (const seed of [0, 1, 42, 0x12345678, 0xdeadbeef, NaN]) {
    const started = start(createGame(seed));
    assertInvariants(started);
    assert.deepEqual(
      [started.active.type, ...started.queue.slice(0, 6)].sort(),
      sortedPieces,
      `seed=${String(seed)} 首袋由 active + 初始 queue 剩余 6 块组成`,
    );
    let state = started;
    const stream = [state.active.type];
    for (let index = 0; index < 34; index += 1) {
      assert.equal(state.board.flat().filter(Boolean).length, 0);
      const expectedNext = state.queue[0];
      const dropped = hardDrop(state);
      assert.notEqual(dropped, state);
      assert.equal(dropped.active.type, expectedNext, "下一块严格来自 queue[0]");
      assert.equal(dropped.status, "playing");
      assertInvariants(dropped, { noFullRows: true });
      stream.push(dropped.active.type);
      // 清空棋盘继续考察队列流出顺序（状态为普通对象，展开后仍是合法 playing 状态）。
      state = { ...dropped, board: makeBoard() };
      assertInvariants(state, { noFullRows: true });
    }
    assert.equal(stream.length, 35);
    for (let bag = 0; bag < 5; bag += 1) {
      const group = stream.slice(bag * 7, (bag + 1) * 7);
      assert.equal(group.length, 7);
      assert.deepEqual(
        [...group].sort(),
        sortedPieces,
        `seed=${String(seed)} 第 ${bag + 1} 袋应恰好含 7 种`,
      );
    }
  }
});

test("同一 seed 与相同操作序列产生完全一致的轨迹", () => {
  const script = [
    (s) => move(s, -1),
    (s) => rotate(s, 1),
    (s) => softDrop(s),
    (s) => step(s, 250),
    (s) => step(s, 300),
    (s) => rotate(s, -1),
    (s) => move(s, 1),
    (s) => hardDrop(s),
    (s) => hold(s),
    (s) => move(s, -1),
    (s) => step(s, 1700),
    (s) => rotate(s, 1),
    (s) => softDrop(s),
    (s) => hardDrop(s),
    (s) => togglePause(s),
    (s) => step(s, 1000),
    (s) => togglePause(s),
    (s) => move(s, 1),
    (s) => rotate(s, 1),
    (s) => hardDrop(s),
    (s) => hold(s),
    (s) => rotate(s, 1),
    (s) => hardDrop(s),
    (s) => step(s, 499),
    (s) => step(s, 1),
    (s) => move(s, -1),
    (s) => hardDrop(s),
    (s) => togglePause(s),
    (s) => togglePause(s),
    (s) => hardDrop(s),
    (s) => hold(s),
    (s) => hardDrop(s),
  ];
  const run = (seed) => {
    let state = restart(seed);
    const trace = [clone(state)];
    for (const operation of script) {
      const before = clone(state);
      const next = operation(state);
      assert.deepEqual(state, before, "操作不修改输入 state");
      assertInvariants(next, { noFullRows: true });
      state = next;
      trace.push(clone(state));
    }
    return trace;
  };
  for (const seed of [0, 42, 0xdeadbeef, -1, NaN, undefined]) {
    assert.deepEqual(run(seed), run(seed), `seed=${String(seed)} 重放一致`);
  }
  assert.deepEqual(run(NaN), run(0x9e3779b9), "非有限 seed 与默认种子一致");
  assert.deepEqual(run(-1), run(0xffffffff), "负数 seed 按 >>> 0 归一化");
});

test("属性测试：随机操作序列下不变量成立、原状态不可变且可重放", () => {
  const actions = [
    (s) => move(s, -1),
    (s) => move(s, 1),
    (s) => move(s, 0),
    (s) => move(s, 2),
    (s) => rotate(s, 1),
    (s) => rotate(s, -1),
    (s) => rotate(s, 0),
    (s) => softDrop(s),
    (s) => hardDrop(s),
    (s) => hold(s),
    (s) => togglePause(s),
    (s) => step(s, 0),
    (s) => step(s, 16),
    (s) => step(s, 100),
    (s) => step(s, 250),
    (s) => step(s, 500),
    (s) => step(s, 800),
    (s) => step(s, 2500),
    (s) => step(s, 100000),
    (s) => start(s),
  ];
  const run = (seed) => {
    let rng = seed >>> 0 || 1;
    const nextRandom = () => {
      rng ^= rng << 13;
      rng >>>= 0;
      rng ^= rng >>> 17;
      rng ^= rng << 5;
      rng >>>= 0;
      return rng;
    };
    let state = restart(seed ^ 0x9e3779b9);
    const trace = [];
    const stats = { playingSteps: 0, pausedSteps: 0, pauses: 0, resumes: 0, boardChanges: 0 };
    for (let stepIndex = 0; stepIndex < 120; stepIndex += 1) {
      if (state.status === "playing") stats.playingSteps += 1;
      else if (state.status === "paused") stats.pausedSteps += 1;
      if (state.status === "over" && nextRandom() % 4 === 0) {
        const restartSeed = nextRandom();
        state = restart(restartSeed);
        assert.equal(state.status, "playing");
      } else {
        // 暂停态自动恢复，避免随机序列长期困在 paused 而空转；暂停不变量由成对 togglePause 检验。
        const action =
          state.status === "paused" ? actions[10] : actions[nextRandom() % actions.length];
        const before = clone(state);
        const next = action(state);
        assert.deepEqual(state, before, `seed=${seed} step=${stepIndex} 输入 state 被修改`);
        if (state.status === "playing" && next.status === "paused") stats.pauses += 1;
        if (state.status === "paused" && next.status === "playing") stats.resumes += 1;
        if (next.board !== state.board) stats.boardChanges += 1;
        state = next;
      }
      assertInvariants(state, { noFullRows: true });
      if (stepIndex % 15 === 0) {
        assert.deepEqual(JSON.parse(JSON.stringify(state)), state, "状态可无损 JSON 往返");
      }
      trace.push(clone(state));
    }
    return { trace, stats };
  };
  for (const seed of [1, 7, 42, 0x12345678, 0xdeadbeef]) {
    const first = run(seed);
    const second = run(seed);
    assert.deepEqual(first.trace, second.trace, `seed=${seed} 属性序列可重放`);
    assert.equal(first.trace.length, 120);
    assert.ok(first.stats.playingSteps > first.stats.pausedSteps, `seed=${seed} 不应长期停在 paused: ${JSON.stringify(first.stats)}`);
    assert.ok(first.stats.pauses > 0, `seed=${seed} 应覆盖暂停转换: ${JSON.stringify(first.stats)}`);
    assert.ok(first.stats.resumes >= first.stats.pauses - 1, `seed=${seed} 暂停后应及时恢复: ${JSON.stringify(first.stats)}`);
    assert.ok(first.stats.boardChanges > 0, `seed=${seed} 应覆盖锁定写盘: ${JSON.stringify(first.stats)}`);
  }
});
