// 字幕轨匹配:判断"用户当前在看的那条字幕轨"是哪一条。
//
// 复读的切分点来自字幕文本,重播的却是视频原声 —— 所以切分点必须跟着
// 用户正在看的那条轨走。用户开了自动翻译时,屏幕上是翻译后的文字,
// 这时要拿翻译轨来比对。
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.YSRTrackMatch = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // 比对前先统一口径:小写 + 去掉所有空白
  function normalizeForCompare(text) {
    return String(text == null ? '' : text).toLowerCase().replace(/\s+/g, '');
  }

  // 判断文字是哪种语言:日文(有假名)、韩文(有谚文)、中文(有汉字),其余按英文。
  // 顺序有讲究 —— 日文里也可能有汉字,先看假名。
  function detectScriptLang(text) {
    const s = String(text || '');
    if (/[぀-ヿ]/.test(s)) return 'ja';
    if (/[가-힯]/.test(s)) return 'ko';
    if (/[一-鿿]/.test(s)) return 'zh';
    return 'en';
  }

  // 这些 cue 里有没有一条和屏幕上的文字对得上。
  //
  // 不能要求"全文完全相等":自动字幕是滚动显示的,屏幕上只有一句的一部分
  // ("hello world how are"),而 json3 里的 cue 是完整的一句("hello world")。
  // 完全相等永远匹配不上,自动选轨就退化成"取第一条"(可能是错的那条)。
  //
  // 所以改成"一方是另一方的子串就算命中",再配一个长度门槛 —— 太短的公共
  // 片段不算("ok" 之类的词在几乎每条字幕里都有)。
  const MIN_MATCH_CHARS = 8;

  function matchVisibleText(cues, visibleText) {
    const target = normalizeForCompare(visibleText);
    if (!target) return false;
    return (cues || []).some(c => {
      const ct = normalizeForCompare(c.text);
      if (!ct) return false;
      if (ct === target) return true;
      const shorter = ct.length < target.length ? ct : target;
      const longer = ct.length < target.length ? target : ct;
      if (shorter.length < MIN_MATCH_CHARS) return false;
      return longer.indexOf(shorter) !== -1;
    });
  }

  // 语种相符的排前面;一个都不相符就原样返回
  function pickByLanguage(tracks, lang) {
    const list = tracks || [];
    const same = list.filter(t => String(t.languageCode || '').toLowerCase().indexOf(lang) === 0);
    return same.length ? same : list.slice();
  }

  // 自动选轨的候选顺序 —— 纯逻辑,方便测试。
  //
  // 第一步:语种和屏幕上一样的原始轨(最多 maxOriginal 条)。
  // 第二步:兜底 —— 用第一条(原始)轨加上 &tlang=<屏幕语种>,也就是
  //         "自动翻译"出来的那条轨。用户开了自动翻译时,屏幕上是译文,
  //         只有这一条能对上。
  //
  // 返回 [{ track, tlang }],tlang 为空表示直接用这条原始轨。
  function planTrackSelection(tracks, visibleText, maxOriginal) {
    const list = tracks || [];
    if (!list.length) return [];
    const limit = typeof maxOriginal === 'number' ? maxOriginal : 4;
    const want = detectScriptLang(visibleText);
    const sameScript = pickByLanguage(list, want);

    const plans = sameScript.slice(0, limit).map(t => ({ track: t, tlang: '' }));

    // 翻译轨:目标语言是屏幕上显示的语言(不是原轨的语言)
    const base = list[0];
    if (base) plans.push({ track: base, tlang: want });

    return plans;
  }

  return {
    normalizeForCompare: normalizeForCompare,
    detectScriptLang: detectScriptLang,
    matchVisibleText: matchVisibleText,
    pickByLanguage: pickByLanguage,
    planTrackSelection: planTrackSelection
  };
});
