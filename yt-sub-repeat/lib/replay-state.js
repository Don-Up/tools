// 复读状态机:决定"什么时候把视频倒回这一段的开头"。
//
// 每段有一个 plays 计数器 = 已经听完几遍。需要总共听 repeatTimes 遍,
// 所以每段要倒回 repeatTimes - 1 次。
//
// 倒回靠的是"跨过段末尾"这个事件:第一次跨到末尾 → 倒回段开头重播;
// 重播后再次跨到末尾 → 遍数够了,放行。
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.YSRReplayState = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // lastT: 当前播放位置(毫秒)。装好分句时把它设成用户现在的位置,
  // 否则下一步会把"从头到现在的所有段"当成刚跨过的边界,一口气倒回视频开头。
  function createState(pieces, lastT) {
    return {
      pieces: (pieces || []).map(p => ({
        startMs: p.startMs,
        endMs: p.endMs,
        text: p.text || '',
        plays: 0
      })),
      lastT: typeof lastT === 'number' ? lastT : 0
    };
  }

  // 推进一次。t = 当前播放位置(毫秒)。
  // 返回要倒回的目标(毫秒),不用倒回就返回 null。就地修改 state。
  function step(state, t, repeatTimes) {
    // 时间往回走了 → 用户在拖进度条,交给 onUserSeek 处理
    if (t < state.lastT) { state.lastT = t; return null; }

    // 本次跨过了哪些段的末尾(可能跨过多个:倍速播放或掉帧)
    const crossed = state.pieces
      .filter(p => state.lastT < p.endMs && t >= p.endMs)
      .sort((a, b) => a.endMs - b.endMs);

    for (const p of crossed) {
      if (p.plays >= repeatTimes) continue;         // 遍数够了,继续往前
      p.plays++;
      if (p.plays < repeatTimes) {
        // 还要再听一遍 → 倒回本段开头。
        // 这里就返回:倒回后时间线从这一段重新开始,后面的段等重新经过时再算。
        state.lastT = p.startMs;
        return p.startMs;
      }
    }
    state.lastT = t;
    return null;
  }

  // 用户拖了进度条(也包括 YouTube 自己的跳转:广告、清晰度切换)。
  // 新位置之前的段:听够了;之后的段:重置成没听过,可以重新复读;
  // 跨在新位置上的那一段:已经听过一部分,不再倒回(免得把用户刚跳过的一截倒回去)。
  function onUserSeek(state, t, repeatTimes) {
    for (const p of state.pieces) {
      if (p.endMs <= t) p.plays = repeatTimes;
      else if (p.startMs >= t) p.plays = 0;
      else p.plays = 1;
    }
    state.lastT = t;
  }

  // 打开开关(或重新打开):当前位置之前的段算听过了,当前正在播的那一段
  // 不复读,从下一段开始;后面的段重置成没听过 —— 否则之前已经听完两遍的段
  // 不会重新复读。
  function onEnable(state, t, repeatTimes) {
    for (const p of state.pieces) {
      if (p.endMs <= t) p.plays = repeatTimes;        // 之前:听够了
      else if (p.startMs <= t && t < p.endMs) p.plays = 1;  // 当前这段:不复读
      else p.plays = 0;                              // 之后:还没听
    }
    state.lastT = t;
  }

  // 装好分句时对齐播放位置(重新拉字幕、换轨、改阈值之后都会走这里)。
  // 位置之前的段算听过了;位置之后的段(包括正在播的这一段)都还没听过 ——
  // 从头开始听时,第一句也要照常读两遍。
  //
  // 注意:这里不能只把 lastT 设成当前位置而不动 plays —— lastT 是 0 的话,
  // 下一次 step() 会把"从头到现在的所有段"当成刚跨过的边界,一口气倒回开头。
  function alignToPosition(state, t, repeatTimes) {
    for (const p of state.pieces) {
      p.plays = p.endMs <= t ? repeatTimes : 0;
    }
    state.lastT = t;
  }

  // 重新装配分句(改了阈值、换了字幕轨)之后,把"正在播的这一段"的遍数
  // 从旧状态搬过来。
  //
  // 不搬的话会平白多重复一遍:用户正听着这一句(已经数到第 1 遍),中途改了
  // 设置 → 重新装配 → 遍数被清零 → 这一句又要从头重播一次。
  //
  // 搬不了就保持 alignToPosition 给的值(0 = 还没听过)—— 那是"从头开始听"
  // 的情况,第一句本来就该照常读两遍。
  function carryOverCurrentPiece(state, oldState, t, repeatTimes) {
    if (!oldState || !oldState.pieces || !oldState.pieces.length) return;
    const cur = state.pieces.find(p => p.startMs <= t && t < p.endMs);
    if (!cur) return;
    const old = oldState.pieces.find(p => p.startMs <= t && t < p.endMs);
    if (!old) return;
    cur.plays = Math.min(old.plays, repeatTimes);
  }

  // 追加新的分句(屏幕字幕兜底模式:字幕一句一句地到,到一条加一条)。
  // 已有段的遍数计数和播放位置都不动 —— 追加不是重新装配。
  function appendPieces(state, pieces) {
    const added = (pieces || []).map(p => ({
      startMs: p.startMs,
      endMs: p.endMs,
      text: p.text || '',
      plays: 0
    }));
    state.pieces = state.pieces.concat(added)
      .sort((a, b) => a.startMs - b.startMs);
    return added.length;
  }

  return {
    createState: createState,
    step: step,
    onUserSeek: onUserSeek,
    onEnable: onEnable,
    alignToPosition: alignToPosition,
    carryOverCurrentPiece: carryOverCurrentPiece,
    appendPieces: appendPieces
  };
});
