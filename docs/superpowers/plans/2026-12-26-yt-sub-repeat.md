# YT Sub Repeat Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 做一个新的 Chrome/Edge 扩展，在 YouTube 播放页把字幕按标点切成分句，每段自动把视频倒回去重播，总共听两遍。

**Architecture:** 三个文件分工：`lib/caption-split.js`（纯逻辑：文本切分 + cue 内部时间插值）、`lib/replay-state.js`（纯逻辑：复读状态机）、`content.js`（隔离世界：取字幕、拉 cue、驱动视频、存设置）+ `page-hook.js`（MAIN 世界：读 YouTube 播放器数据）+ popup（开关与状态）。两个 lib 文件同时被浏览器内容脚本和 `node --test` 加载，所以切分和状态机可以脱离浏览器验证。

**Tech Stack:** 原生 JS（无构建、无依赖）、Chrome/Edge MV3、`world: "MAIN"` 内容脚本、`window.postMessage` 跨世界通信、`chrome.storage.local`、`chrome.tabs.sendMessage`、Node 内置 `node --test`。

**Spec:** `docs/superpowers/specs/2026-12-26-yt-sub-repeat-design.md` —— 计划和 spec 一起读，spec 里有全部取值来源。

## Global Constraints

- 扩展目录 `yt-sub-repeat/`，仓库根目录，与 `yt-sub-color/`、`edge-read-aloud/` 平级。**不修改任何现有扩展**，不复用 `yt-sub-color` 的代码。
- MV3，`manifest_version: 3`。`page-hook.js` 必须声明 `"world": "MAIN"`（要求 Chrome/Edge 111+）。
- 不引入任何 npm 依赖、不写构建步骤、不用 TypeScript、不用框架。
- 代码注释用中文（跟 `yt-sub-color/content.js`、`edge-read-aloud/content.js` 一致）；标识符用英文。
- 所有 `console` 日志前缀 `[ysr]`。
- `chrome.storage.local` 的键名固定为：`repeatEnabled`(bool,默认 false)、`repeatTimes`(number,默认 2)、`minPieceSec`(number,默认 0.25)、`trackVssId`(string,默认 "")。
- `repeatTimes` 取值范围 2~5，含义是**总播放遍数**（2 = 听两遍）。
- 切分边界字符固定为：`,` `;` `:` `—` `.` `?` `!` `，` `；` `：` `。` `？` `！` `…`（含空格不算）。
- 不加 `tabs` 权限、不加 `commands` 权限、不加 `activeTab` 权限；manifest 的 `permissions` 只有 `["storage"]`。
- 纯逻辑放 `lib/` 下，模块同时兼容浏览器内容脚本（挂全局）和 Node（`module.exports`），写法跟 `edge-read-aloud/content.js` 结尾的 `module.exports` 兼容块一致。
- **不写浏览器端自动化测试**，浏览器里的最终验证由用户手动做（见 spec 的"验证"表）。
- **提交由控制者（主会话）统一进行**：实现者/评审者子代理只改文件、回报结果，不执行任何 git 命令；提交前需要用户在主会话确认。
- `manifest.json` 的 `content_scripts.js` 数组顺序必须是 `["lib/caption-split.js", "lib/replay-state.js", "lib/track-match.js", "lib/timedtext.js", "lib/caption-observer.js", "content.js"]`（内容脚本不支持 ES module import，靠顺序拿全局）。

## Review Focus

以下五类输入是 spec 暗示、但任何浏览器端操作都很难稳定复现的，必须各有一个自动化测试钉住：

1. **标点粘在词内部**（自动字幕里 `"lilei,"` 常常是一个 seg）——切分点必须落在词内的正确字符位置，不能整段晚一个词。
2. **人工字幕没有逐词时间**（只有一个 seg、无 `tOffsetMs`）——必须线性插值出合法的时间段，绝不能产出 `endMs <= startMs` 或与上一段重叠的非法段。
3. **用户往回拖进度条**——新位置之后的段必须重置为"没听过"，让它们能被重新复读。
4. **倍速/掉帧导致一个 tick 跨过多个分句边界**——不能漏掉任何一段，也不能让某一段被听超过 `repeatTimes` 遍。
5. **字幕轨自动选择失配**（用户开了自动翻译，屏幕上是翻译轨）——必须能退回翻译轨比对，再退回语种相符的第一条，绝不能空转不复读。

---

### Task 1: 扩展骨架 + 纯逻辑库（切分）

**Files:**
- Create: `yt-sub-repeat/manifest.json`
- Create: `yt-sub-repeat/lib/caption-split.js`
- Create: `tests/yt-sub-repeat.test.js`

**Interfaces:**
- Consumes: 无（第一个任务）
- Produces:
  - `yt-sub-repeat/lib/caption-split.js` 导出（挂 `globalThis.YSRCaptionSplit`）：
    - `splitCueText(fullText: string) -> Array<{ text: string, startChar: number, endChar: number }>`
    - `buildPieces(cues: Cue[], opts: { minPieceSec: number }) -> Array<{ startMs: number, endMs: number, text: string }>`
    - `cueHasInternalTiming(cue: Cue) -> boolean`
    - `Cue = { startMs: number, endMs: number, segs: Array<{ text: string, offsetMs: number }> }`
  - `tests/yt-sub-repeat.test.js` 用 `node --test`，`require('../yt-sub-repeat/lib/caption-split.js')`

- [ ] **Step 1: 写失败的测试**

在 `tests/yt-sub-repeat.test.js` 里写（`node:test` + `node:assert/strict`）：

