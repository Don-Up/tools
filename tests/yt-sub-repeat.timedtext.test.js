// timedtext 响应解析的测试(json3 / srv3 / srv1)。
// 这些是纯函数,不碰网络 —— 浏览器里换格式失败时靠它们兜底。
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parseJson3,
  parseSrv3,
  parseSrv1,
  parseTimedtextXml,
  parseTimedtextBody
} = require('../yt-sub-repeat/lib/timedtext.js');

test('parseJson3: 事件带起止时间和逐词偏移', () => {
  const data = {
    events: [
      {
        tStartMs: 1000, dDurationMs: 2000,
        segs: [
          { utf8: 'Hello, ', tOffsetMs: 0 },
          { utf8: 'world.', tOffsetMs: 1000 }
        ]
      }
    ]
  };
  const cues = parseJson3(data);
  assert.equal(cues.length, 1);
  assert.equal(cues[0].startMs, 1000);
  assert.equal(cues[0].endMs, 3000);
  assert.equal(cues[0].segs.length, 2);
  assert.equal(cues[0].segs[1].offsetMs, 1000);
  assert.equal(cues[0].text, 'Hello, world.');
});

test('parseJson3: 没有 dDurationMs 时用下一个事件的开始时间当结束', () => {
  const data = {
    events: [
      { tStartMs: 0, segs: [{ utf8: 'one', tOffsetMs: 0 }] },
      { tStartMs: 1500, segs: [{ utf8: 'two', tOffsetMs: 0 }] }
    ]
  };
  const cues = parseJson3(data);
  assert.equal(cues[0].endMs, 1500);
  assert.equal(cues[1].endMs, 3500);      // 最后一个没有下一个事件 → +2000
});

test('parseJson3: 没有 events 的响应不产出 cue', () => {
  assert.deepEqual(parseJson3({ wireMagic: 'pb3' }), []);
  assert.deepEqual(parseJson3(null), []);
});

test('parseSrv3: <p> 装一条字幕,<s> 装一个词', () => {
  const xml = '<timedtext format="3"><body>'
    + '<p t="1000" d="2000"><s t="1000" d="900">Hello, </s><s t="1900" d="1000">world.</s></p>'
    + '</body></timedtext>';
  const cues = parseSrv3(xml);
  assert.equal(cues.length, 1);
  assert.equal(cues[0].startMs, 1000);
  assert.equal(cues[0].endMs, 2900);      // 最后一个词的开始 + 时长
  assert.equal(cues[0].segs.length, 2);
  assert.equal(cues[0].segs[0].offsetMs, 0);
  assert.equal(cues[0].segs[1].offsetMs, 900);
});

test('parseSrv3: 实体和转义标签被还原', () => {
  const xml = '<timedtext format="3"><p t="0" d="1000"><s t="0" d="900">a &amp; b</s></p></timedtext>';
  const cues = parseSrv3(xml);
  assert.equal(cues[0].segs[0].text, 'a & b');
});

test('parseSrv1: <text> 的秒换算成毫秒,整条当成一个 seg', () => {
  const xml = '<timedtext format="1"><body>'
    + '<text start="1.5" dur="2.25">Hello world</text>'
    + '</body></timedtext>';
  const cues = parseSrv1(xml);
  assert.equal(cues.length, 1);
  assert.equal(cues[0].startMs, 1500);
  assert.equal(cues[0].endMs, 3750);
  assert.equal(cues[0].segs.length, 1);
  assert.equal(cues[0].segs[0].offsetMs, 0);
});

test('parseTimedtextXml: 有 <p> 走 srv3,有 <text> 走 srv1', () => {
  const s3 = '<timedtext format="3"><p t="0" d="1000"><s t="0" d="900">hi</s></p></timedtext>';
  assert.equal(parseTimedtextXml(s3)[0].startMs, 0);
  const s1 = '<timedtext format="1"><text start="2" dur="1">hi</text></timedtext>';
  assert.equal(parseTimedtextXml(s1)[0].startMs, 2000);
});

test('parseTimedtextXml: 空内容不产出 cue', () => {
  assert.deepEqual(parseTimedtextXml(''), []);
  assert.deepEqual(parseTimedtextXml('   '), []);
});

test('parseTimedtextBody: JSON 走 json3,XML 走 XML', () => {
  const fromJson = parseTimedtextBody(JSON.stringify({
    events: [{ tStartMs: 0, dDurationMs: 500, segs: [{ utf8: 'hi', tOffsetMs: 0 }] }]
  }));
  assert.equal(fromJson.length, 1);
  const fromXml = parseTimedtextBody('<timedtext format="1"><text start="0" dur="0.5">hi</text></timedtext>');
  assert.equal(fromXml.length, 1);
});

test('parseTimedtextBody: 空 body 不抛异常', () => {
  assert.deepEqual(parseTimedtextBody(''), []);
  assert.deepEqual(parseTimedtextBody(null), []);
});
