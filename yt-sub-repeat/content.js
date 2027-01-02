// YT Sub Repeat —— 内容脚本(隔离世界)。
//
// 做的事:拿到当前视频的字幕 → 按标点切成"分句" → 每段播到末尾就把
// 视频倒回这段开头重播,总共听 repeatTimes 遍(默认两遍)。
//
// 数据从哪来:页面世界(见 page-hook.js)把 YouTube 的播放器响应发过来,
// 里面有字幕轨清单;字幕正文和时间轴走 json3 接口(fmt=json3)。
(function () {
  'use strict';

  const LOG = '[ysr]';
  const PAGE_SOURCE = 'ysr-page';
  const CONTENT_SOURCE = 'ysr-content';
  const MAX_AUTO_TRACKS = 4;        // 自动选轨时最多拉几条来比对
  const TICK_GAP_MS = 1000;         // 两次 tick 隔这么久 = 播放器卡了/标签页在后台
  const RESELECT_MAX = 5;           // 字幕出现后最多重新选轨几次
  const RETRY_MAX = 2;              // 字幕拉不到时最多重试几次
  const DOM_POLL_MS = 100;          // 屏幕字幕的观察间隔(兜底模式用)

  const DEFAULTS = {
    repeatEnabled: false,
    repeatTimes: 2,          // 每段总播放遍数(2 = 听两遍)
    minPieceSec: 0.25,      // 短于此长度的段不重播
    splitOnComma: false,    // 逗号算不算分句边界(默认不算)
    trackVssId: '',         // 手动指定的字幕轨;空 = 自动选
    timedRepeatEnabled: false, // 定时复读开关(默认关)
    timedRepeatSec: 10      // 定时复读的片段时长(秒)
  };

  let settings = { ...DEFAULTS };
  let playerResponse = null;
  let tracks = [];           // 字幕轨清单
  let currentTrack = null;   // 正在用的那条轨
  let cues = [];             // 当前轨的 cue
  let state = null;          // 复读状态机
  let timedState = null;     // 定时复读状态机(见 lib/timed-repeat.js)
  let video = null;
  let internalSeek = null;   // { targetMs, at } —— 插件自己发起的 seek
  let lastTickAt = 0;
  let loadSeq = 0;           // 拉取序号:防止旧请求的结果盖掉新的
  let lastVideoId = '';      // 上一次的视频 id —— 变了就是换视频了
  let retryTries = 0;        // 字幕拉取失败的重试次数
  let reselectTimer = 0;     // 字幕出现后重新选轨的定时器
  let cueSource = '';         // 'api' = 接口拿的;'dom' = 屏幕字幕兜底
  let domObserver = null;     // 屏幕字幕观察器(兜底模式)
  let domTimer = 0;           // 屏幕字幕的轮询定时器
  let domBlankTicks = 0;      // 连续多少次没看到屏幕字幕
  let innertube = { key: '', clientVersion: '' };  // 页面自己的 inner-tube 配置
  const attempts = [];        // 每一次字幕请求的结果(失败时写进报错里)
  const cueCache = new Map();// 拉过的 cue 缓存:重新选轨时不用反复请求
  const CUE_CACHE_MAX = 40;  // 缓存上限 —— 每个地址都带签名,攒多了就是白占内存

  // ---- 存储 ------------------------------------------------------------

  function loadSettings(cb) {
    try {
      chrome.storage.local.get(Object.keys(DEFAULTS), (res) => {
        if (res) settings = { ...DEFAULTS, ...res };
        normalizeSettings();
        if (typeof cb === 'function') cb();
        // 存储是异步的 —— 字幕有可能先到。如果阈值跟默认值不一样,重新切一次。
        if (cues.length) applyPieces(cues);
      });
    } catch (e) {
      if (typeof cb === 'function') cb();
    }
  }

  function normalizeSettings() {
    settings.repeatTimes = Math.min(5, Math.max(2, Number(settings.repeatTimes) || 2));
    settings.minPieceSec = Math.max(0, Number(settings.minPieceSec) || 0);
    settings.repeatEnabled = !!settings.repeatEnabled;
    settings.splitOnComma = !!settings.splitOnComma;
    settings.timedRepeatEnabled = !!settings.timedRepeatEnabled;
    settings.timedRepeatSec = Math.min(600, Math.max(1, Number(settings.timedRepeatSec) || 10));
  }

  function saveSetting(key, value) {
    try { chrome.storage.local.set({ [key]: value }, () => {}); } catch (e) { /* 忽略 */ }
  }

  // ---- 页面状态 --------------------------------------------------------

  // 只在播放页工作。首页→视频是 SPA 跳转,内容脚本不会重新注入,
  // 所以这里按当前地址判断,而不是靠"脚本有没有被注入"。
  //
  // 注意用精确匹配 —— "/watchlater"、"/watchlist" 这些不是播放页,
  // 但它们的前缀也是 "/watch"。
  function isWatchPage() {
    const p = location.pathname;
    return p === '/watch' || p.indexOf('/watch/') === 0;
  }

  // 当前地址里的视频 id —— 用来判断收到的播放器响应是不是这个视频的。
  // 换视频的瞬间播放器可能还拿着上一个视频的响应,发过来时会被这里挡掉。
  function currentVideoId() {
    const m = /[?&]v=([^&]+)/.exec(location.href);
    return m ? m[1] : '';
  }

  function responseVideoId(resp) {
    return (resp && resp.videoDetails && resp.videoDetails.videoId) || '';
  }

  // ---- 播放器数据 ------------------------------------------------------

  function requestPlayerResponse() {
    try {
      window.postMessage({ source: CONTENT_SOURCE, type: 'request-player-response' }, '*');
    } catch (e) { /* 忽略 */ }
  }

  function readTracklist(resp) {
    const list = resp && resp.captions && resp.captions.playerCaptionsTracklistRenderer;
    const raw = (list && list.captionTracks) || [];
    return raw.map(t => ({
      vssId: t.vssId || '',
      languageCode: t.languageCode || '',
      name: (t.name && (t.name.simpleText ||
        (t.name.runs ? t.name.runs.map(r => r.text || '').join('') : ''))) || t.languageCode || '',
      baseUrl: t.baseUrl || ''
    })).filter(t => t.baseUrl);
  }

  // timedtext 的地址。fmt 覆盖成指定格式;fmt 为 null 时保持 baseUrl 自带的。
  function timedtextUrl(baseUrl, fmt) {
    const u = new URL(baseUrl);
    if (fmt) u.searchParams.set('fmt', fmt);
    else u.searchParams.delete('fmt');
    return u.toString();
  }

  // 跨源请求交给后台 service worker 代拉。
  //
  // 内容脚本里的 fetch 受页面源的 CORS 限制:video.google.com 的 timedtext
  // 地址在 www.youtube.com 页面上取,浏览器会直接拦掉(连预检都发不出去),
  // 于是"老接口兜底"这条路根本走不通。后台有 host_permissions,可以直连。
  function fetchTextViaBackground(url) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage({ type: 'ysr:fetch-text', url: url }, (res) => {
          const err = chrome.runtime.lastError;
          if (err) { reject(new Error(err.message || String(err))); return; }
          if (!res) { reject(new Error('后台没有回应')); return; }
          if (!res.ok) {
            reject(new Error('HTTP ' + (res.status || 0) +
              (res.error ? ' ' + res.error : '')));
            return;
          }
          resolve({ body: res.body || '', status: res.status, type: res.contentType || '' });
        });
      } catch (e) {
        reject(e);
      }
    });
  }

  async function fetchText(url) {
    const fmt = new URL(url).searchParams.get('fmt') || '(baseUrl 自带)';
    let status = 0;
    let type = '';
    let body = '';
    let errText = '';
    if (new URL(url).origin === location.origin) {
      // 带 cookie 请求:不带的话有些视频的字幕接口会返回 200 但内容是空的
      const res = await fetch(url, { credentials: 'same-origin' });
      status = res.status;
      type = res.headers.get('content-type') || '';
      try { body = await res.text(); } catch (e) { body = ''; }
    } else {
      try {
        const r = await fetchTextViaBackground(url);
        status = r.status;
        type = r.type;
        body = r.body;
      } catch (e) {
        errText = (e && e.message) ? e.message : String(e);
        status = 0;
      }
    }
    // 详细记一笔 —— 接口返回空内容时,这是唯一能看出原因的地方
    const info = {
      fmt: fmt,
      status: status,
      redirected: false,
      type: type,
      len: body.length,
      head: body.slice(0, 80),
      err: errText
    };
    attempts.push(info);
    console.log(LOG, 'timedtext 响应', info);
    if (errText) throw new Error(errText);
    if (status && (status < 200 || status >= 300)) throw new Error('HTTP ' + status);
    return body;
  }

  // 把所有尝试汇总成一句话 —— 报错里要能看到服务器到底返回了什么
  function attemptsSummary() {
    if (!attempts.length) return '(没有发出过请求)';
    return attempts.map(a => `${a.fmt} → ${a.err ? '失败:' + a.err : 'HTTP ' + a.status}${a.redirected ? '(跳转)' : ''} ` +
      `${a.type || '无 content-type'} ${a.len} 字节${a.head ? ' 内容开头:' + a.head : ''}`).join(' ｜ ');
  }

  // 拉一条字幕轨的 cue。
  //
  // 依次试几种格式:json3 → srv3 → baseUrl 自带的。接口对格式的选择很挑,
  // 同一时刻可能只认其中一种 —— 失败(尤其是 200 但 body 为空)时换下一种。
  async function fetchCues(baseUrl, opts) {
    const urls = [];
    const seen = new Set();
    for (const fmt of ['json3', 'srv3', null]) {
      let u = timedtextUrl(baseUrl, fmt);
      if (opts && opts.tlang) {
        const t = new URL(u);
        t.searchParams.set('tlang', opts.tlang);
        u = t.toString();
      }
      if (seen.has(u)) continue;
      seen.add(u);
      urls.push({ url: u, label: fmt || 'baseUrl 自带的格式' });
    }

    let lastErr = null;
    console.log(LOG, '字幕地址', urls[0] && urls[0].url);
    for (const a of urls) {
      if (cueCache.has(a.url)) {
        const cached = cueCache.get(a.url);
        if (cached.length) return cached;
        continue;
      }
      try {
        const body = await fetchText(a.url);
        if (!body || !body.trim()) {
          lastErr = new Error(a.label + ' 返回了空内容');
          continue;
        }
        const cues = globalThis.YSRTimedtext.parseTimedtextBody(body);
        if (cues.length) {
          cueCache.set(a.url, cues);
          // 超出上限就丢掉最老的(Map 按插入顺序)
          while (cueCache.size > CUE_CACHE_MAX) {
            const oldest = cueCache.keys().next().value;
            cueCache.delete(oldest);
          }
          return cues;
        }
        lastErr = new Error(a.label + ' 没解析出字幕');
      } catch (e) {
        lastErr = new Error(a.label + ': ' + (e && e.message ? e.message : e));
      }
    }
    throw lastErr || new Error('字幕接口没返回内容');
  }

  // ---- 选轨 ------------------------------------------------------------

  // 屏幕上正在显示的字幕。
  //
  // 两个麻烦:
  //  1) 换字幕时 YouTube 有大约 200ms 的交叉淡入淡出 —— 那一瞬间旧字幕和新
  //     字幕同时在页面上。全取会把两句粘成一条("oldnew"),既污染切分点,也
  //     污染自动选轨的比对。
  //  2) 自动字幕是一句一句往下滚的 —— 同一个句子里文字会越来越长。这跟
  //     "换了一句"看起来一样("I think" → "I think so"),分错了切分点就错。
  //
  // 靠 DOM 元素的身份分这两种情况:
  //  - 换了一句 → YouTube 新建一个字幕窗口(.ytp-caption-window),旧窗口淡出。
  //  - 同一句变长 → 还是那个窗口元素,里面的行(.ytp-caption-segment)重画。
  //
  // 注意别拿"行元素"的身份当依据 —— YouTube 每次重绘都会换掉那些 span,
  // 拿它判断会把同一句的滚动当成换句。
  //
  // 这里只报"窗口元素有没有换",不报"文字有没有变长" —— 后者由观察器判断
  // (只有文字确实是往长了长,才算同一句在滚动)。
  //
  // captionSeen 记着"哪些窗口元素露过面" —— 靠它认出"刚换上来的那句",
  // 而不是靠 DOM 顺序(淡出中的旧窗口和新窗口同时在页面上,顺序不可靠)。
  let captionPrevHost = null;          // 上一次"当前字幕"所在的窗口元素
  let captionSeen = new WeakSet();     // 已经露过面的字幕窗口元素

  // 按字幕窗口分组。YouTube 一个窗口里可能有多行(.ytp-caption-segment)。
  function captionGroups() {
    const groups = [];
    const windows = document.querySelectorAll('.ytp-caption-window');
    for (const w of windows) {
      const segs = [];
      for (const n of w.querySelectorAll('.ytp-caption-segment')) {
        const t = (n.textContent || '').trim();
        if (t) segs.push({ el: n, text: t });
      }
      if (segs.length) groups.push({ host: w, segs: segs, isWindow: true });
    }
    if (!groups.length) {
      // 老版界面没有 .ytp-caption-window,退到容器/整页
      const container = document.querySelector('.ytp-caption-window-container');
      const host = container || document;
      const segs = [];
      for (const n of host.querySelectorAll('.ytp-caption-segment')) {
        const t = (n.textContent || '').trim();
        if (t) segs.push({ el: n, text: t });
      }
      if (segs.length) groups.push({ host: host, segs: segs, isWindow: false });
    }
    return groups;
  }

  // 返回 { text, segments, sameWindow }:
  //   text       —— 当前字幕的完整文字(淡出中的旧字幕已经剔掉)
  //   segments   —— 每一行的文字
  //   sameWindow —— 还是上次那个字幕窗口吗(同一句在变长)。
  //                 拿不到窗口信息时给 null,让观察器用自己的次优办法判断。
  //
  // update=false 时只读不记 —— 选轨比对之类的"顺便看一眼"不该动到滚动
  // 窗口的记录,不然"同一句在变长"的判断会被别处的读取搅乱。
  function readCaption(update) {
    const groups = captionGroups();
    if (!groups.length) {
      // 屏幕上没字幕了。captionSeen 不清 —— 同一个窗口元素被摘下来又放回去
      // 还是那句话,不是新的一句。
      if (update !== false) captionPrevHost = null;
      return { text: '', segments: [], sameWindow: false };
    }

    // 挑当前字幕:
    //  1. **没露过面的窗口** = 刚换上来的那句(YouTube 换句时新建窗口)。
    //     淡出中的旧窗口早就见过面了,不会被选中 —— 这样旧句和新句
    //     不会被粘成一条。
    //  2. 没有新窗口 → 还是上次的那个窗口 → 同一句在变长。
    //  3. 上次的窗口已经不在了 → 退到 DOM 顺序里最后一个。
    let active = null;
    for (const g of groups) {
      // 取最后一个没见过的(YouTube 把新窗口接在后面)
      if (g.isWindow && !captionSeen.has(g.host)) active = g;
    }
    if (!active && captionPrevHost) {
      for (const g of groups) {
        if (g.isWindow && g.host === captionPrevHost) { active = g; break; }
      }
    }
    if (!active) active = groups[groups.length - 1];

    const segs = active.segs;

    // 还是同一个窗口 → 同一句;换窗口 → 一定换了一句
    let sameWindow;
    if (active.isWindow) {
      sameWindow = !!captionPrevHost && active.host === captionPrevHost;
    } else {
      sameWindow = null;                  // 退化路径:没有窗口信息
    }

    if (update !== false) {
      for (const g of groups) {
        if (g.isWindow) captionSeen.add(g.host);
      }
      captionPrevHost = active.isWindow ? active.host : null;
    }

    return {
      text: segs.map(s => s.text).join(' '),
      segments: segs.map(s => s.text),
      sameWindow: sameWindow
    };
  }

  // 只要屏幕上的文字(选轨比对用)—— 只读,不记滚动窗口
  function currentCaptionText() {
    return readCaption(false).text;
  }

  // 自动选轨:按 lib/track-match.js 给出的候选顺序逐条拉下来,
  // 跟屏幕上的文字比对。第一条对上的就是用户正在看的那条轨。
  async function pickTrack(allTracks, visibleText) {
    const M = globalThis.YSRTrackMatch;
    const plans = M.planTrackSelection(allTracks, visibleText, MAX_AUTO_TRACKS);
    for (const plan of plans) {
      try {
        const cs = await fetchCues(plan.track.baseUrl, { tlang: plan.tlang });
        if (M.matchVisibleText(cs, visibleText)) {
          if (!plan.tlang) return plan.track;
          return { ...plan.track, baseUrl: withTlang(plan.track.baseUrl, plan.tlang), translated: true };
        }
      } catch (e) { /* 这条拉不到,换下一条 */ }
    }
    return plans.length ? plans[0].track : null;
  }

  function withTlang(baseUrl, tlang) {
    try {
      const u = new URL(baseUrl);
      u.searchParams.set('tlang', tlang);
      return u.toString();
    } catch (e) {
      return baseUrl + '&tlang=' + encodeURIComponent(tlang);
    }
  }

  // ---- 装配分句 --------------------------------------------------------

  function applyPieces(nextCues) {
    const pieces = globalThis.YSRCaptionSplit.buildPieces(nextCues || [], {
      minPieceSec: settings.minPieceSec,
      splitOnComma: settings.splitOnComma
    });
    const t = video ? video.currentTime * 1000 : 0;
    const oldState = state;
    state = globalThis.YSRReplayState.createState(pieces, t);
    // 对齐播放位置:之前的段算听过了,正在播的和之后的还没听过。
    // 不对齐的话,下一步会把"从头到现在的所有段"当成刚跨过的边界,
    // 一口气把视频倒回开头。
    globalThis.YSRReplayState.alignToPosition(state, t, settings.repeatTimes);
    // 播放中途重新装配(改阈值、换轨):正在播的这一段已经听过一截了,
    // 把遍数搬过来,免得它平白再重复一遍。
    globalThis.YSRReplayState.carryOverCurrentPiece(state, oldState, t, settings.repeatTimes);
    console.log(LOG, '装配分句', pieces.length, '段');
  }

  // ---- 屏幕字幕兜底 ----------------------------------------------------
  //
  // timedtext 接口在有些网络环境下(代理、地区限制)会一直返回空内容。
  // 这时退一步:字幕总得显示在屏幕上,记下它什么时候出现、什么时候被下一句
  // 顶掉,一样能得到 cue 的时间轴。代价是没有逐词时间 —— 一条 cue 里的
  // 分句点是按字符比例估算的。
  function switchToDomCues() {
    if (cueSource === 'dom') return;
    cueSource = 'dom';
    domObserver = globalThis.YSRCaptionObserver.createObserver();
    domBlankTicks = 0;
    captionPrevHost = null;             // 换一个视频/模式,之前的窗口记录作废
    captionSeen = new WeakSet();
    // 兜底模式下不再自动换轨:屏幕上的字幕本来就是兜底的数据源,
    // 再去拉接口只会白白发请求,拉回来的还会把兜底装配的分句覆盖掉。
    if (reselectTimer) { clearInterval(reselectTimer); reselectTimer = 0; }
    cues = [];
    applyPieces([]);
    startDomLoop();
    console.log(LOG, '字幕接口拿不到,改用屏幕字幕(需要字幕显示在屏幕上)');
    console.warn(LOG, '字幕接口取不到内容,已改用屏幕字幕兜底 —— 请确认 YouTube 的字幕是显示着的');
  }

  function startDomLoop() {
    if (domTimer) return;
    domTimer = setInterval(domTick, DOM_POLL_MS);
  }

  function stopDomLoop() {
    if (!domTimer) return;
    clearInterval(domTimer);
    domTimer = 0;
  }

  function domTick() {
    if (cueSource !== 'dom' || !domObserver) return;
    if (!isWatchPage() || !video) return;
    const t = video.currentTime * 1000;

    // 播放位置往回跳了(插件自己的倒回,或者用户拖了进度条):
    // 屏幕上的字幕会跟着回滚,挂着的那条 cue 的时间对不上了 —— 作废,重新观察。
    if (domObserver.lastAt && t < domObserver.lastAt - 300) {
      globalThis.YSRCaptionObserver.resetOpen(domObserver);
    }

    // 屏幕上的字幕:把"还是不是同一个窗口"一起给观察器,
    // 它才能分清"同一句在变长"和"换了一句"。
    const cap = readCaption();
    const closed = globalThis.YSRCaptionObserver.observe(domObserver, cap.text, t, {
      segments: cap.segments,
      sameWindow: cap.sameWindow
    });
    if (!closed.length) {
      // 屏幕上一直没字幕 → 兜底模式没有可观察的内容,提醒一次
      if (domObserver.lastText) return;
      domBlankTicks++;
      if (domBlankTicks === 50) {
        console.warn(LOG, '屏幕字幕兜底模式:屏幕上没有字幕,没法推断分句 —— 把 YouTube 的字幕打开');
      }
      return;
    }
    domBlankTicks = 0;
    if (!state) state = globalThis.YSRReplayState.createState([], t);
    for (const cue of closed) {
      const pieces = globalThis.YSRCaptionSplit.buildPieces([cue], {
        minPieceSec: settings.minPieceSec,
        splitOnComma: settings.splitOnComma
      });
      appendDomPieces(pieces);
    }
  }

  // 倒回重播时,同一段字幕会被重新观察一次 —— 那样会多出一条一样的段,
  // 遍数从头数,就成了永远复读。所以同文字且时间重叠的段只留一条。
  function appendDomPieces(pieces) {
    for (const p of pieces) {
      const dup = state.pieces.some(q =>
        q.text === p.text && q.startMs < p.endMs && p.startMs < q.endMs);
      if (dup) continue;
      globalThis.YSRReplayState.appendPieces(state, [p]);
    }
  }

  // 用户拖了进度条:新位置之后的观察结果作废(时间对不上了),重新观察。
  function truncateDomAfter(t) {
    if (!domObserver) return;
    domObserver.cues = domObserver.cues.filter(c => c.endMs <= t);
    if (state) state.pieces = state.pieces.filter(p => p.endMs <= t);
    globalThis.YSRCaptionObserver.resetOpen(domObserver);
  }

  // 阈值变了要重新切一次 —— 兜底模式下是拿观察到的 cue 重切。
  function rebuildDomPieces() {
    if (!domObserver) return;
    const t = video ? video.currentTime * 1000 : 0;
    const oldState = state;
    state = globalThis.YSRReplayState.createState([], t);
    for (const cue of domObserver.cues) {
      const pieces = globalThis.YSRCaptionSplit.buildPieces([cue], {
        minPieceSec: settings.minPieceSec,
        splitOnComma: settings.splitOnComma
      });
      appendDomPieces(pieces);
    }
    globalThis.YSRReplayState.alignToPosition(state, t, settings.repeatTimes);
    // 跟 applyPieces 一样:正在播的这一段的遍数搬过来
    globalThis.YSRReplayState.carryOverCurrentPiece(state, oldState, t, settings.repeatTimes);
  }

  // 不带签名的老地址:公开视频上它有时候反而能用。
  async function fetchCuesPlain(videoId, languageCode, isAsr, tlang) {
    const u = new URL('https://www.youtube.com/api/timedtext');
    u.searchParams.set('v', videoId);
    u.searchParams.set('lang', languageCode);
    u.searchParams.set('fmt', 'json3');
    if (isAsr) u.searchParams.set('kind', 'asr');
    if (tlang) u.searchParams.set('tlang', tlang);
    const body = await fetchText(u.toString());
    if (!body || !body.trim()) return [];
    return globalThis.YSRTimedtext.parseTimedtextBody(body);
  }

  // 另一个主机的老接口(video.google.com),不走 youtube.com 的 API 路径 ——
  // 代理如果动了 youtube.com/api/*,这条还有可能通。
  //
  // 跨源:内容脚本里的 fetch 会被页面的同源策略挡掉,交给后台 service worker
  // 代拉(manifest 里加了 video.google.com 的 host 权限)。
  async function fetchCuesLegacy(videoId, languageCode, tlang) {
    const u = new URL('https://video.google.com/timedtext');
    u.searchParams.set('lang', languageCode);
    u.searchParams.set('v', videoId);
    if (tlang) u.searchParams.set('tlang', tlang);
    const body = await fetchText(u.toString());
    if (!body || !body.trim()) return [];
    return globalThis.YSRTimedtext.parseTimedtextBody(body);
  }

  // 自己再要一份播放器响应,拿**新签名**的字幕地址。
  //
  // 页面手里那份播放器响应的字幕链接带签名,签名过期/被换掉之后就取不到内容了
  // (接口返回 200 但 body 是空的)。这里直接调 inner-tube 的 player 接口要一份新的。
  async function fetchFreshTracks(videoId) {
    if (!videoId) return null;
    const clients = [];
    if (innertube.key) {
      clients.push({
        key: innertube.key,
        version: innertube.clientVersion || '2.20240101.00.00',
        body: {
          videoId,
          context: { client: { clientName: 'WEB', clientVersion: innertube.clientVersion || '2.20240101.00.00', hl: 'en' } },
          contentCheckOk: true,
          racyCheckOk: true
        }
      });
    }
    // ANDROID 客户端一般不要求 poToken,字幕链接也常常不带签名
    clients.push({
      key: 'AIzaSyA8eiZmM1FaDVjRy-df2KTyQ_vz_yYM39w',
      version: '19.09.37',
      body: {
        videoId,
        context: { client: { clientName: 'ANDROID', clientVersion: '19.09.37', androidSdkVersion: 30, hl: 'en' } },
        contentCheckOk: true,
        racyCheckOk: true
      }
    });

    for (const c of clients) {
      try {
        const res = await fetch('https://www.youtube.com/youtubei/v1/player?key=' + encodeURIComponent(c.key), {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(c.body)
        });
        if (!res.ok) { console.log(LOG, 'inner-tube player 响应', c.body.context.client.clientName, 'HTTP', res.status); continue; }
        const json = await res.json();
        const list = readTracklist(json);
        if (list.length) {
          console.log(LOG, 'inner-tube player 响应', c.body.context.client.clientName, '拿到', list.length, '条字幕轨');
          return list;
        }
        console.log(LOG, 'inner-tube player 响应', c.body.context.client.clientName, '没有字幕轨');
      } catch (e) {
        console.log(LOG, 'inner-tube player 失败', c.body.context.client.clientName, e);
      }
    }
    return null;
  }

  // 在新拿到的轨清单里挑出跟原来那条对应的:
  // 先按 vssId 对(同一条轨),对不上再按语言码对。
  //
  // 不能直接取第一条 —— 那可能是一条别的语言的字幕,切出来的分句跟屏幕上的
  // 字幕对不上,复读的切分点也就跟着错了。
  function pickFreshTrack(fresh, want) {
    const list = fresh || [];
    if (!list.length || !want) return null;
    const wantVss = want.vssId || '';
    if (wantVss) {
      const byVss = list.find(t => t.vssId === wantVss);
      if (byVss) return byVss;
    }
    const wantLang = String(want.languageCode || '').toLowerCase();
    if (wantLang) {
      const byLang = list.find(t => String(t.languageCode || '').toLowerCase() === wantLang);
      if (byLang) return byLang;
    }
    return null;
  }

  // 翻译轨的 tlang 藏在 baseUrl 的查询参数里 —— 换地址时得带上,
  // 不然拿回来的是原声语言,不是用户屏幕上看到的那份。
  function tlangOf(baseUrl) {
    try {
      return new URL(baseUrl).searchParams.get('tlang') || '';
    } catch (e) {
      return '';
    }
  }

  // 拉一条轨的 cue。失败返回 null(调用方决定重试还是放弃)。
  async function fetchCuesFor(track) {
    if (!track) return [];
    attempts.length = 0;
    const tlang = tlangOf(track.baseUrl);
    try {
      return await fetchCues(track.baseUrl);
    } catch (e) {
      const vid = currentVideoId();
      const lang = track.languageCode || '';
      if (!vid || !lang) {
        console.warn(LOG, '拉字幕失败', e, attemptsSummary());
        return null;
      }

      // 不带签名的老地址
      try {
        const isAsr = String(track.vssId || '').charAt(0) === 'a';
        const cues = await fetchCuesPlain(vid, lang, isAsr, tlang);
        if (cues.length) {
          console.log(LOG, '用不带签名的地址拿到了字幕');
          return cues;
        }
      } catch (e2) { /* 换下一条路 */ }

      // 新签名的地址:自己要一份新的播放器响应。
      // 只用跟原来那条同一条轨的(同 vssId / 同语言)。
      try {
        const fresh = await fetchFreshTracks(vid);
        const t = pickFreshTrack(fresh, track);
        if (t) {
          try {
            const cs = await fetchCues(t.baseUrl, { tlang: tlang });
            if (cs.length) {
              console.log(LOG, '用新签名的地址拿到了字幕');
              return cs;
            }
          } catch (e3) { /* 这条不行 */ }
        } else {
          console.log(LOG, '新签名的字幕轨里没有跟原来那条对应的');
        }
      } catch (e4) { /* 换下一条路 */ }

      // 另一个主机的老接口
      try {
        const cues = await fetchCuesLegacy(vid, lang, tlang);
        if (cues.length) {
          console.log(LOG, '用 video.google.com 的老接口拿到了字幕');
          return cues;
        }
      } catch (e5) { /* 换下一条路 */ }

      // 全都不行 —— 报错里带上每一条地址的实际情况
      console.warn(LOG, '拉字幕失败:所有地址都取不到内容 ——', attemptsSummary());
      return null;
    }
  }

  // 字幕链接的签名会过期。失败时重新取一次播放器响应再来一遍,
  // 但最多试 RETRY_MAX 次 —— 不然会变成"失败→重取→再失败"的死循环。
  function scheduleRetry() {
    if (retryTries >= RETRY_MAX) {
      // 重试也没用:接口在这个网络环境下就是拿不到内容。
      // 退到屏幕字幕兜底 —— 字幕显示在屏幕上时照样能复读。
      console.warn(LOG, '字幕拉不到,改用屏幕字幕兜底');
      switchToDomCues();
      return;
    }
    retryTries++;
    requestPlayerResponse();
  }

  async function loadCuesForVideo() {
    const seq = ++loadSeq;
    if (!tracks.length || !isWatchPage()) {
      cues = [];
      currentTrack = null;
      cueSource = '';
      stopDomLoop();
      applyPieces([]);
      return;
    }
    let track = null;
    const manual = settings.trackVssId && tracks.find(t => t.vssId === settings.trackVssId);
    if (manual) {
      track = manual;
    } else {
      track = await pickTrack(tracks, currentCaptionText());
    }
    if (seq !== loadSeq) return;              // 换视频了,这次的结果作废

    const cs = await fetchCuesFor(track);
    if (seq !== loadSeq) return;
    if (cs === null) { scheduleRetry(); return; }

    retryTries = 0;
    currentTrack = track;
    cues = cs;
    cueSource = 'api';
    stopDomLoop();
    applyPieces(cues);
    scheduleAutoReselect();
  }

  // 字幕是播放起来之后才渲染到页面上的 —— 页面刚加载时屏幕上还没有字幕,
  // 那时做的比对必然对不上。所以字幕出现后再重新选一次轨:
  // 用户开了自动翻译时,这时才能认出屏幕上显示的是译文。
  function scheduleAutoReselect() {
    if (reselectTimer) { clearInterval(reselectTimer); reselectTimer = 0; }
    if (settings.trackVssId) return;         // 用户指定了轨,不自动换
    let lastText = '';
    let tries = 0;
    reselectTimer = setInterval(() => {
      if (tries >= RESELECT_MAX) { clearInterval(reselectTimer); reselectTimer = 0; return; }
      const text = currentCaptionText();
      if (!text || text === lastText) return;
      lastText = text;
      tries++;
      reselectByText(text);
    }, 1500);
  }

  async function reselectByText(text) {
    const M = globalThis.YSRTrackMatch;
    if (cueSource !== 'api') return;            // 兜底模式不换轨(见 switchToDomCues)
    if (!tracks.length) return;
    if (M.matchVisibleText(cues, text)) return;         // 当前轨已经能对上
    const track = await pickTrack(tracks, text);
    if (!track) return;
    if (currentTrack && track.baseUrl === currentTrack.baseUrl) return;

    const seq = ++loadSeq;
    const cs = await fetchCuesFor(track);
    if (seq !== loadSeq || cs === null) return;
    currentTrack = track;
    cues = cs;
    applyPieces(cues);
    console.log(LOG, '换到字幕轨', track.name, track.translated ? '(翻译)' : '');
  }

  // ---- 播放与倒回 ------------------------------------------------------

  function findVideo() {
    if (!isWatchPage()) return null;
    return document.querySelector('.html5-main-video')
      || document.querySelector('#movie_player video')
      || document.querySelector('video');
  }

  function tick() {
    const now = Date.now();
    const gap = now - lastTickAt;
    lastTickAt = now;
    if (!video) return;

    const t = video.currentTime * 1000;

    // 标签页在后台、或者播放器卡住:定时器被降频,位置会突然跳很远。
    // 这时候不倒回,只重新对齐状态(否则会一口气倒回好几段)。
    if (document.hidden || gap > TICK_GAP_MS) {
      if (state) state.lastT = t;
      if (timedState) globalThis.YSRTimedRepeat.reset(timedState, t);
      return;
    }
    if (!isWatchPage()) { if (state) state.lastT = t; return; }
    if (video.paused || video.ended) {
      if (state) state.lastT = t;
      if (timedState) timedState.lastT = t;
      return;
    }

    // 定时复读:优先于分句复读(两者都会 seek,同时跑会互相抢)
    if (settings.timedRepeatEnabled) {
      if (state) state.lastT = t;
      if (!timedState) timedState = globalThis.YSRTimedRepeat.createState(t, settings.timedRepeatSec * 1000);
      const timedSeek = globalThis.YSRTimedRepeat.step(timedState, t);
      if (timedSeek !== null && timedSeek !== undefined) {
        internalSeek = { targetMs: timedSeek, at: Date.now() };
        video.currentTime = timedSeek / 1000;
      }
      return;
    }

    if (!state) return;
    if (!settings.repeatEnabled) { state.lastT = t; return; }

    const seekTo = globalThis.YSRReplayState.step(state, t, settings.repeatTimes);
    if (seekTo !== null && seekTo !== undefined) {
      internalSeek = { targetMs: seekTo, at: Date.now() };
      video.currentTime = seekTo / 1000;
    }
  }

  // 这次 seek 是插件自己倒回去的,还是用户拖了进度条?
  // 用"seek 之后的实际位置跟预期目标对不对得上"来判断 —— 布尔标志会有竞态。
  function isInternalSeek(t) {
    if (!internalSeek || !video) return false;
    if (Date.now() - internalSeek.at > 2000) return false;
    return Math.abs(t - internalSeek.targetMs) < 500;
  }

  function onSeeking() {
    if (!video) return;
    const t = video.currentTime * 1000;
    // 无论哪种情况,这条"内部 seek"记录都要用掉 ——
    // 不清掉的话,它会一直挂到 2 秒后过期,中间用户拖一下进度条
    // (位置刚好落在目标附近)就会被误当成插件自己倒的。
    const mine = isInternalSeek(t);
    internalSeek = null;
    if (mine) {
      // 插件自己倒的:只同步位置
      if (state) state.lastT = t;
      if (timedState) timedState.lastT = t;
      return;
    }
    // 用户拖了进度条(或 YouTube 自己的跳转):定时复读从新位置重新起一段
    if (timedState) globalThis.YSRTimedRepeat.reset(timedState, t);
    if (!state) return;
    // 重新对齐各段的计数
    globalThis.YSRReplayState.onUserSeek(state, t, settings.repeatTimes);
    // 屏幕字幕兜底模式:新位置之后的观察结果作废,重新观察
    if (cueSource === 'dom') truncateDomAfter(t);
  }

  let started = false;
  function startLoop() {
    if (started) return;                        // 循环只启动一次
    started = true;
    const raf = () => { tick(); requestAnimationFrame(raf); };
    requestAnimationFrame(raf);
  }

  function watchVideo() {
    const v = findVideo();
    if (!v || v === video) return;
    video = v;
    video.addEventListener('seeking', onSeeking);
    video.addEventListener('timeupdate', tick);   // 约 4Hz,作为 rAF 的补充
    startLoop();
  }

  // ---- 设置变化 --------------------------------------------------------

  function onSettingsChanged(changes, area) {
    if (area !== 'local') return;
    // 开关状态从"变化记录"里读,不能从 settings 上读 ——
    // 快捷键那条路径会先把 settings 改掉再写存储,读 settings 会读到新值。
    const wasEnabled = changes.repeatEnabled
      ? !!changes.repeatEnabled.oldValue
      : settings.repeatEnabled;
    const wasTimed = changes.timedRepeatEnabled
      ? !!changes.timedRepeatEnabled.oldValue
      : settings.timedRepeatEnabled;

    Object.keys(DEFAULTS).forEach(k => {
      if (Object.prototype.hasOwnProperty.call(changes, k)) settings[k] = changes[k].newValue;
    });
    normalizeSettings();

    if (!wasEnabled && settings.repeatEnabled) {
      // 中途打开:当前这段不复读,从下一段开始
      if (state && video) globalThis.YSRReplayState.onEnable(state, video.currentTime * 1000, settings.repeatTimes);
    }
    if (changes.timedRepeatEnabled || changes.timedRepeatSec) {
      if (settings.timedRepeatEnabled && video) {
        // 打开开关 / 改间隔:从当前位置重新起一段
        timedState = globalThis.YSRTimedRepeat.createState(video.currentTime * 1000, settings.timedRepeatSec * 1000);
      } else if (!settings.timedRepeatEnabled) {
        timedState = null;
        // 关掉定时复读、回到分句复读:从下一句开始,当前这句不重播
        if (wasTimed && settings.repeatEnabled && state && video) {
          globalThis.YSRReplayState.onEnable(state, video.currentTime * 1000, settings.repeatTimes);
        }
      }
    }
    if (changes.minPieceSec) {
      if (cueSource === 'dom') rebuildDomPieces();
      else applyPieces(cues);                   // 阈值变了,重新切一次
    }
    if (changes.splitOnComma) {
      // 逗号算不算边界变了:重新切一次
      if (cueSource === 'dom') rebuildDomPieces();
      else applyPieces(cues);
    }
    if (changes.repeatTimes && state && video) {
      const t = video.currentTime * 1000;
      const oldState = state;
      globalThis.YSRReplayState.alignToPosition(state, t, settings.repeatTimes);
      // 正在播的这一段已经听过一截了 —— 遍数搬过来,别平白多听一遍
      globalThis.YSRReplayState.carryOverCurrentPiece(state, oldState, t, settings.repeatTimes);
    }
    if (changes.trackVssId) {
      loadCuesForVideo();                       // 换了字幕轨,重新取
    }
  }

  // ---- 快捷键 Alt+R ---------------------------------------------------

  document.addEventListener('keydown', (e) => {
    const tag = (e.target && e.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || (e.target && e.target.isContentEditable)) return;
    if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.code !== 'KeyR' && e.key !== 'r' && e.key !== 'R') return;
    e.preventDefault();
    const next = !settings.repeatEnabled;
    settings.repeatEnabled = next;
    saveSetting('repeatEnabled', next);
  }, true);

  // ---- 消息 ------------------------------------------------------------

  function resetForNavigation() {
    // 让在途的字幕请求作废:不然上一个视频的分句会装到新视频上
    loadSeq++;
    retryTries = 0;
    state = null;
    timedState = null;
    cues = [];
    tracks = [];
    currentTrack = null;
    playerResponse = null;
    internalSeek = null;
    cueSource = '';
    domObserver = null;
    captionPrevHost = null;             // 换视频了,上一个视频的字幕窗口不算数
    captionSeen = new WeakSet();
    stopDomLoop();
    // 字幕地址带签名,换视频后旧地址就没用了 —— 清掉,别一直占着内存
    cueCache.clear();
    if (reselectTimer) { clearInterval(reselectTimer); reselectTimer = 0; }
  }

  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    if (e.origin !== location.origin) return;
    const msg = e.data;
    if (!msg || msg.source !== PAGE_SOURCE) return;
    if (msg.type === 'player-response') {
      try {
        // 页面的 inner-tube 配置(API key / 客户端版本)—— 自己要新签名时要用
        if (msg.innertube) {
          try { innertube = JSON.parse(msg.innertube) || innertube; } catch (e2) { /* 忽略 */ }
        }
        const resp = JSON.parse(msg.payload);
        // 响应里的视频跟当前地址对不上 → 是上一个视频的,丢掉
        const want = currentVideoId();
        const got = responseVideoId(resp);
        if (want && got && want !== got) return;
        playerResponse = resp;
        tracks = readTracklist(playerResponse);
        loadCuesForVideo();
      } catch (err) {
        console.warn(LOG, '播放器响应解析失败', err);
      }
    } else if (msg.type === 'navigated') {
      resetForNavigation();
    }
  });

  function getStatus() {
    return {
      ok: true,
      // 没有字幕 / 没拿到播放器数据 —— popup 要能区分这两种情况
      reason: !playerResponse ? 'player-data-unavailable' : (tracks.length ? '' : 'no-captions'),
      trackCount: tracks.length,
      tracks: tracks.map(t => ({ vssId: t.vssId, name: t.name, languageCode: t.languageCode })),
      currentTrackName: currentTrack ? currentTrack.name : '',
      // 'api' = 字幕接口;'dom' = 屏幕字幕兜底(接口拿不到);'' = 还没有
      source: cueSource,
      videoTitle: document.title,
      repeatEnabled: !!settings.repeatEnabled,
      repeatTimes: settings.repeatTimes,
      minPieceSec: settings.minPieceSec,
      splitOnComma: !!settings.splitOnComma,
      trackVssId: settings.trackVssId,
      timedRepeatEnabled: !!settings.timedRepeatEnabled,
      timedRepeatSec: settings.timedRepeatSec
    };
  }

  try {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg || msg.type !== 'ysr:status') return;
      sendResponse(getStatus());
      return true;
    });
  } catch (e) { /* 忽略 */ }

  // ---- 初始化 ----------------------------------------------------------

  function init() {
    loadSettings(() => {
      watchVideo();
      startLoop();
      requestPlayerResponse();

      try {
        chrome.storage.onChanged.addListener(onSettingsChanged);
      } catch (e) { /* 忽略 */ }

      // 播放器元素是后建起来的,轮询找。
      // 首页 → 视频是 SPA 跳转,视频元素会晚些才出现,这个轮询不能停。
      // 同时用地址里的视频 id 判断"换视频了" —— 比只依赖页面事件可靠。
      setInterval(() => {
        watchVideo();
        const vid = currentVideoId();
        if (vid !== lastVideoId) {
          lastVideoId = vid;
          if (vid) onVideoChanged();
        }
      }, 1000);

      // SPA 换视频(页面事件)
      document.addEventListener('yt-navigate-finish', () => {
        lastVideoId = currentVideoId();
        onVideoChanged();
      });
    });
  }

  function onVideoChanged() {
    resetForNavigation();
    watchVideo();
    requestPlayerResponse();
  }

  init();
})();