```js
const test = require('node:test');
const assert = require('node:assert/strict');
const { splitCueText, buildPieces, cueHasInternalTiming } = require('../yt-sub-repeat/lib/caption-split.js');

test('splitCueText: 标点归前一段,连续标点算一个边界', () => {
  assert.deepEqual(
    splitCueText('Yes, no?!  Really').map(p => p.text),
    ['Yes,', ' no?!', '  Really']
  );
});

test('splitCueText: 段尾的标点不再切出新段', () => {
  assert.deepEqual(splitCueText('Done.').map(p => p.text), ['Done.']);
});

test('splitCueText: 纯空白段不产出', () => {
  assert.deepEqual(splitCueText(' , ').map(p => p.text), []);
});

test('buildPieces: 标点粘在词内部时按 seg 内字符比例插值', () => {
  // 一个 seg 装下整句,标点落在 seg 内部
  const cue = {
    startMs: 1000, endMs: 3000,
    segs: [{ text: "I'm lilei, what's your name?", offsetMs: 0 }]
  };
  const pieces = buildPieces([cue], { minPieceSec: 0 });
  assert.equal(pieces.length, 2);
  // "I'm lilei," 占 10/26 字符 → 1000 + 2000*10/26
  assert.ok(Math.abs(pieces[0].endMs - (1000 + 2000 * 10 / 26)) < 1);
  assert.equal(pieces[0].text.trim(), "I'm lilei,");
  assert.equal(pieces[1].text.trim(), "what's your name?");
});

test('buildPieces: 有逐词偏移时按 seg 边界计时', () => {
  const cue = {
    startMs: 0, endMs: 2000,
    segs: [
      { text: 'Hello, ', offsetMs: 0 },
      { text: 'world.', offsetMs: 1000 }
    ]
  };
  const pieces = buildPieces([cue], { minPieceSec: 0 });
  assert.equal(pieces.length, 2);
  assert.equal(pieces[0].startMs, 0);
  assert.ok(Math.abs(pieces[0].endMs - 1000) < 1);
  assert.equal(pieces[1].startMs, 1000);
  assert.equal(pieces[1].endMs, 2000);
});

test('buildPieces: 短于 minPieceSec 的段被丢弃', () => {
  const cue = { startMs: 0, endMs: 2000, segs: [{ text: 'Ah.  Then we go.', offsetMs: 0 }] };
  const pieces = buildPieces([cue], { minPieceSec: 0.25 });
  assert.equal(pieces.length, 1);
  assert.equal(pieces[0].text.trim(), 'Then we go.');
});

test('buildPieces: 时间非法或重叠的段被丢弃', () => {
  const cue = { startMs: 0, endMs: 0, segs: [{ text: 'Hi.', offsetMs: 0 }] };
  assert.deepEqual(buildPieces([cue], { minPieceSec: 0 }), []);
});

test('cueHasInternalTiming: 单 seg 无偏移视为没有内部时间', () => {
  assert.equal(cueHasInternalTiming({ segs: [{ text: 'a b', offsetMs: 0 }] }), false);
  assert.equal(cueHasInternalTiming({ segs: [{ text: 'a', offsetMs: 0 }, { text: 'b', offsetMs: 500 }] }), true);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test tests/yt-sub-repeat.test.js`
Expected: FAIL —— `Cannot find module '../yt-sub-repeat/lib/caption-split.js'`

- [ ] **Step 3: 写 `yt-sub-repeat/manifest.json`**

```json
{
  "manifest_version": 3,
  "name": "YT Sub Repeat",
  "version": "0.1.0",
  "description": "在 YouTube 上把字幕按标点切句，每句自动回退重播两遍。",
  "permissions": ["storage"],
  "host_permissions": ["*://www.youtube.com/*"],
  "action": { "default_popup": "popup.html", "default_title": "YT Sub Repeat" },
  "content_scripts": [
    {
      "matches": ["*://www.youtube.com/watch*"],
      "js": ["page-hook.js"],
      "run_at": "document_start",
      "world": "MAIN"
    },
    {
      "matches": ["*://www.youtube.com/watch*"],
      "js": ["lib/caption-split.js", "lib/replay-state.js", "lib/track-match.js", "lib/timedtext.js", "lib/caption-observer.js", "content.js"],
      "run_at": "document_start"
    }
  ]
}
```

（`lib/replay-state.js` 在 Task 2 建；本任务先只写 `caption-split.js` 的名字，Task 2 再补上——**但 manifest 一次写全**，Task 1 就把 `lib/replay-state.js` 也列进去，Task 2 补文件。）

- [ ] **Step 4: 实现 `yt-sub-repeat/lib/caption-split.js`**

文件结构（跟 `edge-read-aloud/content.js` 的兼容写法一致）：

```js
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.YSRCaptionSplit = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const BOUNDARY_CHARS = ',;:—.?!，；：。？！…';

  function isBoundary(ch) { return BOUNDARY_CHARS.indexOf(ch) !== -1; }

  // 切分算法(按 spec):
  //   扫描 fullText,遇到边界字符时把连续的一串边界字符当成一个边界,
  //   边界字符归前一段(段的 endChar 包含它);切出来的段如果全是空白就丢掉。
  function splitCueText(fullText) { /* 见下 */ }

  // 一个 seg 是不是有内部时间(逐词偏移)
  function cueHasInternalTiming(cue) {
    const segs = (cue && cue.segs) || [];
    if (segs.length < 2) return false;
    return segs.some(s => (s.offsetMs || 0) > 0);
  }

  // buildPieces: 对每个 cue 先 splitCueText 拿到字符区间,
  // 再用 timeAt(字符下标) 把字符位置换算成毫秒:
  //   有内部时间 → 落在哪个 seg 就按该 seg 内字符比例插值
  //                segStart[i] = cue.startMs + segs[i].offsetMs
  //                segEnd[i]   = 下一个 seg 的 start,最后一段用 cue.endMs
  //   没有内部时间 → 在 [cue.startMs, cue.endMs] 上按字符数线性插值
  // 最后过滤: 时长 < minPieceSec 的段丢掉;endMs <= startMs 的丢掉;
  //           与上一段重叠的,把 startMs 顶到上一段的 endMs,仍非法就丢掉。
  function buildPieces(cues, opts) { /* 见下 */ }

  return { BOUNDARY_CHARS, isBoundary, splitCueText, cueHasInternalTiming, buildPieces };
});
```

`splitCueText` 的实现要点（逐条照做）：
- `start = 0`；扫描到边界字符 `i` 时，把后面连续的边界字符一起吃掉（`j` 走到连续边界串的末尾）。
- 段的字符区间是 `[start, j + 1)`，`text = fullText.slice(start, j + 1)`。
- 如果这段 `text.trim()` 为空 → 不产出，但 `start` 仍要推进到 `j + 1`。
- 扫描结束后，尾巴 `fullText.slice(start)` 若 `trim()` 非空则产出一段，`endChar = fullText.length`。
- 返回 `{ text, startChar, endChar }`，`startChar` 起点、`endChar` 终点（不含）。

