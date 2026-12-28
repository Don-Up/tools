// MAIN 世界脚本:在页面上下文里读 YouTube 的播放器数据,再用 postMessage 交给内容脚本。
//
// 为什么需要它:扩展的内容脚本跑在隔离世界(isolated world),和页面共享 DOM,
// 但不共享 JS 全局变量 —— 隔离世界里 window.ytInitialPlayerResponse 是 undefined。
// 所以取播放器数据这一步必须发生在页面世界里。
//
// 消息协议(载荷里的对象一律先 JSON.stringify,跨世界传对象会被拒):
//   页面 → 内容脚本: { source: 'ysr-page', type: 'player-response', payload: '<json>' }
//   页面 → 内容脚本: { source: 'ysr-page', type: 'navigated' }
//   内容脚本 → 页面: { source: 'ysr-content', type: 'request-player-response' }
(function () {
  'use strict';

  const SOURCE = 'ysr-page';
  let lastSig = '';          // 上次发过的播放器响应的"特征"

  function findMoviePlayer() {
    return document.getElementById('movie_player');
  }

  // 播放器响应里带着字幕轨清单(captions.playerCaptionsTracklistRenderer)
  function readPlayerResponse() {
    const mp = findMoviePlayer();
    if (!mp || typeof mp.getPlayerResponse !== 'function') return null;
    try { return mp.getPlayerResponse() || null; } catch (e) { return null; }
  }

  // 特征 = 视频 id + 字幕轨清单。播放器响应里有些字段(playbackTracking 之类)
  // 会一直变,拿它们判断"变没变"会导致每次都重发一遍,徒劳地重拉字幕。
  function signatureOf(resp) {
    const list = resp && resp.captions && resp.captions.playerCaptionsTracklistRenderer;
    const tracks = (list && list.captionTracks) || [];
    const vid = (resp && resp.videoDetails && resp.videoDetails.videoId) || '';
    return vid + '|' + tracks.map(t => t.vssId || '').join(',');
  }

  // 页面自己的 inner-tube 配置:API key 和客户端版本。
  // 内容脚本用它们自己去要一份**新的**播放器响应 —— 播放器响应里的字幕链接
  // 带签名,签名过期后页面手里那份就取不到内容了。
  function readInnertube() {
    try {
      const cfg = window.ytcfg;
      if (!cfg || typeof cfg.get !== 'function') return { key: '', clientVersion: '' };
      return {
        key: cfg.get('INNERTUBE_API_KEY') || '',
        clientVersion: cfg.get('INNERTUBE_CLIENT_VERSION') || ''
      };
    } catch (e) {
      return { key: '', clientVersion: '' };
    }
  }

  function sendPlayerResponse(force) {
    const resp = readPlayerResponse();
    if (!resp) return false;
    const sig = signatureOf(resp);
    if (!force && sig === lastSig) return true;    // 没变就不重复发
    let payload;
    try {
      payload = JSON.stringify(resp);
    } catch (e) {
      return false;   // 响应里有循环引用之类的,序列化不了就放弃
    }
    lastSig = sig;
    window.postMessage({
      source: SOURCE,
      type: 'player-response',
      payload: payload,
      innertube: JSON.stringify(readInnertube())
    }, '*');
    return true;
  }

  // 内容脚本随时可以问"现在的播放器响应是什么"。
  // force = true:即使内容没变也重发一次 —— 字幕链接的签名过期后要靠这个重试。
  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const msg = e.data;
    if (!msg || msg.source !== 'ysr-content') return;
    if (msg.type === 'request-player-response') sendPlayerResponse(true);
  });

  // SPA 换视频:YouTube 会派发这个事件,重新取一次并推给内容脚本。
  // 换视频的瞬间播放器可能还拿着上一个视频的响应,所以清掉特征,
  // 让下面的轮询把新视频的响应也发过去。
  window.addEventListener('yt-navigate-finish', () => {
    lastSig = '';
    window.postMessage({ source: SOURCE, type: 'navigated' }, '*');
    armPoll();
  });

  // #movie_player 是后建起来的(document_start 时还没有),轮询到它出现为止。
  // 轮询期间如果响应变了就发出去,所以换视频时不会漏掉新视频的数据。
  function armPoll() {
    let tries = 0;
    const timer = setInterval(() => {
      tries++;
      sendPlayerResponse(false);
      if (tries > 60) clearInterval(timer);
    }, 500);
  }

  armPoll();
})();
