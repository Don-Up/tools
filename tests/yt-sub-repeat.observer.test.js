// yt-sub-repeat 的屏幕字幕观察逻辑测试(timedtext 接口拿不到时的兜底)。
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createObserver,
  observe,
  resetOpen
} = require('../yt-sub-repeat/lib/caption-observer.js');

test('observe: 字幕第一次出现只开一条,不定稿', () => {
  const obs = createObserver();
  const closed = observe(obs, "I'm lilei, what's your name?", 1000);
  assert.deepEqual(closed, []);
  assert.equal(obs.open.text, "I'm lilei, what's your name?");
  assert.equal(obs.open.startMs, 1000);
});

test('observe: 字幕换成下一句时上一条定稿,起止时间按变化时刻算', () => {
  const obs = createObserver();
  observe(obs, 'first line', 1000);
  const closed = observe(obs, 'second line', 2500);
  assert.equal(closed.length, 1);
  assert.equal(closed[0].text, 'first line');
  assert.equal(closed[0].startMs, 1000);
  assert.equal(closed[0].endMs, 2500);
});

test('observe: 字幕没变就不产生新 cue', () => {
  const obs = createObserver();
  observe(obs, 'same', 1000);
  const closed = observe(obs, 'same', 1200);
  assert.deepEqual(closed, []);
});

test('observe: 字幕消失时把挂着的那条收尾', () => {
  const obs = createObserver();
  observe(obs, 'bye', 1000);
  const closed = observe(obs, '', 3000);
  assert.equal(closed.length, 1);
  assert.equal(closed[0].endMs, 3000);
  assert.equal(obs.open, null);
});

test('observe: 同一个字幕窗口里文字变长 → 算拉长,不算换句', () => {
  const obs = createObserver();
  observe(obs, 'first part', 1000, { sameWindow: true });
  const closed = observe(obs, 'first part second part', 2000, { sameWindow: true });
  assert.deepEqual(closed, []);              // 不定稿
  assert.equal(obs.open.text, 'first part second part');
  assert.equal(obs.open.endMs, 2000);
  // 定稿时拿到的是拉长后的整句
  const done = observe(obs, 'next', 3000, { sameWindow: false });
  assert.equal(done[0].text, 'first part second part');
});

test('observe: 换了字幕窗口 → 一定换句,重复的句子不会被合并', () => {
  // "I think" → "I think so" 是两句,不是同一句变长了。
  // 靠字幕窗口判断:换窗口就是换句。
  const obs = createObserver();
  observe(obs, 'I think', 1000, { sameWindow: true });
  const closed = observe(obs, 'I think so', 2000, { sameWindow: false });
  assert.equal(closed.length, 1);            // 上一条定稿
  assert.equal(closed[0].text, 'I think');
  assert.equal(obs.open.text, 'I think so');
});

test('observe: 换窗口时,即使新文字是旧文字的前缀扩展也照样换句', () => {
  // 光看"文字变长了"不够 —— "I think" → "I think so" 也是前缀扩展,
  // 但它是新的一句。窗口换了才说了算。
  const obs = createObserver();
  observe(obs, 'I think', 1000, { sameWindow: true });
  const closed = observe(obs, 'I think so', 2000, { sameWindow: false });
  assert.equal(closed.length, 1);
  assert.equal(closed[0].text, 'I think');
});

test('observe: 同一窗口但文字不是前缀扩展 → 也算换句', () => {
  const obs = createObserver();
  observe(obs, 'first part', 1000, { sameWindow: true });
  const closed = observe(obs, 'totally different', 2000, { sameWindow: true });
  assert.equal(closed.length, 1);
  assert.equal(closed[0].text, 'first part');
});

test('observe: 换了窗口但文字一模一样 → 也是换句', () => {
  // "Yes." → "Yes." 是两句一样的话。换了窗口就该分开,
  // 不然会被当成"没变"直接跳过,两句粘成一条,时间也对不上。
  const obs = createObserver();
  observe(obs, 'Yes.', 1000, { sameWindow: true });
  const closed = observe(obs, 'Yes.', 2000, { sameWindow: false });
  assert.equal(closed.length, 1);
  assert.equal(closed[0].text, 'Yes.');
  assert.equal(closed[0].endMs, 2000);
  assert.equal(obs.open.text, 'Yes.');
  assert.equal(obs.open.startMs, 2000);
});

test('observe: 还是同一个窗口,文字也没变 → 不产生新 cue', () => {
  const obs = createObserver();
  observe(obs, 'same', 1000, { sameWindow: true });
  const closed = observe(obs, 'same', 1200, { sameWindow: true });
  assert.deepEqual(closed, []);
  assert.equal(obs.open.text, 'same');
});

test('observe: 没有窗口信息时,靠第一行文字判断是不是同一句', () => {
  const obs = createObserver();
  observe(obs, 'first part', 1000, { segments: ['first part'] });
  const closed = observe(obs, 'first part second part', 2000, { segments: ['first part', 'second part'] });
  assert.deepEqual(closed, []);              // 第一行没变 → 还是同一句
  assert.equal(obs.open.text, 'first part second part');
});

test('observe: 窗口和分段都没有时,文本变长按换句处理', () => {
  const obs = createObserver();
  observe(obs, 'first part', 1000);
  const closed = observe(obs, 'first part second part', 2000);
  assert.equal(closed.length, 1);
  assert.equal(closed[0].text, 'first part');
});

test('resetOpen: 用户拖了进度条,挂着的 cue 作废,已定稿的保留', () => {
  const obs = createObserver();
  observe(obs, 'one', 1000);
  const closed = observe(obs, 'two', 2000);
  observe(obs, 'three', 2500);
  assert.equal(closed.length, 1);
  resetOpen(obs);
  assert.equal(obs.open, null);
  assert.equal(obs.cues.length, 2);
  assert.equal(obs.cues[0].text, 'one');
  assert.equal(obs.cues[1].text, 'two');
});

test('observe: 定稿的 cue 带 segs,好让 buildPieces 按字符比例插值', () => {
  const obs = createObserver();
  observe(obs, 'a', 1000);
  const closed = observe(obs, 'b', 2000);
  assert.deepEqual(closed[0].segs, [{ text: 'a', offsetMs: 0 }]);
});

test('observe: 每次调用都记下最后观察到的时刻,用来发现播放位置往回跳', () => {
  const obs = createObserver();
  observe(obs, 'a', 1000);
  observe(obs, 'a', 1200);          // 字幕没变
  assert.equal(obs.lastAt, 1200);
});