`buildPieces` 的实现要点：
- `full = cue.segs.map(s => s.text).join('')`（**不要 trim**，字符下标要跟 seg 对得上）。
- seg 的字符区间：第 i 个 seg 占 `[charStart_i, charStart_i + segs[i].text.length)`。
- `timeAt(charIndex)`：有内部时间时二分/线性找包含该字符的 seg，`ratio = (charIndex - segCharStart) / segCharLen`，返回 `segStart + ratio * (segEnd - segStart)`；字符下标超出全文长度时钳到最后一个 seg 的 `segEnd`。没有内部时间时返回 `cue.startMs + cueDuration * charIndex / full.length`。
- `piece.startMs = timeAt(startChar)`，`piece.endMs = timeAt(endChar)`。
- `piece.text = full.slice(startChar, endChar)`（保留原始空格，展示时再 trim）。
- 全局按 `startMs` 排序输出。

- [ ] **Step 5: 跑测试确认通过**

Run: `node --test tests/yt-sub-repeat.test.js`
Expected: PASS —— 8 个 test 全过

- [ ] **Step 6: 提交**

```bash
git add yt-sub-repeat/manifest.json yt-sub-repeat/lib/caption-split.js tests/yt-sub-repeat.test.js
git commit -m "feat(yt-sub-repeat): 扩展骨架与字幕分句切分逻辑"
```

---

### Task 2: 复读状态机（纯逻辑）

**Files:**
- Create: `yt-sub-repeat/lib/replay-state.js`
- Modify: `tests/yt-sub-repeat.test.js`（追加测试）

**Interfaces:**
- Consumes: Task 1 的 `yt-sub-repeat/lib/caption-split.js`（本任务不依赖它，只依赖同样的模块导出写法）
- Produces: `yt-sub-repeat/lib/replay-state.js` 导出（挂 `globalThis.YSRReplayState`）：
  - `createState(pieces: Piece[]) -> State`，其中 `Piece = { startMs: number, endMs: number, text?: string }`，`State = { pieces: Array<Piece & { plays: number }>, lastT: number }`
  - `step(state: State, t: number, repeatTimes: number) -> number | null` —— 返回要倒回的目标毫秒，没倒回返回 `null`；**就地修改** `state`
  - `onUserSeek(state: State, t: number, repeatTimes: number) -> void` —— 就地重置
  - `onEnable(state: State, t: number, repeatTimes: number) -> void` —— 就地重置

- [ ] **Step 1: 写失败的测试**

追加到 `tests/yt-sub-repeat.test.js`：

```js
const { createState, step, onUserSeek, onEnable } = require('../yt-sub-repeat/lib/replay-state.js');

test('step: 一段默认听两遍 —— 第一次到末尾倒回,第二次到末尾放行', () => {
  const s = createState([{ startMs: 0, endMs: 1000 }]);
  assert.equal(step(s, 1000, 2), 0);            // 倒回本段开头
  assert.equal(s.pieces[0].plays, 1);
  assert.equal(step(s, 1000, 2), null);         // 第二遍听够了,放行
  assert.equal(s.pieces[0].plays, 2);
});

test('step: repeatTimes=3 时听三遍', () => {
  const s = createState([{ startMs: 0, endMs: 1000 }]);
  assert.equal(step(s, 1000, 3), 0);
  assert.equal(step(s, 1000, 3), 0);
  assert.equal(step(s, 1000, 3), null);
  assert.equal(s.pieces[0].plays, 3);
});

test('step: 一个 tick 跨过两个边界时只处理最早的,倒回后重新经过后面的', () => {
  const s = createState([
    { startMs: 0, endMs: 1000 },
    { startMs: 1000, endMs: 2000 }
  ]);
  // 从 0 直接跳到 2500:跨过两段
  assert.equal(step(s, 2500, 2), 0);            // 只倒回第一段
  assert.equal(s.pieces[0].plays, 1);
  assert.equal(s.pieces[1].plays, 0);            // 第二段还没算,等重新经过
  assert.equal(step(s, 1000, 2), null);         // 第一段第二遍,听够了
  assert.equal(step(s, 2000, 2), 1000);         // 第二段到末尾,倒回
  assert.equal(s.pieces[1].plays, 1);
});

test('step: 时间往回走时不动(交给 onUserSeek 处理)', () => {
  const s = createState([{ startMs: 0, endMs: 1000 }]);
  step(s, 1000, 2);
  assert.equal(step(s, 500, 2), null);
});

test('onUserSeek: 往回拖之后,后面的段重置为没听过', () => {
  const s = createState([
    { startMs: 0, endMs: 1000 },
    { startMs: 1000, endMs: 2000 },
    { startMs: 2000, endMs: 3000 }
  ]);
  s.pieces.forEach(p => { p.plays = 2; });
  onUserSeek(s, 500, 2);
  assert.equal(s.pieces[0].plays, 1);            // 跨在新位置上的段:已经听过一部分
  assert.equal(s.pieces[1].plays, 0);            // 之后:重置
  assert.equal(s.pieces[2].plays, 0);
  assert.equal(s.lastT, 500);
});

test('onUserSeek: 往前拖之后,之前的段标成听够了', () => {
  const s = createState([
    { startMs: 0, endMs: 1000 },
    { startMs: 1000, endMs: 2000 }
  ]);
  onUserSeek(s, 1500, 2);
  assert.equal(s.pieces[0].plays, 2);
  assert.equal(s.pieces[1].plays, 1);
});

test('onEnable: 中途打开时当前段不复读,之后的段照常', () => {
  const s = createState([
    { startMs: 0, endMs: 1000 },
    { startMs: 1000, endMs: 2000 }
  ]);
  onEnable(s, 500, 2);
  assert.equal(s.pieces[0].plays, 1);
  assert.equal(s.pieces[1].plays, 0);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test tests/yt-sub-repeat.test.js`
Expected: FAIL —— `Cannot find module '../yt-sub-repeat/lib/replay-state.js'`

- [ ] **Step 3: 实现 `yt-sub-repeat/lib/replay-state.js`**

同样的 UMD 兼容写法（挂 `globalThis.YSRReplayState`），导出 `createState` / `step` / `onUserSeek` / `onEnable`。

实现要点（逐条照做，`step` 的语义见 spec 的"主循环"）：

