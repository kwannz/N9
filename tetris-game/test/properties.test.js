/**
 * 属性化测试：依据公开契约对俄罗斯方块引擎做确定性随机检验。
 * 职责：覆盖纯函数确定性、不可变性、状态不变量、同引用语义、7-bag、计分、锁定延迟与异常输入。
 * 边界：仅依赖 src/engine.js 的公开导出；零第三方依赖，不监听端口、不发起网络请求、不读取实现细节。
 * 核心不变量：内置 mulberry32 固定种子可复现；每条属性至少 200 组随机用例；失败即契约违背。
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as E from "../src/engine.js";

const COLS = 10;
const ROWS = 20;
const PIECE_TYPES = ["I", "J", "L", "O", "S", "T", "Z"];
const LOCK_DELAY_MS = 500;
const MAX_LOCK_RESETS = 15;
const CLEAR_POINTS = [0, 100, 300, 500, 800];
const VALID_DTS = [0.5, 1, 16, 16.67, 33, 50, 100, 166, 200, 250, 333, 499, 500, 501, 750, 1000, 1e6, 1e9];
const INVALID_DTS = [0, -0, -1, -500, NaN, Infinity, -Infinity];

// 独立于引擎实现的契约夹具：出生偏移、顺时针旋转公式与标准 SRS 踢墙表（y 向下）。
const BIRTH_OFFSETS = {
  J: [[0, 0], [0, 1], [1, 1], [2, 1]],
  L: [[2, 0], [0, 1], [1, 1], [2, 1]],
  S: [[1, 0], [2, 0], [0, 1], [1, 1]],
  T: [[1, 0], [0, 1], [1, 1], [2, 1]],
  Z: [[0, 0], [1, 0], [1, 1], [2, 1]],
  I: [[0, 1], [1, 1], [2, 1], [3, 1]],
  O: [[0, 0], [1, 0], [0, 1], [1, 1]],
};
const JLSTZ_KICKS = {
  "0->1": [[0, 0], [-1, 0], [-1, -1], [0, 2], [-1, 2]],
  "1->0": [[0, 0], [1, 0], [1, 1], [0, -2], [1, -2]],
  "1->2": [[0, 0], [1, 0], [1, 1], [0, -2], [1, -2]],
  "2->1": [[0, 0], [-1, 0], [-1, -1], [0, 2], [-1, 2]],
  "2->3": [[0, 0], [1, 0], [1, -1], [0, 2], [1, 2]],
  "3->2": [[0, 0], [-1, 0], [-1, 1], [0, -2], [-1, -2]],
  "3->0": [[0, 0], [-1, 0], [-1, 1], [0, -2], [-1, -2]],
  "0->3": [[0, 0], [1, 0], [1, -1], [0, 2], [1, 2]],
};
const I_KICKS = {
  "0->1": [[0, 0], [-2, 0], [1, 0], [-2, 1], [1, -2]],
  "1->0": [[0, 0], [2, 0], [-1, 0], [2, -1], [-1, 2]],
  "1->2": [[0, 0], [-1, 0], [2, 0], [-1, -2], [2, 1]],
  "2->1": [[0, 0], [1, 0], [-2, 0], [1, 2], [-2, -1]],
  "2->3": [[0, 0], [2, 0], [-1, 0], [2, -1], [-1, 2]],
  "3->2": [[0, 0], [-2, 0], [1, 0], [-2, 1], [1, -2]],
  "3->0": [[0, 0], [1, 0], [-2, 0], [1, 2], [-2, -1]],
  "0->3": [[0, 0], [-1, 0], [2, 0], [-1, -2], [2, 1]],
};

function contractCells(type, rotation) {
  const size = type === "I" ? 4 : type === "O" ? 2 : 3;
  let cells = BIRTH_OFFSETS[type].map(([x, y]) => ({ x, y }));
  for (let r = 0; r < rotation; r += 1) {
    cells = cells.map(({ x, y }) => ({ x: size - 1 - y, y: x }));
  }
  return cells;
}

function kickTableFor(type) {
  return type === "I" ? I_KICKS : type === "O" ? null : JLSTZ_KICKS;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng, maxExclusive) {
  return Math.floor(rng() * maxExclusive);
}

function pick(rng, list) {
  return list[randInt(rng, list.length)];
}

function randomSeed(rng) {
  return randInt(rng, 0x100000000) >>> 0;
}

function pickEdgeSeed(rng, index) {
  switch (index % 10) {
    case 0: return 0;
    case 1: return 0xffffffff;
    case 2: return -1;
    case 3: return 123456789.75;
    case 4: return NaN;
    case 5: return Infinity;
    case 6: return -Infinity;
    default: return randomSeed(rng);
  }
}

// 属性用例每 50 例保留 7 个固定边界种子，其余约 86% 为随机 uint32，避免 70% 用例挤在 4 个归一化种子上。
function pickSeed(rng, index) {
  const slot = index % 50;
  return slot < 7 ? pickEdgeSeed(rng, slot) : randomSeed(rng);
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function deepFreeze(value) {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertSameJson(actual, expected, message) {
  const left = JSON.stringify(actual);
  const right = JSON.stringify(expected);
  assert.equal(typeof left, "string", `${message}：实际结果不可 JSON 序列化`);
  assert.equal(left, right, message);
}

function isLegalPlacement(state, type, rotation, x, y) {
  const cells = E.getCells(type, rotation);
  if (!Array.isArray(cells) || cells.length !== 4) return false;
  return cells.every((cell) => {
    const nx = x + cell.x;
    const ny = y + cell.y;
    return Number.isInteger(nx) && Number.isInteger(ny) && nx >= 0 && nx < COLS
      && ny >= 0 && ny < ROWS && state.board[ny][nx] === 0;
  });
}

function canFall(state) {
  if (!state || !state.active) return false;
  const { type, rotation, x, y } = state.active;
  return isLegalPlacement(state, type, rotation, x, y + 1);
}

function dropDistance(state) {
  let distance = 0;
  const { type, rotation, x, y } = state.active;
  while (isLegalPlacement(state, type, rotation, x, y + distance + 1)) distance += 1;
  return distance;
}

function simulateHardDrop(state) {
  const { type, rotation, x, y } = state.active;
  const distance = dropDistance(state);
  const board = state.board.map((row) => row.slice());
  const value = PIECE_TYPES.indexOf(type) + 1;
  for (const cell of E.getCells(type, rotation)) {
    board[y + distance + cell.y][x + cell.x] = value;
  }
  const kept = board.filter((row) => row.some((v) => v === 0));
  const cleared = ROWS - kept.length;
  while (kept.length < ROWS) kept.unshift(new Array(COLS).fill(0));
  return { distance, cleared, board: kept };
}

function assertSerializableState(state, context) {
  assert.ok(isPlainObject(state), `${context}：返回值必须是普通对象`);
  const json = JSON.stringify(state);
  assert.equal(typeof json, "string", `${context}：返回值必须可 JSON 序列化`);
  assert.deepEqual(JSON.parse(json), state, `${context}：返回值必须无损 JSON 往返`);
}

function assertStateInvariants(state, context = "") {
  const at = context ? `[${context}] ` : "";
  assert.ok(isPlainObject(state), `${at}state 必须是普通对象`);
  for (const key of ["status", "board", "active", "queue", "hold", "canHold", "score", "lines", "level", "gravityTimer", "lockTimer", "lockResets", "rngState"]) {
    assert.ok(Object.hasOwn(state, key), `${at}缺少 state.${key}`);
  }
  assert.ok(["ready", "playing", "paused", "over"].includes(state.status), `${at}非法 status=${state.status}`);
  assert.ok(Array.isArray(state.board) && state.board.length === ROWS, `${at}board 必须为 ${ROWS} 行`);
  for (let y = 0; y < ROWS; y += 1) {
    const row = state.board[y];
    assert.ok(Array.isArray(row) && row.length === COLS, `${at}board[${y}] 必须为 ${COLS} 列`);
    for (let x = 0; x < COLS; x += 1) {
      const value = row[x];
      assert.ok(Number.isInteger(value) && value >= 0 && value <= 7, `${at}board[${y}][${x}] 非法值 ${value}`);
    }
    assert.ok(row.includes(0), `${at}board 第 ${y} 行存在未清除满行`);
  }
  if (state.status === "ready" || state.status === "over") {
    assert.equal(state.active, null, `${at}${state.status} 时 active 必须为 null`);
  }
  if (state.active !== null) {
    assert.ok(state.status === "playing" || state.status === "paused", `${at}active 非空时 status 必须为 playing/paused，实际 ${state.status}`);
    const active = state.active;
    assert.ok(isPlainObject(active), `${at}active 必须是普通对象`);
    assert.ok(PIECE_TYPES.includes(active.type), `${at}active.type 非法=${active.type}`);
    assert.ok(Number.isInteger(active.rotation) && active.rotation >= 0 && active.rotation <= 3, `${at}active.rotation 非法=${active.rotation}`);
    assert.ok(Number.isInteger(active.x) && Number.isInteger(active.y), `${at}active 坐标必须为整数`);
    const cells = E.getCells(active.type, active.rotation);
    assert.equal(cells.length, 4, `${at}active 必须恰好 4 格`);
    const seen = new Set();
    for (const cell of cells) {
      const nx = active.x + cell.x;
      const ny = active.y + cell.y;
      assert.ok(nx >= 0 && nx < COLS && ny >= 0 && ny < ROWS, `${at}active 格子越界 (${nx},${ny})`);
      assert.equal(state.board[ny][nx], 0, `${at}active 格子与 board 重叠 (${nx},${ny})`);
      seen.add(`${nx},${ny}`);
    }
    assert.equal(seen.size, 4, `${at}active 4 格不得重合`);
  }
  assert.ok(state.hold === null || PIECE_TYPES.includes(state.hold), `${at}hold 非法=${state.hold}`);
  assert.equal(typeof state.canHold, "boolean", `${at}canHold 必须为布尔`);
  assert.ok(Array.isArray(state.queue) && state.queue.length >= 3, `${at}queue 长度必须 >=3`);
  for (const type of state.queue) assert.ok(PIECE_TYPES.includes(type), `${at}queue 含非法类型 ${type}`);
  assert.ok(Number.isFinite(state.score) && state.score >= 0, `${at}score 必须非负有限`);
  assert.ok(Number.isInteger(state.lines) && state.lines >= 0, `${at}lines 必须非负整数`);
  assert.ok(Number.isInteger(state.level) && state.level >= 1, `${at}level 必须正整数`);
  assert.equal(state.level, 1 + Math.floor(state.lines / 10), `${at}level 必须等于 1+floor(lines/10)`);
  assert.ok(Number.isFinite(state.gravityTimer) && state.gravityTimer >= 0, `${at}gravityTimer 非法`);
  assert.ok(Number.isFinite(state.lockTimer) && state.lockTimer >= 0, `${at}lockTimer 非法`);
  assert.ok(Number.isInteger(state.lockResets) && state.lockResets >= 0 && state.lockResets <= MAX_LOCK_RESETS, `${at}lockResets 非法=${state.lockResets}`);
  assert.ok(Number.isInteger(state.rngState) && state.rngState >= 0 && state.rngState <= 0xffffffff, `${at}rngState 非法=${state.rngState}`);
  assert.deepEqual(cloneJson(state), state, `${at}state 必须可无损 JSON 往返`);
}

function applyAction(state, action) {
  switch (action.kind) {
    case "move": return E.move(state, action.dx);
    case "rotate": return E.rotate(state, action.dir);
    case "softDrop": return E.softDrop(state);
    case "hardDrop": return E.hardDrop(state);
    case "hold": return E.hold(state);
    case "step": return E.step(state, action.dt);
    case "togglePause": return E.togglePause(state);
    case "start": return E.start(state);
    case "restart": return E.restart(action.seed);
    default: throw new Error(`未知动作 ${action.kind}`);
  }
}

function actionLabel(action) {
  return JSON.stringify(action);
}

function randomPlayAction(rng) {
  const roll = rng();
  if (roll < 0.22) return { kind: "move", dx: pick(rng, [-1, 1]) };
  if (roll < 0.40) return { kind: "rotate", dir: pick(rng, [1, -1]) };
  if (roll < 0.52) return { kind: "softDrop" };
  if (roll < 0.68) return { kind: "hardDrop" };
  if (roll < 0.74) return { kind: "hold" };
  return { kind: "step", dt: pick(rng, VALID_DTS) };
}

function randomEdgeAction(rng) {
  const roll = rng();
  if (roll < 0.32) return { kind: "move", dx: pick(rng, [0, 2, -2, 0.5, -1.5, NaN, Infinity, -Infinity, 1e9]) };
  if (roll < 0.64) return { kind: "rotate", dir: pick(rng, [0, 2, -2, 1.5, NaN, Infinity, -Infinity]) };
  if (roll < 0.86) return { kind: "step", dt: pick(rng, INVALID_DTS) };
  if (roll < 0.94) return { kind: "start" };
  return { kind: "restart", seed: pickEdgeSeed(rng, randInt(rng, 10)) };
}

function buildSequence(rng, length, options = {}) {
  const { startWithReady = true } = options;
  const actions = [];
  if (startWithReady) {
    const readyNoops = randInt(rng, 3);
    for (let i = 0; i < readyNoops && actions.length < length; i += 1) actions.push(randomPlayAction(rng));
    if (actions.length < length) actions.push({ kind: "start" });
  }
  while (actions.length < length) {
    const roll = rng();
    if (roll < 0.04) {
      actions.push({ kind: "togglePause" }, { kind: "togglePause" });
    } else if (roll < 0.065) {
      actions.push({ kind: "start" });
    } else if (roll < 0.09) {
      actions.push({ kind: "restart", seed: pickSeed(rng, randInt(rng, 10)) });
    } else if (roll < 0.17) {
      actions.push(randomEdgeAction(rng));
    } else {
      actions.push(randomPlayAction(rng));
    }
  }
  return actions.slice(0, length);
}

function dropToGround(state) {
  let current = state;
  for (let guard = 0; guard < ROWS + 5; guard += 1) {
    const next = E.softDrop(current);
    if (next === current) return current;
    current = next;
  }
  throw new Error("softDrop 未能在限定步数内落地");
}

function makeGroundedState(seed, rng) {
  let state = E.start(E.createGame(seed));
  const preMoves = randInt(rng, 5);
  for (let i = 0; i < preMoves; i += 1) {
    state = rng() < 0.5 ? E.move(state, pick(rng, [-1, 1])) : E.rotate(state, pick(rng, [1, -1]));
  }
  return dropToGround(state);
}

function findActiveState(type, maxSeeds = 2000) {
  for (let s = 0; s < maxSeeds; s += 1) {
    const state = E.start(E.createGame(s * 97 + 1));
    if (state.active && state.active.type === type) return state;
  }
  throw new Error(`未能构造 active.type=${type} 的状态`);
}

function reachOver(seed = 1) {
  let state = E.start(E.createGame(seed));
  for (let i = 0; i < 200 && state.status === "playing"; i += 1) {
    state = E.hardDrop(state);
  }
  return state;
}

test("属性1a：相同 seed 与同一动作序列重放结果 JSON 完全一致", () => {
  for (let i = 0; i < 200; i += 1) {
    const seedRng = mulberry32(0x51ed270b ^ (i * 2654435761));
    const seed = pickSeed(seedRng, i);
    const rng = mulberry32(0x1234abcd + i * 7919);
    const actions = buildSequence(rng, 20 + randInt(rng, 55));
    const initialA = E.createGame(seed);
    const initialB = E.createGame(seed);
    assertSameJson(initialA, initialB, `createGame 不确定 seed=${seed} i=${i}`);
    let a = initialA;
    let b = initialB;
    for (let j = 0; j < actions.length; j += 1) {
      const action = actions[j];
      a = applyAction(a, action);
      b = applyAction(b, action);
      assertSameJson(a, b, `seed=${seed} 第 ${j} 步 ${actionLabel(action)} 重放不一致`);
    }
    const restartedA = E.restart(seed);
    const restartedB = E.restart(seed);
    assertSameJson(restartedA, restartedB, `restart 不确定 seed=${seed}`);
    assertSameJson(restartedA, E.start(E.createGame(seed)), `restart 应等价 start(createGame(seed)) seed=${seed}`);
    assert.notEqual(restartedA, restartedB, "restart 必须每次返回新对象");
  }
});

test("属性1b：JSON 往返状态与原状态执行后续动作结果一致", () => {
  for (let i = 0; i < 200; i += 1) {
    const seedRng = mulberry32(0x7f4a7c15 ^ (i * 40503 + 17));
    const seed = pickSeed(seedRng, i);
    const rng = mulberry32(0x9e3779b9 ^ (i * 2246822519));
    let base = E.start(E.createGame(seed));
    const prefix = buildSequence(rng, 5 + randInt(rng, 30), { startWithReady: false });
    for (const action of prefix) base = applyAction(base, action);
    assertStateInvariants(base, `往返前缀 seed=${seed} i=${i}`);
    const roundtripped = cloneJson(base);
    assertSameJson(roundtripped, base, `JSON 往返应无损 seed=${seed} i=${i}`);
    const tail = buildSequence(rng, 25 + randInt(rng, 35), { startWithReady: false });
    let original = base;
    let viaJson = roundtripped;
    for (let j = 0; j < tail.length; j += 1) {
      const action = tail[j];
      original = applyAction(original, action);
      viaJson = applyAction(viaJson, action);
      assertSameJson(original, viaJson, `seed=${seed} JSON 往返后第 ${j} 步 ${actionLabel(action)} 不一致`);
    }
    assertSameJson(cloneJson(original), original, `结果 JSON 往返应无损 seed=${seed} i=${i}`);
  }
});

test("属性2：任意动作不修改输入状态且返回可序列化状态", () => {
  for (let i = 0; i < 220; i += 1) {
    const rng = mulberry32(0x2f6e2b1 + i * 104729);
    const seed = pickSeed(rng, i);
    let prepared = E.createGame(seed);
    const buildActions = buildSequence(rng, 30 + randInt(rng, 40));
    for (const action of buildActions) prepared = applyAction(prepared, action);
    assertStateInvariants(prepared, `属性2 准备状态 i=${i} seed=${seed}`);
    const action = i % 3 === 0 ? randomEdgeAction(rng) : randomPlayAction(rng);
    const snapshotJson = JSON.stringify(prepared);
    const frozen = deepFreeze(JSON.parse(snapshotJson));
    const frozenBefore = JSON.stringify(frozen);
    const result = applyAction(frozen, action);
    assert.equal(JSON.stringify(frozen), frozenBefore, `i=${i} ${actionLabel(action)} 修改了输入 state`);
    assert.deepEqual(frozen, JSON.parse(snapshotJson), `i=${i} ${actionLabel(action)} 改变了冻结输入内容`);
    assert.ok(Object.isFrozen(frozen), `i=${i} 输入必须保持冻结`);
    assertSerializableState(result, `属性2 i=${i} ${actionLabel(action)}`);
    assertStateInvariants(result, `属性2 i=${i} seed=${seed} ${actionLabel(action)}`);
    assertSameJson(result, applyAction(prepared, action), `i=${i} 冻结输入与非冻结输入结果不一致`);
  }
});

test("属性3：任意随机操作序列每一步后状态不变量成立", () => {
  let checkedSteps = 0;
  for (let i = 0; i < 200; i += 1) {
    const rng = mulberry32(0x51f15e + i * 2654435761);
    const seed = pickSeed(rng, i);
    let state = E.createGame(seed);
    assertStateInvariants(state, `属性3 初始 ready i=${i} seed=${seed}`);
    const actions = buildSequence(rng, 100 + randInt(rng, 40));
    for (let j = 0; j < actions.length; j += 1) {
      const action = actions[j];
      state = applyAction(state, action);
      checkedSteps += 1;
      assertStateInvariants(state, `属性3 i=${i} seed=${seed} 第${j}步 ${actionLabel(action)}`);
    }
  }
  assert.ok(checkedSteps >= 200 * 100, `检查步数不足: ${checkedSteps}`);
});

function normalizePlaying(state, seed) {
  let current = state;
  if (current.status === "ready") current = E.start(current);
  if (current.status === "paused") current = E.togglePause(current);
  if (current.status === "over") current = E.restart(seed);
  return current;
}

test("属性4a：非 playing、O 旋转、非法参数与 dt<=0 返回原引用", () => {
  const o = findActiveState("O");
  assert.strictEqual(E.rotate(o, 1), o, "O 顺时针旋转必须返回原引用");
  assert.strictEqual(E.rotate(o, -1), o, "O 逆时针旋转必须返回原引用");
  for (let i = 0; i < 200; i += 1) {
    const rng = mulberry32(0x4a4a4a + i * 65537);
    const seed = pickSeed(rng, i);
    const ready = E.createGame(seed);
    assert.strictEqual(ready.status, "ready");
    assert.strictEqual(E.move(ready, 1), ready);
    assert.strictEqual(E.move(ready, -1), ready);
    assert.strictEqual(E.rotate(ready, 1), ready);
    assert.strictEqual(E.rotate(ready, -1), ready);
    assert.strictEqual(E.softDrop(ready), ready);
    assert.strictEqual(E.hardDrop(ready), ready);
    assert.strictEqual(E.hold(ready), ready);
    assert.strictEqual(E.step(ready, pick(rng, [1, 16, 500, 1e9])), ready);
    assert.strictEqual(E.step(ready, pick(rng, INVALID_DTS)), ready);
    assert.strictEqual(E.togglePause(ready), ready);

    let playing = E.start(ready);
    assert.notEqual(playing, ready, "start 有效时必须返回新对象");
    assert.equal(playing.status, "playing");
    const pre = buildSequence(rng, randInt(rng, 15), { startWithReady: false });
    for (const action of pre) playing = applyAction(playing, action);
    playing = normalizePlaying(playing, seed);
    assert.equal(playing.status, "playing");

    const badDx = pick(rng, [0, 2, -2, 0.5, -0.5, 1.0000001, NaN, Infinity, -Infinity, 1e9]);
    assert.strictEqual(E.move(playing, badDx), playing, `非法 dx=${String(badDx)} 必须返回原引用`);
    const badDir = pick(rng, [0, 2, -2, 1.5, -0.5, NaN, Infinity, -Infinity, 1e9]);
    assert.strictEqual(E.rotate(playing, badDir), playing, `非法 dir=${String(badDir)} 必须返回原引用`);
    for (const dt of INVALID_DTS) {
      assert.strictEqual(E.step(playing, dt), playing, `dt=${String(dt)} 必须返回原引用`);
    }

    const paused = E.togglePause(playing);
    assert.notEqual(paused, playing, "playing->paused 必须返回新对象");
    assert.equal(paused.status, "paused");
    assert.strictEqual(E.move(paused, 1), paused);
    assert.strictEqual(E.move(paused, -1), paused);
    assert.strictEqual(E.rotate(paused, 1), paused);
    assert.strictEqual(E.rotate(paused, -1), paused);
    assert.strictEqual(E.softDrop(paused), paused);
    assert.strictEqual(E.hardDrop(paused), paused);
    assert.strictEqual(E.hold(paused), paused);
    for (const dt of [1, 16, 500, 1e9, ...INVALID_DTS]) {
      assert.strictEqual(E.step(paused, dt), paused, `paused 状态 step(${String(dt)}) 必须返回原引用`);
    }
    assert.strictEqual(E.start(paused), paused);
    const resumed = E.togglePause(paused);
    assert.notEqual(resumed, paused, "paused->playing 必须返回新对象");
    assert.equal(resumed.status, "playing");
    assertSameJson(resumed, playing, "暂停后恢复必须保持 JSON 状态不变");

    const over = reachOver(randomSeed(rng));
    assert.equal(over.status, "over", "不断硬降堆叠应触发 over");
    assert.equal(over.active, null);
    assert.strictEqual(E.move(over, 1), over);
    assert.strictEqual(E.move(over, -1), over);
    assert.strictEqual(E.rotate(over, 1), over);
    assert.strictEqual(E.rotate(over, -1), over);
    assert.strictEqual(E.softDrop(over), over);
    assert.strictEqual(E.hardDrop(over), over);
    assert.strictEqual(E.hold(over), over);
    assert.strictEqual(E.step(over, 16), over);
    assert.strictEqual(E.step(over, 500), over);
    assert.strictEqual(E.togglePause(over), over);
    assert.strictEqual(E.start(over), over);
    const restarted = E.restart(seed);
    assert.notEqual(restarted, over, "restart 必须返回新对象");
    assert.equal(restarted.status, "playing");
  }
});

test("属性4b：移动/软降/阻挡/Hold 冷却/O 旋转严格遵守同引用语义", () => {
  for (let i = 0; i < 200; i += 1) {
    const rng = mulberry32(0x4b4b4b ^ (i * 99991));
    const seed = pickSeed(rng, i);
    let state = E.start(E.createGame(seed));
    const pre = buildSequence(rng, randInt(rng, 22), { startWithReady: false });
    for (const action of pre) state = applyAction(state, action);
    state = normalizePlaying(state, seed);
    assert.equal(state.status, "playing");
    assert.ok(state.active, "playing 状态应存在 active");
    const active = state.active;
    if (active.type === "O") {
      assert.strictEqual(E.rotate(state, 1), state);
      assert.strictEqual(E.rotate(state, -1), state);
    }

    for (const dx of [-1, 1]) {
      const next = E.move(state, dx);
      const legal = isLegalPlacement(state, active.type, active.rotation, active.x + dx, active.y);
      if (legal) {
        assert.notEqual(next, state, `dx=${dx} 合法移动必须产生新状态`);
        assert.equal(next.active.x, active.x + dx);
        assert.equal(next.active.y, active.y);
        assert.equal(next.active.rotation, active.rotation);
        assert.equal(next.active.type, active.type);
      } else {
        assert.strictEqual(next, state, `dx=${dx} 被阻挡移动必须返回原引用`);
      }
    }

    const canDown = canFall(state);
    const soft = E.softDrop(state);
    if (canDown) {
      assert.notEqual(soft, state, "成功软降必须产生新状态");
      assert.equal(soft.active.y, active.y + 1);
      assert.equal(soft.score, state.score + 1);
      assert.equal(soft.gravityTimer, 0);
      assert.equal(soft.lockTimer, 0);
      assert.equal(soft.lockResets, 0);
    } else {
      assert.strictEqual(soft, state, "被阻挡软降必须返回原引用");
    }

    if (state.canHold) {
      const held = E.hold(state);
      assert.notEqual(held, state, "canHold=true 时 hold 必须产生新状态");
      assert.equal(held.canHold, false);
      if (held.status === "playing") {
        assert.strictEqual(E.hold(held), held, "canHold=false 的 hold 必须返回原引用");
      } else {
        assert.equal(held.status, "over");
        assert.strictEqual(E.hold(held), held, "over 状态 hold 必须返回原引用");
      }
    } else {
      assert.strictEqual(E.hold(state), state, "canHold=false 的 hold 必须返回原引用");
    }

    assert.strictEqual(E.start(state), state, "非 ready 的 start 必须返回原引用");
    const paused = E.togglePause(state);
    assert.notEqual(paused, state);
    assert.equal(paused.status, "paused");
    const resumed = E.togglePause(paused);
    assert.notEqual(resumed, paused);
    assertSameJson(resumed, state, "togglePause 两次后状态 JSON 必须一致");

    const grounded = makeGroundedState(seed, rng);
    assert.equal(grounded.status, "playing");
    assert.ok(!canFall(grounded), "softDrop 直至不动后必须处于落地状态");
    assert.strictEqual(E.softDrop(grounded), grounded, "落地后软降必须返回原引用");

    let wall = grounded;
    let moved = true;
    let guard = 0;
    while (moved && guard < 12) {
      const next = E.move(wall, -1);
      moved = next !== wall;
      wall = next;
      guard += 1;
    }
    assert.strictEqual(E.move(wall, -1), wall, "靠左墙被阻挡时移动必须返回原引用");
  }
});

function emptyBoard() {
  return Array.from({ length: ROWS }, () => new Array(COLS).fill(0));
}

function collectBagStream(seed, count) {
  const ready = E.createGame(seed);
  let state = E.start(ready);
  const pieces = [];
  for (let turn = 0; turn < count; turn += 1) {
    assert.equal(state.status, "playing", `7-bag 流第 ${turn} 块应为 playing seed=${seed}`);
    assert.ok(state.active, `7-bag 流第 ${turn} 块缺少 active seed=${seed}`);
    pieces.push(state.active.type);
    state = E.hardDrop(state);
    assert.ok(state.queue.length >= 3, `锁定后 queue 长度应 >=3 seed=${seed} turn=${turn}`);
    const next = cloneJson(state);
    next.board = emptyBoard();
    state = next;
  }
  return { ready, pieces, finalState: state };
}

test("属性5：7-bag 洗牌排列、对齐满袋与相同 seed 序列一致", () => {
  const sortedTypes = PIECE_TYPES.slice().sort();
  for (let i = 0; i < 200; i += 1) {
    const rng = mulberry32(0x7ba6 + i * 2654435761);
    const seed = pickSeed(rng, i);
    const count = 35;
    const first = collectBagStream(seed, count);
    assert.equal(first.ready.queue.length, 7, `初始 queue 必须恰好 7 个 seed=${seed}`);
    assert.deepEqual(first.ready.queue.slice().sort(), sortedTypes, `初始 queue 必须是 7 种各一次 seed=${seed}`);
    assert.equal(first.pieces.length, count);
    for (let bag = 0; bag * 7 < count; bag += 1) {
      const chunk = first.pieces.slice(bag * 7, bag * 7 + 7);
      assert.equal(chunk.length, 7, `第 ${bag} 袋长度应为 7 seed=${seed}`);
      assert.deepEqual(chunk.slice().sort(), sortedTypes, `第 ${bag} 袋必须为 7 种各一次 seed=${seed}`);
    }
    assert.deepEqual(first.pieces.slice(0, 7), first.ready.queue, `首袋流出顺序应等于初始 queue seed=${seed}`);

    const second = collectBagStream(seed, count);
    assert.deepEqual(second.pieces, first.pieces, `相同 seed 的 7-bag 序列应一致 seed=${seed}`);
    assertSameJson(second.finalState, first.finalState, `相同 seed 的最终状态应一致 seed=${seed}`);
  }
});

test("属性5b：rngState 仅在补袋时推进，连续 7-bag 不冻结", () => {
  const sortedTypes = PIECE_TYPES.slice().sort();
  let refillCount = 0;
  for (let i = 0; i < 200; i += 1) {
    const rng = mulberry32(0x5b0b ^ (i * 2654435761));
    const seed = pickSeed(rng, i);
    const ready = E.createGame(seed);
    let state = E.start(ready);
    assert.equal(state.rngState, ready.rngState, "start 未触发补袋时不应消耗随机状态");
    assert.equal(state.queue.length, ready.queue.length - 1);
    const pieces = [state.active.type];
    for (let turn = 0; turn < 21; turn += 1) {
      const before = state;
      const qLen = before.queue.length;
      assert.ok(qLen >= 3 && qLen <= 9, `queue 长度应在 3..9 i=${i} turn=${turn} 实际=${qLen}`);
      const next = E.hardDrop(before);
      assert.notEqual(next, before, "hardDrop 必须产生新状态");
      assert.equal(next.active.type, before.queue[0], "下一块必须来自补袋前的 queue[0]");
      if (qLen === 3) {
        refillCount += 1;
        assert.equal(next.queue.length, 9, "取出后不足 3 项应恰好追加一袋 7 项，总长回到 9");
        assert.notEqual(next.rngState, before.rngState, "每次补袋必须推进 rngState");
      } else {
        assert.equal(next.queue.length, qLen - 1, "未补袋时 queue 只应减少 1 项");
        assert.equal(next.rngState, before.rngState, "未补袋不得改变 rngState");
      }
      assertStateInvariants(next, `属性5b i=${i} turn=${turn}`);
      pieces.push(next.active.type);
      state = { ...cloneJson(next), board: emptyBoard() };
    }
    assert.equal(pieces.length, 22);
    const bagOrders = [];
    for (let bag = 0; bag < 3; bag += 1) {
      const chunk = pieces.slice(bag * 7, bag * 7 + 7);
      assert.deepEqual(chunk.slice().sort(), sortedTypes, `第 ${bag} 袋必须为 7 种各一次 seed=${seed}`);
      bagOrders.push(chunk.join(""));
    }
    assert.ok(
      new Set(bagOrders).size > 1,
      `连续 3 袋不得完全相同（rng 冻结）seed=${seed} orders=${bagOrders.join("|")}`,
    );
  }
  assert.ok(refillCount > 0, "属性5b 应实际触发补袋");

  for (const seed of [0, 1, 42, 0xdeadbeef]) {
    const state = E.start(E.createGame(seed));
    const rngState = state.rngState;
    for (const next of [
      E.move(state, -1),
      E.move(state, 1),
      E.rotate(state, 1),
      E.rotate(state, -1),
      E.softDrop(state),
      E.step(state, 16),
      E.togglePause(state),
    ]) {
      assert.equal(next.rngState, rngState, "不消耗队列的动作不得改变 rngState");
    }
  }
});

test("属性6a：分数与行数单调不减（restart 除外），softDrop 成功恰好 +1", () => {
  let softSuccessCount = 0;
  for (let i = 0; i < 200; i += 1) {
    const rng = mulberry32(0x6a0 + i * 104729);
    const seed = pickSeed(rng, i);
    let state = E.createGame(seed);
    const actions = buildSequence(rng, 120);
    for (let j = 0; j < actions.length; j += 1) {
      const action = actions[j];
      const next = applyAction(state, action);
      assert.equal(next.level, 1 + Math.floor(next.lines / 10), `level 公式失效 i=${i} 步=${j}`);
      if (action.kind === "restart") {
        assert.notEqual(next, state, "restart 必须返回新对象");
        assert.equal(next.status, "playing");
        assert.equal(next.score, 0);
        assert.equal(next.lines, 0);
        assert.equal(next.level, 1);
      } else {
        assert.ok(Number.isFinite(next.score) && next.score >= 0, `score 非法 i=${i} 步=${j}`);
        assert.ok(Number.isInteger(next.lines) && next.lines >= 0, `lines 非法 i=${i} 步=${j}`);
        assert.ok(next.score >= state.score, `score 回退 i=${i} 步=${j} ${actionLabel(action)}`);
        assert.ok(next.lines >= state.lines, `lines 回退 i=${i} 步=${j} ${actionLabel(action)}`);
      }
      if (action.kind === "softDrop" && state.status === "playing" && state.active) {
        if (canFall(state)) {
          softSuccessCount += 1;
          assert.notEqual(next, state, "成功软降必须返回新状态");
          assert.equal(next.score, state.score + 1, `softDrop 应恰好 +1 i=${i} 步=${j}`);
          assert.equal(next.active.y, state.active.y + 1, "softDrop 应恰好下移一格");
          assert.equal(next.lines, state.lines, "softDrop 不应改变 lines");
          assert.equal(next.level, state.level, "softDrop 不应改变 level");
          assert.equal(next.gravityTimer, 0, "softDrop 后 gravityTimer 应清零");
          assert.equal(next.lockTimer, 0, "softDrop 后 lockTimer 应清零");
          assert.equal(next.lockResets, 0, "softDrop 后 lockResets 应清零");
        } else {
          assert.strictEqual(next, state, "不能下移时 softDrop 必须返回原引用");
        }
      }
      state = next;
    }
  }
  assert.ok(softSuccessCount >= 200, `softDrop 成功样本不足: ${softSuccessCount}`);
});

function makeStatePlaying(seed, rng) {
  if (rng() < 0.2) return makeGroundedState(seed, rng);
  let state = E.start(E.createGame(seed));
  const pre = buildSequence(rng, 8 + randInt(rng, 40), { startWithReady: false });
  for (const action of pre) state = applyAction(state, action);
  return normalizePlaying(state, seed);
}

function makeLineClearState({ cleared, linesBefore, holeX, seed, score, hold, canHold, fill }) {
  const state = cloneJson(E.start(E.createGame(seed)));
  state.board = emptyBoard();
  for (let y = ROWS - cleared; y < ROWS; y += 1) {
    for (let x = 0; x < COLS; x += 1) {
      if (x !== holeX) state.board[y][x] = fill(x, y);
    }
  }
  state.active = { type: "I", rotation: 1, x: holeX - 2, y: ROWS - 4 };
  state.status = "playing";
  state.score = score;
  state.lines = linesBefore;
  state.level = 1 + Math.floor(linesBefore / 10);
  state.gravityTimer = 0;
  state.lockTimer = 0;
  state.lockResets = 0;
  state.hold = hold;
  state.canHold = canHold;
  return state;
}

test("属性6b：hardDrop 计分、消行、等级与队列推进严格匹配契约", () => {
  let zeroDistanceCount = 0;
  for (let i = 0; i < 200; i += 1) {
    const rng = mulberry32(0x6b0b ^ (i * 104729));
    const seed = pickSeed(rng, i);
    const before = makeStatePlaying(seed, rng);
    assert.equal(before.status, "playing");
    assert.ok(before.active, `hardDrop 前应有 active i=${i}`);
    const expected = simulateHardDrop(before);
    if (expected.distance === 0) zeroDistanceCount += 1;
    const nextType = before.queue[0];
    const result = E.hardDrop(before);
    assert.notEqual(result, before, "hardDrop 必须返回新状态");
    assertStateInvariants(result, `hardDrop i=${i} seed=${seed}`);
    assert.deepEqual(result.board, expected.board, `hardDrop 棋盘不符 i=${i}`);
    assert.equal(result.score, before.score + 2 * expected.distance + CLEAR_POINTS[expected.cleared] * before.level, `hardDrop 分数不符 i=${i} d=${expected.distance} c=${expected.cleared}`);
    assert.equal(result.lines, before.lines + expected.cleared, `hardDrop lines 不符 i=${i}`);
    assert.equal(result.level, 1 + Math.floor((before.lines + expected.cleared) / 10), `hardDrop level 不符 i=${i}`);
    assert.equal(result.gravityTimer, 0, "hardDrop 后 gravityTimer 应清零");
    assert.equal(result.lockTimer, 0, "hardDrop 后 lockTimer 应清零");
    assert.equal(result.lockResets, 0, "hardDrop 后 lockResets 应清零");
    assert.equal(result.hold, before.hold, "锁定不应改变 hold");
    assert.equal(result.canHold, true, "锁定后 canHold 应恢复为 true");
    assert.ok(result.queue.length >= 3, "锁定后 queue 长度应 >=3");
    assert.deepEqual(result.queue.slice(0, before.queue.length - 1), before.queue.slice(1), `锁定应弹出 queue[0] 并仅尾部补充 i=${i}`);
    if (result.status === "over") {
      assert.equal(result.active, null, "over 时 active 必须为 null");
    } else {
      assert.equal(result.status, "playing");
      assert.ok(result.active, "spawn 合法时应有新 active");
      assert.equal(result.active.type, nextType, "下一块应来自锁定前 queue[0]");
      assert.equal(result.active.rotation, 0, "新块应为 rotation=0");
      assert.equal(result.active.x, nextType === "O" ? 4 : 3, "新块出生 x 不符");
      assert.equal(result.active.y, 0, "新块出生 y 应为 0");
    }
  }
  assert.ok(zeroDistanceCount > 0, "随机样本应覆盖 distance=0 的硬降");
});

test("属性6c：随机 200 组 1~4 行消除的计分、等级与升级后重力间隔正确", () => {
  const clearedCounts = [0, 0, 0, 0, 0];
  let levelUpCount = 0;
  for (let i = 0; i < 200; i += 1) {
    const rng = mulberry32(0x6c0 ^ (i * 2654435761));
    const seed = pickSeed(rng, i);
    const cleared = (i % 4) + 1;
    const boundaryLines = [0, 9, 10, 19, 25][Math.floor(i / 4) % 5];
    const linesBefore =
      i < 20
        ? boundaryLines
        : rng() < 0.5
          ? pick(rng, [0, 9, 10, 19, 25, 30, 39])
          : randInt(rng, 45);
    const holeX = randInt(rng, COLS);
    const scoreBefore = randInt(rng, 1000);
    const hold = rng() < 0.5 ? null : pick(rng, PIECE_TYPES);
    const canHold = rng() < 0.5;
    const fill = () => 1 + randInt(rng, 7);
    const before = makeLineClearState({
      cleared,
      linesBefore,
      holeX,
      seed,
      score: scoreBefore,
      hold,
      canHold,
      fill,
    });
    assertStateInvariants(before, `消行夹具 i=${i} cleared=${cleared} linesBefore=${linesBefore}`);
    const expected = simulateHardDrop(before);
    assert.equal(expected.distance, 0, "消行夹具应已落地");
    assert.equal(expected.cleared, cleared, "消行夹具的满行数应与构造一致");
    const result = E.hardDrop(before);
    assert.notEqual(result, before, "消行硬降必须产生新状态");
    assertStateInvariants(result, `消行结果 i=${i} cleared=${cleared} linesBefore=${linesBefore}`);
    assert.deepEqual(result.board, expected.board, `消行棋盘不符 i=${i} cleared=${cleared}`);
    assert.equal(result.lines, linesBefore + cleared, `lines 增量不符 i=${i} cleared=${cleared}`);
    assert.equal(result.level, 1 + Math.floor((linesBefore + cleared) / 10), `等级公式不符 i=${i} cleared=${cleared}`);
    assert.equal(
      result.score,
      scoreBefore + CLEAR_POINTS[cleared] * before.level,
      `消行分应使用消除前等级倍率 i=${i} cleared=${cleared} linesBefore=${linesBefore}`,
    );
    assert.equal(result.canHold, true, "锁定后 canHold 应为 true");
    assert.equal(result.hold, hold, "锁定不应改变 hold");
    assert.equal(result.status, "playing");
    assert.equal(result.active.type, before.queue[0], "消行后应取 queue[0] 为新 active");
    assert.equal(result.active.rotation, 0);
    assert.equal(result.active.y, 0);
    assert.equal(result.active.x, before.queue[0] === "O" ? 4 : 3);
    assert.equal(result.gravityTimer, 0);
    assert.equal(result.lockTimer, 0);
    assert.equal(result.lockResets, 0);
    if (result.level > before.level) levelUpCount += 1;
    clearedCounts[cleared] += 1;

    const stepLocked = E.step(before, LOCK_DELAY_MS);
    assertSameJson(stepLocked, result, `step 锁定与 hardDrop 锁定结果应一致 i=${i} cleared=${cleared}`);

    // 升级后下一块必须立即采用新等级的重力间隔（旧间隔更大，误用旧等级时这一步不会下落）。
    const interval = E.gravityInterval(result.level);
    const gravityStep = E.step(result, interval);
    assert.equal(gravityStep.status, "playing");
    assert.equal(gravityStep.active.y, 1, `升级后应按新等级间隔下落一格 i=${i} level=${result.level}`);
    assert.equal(gravityStep.gravityTimer, 0);
    assert.equal(gravityStep.lockTimer, 0);
    assert.equal(gravityStep.lockResets, 0);
    assert.equal(gravityStep.score, result.score);
    assert.equal(gravityStep.lines, result.lines);
  }
  for (let cleared = 1; cleared <= 4; cleared += 1) {
    assert.equal(clearedCounts[cleared], 50, `应覆盖 1~4 行消行 cleared=${cleared}`);
  }
  assert.ok(levelUpCount > 0, "随机消行样本应覆盖升级");
});

function findGroundedMove(state, rng) {
  const order = rng() < 0.5 ? [1, -1] : [-1, 1];
  for (const dx of order) {
    const next = E.move(state, dx);
    if (next !== state) {
      assert.ok(!canFall(next), "已落地水平移动后必须仍然落地");
      return { next, dx };
    }
  }
  return null;
}

test("属性7a：落地累计 step 小于 500ms 不锁定，达到 500ms 立即锁定", () => {
  for (let i = 0; i < 200; i += 1) {
    const rng = mulberry32(0x7a0 + i * 1299709);
    const seed = pickSeed(rng, i);
    const initial = makeGroundedState(seed, rng);
    assert.equal(initial.status, "playing");
    assert.ok(!canFall(initial), "夹具必须已落地");
    assert.equal(initial.lockTimer, 0);
    assert.equal(initial.lockResets, 0);
    assert.equal(initial.gravityTimer, 0);
    const total = 1 + randInt(rng, 499);
    let state = initial;
    let elapsed = 0;
    while (elapsed < total) {
      const dt = Math.min(total - elapsed, 1 + randInt(rng, 120));
      const next = E.step(state, dt);
      elapsed += dt;
      assert.notEqual(next, state, "落地计时推进必须返回新状态");
      assert.equal(next.status, "playing", `累计 ${elapsed}ms <500ms 不应锁定 i=${i}`);
      assert.equal(next.lockTimer, elapsed, `lockTimer 应等于累计毫秒 i=${i}`);
      assert.equal(next.gravityTimer, 0, "落地等待期间 gravityTimer 应为 0");
      assert.equal(next.lockResets, 0, "单纯等待不改变 lockResets");
      assert.equal(next.active.type, initial.active.type);
      assert.equal(next.active.rotation, initial.active.rotation);
      assert.equal(next.active.x, initial.active.x);
      assert.equal(next.active.y, initial.active.y);
      assert.equal(next.score, initial.score);
      assert.equal(next.lines, initial.lines);
      assert.deepEqual(next.board, initial.board);
      state = next;
    }
    assert.equal(state.lockTimer, total);
    const overshoot = i % 2 === 0 ? 0 : randInt(rng, 50);
    const dtLock = 500 - total + overshoot;
    const locked = E.step(state, dtLock);
    assert.notEqual(locked, state, "达到 500ms 必须锁定并返回新状态");
    assert.equal(locked.status, "playing", "空棋盘首块锁定不应 over");
    assert.equal(locked.lockTimer, 0, "锁定后 lockTimer 应清零");
    assert.equal(locked.lockResets, 0, "锁定后 lockResets 应清零");
    assert.equal(locked.gravityTimer, 0, "锁定后 gravityTimer 应清零");
    assert.equal(locked.lines, initial.lines, "单块落地不应消行");
    assert.equal(locked.score, initial.score, "step 锁定不产生额外分数");
    const expectedBoard = initial.board.map((row) => row.slice());
    const value = PIECE_TYPES.indexOf(initial.active.type) + 1;
    for (const cell of E.getCells(initial.active.type, initial.active.rotation)) {
      expectedBoard[initial.active.y + cell.y][initial.active.x + cell.x] = value;
    }
    assert.deepEqual(locked.board, expectedBoard, "锁定后棋盘应写入旧方块 4 格");
    assert.ok(locked.active, "锁定后应生成下一块 active");
    assert.equal(locked.active.type, initial.queue[0], "下一块应取自 queue[0]");
    assert.equal(locked.active.rotation, 0);
    assert.equal(locked.active.x, initial.queue[0] === "O" ? 4 : 3);
    assert.equal(locked.active.y, 0);
    assert.equal(locked.canHold, true, "锁定后 canHold 应为 true");
  }
});

test("属性7b：随机次数（0..15）的落地移动重置延迟，每次清零计时并递增计数", () => {
  for (let i = 0; i < 200; i += 1) {
    const rng = mulberry32(0x7b0 + i * 1299721);
    const seed = pickSeed(rng, i);
    let state = makeGroundedState(seed, rng);
    assert.equal(state.lockTimer, 0);
    assert.equal(state.lockResets, 0);
    const resets = randInt(rng, 16);
    for (let r = 0; r < resets; r += 1) {
      const dt = 1 + randInt(rng, 450);
      const waited = E.step(state, dt);
      assert.equal(waited.status, "playing");
      assert.equal(waited.lockTimer, dt, "落地等待应累计进 lockTimer");
      state = waited;
      assert.ok(!canFall(state), "重置前必须仍处于落地");
      const found = findGroundedMove(state, rng);
      assert.ok(found, `空棋盘落地块应至少能向一侧移动 i=${i} r=${r}`);
      assert.ok(!canFall(found.next), "重置后必须仍处于落地");
      assert.equal(found.next.active.x, state.active.x + found.dx);
      assert.equal(found.next.lockTimer, 0, "落地移动成功后 lockTimer 应清零");
      assert.equal(found.next.lockResets, r + 1, "落地移动成功后 lockResets 应递增");
      assert.equal(found.next.gravityTimer, state.gravityTimer, "落地移动不改变 gravityTimer");
      state = found.next;
    }
    assert.equal(state.lockTimer, 0);
    assert.equal(state.lockResets, resets);
    const dtRemain = 1 + randInt(rng, 450);
    const small = E.step(state, dtRemain);
    assert.equal(small.status, "playing");
    assert.equal(small.lockTimer, dtRemain);
    const locked = E.step(small, 500 - dtRemain);
    assert.notEqual(locked, state);
    assert.equal(locked.lockTimer, 0);
    assert.equal(locked.lockResets, 0);
    assert.equal(locked.gravityTimer, 0);
    assert.equal(locked.status, "playing");
    assert.ok(locked.active);
    assert.equal(locked.active.type, state.queue[0], "锁定后应取 queue[0] 为新 active");
  }
});

test("属性7c：落地重置达 15 次后第 16 次起不重置，且 500ms 内锁定", () => {
  for (let i = 0; i < 200; i += 1) {
    const rng = mulberry32(0x7c0 + i * 1299743);
    const seed = pickSeed(rng, i);
    let state = makeGroundedState(seed, rng);
    for (let r = 0; r < MAX_LOCK_RESETS; r += 1) {
      const wait = randInt(rng, 150);
      if (wait > 0) {
        const waited = E.step(state, wait);
        assert.equal(waited.status, "playing");
        assert.equal(waited.lockTimer, wait);
        state = waited;
      }
      const found = findGroundedMove(state, rng);
      assert.ok(found, `第 ${r + 1} 次落地移动应可执行 i=${i}`);
      assert.equal(found.next.lockResets, r + 1, `第 ${r + 1} 次重置计数不符 i=${i}`);
      assert.equal(found.next.lockTimer, 0);
      state = found.next;
    }
    assert.equal(state.lockResets, MAX_LOCK_RESETS);
    assert.equal(state.lockTimer, 0);
    const waitCap = 1 + randInt(rng, 300);
    const before16 = E.step(state, waitCap);
    assert.equal(before16.status, "playing");
    assert.equal(before16.lockTimer, waitCap);
    assert.equal(before16.lockResets, MAX_LOCK_RESETS);
    const move16 = findGroundedMove(before16, rng);
    assert.ok(move16, `第 16 次落地移动应仍可成功 i=${i}`);
    assert.equal(move16.next.lockResets, MAX_LOCK_RESETS, "第 16 次成功后 lockResets 不得增加");
    assert.equal(move16.next.lockTimer, before16.lockTimer, "第 16 次成功后 lockTimer 不得重置");
    const move17 = findGroundedMove(move16.next, rng);
    assert.ok(move17, `第 17 次落地移动应仍可成功 i=${i}`);
    assert.equal(move17.next.lockResets, MAX_LOCK_RESETS, "第 17 次成功后 lockResets 不得增加");
    assert.equal(move17.next.lockTimer, before16.lockTimer, "第 17 次成功后 lockTimer 不得重置");
    const expectedQueueHead = state.queue[0];
    const expectedType = move17.next.active.type;
    const remain = 500 - before16.lockTimer;
    let locked;
    if (remain > 1) {
      const nearly = E.step(move17.next, remain - 1);
      assert.equal(nearly.status, "playing", "499ms 时仍不应锁定");
      assert.equal(nearly.lockTimer, 499, "未重置时应在累计 499ms 处仍保持");
      assert.equal(nearly.lockResets, MAX_LOCK_RESETS);
      locked = E.step(nearly, 1);
    } else {
      locked = E.step(move17.next, 1);
    }
    assert.notEqual(locked, move17.next);
    assert.equal(locked.lockTimer, 0);
    assert.equal(locked.lockResets, 0);
    assert.equal(locked.gravityTimer, 0);
    assert.equal(locked.status, "playing");
    assert.ok(locked.active);
    assert.equal(locked.active.type, expectedQueueHead, "锁定后下一块应来自 queue[0]");
    const expectedBoard = emptyBoard();
    const value = PIECE_TYPES.indexOf(expectedType) + 1;
    for (const cell of E.getCells(expectedType, move17.next.active.rotation)) {
      expectedBoard[move17.next.active.y + cell.y][move17.next.active.x + cell.x] = value;
    }
    assert.deepEqual(locked.board, expectedBoard, "第 16/17 次移动后的方块位置必须被锁定");
  }
});

function makeSuspendedState(seed, rng) {
  let state = E.start(E.createGame(seed));
  const pre = randInt(rng, 4);
  for (let i = 0; i < pre; i += 1) {
    if (rng() < 0.5) state = E.move(state, pick(rng, [-1, 1]));
    else state = E.rotate(state, pick(rng, [1, -1]));
  }
  const distance = dropDistance(state);
  assert.ok(distance >= 1, "出生状态应距离地面至少一格");
  const drops = randInt(rng, distance);
  for (let i = 0; i < drops; i += 1) {
    const next = E.softDrop(state);
    assert.notEqual(next, state, "悬空夹具 softDrop 应成功");
    state = next;
  }
  assert.equal(state.status, "playing");
  assert.ok(canFall(state), "夹具必须仍处于悬空");
  assert.equal(state.gravityTimer, 0);
  assert.equal(state.lockTimer, 0);
  assert.equal(state.lockResets, 0);
  return state;
}

test("属性7d：悬空 step(gravityInterval) 恰好下落一格，携带部分计时至少一格，大 dt 一次落地", () => {
  for (let i = 0; i < 200; i += 1) {
    const rng = mulberry32(0x7d0 + i * 1299763);
    const seed = pickSeed(rng, i);
    const state = makeSuspendedState(seed, rng);
    const interval = E.gravityInterval(state.level);
    assert.ok(Number.isFinite(interval) && interval > 0, "gravityInterval 必须为正有限数");
    const next = E.step(state, interval);
    assert.notEqual(next, state, "悬空 step(interval) 必须返回新状态");
    assert.equal(next.status, "playing");
    assert.equal(next.active.y, state.active.y + 1, "无遮挡时 step(interval) 应恰好下落一格");
    assert.equal(next.active.x, state.active.x);
    assert.equal(next.active.type, state.active.type);
    assert.equal(next.active.rotation, state.active.rotation);
    assert.equal(next.gravityTimer, 0, "完整消耗一个 interval 后 gravityTimer 应为 0");
    assert.equal(next.lockTimer, 0, "悬空下落期间 lockTimer 应为 0");
    assert.equal(next.lockResets, 0, "悬空下落期间 lockResets 应为 0");
    assert.equal(next.score, state.score);
    assert.equal(next.lines, state.lines);
    assert.equal(next.level, state.level);
    assert.deepEqual(next.board, state.board);
    assertStateInvariants(next, `属性7d interval i=${i}`);

    const partial = Math.max(1, Math.floor(interval * 0.37));
    assert.ok(partial < interval);
    const acc = E.step(state, partial);
    assert.notEqual(acc, state);
    assert.equal(acc.active.y, state.active.y, "不足一个 interval 不应下落");
    assert.equal(acc.gravityTimer, partial, "未下落时 gravityTimer 应累计 dt");
    assert.equal(acc.lockTimer, 0, "空中未下落 lockTimer 应为 0");
    assert.equal(acc.lockResets, 0);
    const then = E.step(acc, interval);
    assert.equal(then.status, "playing");
    assert.equal(then.active.y, acc.active.y + 1, "携带部分计时后 step(interval) 至少下落一格");
    assert.equal(then.active.x, acc.active.x);
    const stillAirborne = canFall(then);
    assert.equal(then.gravityTimer, stillAirborne ? partial : 0, "下落一格后保留余量或触地清零");
    assert.equal(then.lockTimer, 0);
    assert.equal(then.lockResets, 0);
    assertStateInvariants(then, `属性7d partial+interval i=${i}`);

    const expectedLandY = state.active.y + dropDistance(state);
    const big = E.step(state, 1e9);
    assert.equal(big.status, "playing");
    assert.equal(big.active.y, expectedLandY, "极大 dt 应一次落到最低合法 y");
    assert.equal(big.active.x, state.active.x);
    assert.equal(big.active.rotation, state.active.rotation);
    assert.equal(big.active.type, state.active.type);
    assert.equal(big.gravityTimer, 0, "触地应丢弃剩余 timer");
    assert.equal(big.lockTimer, 0, "同一 step 内不得累计锁定倒计时");
    assert.equal(big.lockResets, 0);
    assert.equal(big.score, state.score);
    assert.equal(big.lines, state.lines);
    assert.deepEqual(big.board, state.board);
    assert.equal(canFall(big), false, "落到底后应恰好落地");
    assertStateInvariants(big, `属性7d big dt i=${i}`);
  }
});

function expectedLandingTiming(before, result) {
  const groundedBefore = !canFall(before);
  const groundedAfter = !canFall(result);
  if (!groundedAfter) return { lockTimer: 0, lockResets: 0 };
  if (!groundedBefore) return { lockTimer: 0, lockResets: 0 };
  if (before.lockResets < MAX_LOCK_RESETS) {
    return { lockTimer: 0, lockResets: before.lockResets + 1 };
  }
  return { lockTimer: before.lockTimer, lockResets: before.lockResets };
}

function applyGroundedResets(state, count, rng) {
  let current = state;
  for (let r = 0; r < count; r += 1) {
    const found = findGroundedMove(current, rng);
    assert.ok(found, `落地重置移动应可执行 r=${r}`);
    assert.equal(found.next.lockResets, r + 1);
    assert.equal(found.next.lockTimer, 0);
    current = found.next;
  }
  return current;
}

test("属性7e：落地移动/旋转与空中旋转的计时分支严格符合规则", () => {
  let groundedRotateSuccess = 0;
  let airRotationSuccess = 0;
  for (let i = 0; i < 200; i += 1) {
    const rng = mulberry32(0x7e0 + i * 1299781);
    const seed = pickSeed(rng, i);
    const mode = i % 4;
    let before;
    let action;
    if (mode === 3) {
      const suspended = makeSuspendedState(seed, rng);
      const interval = E.gravityInterval(suspended.level);
      const partial = 1 + randInt(rng, Math.max(1, Math.floor(interval) - 1));
      assert.ok(partial < interval);
      const timed = E.step(suspended, partial);
      assert.notEqual(timed, suspended, "部分计时应返回新状态");
      assert.equal(timed.active.y, suspended.active.y, "不足一个 interval 不应下落");
      assert.equal(timed.gravityTimer, partial, "悬空部分计时应写入非零 gravityTimer");
      before = timed;
      action = rng() < 0.75 ? { kind: "rotate", dir: pick(rng, [1, -1]) } : { kind: "move", dx: pick(rng, [-1, 1]) };
    } else {
      let state = makeGroundedState(seed, rng);
      const resets = mode === 0 ? MAX_LOCK_RESETS : randInt(rng, 16);
      state = applyGroundedResets(state, resets, rng);
      const dt = 1 + randInt(rng, 400);
      const waited = E.step(state, dt);
      assert.equal(waited.status, "playing");
      assert.equal(waited.lockTimer, dt);
      assert.equal(waited.lockResets, resets);
      // rotate 到支撑面再保留非零 gravityTimer 是契约可达状态；显式构造以验证移动/旋转不改变该字段。
      before = { ...waited, gravityTimer: 1 + randInt(rng, 499) };
      if (mode === 0) {
        let chosen = null;
        for (const candidate of (rng() < 0.5 ? [1, -1] : [-1, 1])) {
          if (E.move(before, candidate) !== before) {
            chosen = candidate;
            break;
          }
        }
        assert.ok(chosen !== null, "封顶分支应能选择到合法移动");
        action = { kind: "move", dx: chosen };
      } else if (mode === 1) {
        action = { kind: "rotate", dir: pick(rng, [1, -1]) };
      } else {
        action = { kind: "move", dx: pick(rng, [-1, 1]) };
      }
    }
    assert.ok(before.gravityTimer > 0, `夹具应携带非零 gravityTimer i=${i}`);
    const result = applyAction(before, action);
    if (result === before) {
      if (action.kind === "move") {
        assert.ok(!isLegalPlacement(before, before.active.type, before.active.rotation, before.active.x + action.dx, before.active.y), "move 返回原引用时目标位置必须非法");
      } else if (before.active.type !== "O") {
        const from = before.active.rotation;
        const to = (from + (action.dir === 1 ? 1 : 3)) % 4;
        const kicks = kickTableFor(before.active.type)[`${from}->${to}`];
        assert.ok(kicks, `缺少踢墙表 ${before.active.type} ${from}->${to}`);
        for (const [dx, dy] of kicks) {
          assert.ok(
            !isLegalPlacement(before, before.active.type, to, before.active.x + dx, before.active.y + dy),
            `rotate 返回原引用时所有踢墙候选必须非法 i=${i} ${before.active.type} ${from}->${to} kick=${dx},${dy}`,
          );
        }
      }
      assert.equal(result.gravityTimer, before.gravityTimer);
      assert.equal(result.lockTimer, before.lockTimer);
      assert.equal(result.lockResets, before.lockResets);
      continue;
    }
    const expected = expectedLandingTiming(before, result);
    assertStateInvariants(result, `属性7e mode=${mode} i=${i}`);
    assert.equal(result.active.type, before.active.type);
    assert.equal(result.gravityTimer, before.gravityTimer, "移动/旋转不应改变 gravityTimer");
    assert.equal(result.score, before.score);
    assert.equal(result.lines, before.lines);
    assert.equal(result.level, before.level);
    assert.deepEqual(result.board, before.board);
    assert.deepEqual(result.queue, before.queue);
    assert.equal(result.hold, before.hold);
    assert.equal(result.canHold, before.canHold);
    if (action.kind === "move") {
      assert.equal(result.active.x, before.active.x + action.dx);
      assert.equal(result.active.y, before.active.y);
      assert.equal(result.active.rotation, before.active.rotation);
    } else {
      const expectedRotation = (before.active.rotation + (action.dir === 1 ? 1 : 3)) % 4;
      assert.equal(result.active.rotation, expectedRotation);
      if (mode === 3) airRotationSuccess += 1;
      else groundedRotateSuccess += 1;
    }
    assert.equal(result.lockTimer, expected.lockTimer, `lockTimer 分支不符 mode=${mode} i=${i} action=${actionLabel(action)}`);
    assert.equal(result.lockResets, expected.lockResets, `lockResets 分支不符 mode=${mode} i=${i} action=${actionLabel(action)}`);
  }
  assert.ok(groundedRotateSuccess > 0, "应至少覆盖一次落地旋转成功");
  assert.ok(airRotationSuccess > 0, "应至少覆盖一次空中旋转成功");
});

test("属性7e 补充：T 落地旋转递增计数，I 连续旋转悬空归零", () => {
  const tGrounded = dropToGround(findActiveState("T"));
  assert.equal(tGrounded.status, "playing");
  assert.ok(!canFall(tGrounded));
  assert.equal(tGrounded.lockResets, 0);
  const tWaited = E.step(tGrounded, 100);
  assert.equal(tWaited.lockTimer, 100);
  const tRotated = E.rotate(tWaited, 1);
  assert.notEqual(tRotated, tWaited, "T 在底部顺时针旋转应成功");
  assert.ok(!canFall(tRotated), "T 旋转后仍应落地");
  assert.equal(tRotated.active.rotation, 1);
  assert.equal(tRotated.lockTimer, 0, "落地旋转成功后应清零 lockTimer");
  assert.equal(tRotated.lockResets, 1, "落地旋转成功后应递增 lockResets");

  let iGrounded = dropToGround(findActiveState("I"));
  assert.ok(!canFall(iGrounded));
  assert.equal(iGrounded.lockResets, 0);
  iGrounded = E.step(iGrounded, 100);
  const iRot1 = E.rotate(iGrounded, 1);
  assert.notEqual(iRot1, iGrounded, "I 落地顺时针旋转应成功");
  assert.ok(!canFall(iRot1), "I 第一次旋转后仍应落地");
  assert.equal(iRot1.lockTimer, 0);
  assert.equal(iRot1.lockResets, 1);
  const iWaited = E.step(iRot1, 100);
  assert.equal(iWaited.lockTimer, 100);
  const iRot2 = E.rotate(iWaited, 1);
  assert.notEqual(iRot2, iWaited, "I 再次顺时针旋转应成功");
  assert.ok(canFall(iRot2), "I 旋转到水平后应悬空");
  assert.equal(iRot2.lockTimer, 0, "旋转后悬空应清零 lockTimer");
  assert.equal(iRot2.lockResets, 0, "旋转后悬空应清零 lockResets");
});

test("属性7f：非零 gravityTimer 下新落地、离开支撑与原地操作均保持 gravityTimer", () => {
  for (let i = 0; i < 200; i += 1) {
    const rng = mulberry32(0x7f0 + i * 131);
    const gravityTimer = 1 + randInt(rng, 900);
    const lockTimer = randInt(rng, 300);
    const lockResets = randInt(rng, 16);
    const base = (patch) => ({
      ...cloneJson(E.start(E.createGame(1))),
      status: "playing",
      gravityTimer,
      lockTimer,
      lockResets,
      ...patch,
    });

    // 1) move：悬空 -> 新落地；再移开 -> 离开支撑。
    const boardA = emptyBoard();
    boardA[18][2] = 1;
    const airborne = base({
      board: boardA,
      active: { type: "T", rotation: 0, x: 3, y: 16 },
    });
    assert.ok(canFall(airborne), "夹具应悬空");
    const landed = E.move(airborne, -1);
    assert.notEqual(landed, airborne);
    assert.ok(!canFall(landed), "左移后应落在障碍上方");
    assert.equal(landed.active.x, 2);
    assert.equal(landed.lockTimer, 0, "新落地应清零 lockTimer");
    assert.equal(landed.lockResets, 0, "新落地应清零 lockResets");
    assert.equal(landed.gravityTimer, gravityTimer, "新落地不改变 gravityTimer");
    assertStateInvariants(landed, "move 新落地");
    const leftAgain = E.move(landed, 1);
    assert.notEqual(leftAgain, landed);
    assert.ok(canFall(leftAgain), "右移后应离开支撑悬空");
    assert.equal(leftAgain.active.x, 3);
    assert.equal(leftAgain.lockTimer, 0, "离开支撑应清零 lockTimer");
    assert.equal(leftAgain.lockResets, 0, "离开支撑应清零 lockResets");
    assert.equal(leftAgain.gravityTimer, gravityTimer, "离开支撑不改变 gravityTimer");
    assertStateInvariants(leftAgain, "move 离开支撑");
    const afterLeave = E.step(leftAgain, 1);
    assert.equal(afterLeave.active.y, leftAgain.active.y, "保留的 gravityTimer 未满 interval 时不应立即下落");

    // 2) rotate：悬空 -> 新落地；再转回 -> 离开支撑。
    const rotateAir = base({
      board: emptyBoard(),
      active: { type: "T", rotation: 0, x: 3, y: 17 },
    });
    assert.ok(canFall(rotateAir), "T 在 y=17 应仍悬空");
    const rotateLanded = E.rotate(rotateAir, 1);
    assert.notEqual(rotateLanded, rotateAir);
    assert.deepEqual(rotateLanded.active, { type: "T", rotation: 1, x: 3, y: 17 });
    assert.ok(!canFall(rotateLanded), "旋转后应被地板挡住");
    assert.equal(rotateLanded.lockTimer, 0);
    assert.equal(rotateLanded.lockResets, 0);
    assert.equal(rotateLanded.gravityTimer, gravityTimer, "旋转新落地不改变 gravityTimer");
    assertStateInvariants(rotateLanded, "rotate 新落地");
    const rotateBack = E.rotate(rotateLanded, -1);
    assert.notEqual(rotateBack, rotateLanded);
    assert.deepEqual(rotateBack.active, { type: "T", rotation: 0, x: 3, y: 17 });
    assert.ok(canFall(rotateBack), "转回后应悬空");
    assert.equal(rotateBack.lockTimer, 0);
    assert.equal(rotateBack.lockResets, 0);
    assert.equal(rotateBack.gravityTimer, gravityTimer, "旋转离开支撑不改变 gravityTimer");
    assertStateInvariants(rotateBack, "rotate 离开支撑");

    // 3) 已落地移动：保持 gravityTimer，按重置规则更新 lock 计时。
    const grounded = base({
      board: emptyBoard(),
      active: { type: "O", rotation: 0, x: 4, y: 18 },
    });
    assert.ok(!canFall(grounded));
    const movedGround = E.move(grounded, -1);
    assert.notEqual(movedGround, grounded);
    assert.ok(!canFall(movedGround));
    assert.equal(movedGround.gravityTimer, gravityTimer, "落地移动不改变 gravityTimer");
    if (lockResets < MAX_LOCK_RESETS) {
      assert.equal(movedGround.lockTimer, 0);
      assert.equal(movedGround.lockResets, lockResets + 1);
    } else {
      assert.equal(movedGround.lockTimer, lockTimer);
      assert.equal(movedGround.lockResets, lockResets);
    }
    assertStateInvariants(movedGround, "落地移动");

    // 4) 悬空普通移动：重置 lock 计时但保持 gravityTimer。
    const airMove = base({
      board: emptyBoard(),
      active: { type: "T", rotation: 0, x: 3, y: 16 },
    });
    assert.ok(canFall(airMove));
    const movedAir = E.move(airMove, -1);
    assert.notEqual(movedAir, airMove);
    assert.ok(canFall(movedAir));
    assert.equal(movedAir.lockTimer, 0);
    assert.equal(movedAir.lockResets, 0);
    assert.equal(movedAir.gravityTimer, gravityTimer);
    assertStateInvariants(movedAir, "悬空移动");
  }
});

test("属性8a：边界/非法动作参数不抛异常且行为符合契约", () => {
  const numericArgs = [-1, 1, 0, -0, 2, -2, 0.5, -0.5, 2.5, 1e9, -1e9, NaN, Infinity, -Infinity, Number.MAX_VALUE, Number.MIN_VALUE];
  const weirdDts = [0, -0, -1, -500, -1e9, NaN, Infinity, -Infinity, Number.MAX_VALUE, Number.MIN_VALUE];
  for (let i = 0; i < 200; i += 1) {
    const rng = mulberry32(0x8a0 + i * 1299827);
    const seed = pickSeed(rng, i);
    let playing = E.start(E.createGame(seed));
    const pre = buildSequence(rng, randInt(rng, 30), { startWithReady: false });
    for (const action of pre) playing = applyAction(playing, action);
    playing = normalizePlaying(playing, seed);
    assert.equal(playing.status, "playing");

    for (const dt of weirdDts) {
      let result;
      assert.doesNotThrow(() => { result = E.step(playing, dt); }, `step(${String(dt)}) 不得抛异常 i=${i}`);
      if (!Number.isFinite(dt) || dt <= 0) {
        assert.strictEqual(result, playing, `非法 dt=${String(dt)} 必须返回原引用`);
      } else {
        assertSerializableState(result, `step(${String(dt)}) i=${i}`);
        assertStateInvariants(result, `step(${String(dt)}) i=${i}`);
        if (result.active) {
          assert.ok(
            isLegalPlacement(result, result.active.type, result.active.rotation, result.active.x, result.active.y),
            `step(${String(dt)}) 后 active 的 4 个格子必须全部位于棋盘内空格 i=${i}`,
          );
        }
      }
    }

    for (const dx of numericArgs) {
      let moved;
      assert.doesNotThrow(() => { moved = E.move(playing, dx); }, `move(${String(dx)}) 不得抛异常 i=${i}`);
      if (dx !== 1 && dx !== -1) {
        assert.strictEqual(moved, playing, `非法 dx=${String(dx)} 必须返回原引用`);
      } else {
        assertSerializableState(moved, `move(${String(dx)}) i=${i}`);
        assertStateInvariants(moved, `move(${String(dx)}) i=${i}`);
      }
    }

    for (const dir of numericArgs) {
      let rotated;
      assert.doesNotThrow(() => { rotated = E.rotate(playing, dir); }, `rotate(${String(dir)}) 不得抛异常 i=${i}`);
      if (dir !== 1 && dir !== -1) {
        assert.strictEqual(rotated, playing, `非法 dir=${String(dir)} 必须返回原引用`);
      } else {
        assertSerializableState(rotated, `rotate(${String(dir)}) i=${i}`);
        assertStateInvariants(rotated, `rotate(${String(dir)}) i=${i}`);
      }
    }

    for (const weird of [null, undefined, "1", {}, []]) {
      assert.doesNotThrow(() => E.move(playing, weird), `move(${String(weird)}) 不得抛异常`);
      assert.doesNotThrow(() => E.rotate(playing, weird), `rotate(${String(weird)}) 不得抛异常`);
      assert.doesNotThrow(() => E.step(playing, weird), `step(${String(weird)}) 不得抛异常`);
    }
  }

  // SRS 踢墙可达合法状态：包围盒原点可在棋盘外，只要求 4 个格子都位于棋盘内空格。
  const negativeOrigin = cloneJson(E.start(E.createGame(1)));
  negativeOrigin.board = emptyBoard();
  negativeOrigin.active = { type: "I", rotation: 1, x: -2, y: 0 };
  assertStateInvariants(negativeOrigin, "负原点合法状态");
  assert.equal(E.getGhostY(negativeOrigin), 16);
  const steppedNegative = E.step(negativeOrigin, 16);
  assert.equal(steppedNegative.active.x, -2);
  assert.equal(steppedNegative.active.y, 0);
  assert.equal(steppedNegative.gravityTimer, 16);
  assertStateInvariants(steppedNegative, "负原点 step 后");
});

test("属性8b：active=null 等损坏状态不抛异常且行为安全", () => {
  for (let i = 0; i < 200; i += 1) {
    const rng = mulberry32(0x8b0 + i * 1299841);
    const seed = pickSeed(rng, i);
    const playing = E.start(E.createGame(seed));
    const paused = E.togglePause(playing);
    const over = reachOver(randomSeed(rng));
    const ready = E.createGame(seed);
    const malformed = [
      { name: "playing+active=null", state: { ...cloneJson(playing), active: null }, status: "playing" },
      { name: "paused+active=null", state: { ...cloneJson(paused), active: null }, status: "paused" },
      { name: "over+active=null", state: cloneJson(over), status: "over" },
      { name: "ready+active=null", state: cloneJson(ready), status: "ready" },
    ];
    for (const { name, state, status } of malformed) {
      assert.equal(state.active, null);
      assert.equal(E.getGhostY(state), null, `${name}: getGhostY 应返回 null`);
      assert.strictEqual(E.step(state, 16), state, `${name}: step 应返回原引用`);
      for (const dt of [0, -1, NaN, Infinity, 1e9]) {
        assert.strictEqual(E.step(state, dt), state, `${name}: step(${String(dt)}) 应返回原引用`);
      }
      const calls = [
        ["move", (s) => E.move(s, 1)],
        ["move", (s) => E.move(s, -1)],
        ["rotate", (s) => E.rotate(s, 1)],
        ["rotate", (s) => E.rotate(s, -1)],
        ["softDrop", (s) => E.softDrop(s)],
        ["hardDrop", (s) => E.hardDrop(s)],
        ["hold", (s) => E.hold(s)],
      ];
      for (const [op, fn] of calls) {
        let result;
        assert.doesNotThrow(() => { result = fn(state); }, `${name}: ${op} 不得抛异常`);
        if (status !== "playing") {
          assert.strictEqual(result, state, `${name}: 非 playing 的 ${op} 必须返回原引用`);
        } else if (result !== state) {
          assertSerializableState(result, `${name}: ${op} 返回结果`);
          assert.ok(["ready", "playing", "paused", "over"].includes(result.status), `${name}: ${op} 返回非法 status`);
        }
      }
      let toggle;
      assert.doesNotThrow(() => { toggle = E.togglePause(state); }, `${name}: togglePause 不得抛异常`);
      if (status === "ready" || status === "over") {
        assert.strictEqual(toggle, state, `${name}: togglePause 应返回原引用`);
      } else {
        assert.ok(isPlainObject(toggle), `${name}: togglePause 应返回状态对象`);
        if (status === "playing") {
          assert.equal(toggle.status, "paused", `${name}: togglePause 应切换为 paused`);
          assert.strictEqual(toggle.active, null, `${name}: togglePause 应保留 active=null`);
        } else {
          assert.equal(toggle.status, "playing", `${name}: togglePause 应切换为 playing`);
          assert.strictEqual(toggle.active, null, `${name}: togglePause 应保留 active=null`);
        }
      }
      const restarted = E.restart(randomSeed(rng));
      assert.equal(restarted.status, "playing");
    }

    const missingActive = cloneJson(playing);
    delete missingActive.active;
    assert.equal(E.getGhostY(missingActive), null, "缺失 active 时 getGhostY 应返回 null");
    assert.strictEqual(E.step(missingActive, 16), missingActive, "缺失 active 时 step 应返回原引用");
    for (const op of ["move", "rotate", "softDrop", "hardDrop", "hold"]) {
      const arg = op === "move" || op === "rotate" ? 1 : undefined;
      assert.doesNotThrow(() => E[op](missingActive, ...(arg === undefined ? [] : [arg])), `缺失 active 时 ${op} 不得抛异常`);
    }
    for (const badActive of [
      { type: "X", rotation: 0, x: 3, y: 0 },
      { type: "I", rotation: 9, x: 3, y: 0 },
      { type: "T", rotation: -1, x: 3, y: 0 },
    ]) {
      const broken = { ...cloneJson(playing), active: badActive };
      assert.equal(E.getGhostY(broken), null, `非法 active=${JSON.stringify(badActive)} 时 getGhostY 应返回 null`);
    }
  }
});

test("契约补充：导出常量、getCells、gravityInterval 与 getGhostY", () => {
  assert.equal(E.COLS, COLS);
  assert.equal(E.ROWS, ROWS);
  assert.deepEqual(E.PIECE_TYPES, PIECE_TYPES);
  assert.equal(E.LOCK_DELAY_MS, LOCK_DELAY_MS);
  assert.equal(E.MAX_LOCK_RESETS, MAX_LOCK_RESETS);
  for (const name of ["createGame", "start", "restart", "togglePause", "step", "move", "rotate", "softDrop", "hardDrop", "hold", "getCells", "getGhostY", "gravityInterval"]) {
    assert.equal(typeof E[name], "function", `缺少导出函数 ${name}`);
  }

  const expectedShapeKeys = (type, rotation) =>
    contractCells(type, rotation)
      .map(({ x, y }) => `${x},${y}`)
      .sort();
  for (const type of PIECE_TYPES) {
    const box = type === "I" ? 4 : type === "O" ? 2 : 3;
    const oShapes = [];
    for (let rotation = 0; rotation < 4; rotation += 1) {
      const cells = E.getCells(type, rotation);
      assert.ok(Array.isArray(cells) && cells.length === 4, `getCells(${type},${rotation}) 应返回 4 格`);
      const keys = cells.map((cell) => {
        assert.ok(Number.isInteger(cell.x) && Number.isInteger(cell.y), `getCells(${type},${rotation}) 偏移必须为整数`);
        assert.ok(cell.x >= 0 && cell.x < box && cell.y >= 0 && cell.y < box, `getCells(${type},${rotation}) 偏移越出包围盒`);
        return `${cell.x},${cell.y}`;
      });
      assert.equal(new Set(keys).size, 4, `getCells(${type},${rotation}) 4 格不得重合`);
      assert.deepEqual(keys.slice().sort(), expectedShapeKeys(type, rotation), `getCells(${type},${rotation}) 形状不符 SRS 旋转定义`);
      if (type === "O") oShapes.push(keys.slice().sort());
    }
    if (type === "O") {
      assert.deepEqual(oShapes[0], oShapes[1]);
      assert.deepEqual(oShapes[0], oShapes[2]);
      assert.deepEqual(oShapes[0], oShapes[3]);
    }
  }
  for (const badType of [null, undefined, "", "X", "i", "II", 0, 1, {}, [], true]) {
    assert.deepEqual(E.getCells(badType, 0), [], `非法 type=${String(badType)} 应返回 []`);
  }
  for (const badRotation of [-1, 4, 1.5, NaN, Infinity, -Infinity, undefined, null, "1", 2 ** 32, {}]) {
    for (const type of ["I", "T", "O"]) {
      assert.deepEqual(E.getCells(type, badRotation), [], `非法 rotation=${String(badRotation)} 应返回 []`);
    }
  }
  const cellsOriginal = cloneJson(E.getCells("T", 0));
  const exposed = E.getCells("T", 0);
  for (const mutate of [
    () => { exposed[0].x = 999; },
    () => { exposed[0].y = -5; },
    () => { exposed.push({ x: 9, y: 9 }); exposed.length = 1; },
  ]) {
    try {
      mutate();
    } catch (error) {
      assert.ok(error instanceof TypeError, `冻结返回结构写入应抛 TypeError，实际 ${error}`);
    }
  }
  assert.deepEqual(E.getCells("T", 0), cellsOriginal, "外部修改 getCells 返回值不得污染内部表");

  for (const level of [-5, -0.5, 0, 0.5, 1, 2, 3, 5, 10, 25, 100, 1000]) {
    assert.equal(E.gravityInterval(level), Math.max(80, 1000 * 0.85 ** (level - 1)), `gravityInterval(${level}) 不符公式`);
  }

  for (let i = 0; i < 200; i += 1) {
    const rng = mulberry32(0x9e0 + i * 1299863);
    const seed = pickSeed(rng, i);
    const state = makeStatePlaying(seed, rng);
    assert.equal(state.status, "playing");
    assert.ok(state.active);
    const expected = state.active.y + dropDistance(state);
    const frozen = deepFreeze(cloneJson(state));
    const before = JSON.stringify(frozen);
    const ghost = E.getGhostY(frozen);
    assert.equal(ghost, expected, `getGhostY 应与笔直下落最低合法 y 一致 i=${i}`);
    assert.equal(JSON.stringify(frozen), before, "getGhostY 不得修改 state");
    assert.ok(ghost >= state.active.y && ghost < ROWS);
    for (const cell of E.getCells(state.active.type, state.active.rotation)) {
      const nx = state.active.x + cell.x;
      const gy = ghost + cell.y;
      assert.ok(nx >= 0 && nx < COLS && gy >= 0 && gy < ROWS && state.board[gy][nx] === 0, "ghost 位置必须合法且落在空格");
    }
    assert.ok(!isLegalPlacement(state, state.active.type, state.active.rotation, state.active.x, ghost + 1), "ghost 应为最低合法 y");
  }
  assert.equal(E.getGhostY(E.createGame(123)), null, "ready 无 active 时 getGhostY 应为 null");
  assert.equal(E.getGhostY(reachOver(7)), null, "over 无 active 时 getGhostY 应为 null");
});

test("契约补充：seed 归一化规则", () => {
  const DEFAULT_SEED = 0x9e3779b9;
  for (const bad of [NaN, Infinity, -Infinity, undefined]) {
    assertSameJson(E.createGame(bad), E.createGame(DEFAULT_SEED), `非有限 seed=${String(bad)} 应归一化为默认值`);
    assertSameJson(E.restart(bad), E.restart(DEFAULT_SEED), `restart 非有限 seed=${String(bad)} 应归一化为默认值`);
  }
  for (const [raw, normalized] of [[-1, 0xffffffff], [1.9, 1], [0x100000001, 1], [-0, 0], [4294967296, 0]]) {
    assertSameJson(E.createGame(raw), E.createGame(normalized), `seed=${raw} 应按 >>>0 归一化为 ${normalized}`);
  }
});

test("契约补充：SRS 踢墙表顺序、旋转结果与落地计时规则", () => {
  for (let i = 0; i < 200; i += 1) {
    const rng = mulberry32(0x5a05 + i * 1299887);
    const seed = pickSeed(rng, i);
    const base = makeStatePlaying(seed, rng);
    assert.equal(base.status, "playing");
    assert.ok(base.active);
    let state = base;
    const wallMoves = randInt(rng, 4);
    for (let m = 0; m < wallMoves; m += 1) state = E.move(state, pick(rng, [-1, 1]));
    for (const dir of [1, -1]) {
      const { type, rotation: from, x, y } = state.active;
      const result = E.rotate(state, dir);
      if (type === "O") {
        assert.strictEqual(result, state, "O 旋转必须返回原引用");
        continue;
      }
      const to = (from + (dir === 1 ? 1 : 3)) % 4;
      const key = `${from}->${to}`;
      const kicks = kickTableFor(type)[key];
      assert.ok(kicks, `缺少踢墙表项 ${type} ${key}`);
      let expectedPos = null;
      for (const [dx, dy] of kicks) {
        if (isLegalPlacement(state, type, to, x + dx, y + dy)) {
          expectedPos = { x: x + dx, y: y + dy };
          break;
        }
      }
      if (!expectedPos) {
        assert.strictEqual(result, state, `无合法踢墙时旋转必须返回原引用 ${type} ${key} i=${i}`);
        continue;
      }
      assert.notEqual(result, state, `存在合法踢墙时旋转必须返回新状态 ${type} ${key}`);
      assert.equal(result.active.type, type);
      assert.equal(result.active.rotation, to);
      assert.equal(result.active.x, expectedPos.x, `旋转踢墙 x 不符 ${type} ${key} i=${i}`);
      assert.equal(result.active.y, expectedPos.y, `旋转踢墙 y 不符 ${type} ${key} i=${i}`);
      const timing = expectedLandingTiming(state, result);
      assert.equal(result.lockTimer, timing.lockTimer, `旋转后 lockTimer 不符 ${type} ${key}`);
      assert.equal(result.lockResets, timing.lockResets, `旋转后 lockResets 不符 ${type} ${key}`);
      assert.equal(result.gravityTimer, state.gravityTimer, "旋转不改变 gravityTimer");
      assert.equal(result.score, state.score);
      assert.equal(result.lines, state.lines);
      assert.deepEqual(result.board, state.board);
      assert.deepEqual(result.queue, state.queue);
      assertStateInvariants(result, `旋转踢墙 ${type} ${key} i=${i}`);
    }
  }
});

test("契约补充：SRS 踢墙表 80 个偏移均可作为首个合法候选被精确命中", () => {
  const X = 3;
  const Y = 5;
  const covered = new Set();
  for (const type of ["I", "J", "L", "S", "T", "Z"]) {
    const table = kickTableFor(type);
    const cls = type === "I" ? "I" : "JLSTZ";
    for (const [key, kicks] of Object.entries(table)) {
      const [from, to] = key.split("->").map(Number);
      const dir = (from + 1) % 4 === to ? 1 : -1;
      assert.equal((from + (dir === 1 ? 1 : 3)) % 4, to, `非法转移键 ${key}`);
      for (let k = 0; k < kicks.length; k += 1) {
        // 第 9 列保留为空，确保障碍棋盘没有满行；其余位置填障碍，仅留出原位置与第 k 个候选的位置。
        const allowed = new Set();
        for (const cell of contractCells(type, from)) allowed.add(`${X + cell.x},${Y + cell.y}`);
        for (const cell of contractCells(type, to)) {
          allowed.add(`${X + kicks[k][0] + cell.x},${Y + kicks[k][1] + cell.y}`);
        }
        const board = Array.from({ length: ROWS }, (_, y) =>
          Array.from({ length: COLS }, (_, x) => (x === 9 || allowed.has(`${x},${y}`) ? 0 : 2)),
        );
        const state = {
          ...cloneJson(E.start(E.createGame(1))),
          status: "playing",
          board,
          active: { type, rotation: from, x: X, y: Y },
          gravityTimer: 37,
          lockTimer: 123,
          lockResets: 2,
        };
        assertStateInvariants(state, `踢墙夹具 ${type} ${key} #${k + 1}`);

        let expectedPos = null;
        let expectedKickIndex = -1;
        for (let j = 0; j < kicks.length; j += 1) {
          const nx = X + kicks[j][0];
          const ny = Y + kicks[j][1];
          if (isLegalPlacement(state, type, to, nx, ny)) {
            expectedPos = { x: nx, y: ny };
            expectedKickIndex = j;
            break;
          }
        }
        assert.ok(expectedPos, `构造棋盘应至少让候选 #${k + 1} 合法 ${type} ${key}`);
        if (expectedKickIndex === k) covered.add(`${cls}|${key}|${k}`);

        const result = E.rotate(state, dir);
        assert.notEqual(result, state, `旋转应命中候选并返回新状态 ${type} ${key} #${k + 1}`);
        assert.deepEqual(
          result.active,
          { type, rotation: to, x: expectedPos.x, y: expectedPos.y },
          `踢墙首选候选不符 ${type} ${key} #${k + 1}`,
        );
        const timing = expectedLandingTiming(state, result);
        assert.equal(result.lockTimer, timing.lockTimer, `踢墙后 lockTimer 不符 ${type} ${key} #${k + 1}`);
        assert.equal(result.lockResets, timing.lockResets, `踢墙后 lockResets 不符 ${type} ${key} #${k + 1}`);
        assert.equal(result.gravityTimer, 37, "旋转不改变 gravityTimer");
        assert.equal(result.score, state.score);
        assert.equal(result.lines, state.lines);
        assert.deepEqual(result.board, state.board);
        assert.deepEqual(result.queue, state.queue);
        assertStateInvariants(result, `踢墙结果 ${type} ${key} #${k + 1}`);
      }
    }
  }
  assert.equal(covered.size, 80, `80 个 SRS 踢墙偏移应全部至少一次成为首个合法候选，实际覆盖 ${covered.size}`);
});

test("契约补充：hold 首次取队首、二次交换且队列不变、锁定后恢复 canHold", () => {
  for (let i = 0; i < 200; i += 1) {
    const rng = mulberry32(0x401d + i * 1299901);
    const seed = pickSeed(rng, i);
    const state = E.start(E.createGame(seed));
    const oldType = state.active.type;
    const queued = state.queue.slice();
    const held = E.hold(state);
    assert.notEqual(held, state);
    assert.equal(held.status, "playing");
    assert.equal(held.hold, oldType, "首次 hold 应存入旧 active 类型");
    assert.equal(held.active.type, queued[0], "首次 hold 应取 queue[0] 作为新 active");
    assert.equal(held.active.rotation, 0);
    assert.equal(held.active.x, queued[0] === "O" ? 4 : 3);
    assert.equal(held.active.y, 0);
    assert.equal(held.canHold, false);
    assert.equal(held.gravityTimer, 0);
    assert.equal(held.lockTimer, 0);
    assert.equal(held.lockResets, 0);
    assert.equal(held.score, state.score);
    assert.equal(held.lines, state.lines);
    assert.deepEqual(held.board, state.board);
    assert.deepEqual(held.queue, queued.slice(1), "首次 hold 消耗队首且剩余 >=3 时不应补充");
    assert.strictEqual(E.hold(held), held, "canHold=false 时再次 hold 必须返回原引用");

    const locked = E.hardDrop(held);
    assert.equal(locked.canHold, true, "锁定后 canHold 应恢复为 true");
    assert.equal(locked.hold, oldType, "锁定不应改变 hold");
    if (locked.status === "playing") {
      const beforeSwapActive = locked.active.type;
      const beforeSwapQueue = locked.queue.slice();
      const swapped = E.hold(locked);
      assert.notEqual(swapped, locked);
      assert.equal(swapped.active.type, oldType, "hold 非空时应以旧 hold 作为新 active");
      assert.equal(swapped.hold, beforeSwapActive, "hold 非空时应与原 active 交换");
      assert.equal(swapped.canHold, false);
      assert.equal(swapped.active.rotation, 0);
      assert.equal(swapped.active.x, oldType === "O" ? 4 : 3);
      assert.equal(swapped.active.y, 0);
      assert.deepEqual(swapped.queue, beforeSwapQueue, "hold 非空交换时 queue 不得变化");
      assert.equal(swapped.score, locked.score);
      assert.equal(swapped.lines, locked.lines);
    }
  }
});
