const DEFAULT_DOMAINS = ['douyin.com'];

const listEl = document.getElementById('list');
const totalsEl = document.getElementById('totals');
const currentEl = document.getElementById('current');
const formEl = document.getElementById('add-form');
const inputEl = document.getElementById('add-input');
const resetEl = document.getElementById('reset');
const clearEl = document.getElementById('clear');

async function getDomains() {
  const { domains } = await chrome.storage.local.get('domains');
  if (!Array.isArray(domains) || domains.length === 0) return DEFAULT_DOMAINS.slice();
  return domains;
}

async function setDomains(domains) {
  await chrome.storage.local.set({ domains });
}

async function getMaxMins() {
  const { maxMins } = await chrome.storage.local.get('maxMins');
  return maxMins && typeof maxMins === 'object' ? maxMins : {};
}

async function setMaxMin(domain, minutes) {
  const map = await getMaxMins();
  if (minutes > 0) map[domain] = minutes;
  else delete map[domain];
  await chrome.storage.local.set({ maxMins: map });
}

function normalize(input) {
  let v = input.trim();
  if (!v) return '';
  v = v.replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/.*$/, '');
  return v.toLowerCase();
}

function fmt(ms) {
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

async function renderList(domains) {
  const maxMins = await getMaxMins();
  listEl.textContent = '';
  for (const d of domains) {
    const li = document.createElement('li');
    const span = document.createElement('span');
    span.className = 'domain';
    span.textContent = d;

    const input = document.createElement('input');
    input.className = 'max-input';
    input.type = 'number';
    input.min = '0';
    input.step = '1';
    input.placeholder = '不限';
    input.title = '超过该分钟数自动关闭网页（0 或留空 = 不限）';
    input.value = Number(maxMins[d]) > 0 ? maxMins[d] : '';

    // 边输入边保存：弹窗随时可能被点击外部关闭，change 事件不保证触发
    const save = async () => {
      const n = Math.max(0, Math.floor(Number(input.value) || 0));
      await setMaxMin(d, n);
    };
    input.addEventListener('input', save);
    input.addEventListener('change', save);
    input.addEventListener('blur', save);

    const btn = document.createElement('button');
    btn.className = 'remove';
    btn.textContent = '移除';
    btn.addEventListener('click', async () => {
      const cur = await getDomains();
      const next = cur.filter((x) => x !== d);
      await setDomains(next);
      await setMaxMin(d, 0);
      renderList(next);
    });

    li.append(span, input, btn);
    listEl.append(li);
  }
}

// 汇总各标签页上报的今日累计（同一域名在 localStorage 中共享，取最大值即可）
async function showTotals() {
  const tabs = await chrome.tabs.query({});
  const map = new Map();
  for (const tab of tabs) {
    if (!tab.id) continue;
    try {
      const res = await chrome.tabs.sendMessage(tab.id, { type: 'domain-timer:get' });
      if (!res || !res.host) continue;
      const prev = map.get(res.host) || 0;
      if (res.elapsed > prev) map.set(res.host, res.elapsed);
    } catch (_) {
      // 该标签页没有注入脚本，忽略
    }
  }
  totalsEl.textContent = '';
  const entries = [...map.entries()].sort((a, b) => b[1] - a[1]);
  if (entries.length === 0) {
    const p = document.createElement('p');
    p.className = 'hint';
    p.textContent = '今天还没有计时记录';
    totalsEl.append(p);
    return;
  }
  for (const [host, ms] of entries) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'domain';
    name.textContent = host;
    const time = document.createElement('span');
    time.className = 'time';
    time.textContent = fmt(ms);
    li.append(name, time);
    totalsEl.append(li);
  }
}

async function showCurrent() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.url) return;
  try {
    const host = new URL(tab.url).hostname;
    currentEl.textContent = host;
  } catch (_) {
    currentEl.textContent = '无法读取';
  }
}

formEl.addEventListener('submit', async (e) => {
  e.preventDefault();
  const d = normalize(inputEl.value);
  if (!d) return;
  const cur = await getDomains();
  if (!cur.includes(d)) cur.push(d);
  await setDomains(cur);
  inputEl.value = '';
  renderList(cur);
});

resetEl.addEventListener('click', async () => {
  await setDomains(DEFAULT_DOMAINS.slice());
  renderList(DEFAULT_DOMAINS.slice());
});

clearEl.addEventListener('click', async () => {
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    if (!tab.id) continue;
    try {
      await chrome.tabs.sendMessage(tab.id, { type: 'domain-timer:clear' });
    } catch (_) {
      // 忽略未注入的标签页
    }
  }
  showTotals();
});

(async () => {
  renderList(await getDomains());
  showCurrent();
  showTotals();
  setInterval(showTotals, 2000);
})();