```js
function createState(pieces) {
  return {
    pieces: (pieces || []).map(p => ({ startMs: p.startMs, endMs: p.endMs, text: p.text || '', plays: 0 })),
    lastT: 0
  };
}

function step(state, t, repeatTimes) {
  if (t < state.lastT) { state.lastT = t; return null; }          // 往回走 → 交给 onUserSeek
  const crossed = state.pieces
    .filter(p => state.lastT < p.endMs && t >= p.endMs)
    .sort((a, b) => a.endMs - b.endMs);
  for (const p of crossed) {
    if (p.plays >= repeatTimes) continue;                          // 遍数够了,继续往前
    p.plays++;
    if (p.plays < repeatTimes) { state.lastT = p.startMs; return p.startMs; }  // 倒回本段开头
  }
  state.lastT = t;
  return null;
}

function onUserSeek(state, t, repeatTimes) {
  for (const p of state.pieces) {
    if (p.endMs <= t) p.plays = repeatTimes;        // 已经在新位置之前:听够了
    else if (p.startMs >= t) p.plays = 0;            // 还没到:重置
    else p.plays = 1;                                // 跨在新位置上:听过一部分,不倒回
  }
  state.lastT = t;
}

function onEnable(state, t, repeatTimes) {
  for (const p of state.pieces) {
    if (p.startMs <= t && t < p.endMs) p.plays = 1;  // 当前这段不复读
  }
  state.lastT = t;
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `node --test tests/yt-sub-repeat.test.js`
Expected: PASS —— 16 个 test 全过

- [ ] **Step 5: 提交**

```bash
git add yt-sub-repeat/lib/replay-state.js tests/yt-sub-repeat.test.js
git commit -m "feat(yt-sub-repeat): 分句复读状态机"
```

---

### Task 3: `page-hook.js` —— MAIN 世界取播放器数据

**Files:**
- Create: `yt-sub-repeat/page-hook.js`

**Interfaces:**
- Consumes: 无
- Produces: 跨世界消息协议（`window.postMessage`，**载荷里的大对象一律先 `JSON.stringify`**）
  - 页面 → 内容脚本：`{ source: 'ysr-page', type: 'player-response', payload: <string> }`（`payload` 是播放器响应的 JSON 字符串）
  - 页面 → 内容脚本：`{ source: 'ysr-page', type: 'navigated' }`
  - 内容脚本 → 页面：`{ source: 'ysr-content', type: 'request-player-response' }`

- [ ] **Step 1: 写 `yt-sub-repeat/page-hook.js`**

```js
// MAIN 世界:隔离世界读不到页面全局变量(window.ytInitialPlayerResponse 是 undefined),
// 所以由这个脚本在页面上下文里取播放器响应,再用 postMessage 交给内容脚本。
(function () {
  'use strict';

  const SOURCE = 'ysr-page';
  let lastSent = '';

  function findMoviePlayer() {
    return document.getElementById('movie_player');
  }

  function readPlayerResponse() {
    const mp = findMoviePlayer();
    if (!mp || typeof mp.getPlayerResponse !== 'function') return null;
    try { return mp.getPlayerResponse() || null; } catch (e) { return null; }
  }

  function sendPlayerResponse() {
    const resp = readPlayerResponse();
    if (!resp) return false;
    const payload = JSON.stringify(resp);
    if (payload === lastSent) return true;      // 没变就不重复发
    lastSent = payload;
    window.postMessage({ source: SOURCE, type: 'player-response', payload: payload }, '*');
    return true;
  }

  // 内容脚本随时可以问
  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const msg = e.data;
    if (!msg || msg.source !== 'ysr-content') return;
    if (msg.type === 'request-player-response') sendPlayerResponse();
  });

  // SPA 换视频后重新推一次
  window.addEventListener('yt-navigate-finish', () => {
    lastSent = '';
    window.postMessage({ source: SOURCE, type: 'navigated' }, '*');
    sendPlayerResponse();
  });

  // 播放器元素是后建起来的,轮询到它出现为止
  let tries = 0;
  const timer = setInterval(() => {
    tries++;
    if (sendPlayerResponse() || tries > 60) clearInterval(timer);
  }, 500);
})();
```

要点：
- `lastSent` 比较的是整个 JSON 字符串，避免同一个响应反复发。
- `yt-navigate-finish` 由 YouTube 页面派发；MAIN 世界能收到。
- `document_start` 时 `#movie_player` 还不存在，所以要轮询。

- [ ] **Step 2: 手动确认文件能被加载**

Run: `node --check yt-sub-repeat/page-hook.js`
Expected: 无输出（语法正确）

- [ ] **Step 3: 提交**

```bash
git add yt-sub-repeat/page-hook.js
git commit -m "feat(yt-sub-repeat): MAIN 世界取播放器数据"
```

---

### Task 4: `content.js` —— 取字幕轨、拉 cue、选轨

**Files:**
- Create: `yt-sub-repeat/lib/track-match.js`
- Create: `yt-sub-repeat/content.js`
- Modify: `tests/yt-sub-repeat.test.js`（追加测试）

**Interfaces:**
- Consumes:
  - Task 1 的 `globalThis.YSRCaptionSplit.buildPieces(cues, { minPieceSec })`
  - Task 3 的消息协议（`ysr-page` / `ysr-content`）
- Produces:
  - `yt-sub-repeat/lib/track-match.js` 导出（挂 `globalThis.YSRTrackMatch`）：
    - `normalizeForCompare(text: string) -> string` —— 小写 + 去掉所有空白
    - `detectScriptLang(text: string) -> 'zh' | 'en'`
    - `matchVisibleText(cues: Cue[], visibleText: string) -> boolean` —— 逐字忽略大小写/空白后是否命中
    - `pickByLanguage(tracks: Track[], lang: string) -> Track[]` —— 语种相符的轨（没有则返回原数组）
  - `yt-sub-repeat/content.js` 内部（不导出）：
    - `findVideo() -> HTMLVideoElement | null`
    - `readTracklist(playerResponse) -> Array<{ vssId, languageCode, name, baseUrl }>`
    - `fetchCues(baseUrl, opts) -> Promise<Cue[]>` —— `opts` 可带 `tlang`
    - `pickTrack(tracks, visibleText) -> Promise<Track | null>` —— 自动选轨
    - `loadCuesForVideo() -> Promise<void>` —— 装配完成后调用 `applyPieces(cues)`
    - `applyPieces(cues) -> void` —— 调 `buildPieces` 并重建状态机
    - `resetForNavigation() -> void` —— SPA 换视频时清状态
    - `getStatus() -> object` —— 给 popup 的状态对象（见 Task 6）

