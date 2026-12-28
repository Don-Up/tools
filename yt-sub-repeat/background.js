// 后台 service worker:替内容脚本发跨域请求。
//
// 内容脚本的 fetch 受页面同源策略限制 —— 从 youtube.com 页面里请求
// video.google.com 一定失败(CORS + 没有该域的 host 权限)。
// 后台 service worker 有 host 权限,能发跨域请求,所以由它来取。
//
// 消息:内容脚本 → 后台 { type: 'ysr:fetch-text', url }
//       后台 → 内容脚本 { ok, status, contentType, body } 或 { ok:false, error }
(function () {
  'use strict';

  // 只允许取这两个域的字幕接口 —— 别把后台变成开放代理
  const ALLOWED_HOSTS = ['video.google.com', 'www.youtube.com', 'youtube.com'];

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || msg.type !== 'ysr:fetch-text') return;
    const url = String(msg.url || '');
    let parsed = null;
    try { parsed = new URL(url); } catch (e) { /* 忽略 */ }
    if (!parsed || ALLOWED_HOSTS.indexOf(parsed.hostname) === -1) {
      sendResponse({ ok: false, error: '不允许请求这个地址:' + url });
      return;
    }
    fetch(url, { credentials: 'include' })
      .then(async (res) => {
        let body = '';
        try { body = await res.text(); } catch (e) { body = ''; }
        sendResponse({
          ok: res.ok,
          status: res.status,
          contentType: res.headers.get('content-type') || '',
          body: body
        });
      })
      .catch((e) => {
        sendResponse({ ok: false, error: (e && e.message) ? e.message : String(e) });
      });
    return true;   // 异步回应
  });
})();
