const SCRIPT_ID = 'domain-timer';
const DEFAULT_DOMAINS = ['douyin.com'];

async function getDomains() {
  const { domains } = await chrome.storage.local.get('domains');
  if (!Array.isArray(domains) || domains.length === 0) return DEFAULT_DOMAINS;
  return domains;
}

function matchesFor(domains) {
  const matches = [];
  for (const d of domains) {
    const host = d.replace(/^https?:\/\//, '').replace(/\/.*$/, '').trim();
    if (!host) continue;
    // 同时覆盖主域名与任意子域名（如 douyin.com / www.douyin.com / m.douyin.com）
    matches.push(`https://${host}/*`, `https://*.${host}/*`, `http://${host}/*`, `http://*.${host}/*`);
  }
  return matches;
}

// 注册必须串行地做。
// 安装事件、浏览器启动、存储变化都可能挨着触发,两个注册同时在跑的话,
// 后面的那个会撞上 "Duplicate script ID"(同一个 ID 不能注册两次)。
let pending = Promise.resolve();

function syncRegistration() {
  // 失败在这里就消化掉:返回的 promise 永远不 reject,免得变成
  // "Uncaught (in promise) Error"
  pending = pending.then(doSyncRegistration).catch(err => {
    console.warn('[domain-timer] 注册失败', err);
  });
  return pending;
}

async function doSyncRegistration() {
  const matches = matchesFor(await getDomains());

  // 先把旧的注销掉(浏览器启动时会把持久化的脚本恢复出来,那就撞 ID 了)
  try {
    const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [SCRIPT_ID] });
    if (existing.length) {
      await chrome.scripting.unregisterContentScripts({ ids: [SCRIPT_ID] });
    }
  } catch (_) {
    // 查不到就无条件注销一次(注销不存在的 ID 有的版本会抛错,吞掉)
    try { await chrome.scripting.unregisterContentScripts({ ids: [SCRIPT_ID] }); } catch (_) { /* 忽略 */ }
  }

  if (matches.length === 0) return;
  await chrome.scripting.registerContentScripts([
    {
      id: SCRIPT_ID,
      matches,
      js: ['content.js'],
      css: ['content.css'],
      runAt: 'document_idle',
      persistAcrossSessions: true
    }
  ]);
}

// 超过设定分钟数后，关闭对应标签页
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'domain-timer:close') return;
  const tabId = sender.tab && sender.tab.id;
  if (typeof tabId !== 'number') return;
  chrome.tabs.remove(tabId, () => void chrome.runtime.lastError);
  sendResponse({ ok: true });
  return true;
});

chrome.runtime.onInstalled.addListener(() => syncRegistration());
chrome.runtime.onStartup.addListener(() => syncRegistration());
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.domains) syncRegistration();
});