- [ ] **Step 1: 写失败的测试（字幕轨匹配）**

追加到 `tests/yt-sub-repeat.test.js`：

```js
const { normalizeForCompare, detectScriptLang, matchVisibleText, pickByLanguage } = require('../yt-sub-repeat/lib/track-match.js');

test('normalizeForCompare: 小写并去掉所有空白', () => {
  assert.equal(normalizeForCompare('  I\'m LiLei,  what\'s '), "i'mlilei,what's");
});

test('detectScriptLang: 中文与英文分开', () => {
  assert.equal(detectScriptLang('你好，世界'), 'zh');
  assert.equal(detectScriptLang("what's your name?"), 'en');
});

test('matchVisibleText: 忽略大小写和空白后能命中翻译轨', () => {
  const cues = [{ text: '我 是 李雷' }, { text: "What's your name?" }];
  assert.equal(matchVisibleText(cues, '我 是 李雷'), true);
  assert.equal(matchVisibleText(cues, "what's  your name?"), true);
  assert.equal(matchVisibleText(cues, 'nothing here'), false);
});

test('pickByLanguage: 语种相符的排前面,没有相符的原样返回', () => {
  const tracks = [
    { vssId: 'a', languageCode: 'en' },
    { vssId: 'b', languageCode: 'zh-Hans' }
  ];
  assert.deepEqual(pickByLanguage(tracks, 'zh').map(t => t.vssId), ['b']);
  assert.deepEqual(pickByLanguage(tracks, 'fr').map(t => t.vssId), ['a', 'b']);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test tests/yt-sub-repeat.test.js`
Expected: FAIL —— `Cannot find module '../yt-sub-repeat/lib/track-match.js'`

- [ ] **Step 3: 实现 `yt-sub-repeat/lib/track-match.js`**

同样的 UMD 兼容写法（挂 `globalThis.YSRTrackMatch`）：

```js
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.YSRTrackMatch = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function normalizeForCompare(text) {
    return String(text == null ? '' : text).toLowerCase().replace(/\s+/g, '');
  }

  // 出现中日韩文字就算中文,否则按英文处理
  function detectScriptLang(text) {
    return /[一-鿿぀-ヿ가-힯]/.test(String(text || '')) ? 'zh' : 'en';
  }

  function matchVisibleText(cues, visibleText) {
    const target = normalizeForCompare(visibleText);
    if (!target) return false;
    return (cues || []).some(c => normalizeForCompare(c.text) === target);
  }

  // 语种相符的排前面;一个都不相符就原样返回
  function pickByLanguage(tracks, lang) {
    const list = tracks || [];
    const same = list.filter(t => String(t.languageCode || '').toLowerCase().indexOf(lang) === 0);
    return same.length ? same : list.slice();
  }

  return { normalizeForCompare, detectScriptLang, matchVisibleText, pickByLanguage };
});
```

- [ ] **Step 4: 写 `content.js` 的骨架与取数部分**

文件结构：一个 IIFE，顶部是配置和状态常量。

```js
(function () {
  'use strict';

  const LOG = '[ysr]';
  const PAGE_SOURCE = 'ysr-page';
  const CONTENT_SOURCE = 'ysr-content';
  const MAX_AUTO_TRACKS = 4;              // 自动选轨时最多拉几条比对

  const DEFAULTS = {
    repeatEnabled: false,
    repeatTimes: 2,
    minPieceSec: 0.25,
    trackVssId: ''
  };

  let settings = { ...DEFAULTS };
  let playerResponse = null;              // 页面传来的播放器响应
  let tracks = [];                        // 字幕轨清单
  let currentTrack = null;                // 正在用的轨
  let cues = [];                          // 当前轨的 cue
  let state = null;                       // 复读状态机
  let video = null;
  ...
})();
```

`readTracklist`：

```js
function readTracklist(resp) {
  const list = resp && resp.captions && resp.captions.playerCaptionsTracklistRenderer;
  const raw = (list && list.captionTracks) || [];
  return raw.map(t => ({
    vssId: t.vssId || '',
    languageCode: t.languageCode || '',
    name: (t.name && (t.name.simpleText || t.name.runs && t.name.runs.map(r => r.text).join(''))) || t.languageCode || '',
    baseUrl: t.baseUrl || ''
  })).filter(t => t.baseUrl);
}
```

`fetchCues`（json3，容错版）：

```js
async function fetchCues(baseUrl, opts) {
  const u = new URL(baseUrl);
  u.searchParams.set('fmt', 'json3');
  if (opts && opts.tlang) u.searchParams.set('tlang', opts.tlang);
  const res = await fetch(u.toString(), { credentials: 'omit' });
  if (!res.ok) throw new Error('timedtext fetch failed: ' + res.status);
  const data = await res.json();
  const events = (data.events || []).filter(e => Array.isArray(e.segs) && e.segs.length);
  events.forEach((e, i) => {
    e._startMs = e.tStartMs || 0;
    e._endMs = (e.dDurationMs != null)
      ? e._startMs + e.dDurationMs
      : (events[i + 1] ? events[i + 1].tStartMs : e._startMs + 2000);
  });
  return events
    .filter(e => e._endMs > e._startMs)
    .map(e => ({
      startMs: e._startMs,
      endMs: e._endMs,
      segs: e.segs.map(s => ({ text: s.utf8 || '', offsetMs: s.tOffsetMs || 0 })),
      text: e.segs.map(s => s.utf8 || '').join('').trim()
    }))
    .filter(c => c.text);
}
```

`pickTrack`（自动选轨，按 spec；纯逻辑部分在 `lib/track-match.js`）：

