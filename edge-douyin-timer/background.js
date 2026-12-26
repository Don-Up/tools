const SCRIPT_ID = 'domain-timer';
const DEFAULT_DOMAINS = ['douyin.com'];

async function getDomains() {
  const { domains } = await chrome.storage.local.get('domains');
  if (!Array.isArray(domains) || domains.length === 0) return DEFAULT_DOMAINS;
  return domains;
}

async function syncRegistration() {
  const domains = await getDomains();
  const matches = [];
  for (const d of domains) {
    const host = d.replace(/^https?:\/\//, '').replace(/\/.*$/, '').trim();
    if (!host) continue;
    // 同时覆盖主域名与任意子域名（如 douyin.com / www.douyin.com / m.douyin.com）
    matches.push(`https://${host}/*`, `https://*.${host}/*`, `http://${host}/*`, `http://*.${host}/*`);
  }
  try {
    await chrome.scripting.unregisterContentScripts({ ids: [SCRIPT_ID] });
  } catch (_) {
    // 尚未注册，忽略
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

chrome.runtime.onInstalled.addListener(syncRegistration);
chrome.runtime.onStartup.addListener(syncRegistration);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.domains) syncRegistration();
});
