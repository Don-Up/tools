// 定时复读状态机:按固定时长(默认 10 秒)把视频切成一段段,
// 每段播完一遍就倒回本段开头再播一遍,然后继续往下一段走。
//
// 跟分句复读(replay-state.js)是两套独立的状态机:定时复读不需要字幕,
// 只看播放位置。两者同时打开时由 content.js 让定时复读优先。
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.YSRTimedRepeat = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // t: 当前播放位置(毫秒)。第一段从这里开始算 [t, t + intervalMs]。
  function createState(t, intervalMs) {
    const dur = Math.max(1000, Number(intervalMs) || 10000);
    const start = typeof t === 'number' ? t : 0;
    return {
      chunkStartMs: start,
      chunkEndMs: start + dur,
      intervalMs: dur,
      repeated: false,          // 这一段是否已经倒回重播过
      lastT: start
    };
  }

  // 从当前位置重新起一段(用户拖进度条、打开开关、改间隔、切后台回来时)。
  function reset(state, t) {
    const start = typeof t === 'number' ? t : 0;
    state.chunkStartMs = start;
    state.chunkEndMs = start + state.intervalMs;
    state.repeated = false;
    state.lastT = start;
  }

  // 推进一次。t = 当前播放位置(毫秒)。
  // 返回要倒回的目标(毫秒),不用倒回就返回 null。就地修改 state。
  function step(state, t) {
    // 时间往回走了 → 交给 onSeeking 处理
    if (t < state.lastT) { state.lastT = t; return null; }

    if (t >= state.chunkEndMs) {
      if (!state.repeated) {
        // 这一段第一遍播完 → 倒回本段开头重播一遍
        state.repeated = true;
        state.lastT = state.chunkStartMs;
        return state.chunkStartMs;
      }
      // 这一段已经重播过 → 接下一段(一次跨过好几段时也接上)
      while (t >= state.chunkEndMs) {
        state.chunkStartMs = state.chunkEndMs;
        state.chunkEndMs = state.chunkStartMs + state.intervalMs;
        state.repeated = false;
      }
    }
    state.lastT = t;
    return null;
  }

  return {
    createState: createState,
    reset: reset,
    step: step
  };
});
