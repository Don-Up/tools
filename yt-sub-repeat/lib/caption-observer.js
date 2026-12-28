// 从"屏幕上字幕的变化"推断 cue 的时间轴 —— timedtext 接口拉不到时的兜底。
//
// 字幕显示在屏幕上时,记录它什么时候出现、什么时候被下一句顶掉,就能得到
// cue 的起止时间。精度取决于观察的间隔(100ms 左右)。
//
// 跟接口拿到的 cue 相比,这里只有 cue 级别的时间(没有逐词时间),
// 所以一条 cue 里有多个分句时,分句点是按字符比例插值出来的(估算)。
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.YSRCaptionObserver = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function createObserver() {
    return {
      cues: [],           // 已经定稿的 cue
      open: null,         // 屏幕上还挂着的那条(结束时间还不知道)
      lastText: '',       // 上一次看到的屏幕文字
      lastSegments: [],   // 上一次看到的分段文字
      lastAt: 0           // 上一次观察到的播放位置
    };
  }

  // 屏幕文字在视频位置 t 毫秒变成了 text。返回本次定稿的 cue(可能没有)。
  //
  // opts.segments: 屏幕上现在的分段文字(字幕窗口里的每一行)。
  // opts.sameWindow: 还是同一个字幕窗口元素吗?
  //
  // 这两个信息用来分清两件看起来一样的事:
  //   - 字幕窗口往下滚,同一句变长了 → 还是同一条,拉长它
  //   - 换成了新的一句(旧窗口还在淡出) → 上一条到此结束
  // 只看全文判断不出来 —— "I think" → "I think so" 这种重复句会被误合并。
  function observe(obs, text, t, opts) {
    const cur = String(text == null ? '' : text).trim();
    const out = [];
    const segments = (opts && Array.isArray(opts.segments))
      ? opts.segments.map(s => String(s == null ? '' : s).trim()).filter(Boolean)
      : null;
    const sameWindow = (opts && typeof opts.sameWindow === 'boolean') ? opts.sameWindow : null;
    obs.lastAt = t;          // 每次都记 —— 用来发现播放位置往回跳了

    // 字幕没了:把挂着的那条收尾
    if (!cur) {
      if (obs.open) {
        obs.open.endMs = t;
        obs.cues.push(obs.open);
        out.push(obs.open);
        obs.open = null;
      }
      obs.lastText = '';
      obs.lastSegments = [];
      return out;
    }

    // 没变:还是同一个窗口 → 什么都不用做。
    //
    // 但换了窗口而文字一样 → 是又一句相同的话("Yes." → "Yes."),
    // 得当成换句 —— 否则两句会被粘成一条,时间也对不上。
    if (cur === obs.lastText && sameWindow !== false) return out;

    // 判断是不是"同一句往下滚"
    const grew = cur.length > obs.lastText.length && cur.indexOf(obs.lastText) === 0;
    let rolling = false;
    if (sameWindow === true) {
      rolling = grew;                       // 同一个窗口 —— 同一句在变长
    } else if (sameWindow === false) {
      rolling = false;                      // 换了窗口 —— 一定是新的一句
    } else if (segments && obs.lastSegments && obs.lastSegments.length && segments.length) {
      // 没有窗口信息时的次优办法:第一行没变才算同一句
      rolling = grew && segments[0] === obs.lastSegments[0];
    }

    // 字幕窗口滚动:同一段文字后面接上了新的 → 把这条拉长,不算换句
    if (obs.open && rolling) {
      obs.open.text = cur;
      obs.open.endMs = t;
      obs.open.segs = [{ text: cur, offsetMs: 0 }];
      obs.lastText = cur;
      if (segments) obs.lastSegments = segments;
      return out;
    }

    // 换了一句:上一条到此结束
    if (obs.open) {
      obs.open.endMs = t;
      obs.cues.push(obs.open);
      out.push(obs.open);
    }
    obs.open = { startMs: t, endMs: t, text: cur, segs: [{ text: cur, offsetMs: 0 }] };
    obs.lastText = cur;
    if (segments) obs.lastSegments = segments;
    return out;
  }

  // 用户拖了进度条:挂着的那条作废(时间对不上了),已经定稿的保留。
  function resetOpen(obs) {
    obs.open = null;
    obs.lastText = '';
    obs.lastSegments = [];
  }

  return {
    createObserver: createObserver,
    observe: observe,
    resetOpen: resetOpen
  };
});
