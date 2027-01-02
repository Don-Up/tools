// popup:读当前标签页的状态,显示开关和几个参数,改动写回 storage。
(function () {
  'use strict';

  const DEFAULTS = {
    repeatEnabled: false,
    repeatTimes: 2,
    minPieceSec: 0.25,
    splitOnComma: false,
    trackVssId: '',
    timedRepeatEnabled: false,
    timedRepeatSec: 10
  };

  function clampTimedSec(v) {
    return Math.min(600, Math.max(1, Number(v) || 10));
  }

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
    const comma = document.getElementById('commaCheckbox');
    const times = document.getElementById('timesSelect');
    const minPiece = document.getElementById('minPieceInput');
    const trackSel = document.getElementById('trackSelect');
    const timed = document.getElementById('timedRepeatCheckbox');
    const timedSec = document.getElementById('timedSecInput');
    const status = document.getElementById('status');

    const stored = await chrome.storage.local.get(Object.keys(DEFAULTS));
    const s = { ...DEFAULTS, ...(stored || {}) };
    enabled.checked = !!s.repeatEnabled;
    comma.checked = !!s.splitOnComma;
    times.value = String(s.repeatTimes);
    minPiece.value = String(s.minPieceSec);
    timed.checked = !!s.timedRepeatEnabled;
    timedSec.value = String(s.timedRepeatSec);

    enabled.addEventListener('change', () => save({ repeatEnabled: enabled.checked }));
    comma.addEventListener('change', () => save({ splitOnComma: comma.checked }));
    times.addEventListener('change', () => save({ repeatTimes: Number(times.value) || 2 }));
    minPiece.addEventListener('change', () => save({ minPieceSec: Math.max(0, Number(minPiece.value) || 0) }));
    trackSel.addEventListener('change', () => save({ trackVssId: trackSel.value }));
    timed.addEventListener('change', () => save({ timedRepeatEnabled: timed.checked }));
    timedSec.addEventListener('change', () => {
      const v = clampTimedSec(timedSec.value);
      timedSec.value = String(v);
      save({ timedRepeatSec: v });
    });

    const st = await askStatus();
    if (!st || !st.ok) {
      status.textContent = (st && st.error) || '当前页面不是 YouTube 播放页';
      trackSel.disabled = true;
      return;
    }
    if (st.reason === 'player-data-unavailable') {
      status.textContent = '还没拿到播放器的数据 —— 刷新一下页面试试。';
    } else if (st.reason === 'no-captions') {
      status.textContent = '这个视频没有字幕,没法切句。';
    } else {
      status.textContent = '当前视频 ' + st.trackCount + ' 条字幕轨'
        + (st.currentTrackName ? '，在用：' + st.currentTrackName : '');
    }
    if (st.source === 'dom') {
      status.textContent += '（字幕接口取不到，已改用屏幕字幕 —— 需要字幕显示在屏幕上）';
    }
    fillTracks(st.tracks || [], s.trackVssId);
  });
})();
