// edge-douyin-timer 后台脚本的测试。
// 重点:注册内容脚本不能撞上 "Duplicate script ID" —— 那是注册了两次。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const BG = path.join(__dirname, '..', 'edge-douyin-timer', 'background.js');

// 造一个假的 chrome
function makeFakeChrome() {
  const registered = new Map();
  const listeners = { installed: [], startup: [], storage: [], message: [] };
  return {
    registered,
    listeners,
    storage: {
      local: {
        _data: {},
        get(key) {
          const keys = Array.isArray(key) ? key : [key];
          const out = {};
          for (const k of keys) if (k in this._data) out[k] = this._data[k];
          return Promise.resolve(out);
        },
        set(obj) { Object.assign(this._data, obj); return Promise.resolve(); }
      },
      onChanged: { addListener: fn => listeners.storage.push(fn) }
    },
    runtime: {
      onInstalled: { addListener: fn => listeners.installed.push(fn) },
      onStartup: { addListener: fn => listeners.startup.push(fn) },
      onMessage: { addListener: fn => listeners.message.push(fn) }
    },
    scripting: {
      async getRegisteredContentScripts(opts) {
        const ids = opts && opts.ids;
        return [...registered.values()].filter(s => !ids || ids.includes(s.id));
      },
      async unregisterContentScripts(opts) {
        for (const id of (opts && opts.ids) || []) registered.delete(id);
      },
      async registerContentScripts(scripts) {
        for (const s of scripts) {
          if (registered.has(s.id)) throw new Error("Duplicate script ID '" + s.id + "'");
          registered.set(s.id, s);
        }
      }
    },
    tabs: { remove: () => {} }
  };
}

function loadBackground(fake) {
  global.chrome = fake;
  delete require.cache[require.resolve(BG)];
  require(BG);
  return fake;
}

test('background: 同时触发两次注册不会撞上 Duplicate script ID', async () => {
  const fake = makeFakeChrome();
  loadBackground(fake);
  const onInstalled = fake.listeners.installed[0];
  assert.ok(onInstalled, 'background.js 应该监听 onInstalled');
  // 安装事件和存储变化可能挨着来 —— 两个注册同时在跑
  await Promise.all([onInstalled(), onInstalled()]);
  assert.equal(fake.registered.size, 1);
  assert.ok(fake.registered.has('domain-timer'));
});

test('background: 触发注册不会抛出未捕获的异常', async () => {
  const fake = makeFakeChrome();
  loadBackground(fake);
  const onInstalled = fake.listeners.installed[0];
  await onInstalled();          // 不该 reject(以前会报 Uncaught (in promise) Error)
  const script = fake.registered.get('domain-timer');
  assert.ok(script);
  assert.deepEqual(script.matches, [
    'https://douyin.com/*', 'https://*.douyin.com/*',
    'http://douyin.com/*', 'http://*.douyin.com/*'
  ]);
});

test('background: 已经注册过时重新注册不会报 Duplicate script ID', async () => {
  const fake = makeFakeChrome();
  loadBackground(fake);
  const onInstalled = fake.listeners.installed[0];
  await onInstalled();
  // 模拟浏览器把持久化的脚本恢复了 —— 再注册一次就会撞 ID
  fake.registered.set('domain-timer', { id: 'domain-timer', js: ['content.js'] });
  await onInstalled();
  assert.equal(fake.registered.size, 1);
});
