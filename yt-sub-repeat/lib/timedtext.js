// timedtext 字幕接口的响应解析 —— 纯逻辑,浏览器和 node --test 共用一份。
//
// YouTube 的 timedtext 接口有好几种格式,而且同一时刻可能只认其中一种:
//   json3 —— JSON。带 tStartMs / dDurationMs,每个 seg 带 tOffsetMs(相对 tStartMs)。
//   srv3  —— XML。<p t d> 装一条字幕,<s t d> 装一个词,带逐词时间。
//   srv1  —— XML。<text start dur> 装一条字幕,秒为单位,没有逐词时间。
//
// 接口偶尔会返回 200 但 body 是空的(签名过期、被限流、格式不被接受),
// 所以每种格式都要能单独解析,失败时换下一种。
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.YSRTimedtext = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // ---- 小工具 ----------------------------------------------------------

  function parseAttrs(str) {
    const out = {};
    const re = /([\w:-]+)\s*=\s*"([^"]*)"/g;
    let m;
    while ((m = re.exec(str || ''))) out[m[1]] = m[2];
    return out;
  }

  function decodeEntities(text) {
    return String(text == null ? '' : text)
      .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
      .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => String.fromCharCode(parseInt(n, 16)))
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');
  }

  function stripTags(html) {
    return String(html == null ? '' : html).replace(/<[^>]*>/g, '');
  }

  // ---- json3 -----------------------------------------------------------

  function parseJson3(data) {
    const events = ((data && data.events) || []).filter(e => Array.isArray(e.segs) && e.segs.length);
    events.forEach((e, i) => {
      e._startMs = e.tStartMs || 0;
      // 有些事件没有 dDurationMs → 用下一个事件的开始时间当结束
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

  // ---- srv3(XML,逐词) --------------------------------------------------

  function parseSrv3(xml) {
    const src = String(xml || '');
    const out = [];
    const pre = /<p\b([^>]*)>([\s\S]*?)<\/p>/g;
    let m;
    while ((m = pre.exec(src))) {
      const attrs = parseAttrs(m[1]);
      const startMs = Number(attrs.t) || 0;
      const segs = [];
      const sre = /<s\b([^>]*)>([\s\S]*?)<\/s>/g;
      let sm;
      while ((sm = sre.exec(m[2]))) {
        const sa = parseAttrs(sm[1]);
        const text = decodeEntities(stripTags(sm[2]));
        if (!text.trim()) continue;
        const st = sa.t != null ? Number(sa.t) : null;
        const sd = sa.d != null ? Number(sa.d) : null;
        segs.push({
          text: text,
          offsetMs: st != null ? st - startMs : 0,
          endMs: (st != null && sd != null) ? st + sd : null
        });
      }
      if (!segs.length) continue;

      let endMs = attrs.d != null ? startMs + Number(attrs.d) : 0;
      const last = segs[segs.length - 1];
      if (last.endMs != null) endMs = last.endMs;
      if (!(endMs > startMs)) endMs = startMs + 1000;

      out.push({
        startMs: startMs,
        endMs: endMs,
        segs: segs.map(s => ({ text: s.text, offsetMs: s.offsetMs })),
        text: segs.map(s => s.text).join('')
      });
    }
    return out;
  }

  // ---- srv1(XML,整条) --------------------------------------------------

  function parseSrv1(xml) {
    const src = String(xml || '');
    const out = [];
    const re = /<text\b([^>]*)>([\s\S]*?)<\/text>/g;
    let m;
    while ((m = re.exec(src))) {
      const attrs = parseAttrs(m[1]);
      const text = decodeEntities(stripTags(m[2])).trim();
      if (!text) continue;
      const startMs = Math.round((Number(attrs.start) || 0) * 1000);
      const durMs = Math.round((Number(attrs.dur) || 0) * 1000);
      out.push({
        startMs: startMs,
        endMs: startMs + (durMs || 2000),
        segs: [{ text: text, offsetMs: 0 }],   // 没有逐词时间,交给线性插值
        text: text
      });
    }
    return out;
  }

  // XML 到底是哪种格式:有 <p> 就是 srv3,有 <text> 就是 srv1。
  function parseTimedtextXml(xml) {
    const src = String(xml || '');
    if (!src.trim()) return [];
    if (/<p\b/i.test(src)) return parseSrv3(src);
    if (/<text\b/i.test(src)) return parseSrv1(src);
    return [];
  }

  // body 是 JSON 就按 json3 解析,是 XML 就按 XML 解析。
  function parseTimedtextBody(body) {
    const src = String(body == null ? '' : body).trim();
    if (!src) return [];
    if (src.charAt(0) === '{' || src.charAt(0) === '[') {
      return parseJson3(JSON.parse(src));
    }
    return parseTimedtextXml(src);
  }

  return {
    parseJson3: parseJson3,
    parseSrv3: parseSrv3,
    parseSrv1: parseSrv1,
    parseTimedtextXml: parseTimedtextXml,
    parseTimedtextBody: parseTimedtextBody,
    decodeEntities: decodeEntities,
    stripTags: stripTags
  };
});
