(() => {
  const HOST = location.hostname;
  const ID = 'domain-timer-widget';

  const DATE_KEY = `${HOST}-date`;
  const TIME_KEY = `${HOST}-time`;

  let pending = 0;    // 本标签页尚未写入存储的时长（毫秒）
  let base = 0;      // 存储中已记录的总时长（毫秒）
  let lastTick = null;
  let timer = null;
  let maxMin = 0;    // 超过该分钟数自动关闭网页，0 表示不限制
  let closing = false;

  function todayKey() {
    const d = new Date();
    return `${d.getMonth() + 1}-${d.getDate()}`;
  }

  function readTime() {
    const v = Number(localStorage.getItem(TIME_KEY));
    return Number.isFinite(v) && v > 0 ? v : 0;
  }

  // 进入页面：取本地日期键，为空或与今天不一致 → 写入今天并把时间重置为 0
  function initStore() {
    const today = todayKey();
    const saved = localStorage.getItem(DATE_KEY);
    if (saved !== today) {
      localStorage.setItem(DATE_KEY, today);
      localStorage.setItem(TIME_KEY, '0');
      base = 0;
    } else {
      base = readTime();
    }
    pending = 0;
  }

  function isActive() {
    return document.visibilityState === 'visible' && document.hasFocus();
  }

  // 读取本域名（及其子域名）的自动关闭阈值（分钟），0 = 不限制
  async function loadMaxMin() {
    const { domains, maxMins } = await chrome.storage.local.get(['domains', 'maxMins']);
    const list = Array.isArray(domains) && domains.length ? domains : [];
    const map = maxMins && typeof maxMins === 'object' ? maxMins : {};
    // 匹配最具体的域名：www.douyin.com 优先于 douyin.com
    let matched = null;
    for (const d of list) {
      const host = String(d).toLowerCase();
      if (HOST === host || HOST.endsWith('.' + host)) {
        if (!matched || host.length > matched.length) matched = host;
      }
    }
    const n = matched ? Number(map[matched]) : 0;
    maxMin = Number.isFinite(n) && n > 0 ? n : 0;
  }

  // 超过阈值则请求关闭当前标签页
  function checkLimit() {
    if (closing || maxMin <= 0) return;
    if (total() > maxMin * 60 * 1000) {
      closing = true;
      commit();
      chrome.runtime.sendMessage({ type: 'domain-timer:close' }, () => void chrome.runtime.lastError);
    }
  }

  function fmt(ms) {
    const total = Math.floor(ms / 1000);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }

  function total() {
    return base + pending;
  }

  function render() {
    const box = document.getElementById(ID);
    if (!box) return;
    box.textContent = fmt(total());
    box.classList.toggle('domain-timer--paused', !isActive());
  }

  // 把本标签页的增量写入存储（读-改-写，避免多标签页互相覆盖）
  function commit() {
    if (pending <= 0) {
      render();
      return;
    }
    const current = readTime();
    const next = current + pending;
    localStorage.setItem(TIME_KEY, String(next));
    base = next;
    pending = 0;
    render();
  }

  function tick() {
    const now = Date.now();
    // 跨天检查：本地日期键与今天不一致 → 重新初始化并归零
    if (localStorage.getItem(DATE_KEY) !== todayKey()) {
      initStore();
      render();
      lastTick = now;
      return;
    }
    if (lastTick !== null && isActive()) {
      pending += now - lastTick;
    }
    lastTick = now;
    render();
    checkLimit();
  }

  function mount() {
    if (document.getElementById(ID)) return;
    const box = document.createElement('div');
    box.id = ID;
    box.className = 'domain-timer';
    box.textContent = fmt(total());
    document.documentElement.appendChild(box);
  }

  initStore();
  loadMaxMin();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount, { once: true });
  } else {
    mount();
  }

  lastTick = Date.now();
  timer = setInterval(tick, 1000);
  setInterval(commit, 5000);

  document.addEventListener('visibilitychange', () => { tick(); commit(); });
  window.addEventListener('focus', () => { tick(); });
  window.addEventListener('blur', () => { tick(); commit(); });
  window.addEventListener('pagehide', commit);
  window.addEventListener('beforeunload', commit);

  // 其他标签页写入了新的总时长，同步过来（不含本标签页未提交的 pending）
  window.addEventListener('storage', (e) => {
    if (e.key === TIME_KEY) {
      base = Number(e.newValue) > 0 ? Number(e.newValue) : 0;
      render();
    }
  });

  // 域名或阈值变化时立即生效
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (changes.domains || changes.maxMins)) {
      loadMaxMin();
    }
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg) return;
    if (msg.type === 'domain-timer:get') {
      tick();
      sendResponse({ host: HOST, elapsed: total(), date: localStorage.getItem(DATE_KEY) });
    } else if (msg.type === 'domain-timer:clear') {
      localStorage.setItem(TIME_KEY, '0');
      base = 0;
      pending = 0;
      render();
      sendResponse({ ok: true });
    }
    return true;
  });
})();
