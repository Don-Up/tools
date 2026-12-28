// 字幕切分:把一条 cue 的文字按标点切成"分句",并算出每段在视频里的起止时间。
//
// 时间从哪来:YouTube 的字幕 DOM 里没有时间信息,时间在 json3 字幕接口里
// (每个 seg 带一个相对 cue 起点的 tOffsetMs 偏移)。自动字幕的 seg 基本是一个词,
// 标点常常粘在词里("lilei,"),所以分句边界不一定落在 seg 边界上 —— 这时按
// seg 内的字符比例插值。人工字幕常常整条 cue 只有一个 seg、没有偏移,那就按
// 字符数在整条 cue 的时长里线性插值(误差 100~300ms)。
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.YSRCaptionSplit = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // 分句边界:句末标点 + 中文全角 + 省略号(一直算边界)
  const ALWAYS_BOUNDARY_CHARS = ';:.?!；：。？！…—';
  // 逗号(半角 + 全角)—— 由开关决定要不要算边界
  const COMMA_CHARS = ',，';
  // 兼容旧名字:默认(逗号关)时的边界字符
  const BOUNDARY_CHARS = ALWAYS_BOUNDARY_CHARS;

  // 缩写:这些词后面的点号不是句末("Dr. Smith" 要连成一句)。
  // 只收"几乎不会出现在句末"的缩写 —— "etc." / "co." 这种句末常见的
  // 不收,不然两句会被连成一段,切分点反而落在句子中间。
  const ABBREVIATION_RE = /(?:\be\.g\.|\bi\.e\.|\bu\.s\.|\bu\.k\.|\bmr\.|\bmrs\.|\bms\.|\bdr\.|\bprof\.|\bsr\.|\bjr\.|\bst\.|\bmt\.|\bft\.|\bvs\.|\binc\.|\bltd\.|\bcorp\.|\bdept\.|\buniv\.|\bvol\.|\bapprox\.|\bfig\.)/gi;

  function boundaryChars(splitOnComma) {
    return splitOnComma ? ALWAYS_BOUNDARY_CHARS + COMMA_CHARS : ALWAYS_BOUNDARY_CHARS;
  }

  function isBoundary(ch, splitOnComma) {
    return boundaryChars(!!splitOnComma).indexOf(ch) !== -1;
  }

  // 有些 "." 不是句末:
  //   - 小数、版本号("3.50"、"v2.0")—— 前后都是数字
  //   - 缩写("Dr. Smith"、"e.g. this")—— 缩写表里的那个点
  // 这些点不能当边界,否则会把一个词/一个数字切成两半。
  function nonBoundaryDots(text) {
    const set = new Set();
    for (let i = 1; i < text.length - 1; i++) {
      if (text[i] !== '.') continue;
      const prev = text[i - 1];
      const next = text[i + 1];
      if (/\d/.test(prev) && /\d/.test(next)) set.add(i);
    }
    const re = new RegExp(ABBREVIATION_RE.source, 'gi');
    let m;
    while ((m = re.exec(text))) {
      // 缩写里的点全部不算边界("e.g." 里有两个点)
      for (let k = 0; k < m[0].length; k++) {
        if (m[0][k] === '.') set.add(m.index + k);
      }
    }
    return set;
  }

  // 带上下文的边界判断:这个位置上的字符算不算分句边界
  function isBoundaryAt(text, i, splitOnComma, skipDots) {
    const ch = text[i];
    if (!isBoundary(ch, splitOnComma)) return false;
    if (ch === '.' && skipDots && skipDots.has(i)) return false;
    return true;
  }

  // 把一段文字按边界字符切开。
  // 规则:边界字符归前一段;连续的一串标点算一个边界;
  // 切出来的段里如果没有字母/数字(只有空白或标点)就丢掉 —— 没有词可复读。
  // opts.splitOnComma 决定逗号算不算边界(默认不算)。
  // 返回 [{ text, startChar, endChar }],endChar 是终点(不含)。
  function splitCueText(fullText, opts) {
    const splitOnComma = !!(opts && opts.splitOnComma);
    const text = String(fullText == null ? '' : fullText);
    const skipDots = nonBoundaryDots(text);
    const out = [];
    let start = 0;
    let i = 0;
    while (i < text.length) {
      if (!isBoundaryAt(text, i, splitOnComma, skipDots)) { i++; continue; }
      // 连续的一串标点当成一个边界("?!" 不拆成两段)
      let j = i;
      while (j + 1 < text.length && isBoundaryAt(text, j + 1, splitOnComma, skipDots)) j++;
      const piece = text.slice(start, j + 1);
      if (hasWord(piece)) out.push({ text: piece, startChar: start, endChar: j + 1 });
      start = j + 1;
      i = j + 1;
    }
    const tail = text.slice(start);
    if (hasWord(tail)) out.push({ text: tail, startChar: start, endChar: text.length });
    return out;
  }

  // 这段文字里有没有词(字母或数字)
  function hasWord(text) {
    return /[\p{L}\p{N}]/u.test(text || '');
  }

  // 这条 cue 有没有内部时间(逐词偏移)。
  // 只有一个 seg、或者所有 seg 的 offset 都是 0 → 视为没有内部时间。
  function cueHasInternalTiming(cue) {
    const segs = (cue && cue.segs) || [];
    if (segs.length < 2) return false;
    return segs.some(s => (s.offsetMs || 0) > 0);
  }

  // 段里第一个不是空白的字符下标(没有就用 startChar)
  function firstNonSpace(text, start, end) {
    for (let i = start; i < end; i++) {
      if (!/\s/.test(text[i])) return i;
    }
    return start;
  }

  // 段里最后一个不是空白的字符的下一个下标(没有就用 end)
  function lastNonSpaceEnd(text, start, end) {
    for (let i = end - 1; i >= start; i--) {
      if (!/\s/.test(text[i])) return i + 1;
    }
    return end;
  }

  // 把一条 cue 切成若干段,每段带起止时间。
  // 返回 [{ startMs, endMs, text }],text 是原始切片(带空格,展示时再 trim)。
  function buildPieces(cues, opts) {
    const minPieceSec = (opts && typeof opts.minPieceSec === 'number') ? opts.minPieceSec : 0;
    const splitOnComma = !!(opts && opts.splitOnComma);
    const out = [];

    // 按开始时间排序 —— 重叠保护依赖"上一段"就是时间上更早的那一段
    const sorted = (cues || []).slice().sort((a, b) => (a.startMs || 0) - (b.startMs || 0));

    for (const cue of sorted) {
      if (!cue || !Array.isArray(cue.segs) || !cue.segs.length) continue;
      const segs = cue.segs;
      const full = segs.map(s => s.text || '').join('');
      if (!full) continue;

      const hasTiming = cueHasInternalTiming(cue);
      const n = segs.length;

      // 每个 seg 占的字符区间
      const segCharStart = [];
      const segCharEnd = [];
      let acc = 0;
      for (let i = 0; i < n; i++) {
        const len = (segs[i].text || '').length;
        segCharStart.push(acc);
        segCharEnd.push(acc + len);
        acc += len;
      }
      // 每个 seg 的起止时间
      const segStart = segs.map(s => cue.startMs + (s.offsetMs || 0));
      const segEnd = segs.map((s, i) => (i + 1 < n ? segStart[i + 1] : cue.endMs));

      // 某个字符下标落在哪个 seg 里(超出全文就落在最后一个)
      function segIndexOf(charIndex) {
        for (let i = 0; i < n; i++) {
          if (charIndex >= segCharStart[i] && charIndex < segCharEnd[i]) return i;
        }
        return n - 1;
      }

      // 片段的起始时间:正好是某个 seg 的第一个字符 → 用这个 seg 的开始时间;
      // 落在 seg 中间 → 按 seg 内的字符比例插值。
      function timeAtStart(charIndex) {
        if (!hasTiming) {
          const dur = cue.endMs - cue.startMs;
          return cue.startMs + dur * (charIndex / Math.max(1, full.length));
        }
        const i = segIndexOf(charIndex);
        if (charIndex === segCharStart[i]) return segStart[i];
        const len = segCharEnd[i] - segCharStart[i];
        const ratio = len > 0 ? (charIndex - segCharStart[i]) / len : 0;
        return segStart[i] + ratio * (segEnd[i] - segStart[i]);
      }

      // 片段的结束时间:从结束位置到所在 seg 末尾如果全是空白
      // (比如 seg 是 "Hello, ",词后面带一个空格)→ 直接用 seg 的结束时间,
      // 那是词级的真实锚点;否则按字符比例插值。
      function timeAtEnd(charIndex) {
        if (!hasTiming) {
          const dur = cue.endMs - cue.startMs;
          return cue.startMs + dur * (charIndex / Math.max(1, full.length));
        }
        const lastChar = Math.max(0, charIndex - 1);
        const i = segIndexOf(lastChar);
        let onlySpace = true;
        for (let k = charIndex; k < segCharEnd[i]; k++) {
          if (!/\s/.test(full[k])) { onlySpace = false; break; }
        }
        if (onlySpace) return segEnd[i];
        const len = segCharEnd[i] - segCharStart[i];
        const ratio = len > 0 ? (charIndex - segCharStart[i]) / len : 0;
        return segStart[i] + ratio * (segEnd[i] - segStart[i]);
      }

      for (const p of splitCueText(full, { splitOnComma: splitOnComma })) {
        const startIdx = firstNonSpace(full, p.startChar, p.endChar);
        const endIdx = lastNonSpaceEnd(full, p.startChar, p.endChar);
        let startMs = timeAtStart(startIdx);
        let endMs = timeAtEnd(endIdx);
        if (endMs <= startMs) continue;                              // 时间非法
        if ((endMs - startMs) / 1000 < minPieceSec) continue;        // 太短,不重播
        const prev = out[out.length - 1];
        if (prev && startMs < prev.endMs) {                           // 和上一段重叠
          startMs = prev.endMs;
          if (endMs <= startMs) continue;
        }
        out.push({ startMs: startMs, endMs: endMs, text: p.text });
      }
    }
    return out;
  }

  return {
    BOUNDARY_CHARS: BOUNDARY_CHARS,
    ALWAYS_BOUNDARY_CHARS: ALWAYS_BOUNDARY_CHARS,
    COMMA_CHARS: COMMA_CHARS,
    boundaryChars: boundaryChars,
    isBoundary: isBoundary,
    splitCueText: splitCueText,
    cueHasInternalTiming: cueHasInternalTiming,
    buildPieces: buildPieces
  };
});