```js
async function pickTrack(allTracks, visibleText) {
  if (!allTracks.length) return null;
  const M = globalThis.YSRTrackMatch;
  const want = M.detectScriptLang(visibleText);
  const sameScript = M.pickByLanguage(allTracks, want);
  const candidates = sameScript.slice(0, MAX_AUTO_TRACKS);
  for (const t of candidates) {
    try {
      const cs = await fetchCues(t.baseUrl);
      if (M.matchVisibleText(cs, visibleText)) return t;
    } catch (e) { /* 换下一条 */ }
  }
  // 都没匹配上:试翻译轨(用户开了自动翻译时,屏幕上是翻译后的文字)
  if (sameScript.length) {
    const base = allTracks[0];
    try {
      const cs = await fetchCues(base.baseUrl, { tlang: sameScript[0].languageCode });
      if (M.matchVisibleText(cs, visibleText)) {
        // 把 tlang 拼进 baseUrl,后面 loadCuesForVideo 直接用 currentTrack.baseUrl 就能拿到同样内容
        const u = new URL(base.baseUrl);
        u.searchParams.set('tlang', sameScript[0].languageCode);
        return { ...base, baseUrl: u.toString(), translated: true };
      }
    } catch (e) { /* 放弃 */ }
  }
  return candidates[0] || allTracks[0];
}
```

`loadCuesForVideo`：

```js
async function loadCuesForVideo() {
  if (!tracks.length) { cues = []; applyPieces([]); return; }
  let track = null;
  const manual = settings.trackVssId && tracks.find(t => t.vssId === settings.trackVssId);
  if (manual) {
    track = manual;
  } else {
    const visible = currentCaptionText();
    track = await pickTrack(tracks, visible);
  }
  currentTrack = track;
  try {
    cues = track ? await fetchCues(track.baseUrl) : [];
  } catch (e) {
    console.warn(LOG, '拉字幕失败', e);
    cues = [];
    // 签名可能过期:重新取一次播放器响应再试一次
    requestPlayerResponse();
  }
  applyPieces(cues);
}

function applyPieces(nextCues) {
  const pieces = globalThis.YSRCaptionSplit.buildPieces(nextCues || [], { minPieceSec: settings.minPieceSec });
  state = globalThis.YSRReplayState.createState(pieces);
  console.log(LOG, '装配分句', pieces.length, '段');
}
```

`currentCaptionText`：

```js
function currentCaptionText() {
  const el = document.querySelector('.ytp-caption-segment');
  return el ? (el.textContent || '') : '';
}
```

消息接收（页面 → 内容脚本）：

```js
function resetForNavigation() {
  state = null;
  cues = [];
  tracks = [];
  currentTrack = null;
  playerResponse = null;
}

window.addEventListener('message', (e) => {
  if (e.source !== window) return;
  const msg = e.data;
  if (!msg || msg.source !== PAGE_SOURCE) return;
  if (msg.type === 'player-response') {
    try {
      playerResponse = JSON.parse(msg.payload);
      tracks = readTracklist(playerResponse);
      loadCuesForVideo();
    } catch (err) {
      console.warn(LOG, '播放器响应解析失败', err);
    }
  } else if (msg.type === 'navigated') {
    resetForNavigation();
  }
});
```

主动要一次播放器响应：

```js
function requestPlayerResponse() {
  window.postMessage({ source: CONTENT_SOURCE, type: 'request-player-response' }, '*');
}
```

- [ ] **Step 5: 跑测试确认通过**

Run: `node --test tests/yt-sub-repeat.test.js`
Expected: PASS —— 20 个 test 全过

- [ ] **Step 6: 手动确认语法**

Run: `node --check yt-sub-repeat/content.js && node --check yt-sub-repeat/lib/track-match.js`
Expected: 无输出

- [ ] **Step 7: 提交**

```bash
git add yt-sub-repeat/lib/track-match.js yt-sub-repeat/content.js tests/yt-sub-repeat.test.js
git commit -m "feat(yt-sub-repeat): 取字幕轨、拉 json3、自动选轨"
```

---

### Task 5: `content.js` —— 主循环、倒回、seek 处理、开关与热键

**Files:**
- Modify: `yt-sub-repeat/content.js`

**Interfaces:**
- Consumes: Task 2 的 `globalThis.YSRReplayState`（`createState` / `step` / `onUserSeek` / `onEnable`），Task 4 的 `applyPieces` / `findVideo` / `loadCuesForVideo`
- Produces: `getStatus()`（Task 6 的 popup 用），字段：
  - `{ ok: true, trackCount, tracks: [{ vssId, name, languageCode }], currentTrackName, videoTitle, repeatEnabled, repeatTimes, minPieceSec, trackVssId }`
  - 失败时 `{ ok: false, error: '<原因>' }`

- [ ] **Step 1: 写主循环与倒回**

```js
  // ---- 视频与播放状态 ----
  let internalSeek = null;        // { targetMs, at } —— 插件自己发起的 seek

  function findVideo() {
    return document.querySelector('.html5-main-video')
      || document.querySelector('#movie_player video')
      || document.querySelector('video');
  }

  function tick() {
    if (!state || !video) return;
    const t = video.currentTime * 1000;
    // 后台标签页不做倒回(定时器被降频,倒回会晚很多)
    if (document.hidden) { state.lastT = t; return; }
    if (video.paused || video.ended) { state.lastT = t; return; }
    const seekTo = globalThis.YSRReplayState.step(state, t, settings.repeatTimes);
    if (seekTo !== null && seekTo !== undefined) {
      internalSeek = { targetMs: seekTo, at: Date.now() };
      video.currentTime = seekTo / 1000;
    }
  }
```

循环启动（**只启动一次**——YouTube 换视频会换掉 `<video>` 元素，如果每次都新起一个 rAF 循环，旧循环不会停，会把同一次 tick 跑好几遍）：

```js
  let rafId = 0;
  function startLoop() {
    if (rafId) return;
    const raf = () => { tick(); rafId = requestAnimationFrame(raf); };
    rafId = requestAnimationFrame(raf);
  }
```

`timeupdate`（约 4Hz）作为补充驱动，挂在 `<video>` 元素上（元素换了就重新挂）。

- [ ] **Step 2: 写 seek 处理**

```js
  function isInternalSeek() {
    if (!internalSeek) return false;
    if (!video) return false;
    const now = Date.now();
    if (now - internalSeek.at > 2000) return false;
    return Math.abs(video.currentTime * 1000 - internalSeek.targetMs) < 500;
  }

  function onSeeking() {
    if (!state) return;
    const t = video.currentTime * 1000;
    if (isInternalSeek()) {
      // 插件自己倒回的:只同步 lastT,不动 plays
      state.lastT = t;
      internalSeek = null;
      return;
    }
    // 用户 seek(也包括 YouTube 自己的跳转:广告、清晰度切换)
    globalThis.YSRReplayState.onUserSeek(state, t, settings.repeatTimes);
  }
```

