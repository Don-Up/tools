// yt-sub-repeat 的纯逻辑测试(切分、时间插值、复读状态机、字幕轨匹配)。
// 这些逻辑放在 lib/ 下,浏览器内容脚本和 node --test 加载的是同一份代码。
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  splitCueText,
  buildPieces,
  cueHasInternalTiming
} = require('../yt-sub-repeat/lib/caption-split.js');

test('splitCueText: 标点归前一段,连续标点算一个边界', () => {
  assert.deepEqual(
    splitCueText('Yes, no?!  Really', { splitOnComma: true }).map(p => p.text),
    ['Yes,', ' no?!', '  Really']
  );
});

test('splitCueText: 默认不把逗号当分句边界', () => {
  assert.deepEqual(
    splitCueText("I'm lilei, what's your name?").map(p => p.text),
    ["I'm lilei, what's your name?"]
  );
});

test('splitCueText: 打开逗号开关才按逗号切', () => {
  assert.deepEqual(
    splitCueText("I'm lilei, what's your name?", { splitOnComma: true }).map(p => p.text),
    ["I'm lilei,", " what's your name?"]
  );
});

test('splitCueText: 逗号关掉时逗号跟着前一段走', () => {
  assert.deepEqual(
    splitCueText('Yes, no?!  Really').map(p => p.text),
    ['Yes, no?!', '  Really']
  );
});

test('splitCueText: 段尾的标点不再切出新段', () => {
  assert.deepEqual(splitCueText('Done.').map(p => p.text), ['Done.']);
});

test('splitCueText: 纯空白段不产出', () => {
  assert.deepEqual(splitCueText(' , ').map(p => p.text), []);
});

test('splitCueText: 小数点不当分句边界', () => {
  assert.deepEqual(
    splitCueText('It costs 3.50 dollars').map(p => p.text),
    ['It costs 3.50 dollars']
  );
});

test('splitCueText: 版本号里的点不当边界', () => {
  assert.deepEqual(
    splitCueText('Upgrade to v2.0 now').map(p => p.text),
    ['Upgrade to v2.0 now']
  );
});

test('splitCueText: 缩写后面的点不当边界', () => {
  assert.deepEqual(
    splitCueText('Dr. Smith arrived').map(p => p.text),
    ['Dr. Smith arrived']
  );
});

test('splitCueText: 缩写里的每个点都不当边界', () => {
  assert.deepEqual(
    splitCueText('Use e.g. this one').map(p => p.text),
    ['Use e.g. this one']
  );
});

test('splitCueText: 小数点不当边界,但后面的真句号照样切', () => {
  assert.deepEqual(
    splitCueText('It costs 3.50. Period.').map(p => p.text),
    ['It costs 3.50.', ' Period.']
  );
});

test('buildPieces: 标点粘在词内部时按 seg 内字符比例插值', () => {
  // 一个 seg 装下整句,标点落在 seg 内部
  const cueText = "I'm lilei, what's your name?";
  const cue = {
    startMs: 1000, endMs: 3000,
    segs: [{ text: cueText, offsetMs: 0 }]
  };
  const pieces = buildPieces([cue], { minPieceSec: 0, splitOnComma: true });
  assert.equal(pieces.length, 2);
  // "I'm lilei," 占 10 个字符 → 1000 + 2000*10/全文长度
  assert.ok(Math.abs(pieces[0].endMs - (1000 + 2000 * 10 / cueText.length)) < 1);
  assert.equal(pieces[0].text.trim(), "I'm lilei,");
  assert.equal(pieces[1].text.trim(), "what's your name?");
});

test('buildPieces: 关掉逗号开关时整条 cue 只切出一段', () => {
  const cue = {
    startMs: 1000, endMs: 3000,
    segs: [{ text: "I'm lilei, what's your name?", offsetMs: 0 }]
  };
  const pieces = buildPieces([cue], { minPieceSec: 0 });
  assert.equal(pieces.length, 1);
  assert.equal(pieces[0].text.trim(), "I'm lilei, what's your name?");
});

test('buildPieces: 有逐词偏移时按 seg 边界计时', () => {
  const cue = {
    startMs: 0, endMs: 2000,
    segs: [
      { text: 'Hello, ', offsetMs: 0 },
      { text: 'world.', offsetMs: 1000 }
    ]
  };
  const pieces = buildPieces([cue], { minPieceSec: 0, splitOnComma: true });
  assert.equal(pieces.length, 2);
  assert.equal(pieces[0].startMs, 0);
  assert.ok(Math.abs(pieces[0].endMs - 1000) < 1);
  assert.equal(pieces[1].startMs, 1000);
  assert.equal(pieces[1].endMs, 2000);
});