挂载：`video.addEventListener('seeking', onSeeking)`。

- [ ] **Step 3: 写设置读写、开关、热键**

```js
  function loadSettings(cb) {
    try {
      chrome.storage.local.get(Object.keys(DEFAULTS), (res) => {
        if (res) settings = { ...DEFAULTS, ...res };
        if (typeof cb === 'function') cb();
      });
    } catch (e) { if (typeof cb === 'function') cb(); }
  }

  function onSettingsChanged(changes, area) {
    if (area !== 'local') return;
    const wasEnabled = settings.repeatEnabled;
    Object.keys(DEFAULTS).forEach(k => {
      if (Object.prototype.hasOwnProperty.call(changes, k)) settings[k] = changes[k].newValue;
    });
    settings.repeatTimes = Math.min(5, Math.max(2, Number(settings.repeatTimes) || 2));
    settings.minPieceSec = Math.max(0, Number(settings.minPieceSec) || 0);
    if (!wasEnabled && settings.repeatEnabled) {
      // 中途打开:当前段不复读,从下一段开始
      if (state && video) globalThis.YSRReplayState.onEnable(state, video.currentTime * 1000, settings.repeatTimes);
    }
    if (!settings.repeatEnabled && state) {
      // 关掉:所有段标成听够了,顺手把当前视频的段清空
      globalThis.YSRReplayState.onUserSeek(state, Infinity, settings.repeatTimes);
    }
    if (changes.minPieceSec) {
      // 阈值变了:按新阈值重新装配
      applyPieces(cues);
    }
  }
```

热键（`Alt+R`）：

```js
  document.addEventListener('keydown', (e) => {
    const tag = (e.target && e.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || (e.target && e.target.isContentEditable)) return;
    if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.code !== 'KeyR' && e.key !== 'r' && e.key !== 'R') return;
    e.preventDefault();
    const next = !settings.repeatEnabled;
    settings.repeatEnabled = next;
    try { chrome.storage.local.set({ repeatEnabled: next }, () => {}); } catch (err) { /* 忽略 */ }
  }, true);
```

> 存储变化会通过 `chrome.storage.onChanged` 回到 `onSettingsChanged`，所以开关状态的收敛点只有一处。

- [ ] **Step 4: 写初始化与换视频处理**

```js
  function watchVideo() {
    const v = findVideo();
    if (!v || v === video) return;
    video = v;
    video.addEventListener('seeking', onSeeking);
    video.addEventListener('timeupdate', tick);
    startLoop();
  }

  function init() {
    loadSettings(() => {
      watchVideo();
      startLoop();
      requestPlayerResponse();
      // 播放器元素是后建的,轮询找视频元素
      const timer = setInterval(() => {
        watchVideo();
        if (video && playerResponse) clearInterval(timer);
      }, 500);
      chrome.storage.onChanged.addListener(onSettingsChanged);
      document.addEventListener('yt-navigate-finish', () => {
        // SPA 换视频:清空状态,重新取字幕
        resetForNavigation();
        requestPlayerResponse();
      });
    });
  }

  init();
```

- [ ] **Step 5: 手动确认语法**

Run: `node --check yt-sub-repeat/content.js`
Expected: 无输出

- [ ] **Step 6: 提交**

```bash
git add yt-sub-repeat/content.js
git commit -m "feat(yt-sub-repeat): 复读主循环、倒回与开关热键"
```

---

### Task 6: popup —— 开关、遍数、字幕轨、状态

**Files:**
- Create: `yt-sub-repeat/popup.html`
- Create: `yt-sub-repeat/popup.css`
- Create: `yt-sub-repeat/popup.js`

**Interfaces:**
- Consumes: Task 5 的 `getStatus()`（通过 `chrome.tabs.sendMessage(tab.id, { type: 'ysr:status' })`）
- Produces: popup 通过 `chrome.storage.local.set` 写 `repeatEnabled` / `repeatTimes` / `minPieceSec` / `trackVssId`

- [ ] **Step 1: 写 `popup.html`**

```html
<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <link rel="stylesheet" href="popup.css">
</head>
<body>
    <div class="container">
        <h3>YT Sub Repeat</h3>

        <div class="option">
            <label class="switch">
                <input type="checkbox" id="enabledCheckbox">
                <span class="slider"></span>
            </label>
            <span class="option-label">启用分句复读</span>
        </div>

        <div class="field">
            <label for="timesSelect">每段遍数</label>
            <select id="timesSelect">
                <option value="2">2</option>
                <option value="3">3</option>
                <option value="4">4</option>
                <option value="5">5</option>
            </select>
        </div>

        <div class="field">
            <label for="minPieceInput">最短重播时长(秒)</label>
            <input type="number" id="minPieceInput" min="0" max="3" step="0.05">
        </div>

        <div class="field">
            <label for="trackSelect">字幕轨</label>
            <select id="trackSelect"></select>
        </div>

        <div class="status" id="status">读取中…</div>
        <p class="hint">快捷键 Alt+R</p>
    </div>
    <script src="popup.js"></script>
</body>
</html>
```

- [ ] **Step 2: 写 `popup.css`**

复用 `yt-sub-color/popup.css` 的开关样式（`.switch` / `.slider`），加 `.field` / `.status` / `.hint` 三个类：

```css
body { width: 260px; margin: 0; font-family: system-ui, "Segoe UI", "Microsoft YaHei", sans-serif; background: #1e1e1e; color: #e0e0e0; }
.container { padding: 12px 14px; }
h3 { margin: 0 0 10px; font-size: 14px; }
.option { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; }
.option-label { font-size: 13px; }
.field { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
.field label { font-size: 12px; color: #bbb; }
.field select, .field input { background: #252525; color: #cfd8dc; border: 1px solid #444; border-radius: 4px; padding: 3px 6px; font-size: 12px; }
.field input { width: 70px; }
.status { margin-top: 10px; font-size: 12px; color: #888; }
.hint { margin: 6px 0 0; font-size: 11px; color: #666; }
```

（`.switch` / `.slider` 的完整样式从 `yt-sub-color/popup.css` 抄过来，两个文件互不影响。）

- [ ] **Step 3: 写 `popup.js`**

```js
(function () {
  'use strict';

  const DEFAULTS = { repeatEnabled: false, repeatTimes: 2, minPieceSec: 0.25, trackVssId: '' };

  function save(patch) {
    try { chrome.storage.local.set(patch, () => {}); } catch (e) { /* 忽略 */ }
  }

  async function askStatus() {
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const tab = tabs && tabs[0];
      if (!tab) return { ok: false, error: '找不到当前标签页' };
      return await chrome.tabs.sendMessage(tab.id, { type: 'ysr:status' });
    } catch (e) {
      return { ok: false, error: '当前页面不是 YouTube 播放页' };
    }
  }

  function fillTracks(tracks, currentVssId) {
    const sel = document.getElementById('trackSelect');
    sel.innerHTML = '';
    const auto = document.createElement('option');
    auto.value = '';
    auto.textContent = '自动';
    sel.appendChild(auto);
    tracks.forEach(t => {
      const o = document.createElement('option');
      o.value = t.vssId;
      o.textContent = t.name + (t.languageCode ? ' (' + t.languageCode + ')' : '');
      sel.appendChild(o);
    });
    sel.value = currentVssId || '';
  }

  document.addEventListener('DOMContentLoaded', async () => {
    const enabled = document.getElementById('enabledCheckbox');
    const times = document.getElementById('timesSelect');
    const minPiece = document.getElementById('minPieceInput');
    const trackSel = document.getElementById('trackSelect');
    const status = document.getElementById('status');

    const stored = await chrome.storage.local.get(Object.keys(DEFAULTS));
    const s = { ...DEFAULTS, ...(stored || {}) };
    enabled.checked = !!s.repeatEnabled;
    times.value = String(s.repeatTimes);
    minPiece.value = String(s.minPieceSec);

    enabled.addEventListener('change', () => save({ repeatEnabled: enabled.checked }));
    times.addEventListener('change', () => save({ repeatTimes: Number(times.value) || 2 }));
    minPiece.addEventListener('change', () => save({ minPieceSec: Math.max(0, Number(minPiece.value) || 0) }));
    trackSel.addEventListener('change', () => save({ trackVssId: trackSel.value }));

    const st = await askStatus();
    if (!st || !st.ok) {
      status.textContent = (st && st.error) || '当前页面不是 YouTube 播放页';
      trackSel.disabled = true;
      return;
    }
    status.textContent = '当前视频 ' + st.trackCount + ' 条字幕轨'
      + (st.currentTrackName ? '，在用：' + st.currentTrackName : '');
    fillTracks(st.tracks || [], s.trackVssId);
  });
})();
```

- [ ] **Step 4: 在 `content.js` 里补上 `getStatus()` 和消息处理**

在 Task 5 的 `content.js` 里追加：

```js
  function getStatus() {
    return {
      ok: true,
      trackCount: tracks.length,
      tracks: tracks.map(t => ({ vssId: t.vssId, name: t.name, languageCode: t.languageCode })),
      currentTrackName: currentTrack ? currentTrack.name : '',
      videoTitle: document.title,
      repeatEnabled: !!settings.repeatEnabled,
      repeatTimes: settings.repeatTimes,
      minPieceSec: settings.minPieceSec,
      trackVssId: settings.trackVssId
    };
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || msg.type !== 'ysr:status') return;
    sendResponse(getStatus());
    return true;
  });
```

- [ ] **Step 5: 手动确认语法**

Run: `node --check yt-sub-repeat/popup.js && node --check yt-sub-repeat/content.js`
Expected: 无输出

- [ ] **Step 6: 提交**

```bash
git add yt-sub-repeat/popup.html yt-sub-repeat/popup.css yt-sub-repeat/popup.js yt-sub-repeat/content.js
git commit -m "feat(yt-sub-repeat): popup 开关与状态面板"
```

---

### Task 7: README + 手动验证清单

**Files:**
- Create: `yt-sub-repeat/README.md`

**Interfaces:**
- Consumes: 无
- Produces: 用户照着做的加载与验证步骤

- [ ] **Step 1: 写 `yt-sub-repeat/README.md`**

内容包含：
- 扩展是干什么的（一句话）+ 复读效果示例（`I'm lilei,` → 听两遍）
- **加载方式**：Edge/Chrome → `edge://extensions`（或 `chrome://extensions`）→ 打开「开发人员模式」→「加载解压缩的扩展」→ 选 `yt-sub-repeat` 目录
- **使用**：打开任意 YouTube 播放页 → 点扩展图标打开 popup → 打开「启用分句复读」→ 或按 `Alt+R`
- **设置说明**：每段遍数（2~5）、最短重播时长、字幕轨（自动 / 手动指定）
- **已知限制**：只在 `/watch` 页面生效；标签页切到后台不复读；人工字幕的切分点是估算的（可能差 100~300ms）；视频画面会跟着倒回
- **排错**：没反应时看控制台有没有 `[ysr]` 开头的日志

- [ ] **Step 2: 提交**

```bash
git add yt-sub-repeat/README.md
git commit -m "docs(yt-sub-repeat): 加载与使用说明"
```

---

### Task 8: 整体自检

**Files:**
- Modify: 无（只检查）

- [ ] **Step 1: 跑全部单元测试**

Run: `node --test tests/yt-sub-repeat.test.js`
Expected: PASS —— 20 个 test 全过

- [ ] **Step 2: 检查扩展能被打包加载所需的文件齐全**

Run: `ls yt-sub-repeat yt-sub-repeat/lib`
Expected:
```
yt-sub-repeat:
README.md  content.js  lib  manifest.json  page-hook.js  popup.css  popup.html  popup.js

yt-sub-repeat/lib:
caption-split.js  replay-state.js  track-match.js
```

- [ ] **Step 3: 检查 manifest 的 content_scripts 顺序与 world 设置**

Run: `node -e "const m=require('./yt-sub-repeat/manifest.json'); console.log(JSON.stringify(m.content_scripts.map(c=>({js:c.js,world:c.world||'ISOLATED'})),null,1))"`
Expected:
```
[
 { "js": [ "page-hook.js" ], "world": "MAIN" },
 { "js": [ "lib/caption-split.js", "lib/replay-state.js", "lib/track-match.js", "content.js" ], "world": "ISOLATED" }
]
```

- [ ] **Step 4: 把手动验证清单交给用户**

按 spec 的"验证（用户手动）"表逐条列出用例，说明"浏览器里的最终验证由用户做"；把 `node --test` 的结果一并报给用户。