test('buildPieces: 短于 minPieceSec 的段被丢弃', () => {
  // 这条 cue 共 2000ms,"Ah." 占 3/16 → 375ms;阈值设 0.5s 时它被丢掉
  const cue = { startMs: 0, endMs: 2000, segs: [{ text: 'Ah.  Then we go.', offsetMs: 0 }] };
  const pieces = buildPieces([cue], { minPieceSec: 0.5 });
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

test('buildPieces: cue 乱序时按 startMs 排序输出', () => {
  const cues = [
    { startMs: 2000, endMs: 3000, segs: [{ text: 'Later.', offsetMs: 0 }] },
    { startMs: 0, endMs: 1000, segs: [{ text: 'Earlier.', offsetMs: 0 }] }
  ];
  const pieces = buildPieces(cues, { minPieceSec: 0 });
  assert.equal(pieces.length, 2);
  assert.equal(pieces[0].startMs, 0);
  assert.equal(pieces[1].startMs, 2000);
});

// ---- 复读状态机 ----
const { createState, step, onUserSeek, onEnable, alignToPosition, carryOverCurrentPiece, appendPieces } = require('../yt-sub-repeat/lib/replay-state.js');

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

// ---- 字幕轨匹配 ----
const {
  normalizeForCompare,
  detectScriptLang,
  matchVisibleText,
  pickByLanguage,
  planTrackSelection
} = require('../yt-sub-repeat/lib/track-match.js');

test('normalizeForCompare: 小写并去掉所有空白', () => {
  assert.equal(normalizeForCompare("  I'm LiLei,  what's "), "i'mlilei,what's");
});

test('detectScriptLang: 中文与英文分开', () => {
  assert.equal(detectScriptLang('你好，世界'), 'zh');
  assert.equal(detectScriptLang("what's your name?"), 'en');
});

test('detectScriptLang: 日文和韩文跟中文分开', () => {
  assert.equal(detectScriptLang('こんにちは、世界'), 'ja');
  assert.equal(detectScriptLang('안녕하세요'), 'ko');
});

test('matchVisibleText: 忽略大小写和空白后能命中翻译轨', () => {
  const cues = [{ text: '我 是 李雷' }, { text: "What's your name?" }];
  assert.equal(matchVisibleText(cues, '我 是 李雷'), true);
  assert.equal(matchVisibleText(cues, "what's  your name?"), true);
  assert.equal(matchVisibleText(cues, 'nothing here'), false);
});

test('matchVisibleText: 屏幕上是滚动中的一截,也能命中完整的 cue', () => {
  // 自动字幕滚动时屏幕上只有半句,完全相等永远匹配不上
  const cues = [{ text: 'hello world how are you' }];
  assert.equal(matchVisibleText(cues, 'hello world how'), true);
  assert.equal(matchVisibleText(cues, 'world how are you'), true);
});

test('matchVisibleText: 太短的公共片段不算命中', () => {
  const cues = [{ text: 'ok then' }];
  assert.equal(matchVisibleText(cues, 'ok'), false);
});

test('pickByLanguage: 语种相符的排前面,没有相符的原样返回', () => {
  const tracks = [
    { vssId: 'a', languageCode: 'en' },
    { vssId: 'b', languageCode: 'zh-Hans' }
  ];
  assert.deepEqual(pickByLanguage(tracks, 'zh').map(t => t.vssId), ['b']);
  assert.deepEqual(pickByLanguage(tracks, 'fr').map(t => t.vssId), ['a', 'b']);
});

test('planTrackSelection: 同语种的原始轨排前面,翻译轨放最后', () => {
  const tracks = [
    { vssId: 'a', languageCode: 'en' },
    { vssId: 'b', languageCode: 'zh-Hans' }
  ];
  const plans = planTrackSelection(tracks, '你好世界');
  assert.equal(plans.length, 2);
  assert.equal(plans[0].track.vssId, 'b');       // 有中文轨,先试它
  assert.equal(plans[0].tlang, '');
  assert.equal(plans[1].tlang, 'zh');            // 兜底:主轨翻译成中文
});

test('planTrackSelection: 没有同语种轨时,翻译轨用主轨 + 屏幕语种', () => {
  // 英文视频 + 用户开了自动翻译,屏幕上显示的是中文
  const tracks = [{ vssId: 'a', languageCode: 'en' }];
  const plans = planTrackSelection(tracks, '你好世界');
  const translated = plans.find(p => p.tlang);
  assert.ok(translated, '应该有翻译轨的候选');
  assert.equal(translated.tlang, 'zh');          // 目标语言是屏幕上的语言,不是原轨语言
  assert.equal(translated.track.vssId, 'a');
});

test('planTrackSelection: 原始轨最多取 maxOriginal 条', () => {
  const tracks = [
    { vssId: 'a', languageCode: 'en' },
    { vssId: 'b', languageCode: 'en' },
    { vssId: 'c', languageCode: 'en' }
  ];
  const plans = planTrackSelection(tracks, 'hello', 2);
  assert.equal(plans.filter(p => !p.tlang).length, 2);
  assert.equal(plans.length, 3);                 // 2 条原始轨 + 1 条翻译轨
});

test('onEnable: 重新打开开关时,后面的段要重置成没听过(才能重新复读)', () => {
  const s = createState([
    { startMs: 0, endMs: 1000 },
    { startMs: 1000, endMs: 2000 }
  ]);
  s.pieces.forEach(p => { p.plays = 2; });      // 之前已经听完两遍
  onEnable(s, 500, 2);
  assert.equal(s.pieces[0].plays, 1);            // 当前这段不复读
  assert.equal(s.pieces[1].plays, 0);            // 之后的段重新开始
});

test('onEnable: 位置之前的段标成听够了(不会回头再读)', () => {
  const s = createState([
    { startMs: 0, endMs: 1000 },
    { startMs: 1000, endMs: 2000 },
    { startMs: 2000, endMs: 3000 }
  ]);
  onEnable(s, 1500, 2);
  assert.equal(s.pieces[0].plays, 2);            // 之前的:听够了
  assert.equal(s.pieces[1].plays, 1);            // 当前这段:不复读
  assert.equal(s.pieces[2].plays, 0);            // 之后的:还没听
});

test('createState: 可以指定初始 lastT(装好分句时不把播放位置当成 0)', () => {
  const s = createState([{ startMs: 0, endMs: 1000 }], 60000);
  assert.equal(s.lastT, 60000);
});

test('alignToPosition: 装好分句时对齐播放位置,不会把整段视频当成刚跨过的边界', () => {
  const s = createState([
    { startMs: 0, endMs: 1000 },
    { startMs: 1000, endMs: 2000 },
    { startMs: 2000, endMs: 3000 }
  ], 1500);
  alignToPosition(s, 1500, 2);
  assert.equal(s.lastT, 1500);
  // 位置之前的段算听过了;正在播的和之后的还没听过
  assert.equal(s.pieces[0].plays, 2);
  assert.equal(s.pieces[1].plays, 0);
  assert.equal(s.pieces[2].plays, 0);
});

test('alignToPosition: 从头开始播放时第一句也要照常读两遍', () => {
  const s = createState([{ startMs: 0, endMs: 1000 }], 0);
  alignToPosition(s, 0, 2);
  assert.equal(s.pieces[0].plays, 0);
});

test('carryOverCurrentPiece: 播放中途重新装配时,正在播的这一段不白重复一遍', () => {
  const old = createState([
    { startMs: 0, endMs: 1000 },
    { startMs: 1000, endMs: 2000 }
  ], 1500);
  alignToPosition(old, 1500, 2);
  // 正在播的第二段已经数到第 1 遍了
  old.pieces[1].plays = 1;

  const fresh = createState([
    { startMs: 0, endMs: 1000 },
    { startMs: 1000, endMs: 2000 }
  ], 1500);
  alignToPosition(fresh, 1500, 2);              // 这一步会把 plays 清零
  carryOverCurrentPiece(fresh, old, 1500, 2);

  assert.equal(fresh.pieces[1].plays, 1);        // 搬过来了 → 不会再重复一遍
  assert.equal(fresh.pieces[0].plays, 2);        // 位置之前的段不受影响
});

test('carryOverCurrentPiece: 没有旧状态时不动 plays(从头开始听,第一句照常读两遍)', () => {
  const s = createState([{ startMs: 0, endMs: 1000 }], 0);
  alignToPosition(s, 0, 2);
  carryOverCurrentPiece(s, null, 0, 2);
  assert.equal(s.pieces[0].plays, 0);
});

test('appendPieces: 追加新段不影响已有段的遍数,也不动 lastT', () => {
  const s = createState([{ startMs: 0, endMs: 1000 }], 500);
  step(s, 1000, 2);                            // 第一段倒回一次
  assert.equal(s.pieces[0].plays, 1);
  const before = s.lastT;
  appendPieces(s, [{ startMs: 1000, endMs: 2000, text: 'next' }]);
  assert.equal(s.pieces.length, 2);
  assert.equal(s.pieces[0].plays, 1);          // 已有段的计数不动
  assert.equal(s.pieces[1].plays, 0);
  assert.equal(s.pieces[1].text, 'next');
  assert.equal(s.lastT, before);               // 播放位置不动
});

test('appendPieces: 追加后按时间顺序仍然排好', () => {
  const s = createState([{ startMs: 2000, endMs: 3000 }], 0);
  appendPieces(s, [{ startMs: 0, endMs: 1000, text: 'early' }]);
  assert.deepEqual(s.pieces.map(p => p.startMs), [0, 2000]);
});
