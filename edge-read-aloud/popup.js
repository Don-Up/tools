// 设置面板:选语音、调速度/音调/音量,改完存 chrome.storage.local。
// content.js 那边监听了 storage.onChanged,所以这里一改,页面上立刻就用新的了。
(function () {
    'use strict';

    const DEFAULTS = { voiceName: '', rate: 1, zhVoiceName: '', zhRate: 1, pitch: 1, volume: 1, hoverSelect: false, hoverColor: '#4a7c59', hoverOpacity: 0.5, ignoreChars: '', whitelistOn: false, whitelist: '', rightClickRead: true, swapLang: false, wordOverlay: false, doubleSentence: false };
    // 旧版本存过的高亮色(浅绿)换成新的暗绿
    const OLD_COLORS = ['#a3d9a5', '#79b17e', '#ffd000'];
    function migrateColor(color) {
        const c = String(color || '').toLowerCase();
        return OLD_COLORS.indexOf(c) >= 0 ? DEFAULTS.hoverColor : color;
    }
    const TEST_TEXT = 'Hello, this is a test of the read aloud extension.';
    const TEST_TEXT_ZH = '你好,这是朗读扩展的中文试听。';

    const voiceSelect = document.getElementById('voiceSelect');
    const rateInput = document.getElementById('rateInput');
    const zhVoiceSelect = document.getElementById('zhVoiceSelect');
    const zhVoiceHint = document.getElementById('zhVoiceHint');
    const zhRateInput = document.getElementById('zhRateInput');
    const pitchInput = document.getElementById('pitchInput');
    const volumeInput = document.getElementById('volumeInput');
    const rateValue = document.getElementById('rateValue');
    const zhRateValue = document.getElementById('zhRateValue');
    const pitchValue = document.getElementById('pitchValue');
    const volumeValue = document.getElementById('volumeValue');
    const hoverCheck = document.getElementById('hoverCheck');
    const hoverColor = document.getElementById('hoverColor');
    const hoverOpacity = document.getElementById('hoverOpacity');
    const hoverOpacityValue = document.getElementById('hoverOpacityValue');
    const ignoreInput = document.getElementById('ignoreInput');
    const whitelistCheck = document.getElementById('whitelistCheck');
    const whitelistInput = document.getElementById('whitelistInput');
    const rightClickCheck = document.getElementById('rightClickCheck');
    const swapLangCheck = document.getElementById('swapLangCheck');
    const wordCheck = document.getElementById('wordCheck');
    const doubleCheck = document.getElementById('doubleCheck');
    const swatches = Array.prototype.slice.call(document.querySelectorAll('.swatch'));
    const testBtn = document.getElementById('testBtn');
    const zhTestBtn = document.getElementById('zhTestBtn');
    const readBtn = document.getElementById('readBtn');
    const stopBtn = document.getElementById('stopBtn');
    const status = document.getElementById('status');

    let voices = [];

    function setStatus(text) {
        status.textContent = text || '';
    }

    function fmt(n) {
        return (Math.round(Number(n) * 10) / 10).toFixed(1);
    }

    function refreshValues() {
        rateValue.textContent = fmt(rateInput.value);
        zhRateValue.textContent = fmt(zhRateInput.value);
        pitchValue.textContent = fmt(pitchInput.value);
        volumeValue.textContent = fmt(volumeInput.value);
    }

    // 语音列表不是立刻就有的:先要一次,没有就等 voiceschanged,还不有就轮询几次
    function loadVoices(done) {
        const pick = () => {
            const list = (typeof speechSynthesis !== 'undefined' && speechSynthesis.getVoices()) || [];
            if (list && list.length) {
                voices = list.slice().sort((a, b) => {
                    const la = a.lang || '', lb = b.lang || '';
                    if (la !== lb) return la < lb ? -1 : 1;
                    return (a.name || '') < (b.name || '') ? -1 : 1;
                });
                fillVoiceSelect(voiceSelect, voiceSelect.value, false);
                fillVoiceSelect(zhVoiceSelect, zhVoiceSelect.value, true);
            }
            done(voices.length > 0);
        };

        if (typeof speechSynthesis === 'undefined') {
            done(false);
            return;
        }
        if (speechSynthesis.getVoices().length) {
            pick();
            return;
        }
        speechSynthesis.addEventListener('voiceschanged', pick, { once: true });
        let tries = 0;
        const timer = setInterval(() => {
            tries++;
            if (speechSynthesis.getVoices().length) {
                clearInterval(timer);
                pick();
            } else if (tries > 20) {   // 3 秒还没出来,基本是系统没装语音
                clearInterval(timer);
                pick();
            }
        }, 150);
    }

    function fillVoiceSelect(sel, current, preferZh) {
        // 中文下拉里把中文语音排在最前面 —— 免得一眼扫过去挑了个英文音色
        const list = preferZh
            ? voices.slice().sort((a, b) => {
                const az = /^zh/i.test(a.lang || '') ? 0 : 1;
                const bz = /^zh/i.test(b.lang || '') ? 0 : 1;
                if (az !== bz) return az - bz;
                return 0;
            })
            : voices;
        sel.innerHTML = '';
        list.forEach(v => {
            const opt = document.createElement('option');
            opt.value = v.name;
            opt.textContent = v.lang ? `${v.name} (${v.lang})` : v.name;
            sel.appendChild(opt);
        });
        if (current) sel.value = current;
    }

    // 系统里第一个中文语音(zh 开头) —— 中文角色默认用这个
    function firstChineseVoiceName() {
        for (const v of voices) {
            if (/^zh[-_]CN/i.test(v.lang || '')) return v.name;
        }
        for (const v of voices) {
            if (/^zh/i.test(v.lang || '')) return v.name;
        }
        return '';
    }

    // 下面这行小字:告诉用户念中文时到底会用哪个音色
    function updateZhHint(zhName) {
        if (!zhVoiceHint) return;
        const ok = !!zhName && voices.some(v => v.name === zhName && /^zh/i.test(v.lang || ''));
        if (ok) {
            zhVoiceHint.textContent = '念中文时用这个音色:' + zhName;
            zhVoiceHint.classList.remove('warn');
        } else if (zhName) {
            zhVoiceHint.textContent = '「' + zhName + '」不是中文音色,念中文会改用系统里的中文语音。';
            zhVoiceHint.classList.add('warn');
        } else {
            zhVoiceHint.textContent = '系统里没找到中文语音,念中文会用浏览器默认音色。' +
                'Windows:设置 → 时间和语言 → 语音 → 添加语音,装一个中文语音包。';
            zhVoiceHint.classList.add('warn');
        }
    }

    function currentVoice(sel) {
        const name = sel.value;
        for (const v of voices) {
            if (v.name === name) return v;
        }
        return null;
    }

    // 中文角色只认中文音色:下拉里混着所有语音,挑到英文的就丢掉
    function isZhVoice(v) {
        return !!v && /^zh/i.test(v.lang || '');
    }

    // 面板里的"试听":直接在弹窗里念,不走页面
    function speakHere(text, isZh) {
        if (typeof speechSynthesis === 'undefined') {
            setStatus('这个浏览器不支持语音合成');
            return;
        }
        try { speechSynthesis.cancel(); } catch (e) {}
        const u = new SpeechSynthesisUtterance(text);
        let v = null;
        if (isZh) {
            v = currentVoice(zhVoiceSelect);
            if (!isZhVoice(v)) {
                v = null;
                const name = firstChineseVoiceName();
                for (const cand of voices) {
                    if (cand.name === name) { v = cand; break; }
                }
            }
        } else {
            v = currentVoice(voiceSelect);
        }
        if (v) {
            u.voice = v;
            u.lang = v.lang;
        }
        u.rate = Number(isZh ? zhRateInput.value : rateInput.value);
        u.pitch = Number(pitchInput.value);
        u.volume = Number(volumeInput.value);
        speechSynthesis.speak(u);
    }

    function sendToActiveTab(msg) {
        chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
            const tab = tabs && tabs[0];
            if (!tab || tab.id === undefined) {
                setStatus('找不到当前标签页');
                return;
            }
            chrome.tabs.sendMessage(tab.id, msg, () => {
                // 没有 content script 的页面(扩展页、设置页等)会报错,吞掉
                void chrome.runtime.lastError;
            });
        });
    }

    // ---- 设置的读 / 写 ----

    function saveSettings(patch) {
        try {
            chrome.storage.local.set(patch, () => {
                void chrome.runtime.lastError;
            });
        } catch (e) { /* 存储失败不影响本次朗读 */ }
    }

    function bindRange(input, key) {
        input.addEventListener('input', () => {
            refreshValues();
            saveSettings({ [key]: Number(input.value) });
        });
    }

    bindRange(rateInput, 'rate');
    bindRange(zhRateInput, 'zhRate');
    bindRange(pitchInput, 'pitch');
    bindRange(volumeInput, 'volume');

    voiceSelect.addEventListener('change', () => {
        saveSettings({ voiceName: voiceSelect.value });
        setStatus('');
    });

    zhVoiceSelect.addEventListener('change', () => {
        saveSettings({ zhVoiceName: zhVoiceSelect.value });
        updateZhHint(zhVoiceSelect.value);
        setStatus('');
    });

    hoverCheck.addEventListener('change', () => {
        saveSettings({ hoverSelect: hoverCheck.checked });
        setStatus(hoverCheck.checked ? '悬浮选中已开启' : '悬浮选中已关闭');
    });

    // 预设色块:点一下就换颜色(同时带上它推荐的深浅)
    function markSwatch() {
        const curColor = String(hoverColor.value).toLowerCase();
        const curOpacity = Number(hoverOpacity.value);
        swatches.forEach((sw) => {
            const on = sw.dataset.color.toLowerCase() === curColor &&
                Math.abs(Number(sw.dataset.opacity) - curOpacity) < 0.005;
            sw.classList.toggle('swatch-on', on);
        });
    }

    swatches.forEach((sw) => {
        sw.addEventListener('click', () => {
            const color = sw.dataset.color;
            const opacity = Number(sw.dataset.opacity);
            hoverColor.value = color;
            hoverOpacity.value = opacity;
            hoverOpacityValue.textContent = (Math.round(opacity * 100) / 100).toFixed(2);
            saveSettings({ hoverColor: color, hoverOpacity: opacity });
            markSwatch();
        });
    });

    hoverColor.addEventListener('input', () => {
        saveSettings({ hoverColor: hoverColor.value });
        markSwatch();
    });

    hoverOpacity.addEventListener('input', () => {
        hoverOpacityValue.textContent = (Math.round(Number(hoverOpacity.value) * 100) / 100).toFixed(2);
        saveSettings({ hoverOpacity: Number(hoverOpacity.value) });
        markSwatch();
    });

    // 要忽略的字符:边打边存,不用失焦
    ignoreInput.addEventListener('input', () => {
        saveSettings({ ignoreChars: ignoreInput.value });
        setStatus('');
    });

    // 白名单:开关 + 域名列表,边打边存
    whitelistCheck.addEventListener('change', () => {
        saveSettings({ whitelistOn: whitelistCheck.checked });
        setStatus(whitelistCheck.checked ? '已开启:只在名单里的网页启用' : '已关闭:所有网页都启用');
    });

    whitelistInput.addEventListener('input', () => {
        saveSettings({ whitelist: whitelistInput.value });
        setStatus('');
    });

    rightClickCheck.addEventListener('change', () => {
        saveSettings({ rightClickRead: rightClickCheck.checked });
        setStatus(rightClickCheck.checked ? '右键朗读已开启' : '右键朗读已关闭');
    });

    swapLangCheck.addEventListener('change', () => {
        saveSettings({ swapLang: swapLangCheck.checked });
        setStatus(swapLangCheck.checked
            ? '已反转:右键用中文语音、中键用英文语音'
            : '已取消反转:右键用英文语音、中键用中文语音');
    });

    wordCheck.addEventListener('change', () => {
        saveSettings({ wordOverlay: wordCheck.checked });
        setStatus(wordCheck.checked ? '已开启:朗读时显示当前单词' : '已关闭:不显示单词');
    });

    doubleCheck.addEventListener('change', () => {
        saveSettings({ doubleSentence: doubleCheck.checked });
        setStatus(doubleCheck.checked ? '已开启:每个句子念两遍' : '已关闭:每句只念一遍');
    });

    testBtn.addEventListener('click', () => {
        speakHere(TEST_TEXT, false);
        setStatus('试听中');
    });

    zhTestBtn.addEventListener('click', () => {
        speakHere(TEST_TEXT_ZH, true);
        setStatus('中文试听中');
    });

    readBtn.addEventListener('click', () => {
        sendToActiveTab({ type: 'speak-selection' });
        setStatus('已发送朗读指令');
    });

    stopBtn.addEventListener('click', () => {
        try { speechSynthesis.cancel(); } catch (e) {}
        sendToActiveTab({ type: 'stop' });
        setStatus('已停止');
    });

    // ---- 初始化 ----

    chrome.storage.local.get(DEFAULTS, (res) => {
        const s = { ...DEFAULTS, ...(res || {}) };
        rateInput.value = s.rate;
        zhRateInput.value = s.zhRate;
        pitchInput.value = s.pitch;
        volumeInput.value = s.volume;
        hoverCheck.checked = !!s.hoverSelect;
        hoverColor.value = migrateColor(s.hoverColor) || DEFAULTS.hoverColor;
        hoverOpacity.value = s.hoverOpacity === undefined ? DEFAULTS.hoverOpacity : s.hoverOpacity;
        hoverOpacityValue.textContent = (Math.round(Number(hoverOpacity.value) * 100) / 100).toFixed(2);
        ignoreInput.value = s.ignoreChars || '';
        whitelistCheck.checked = !!s.whitelistOn;
        whitelistInput.value = s.whitelist || '';
        rightClickCheck.checked = s.rightClickRead === undefined ? DEFAULTS.rightClickRead : !!s.rightClickRead;
        swapLangCheck.checked = !!s.swapLang;
        wordCheck.checked = !!s.wordOverlay;
        doubleCheck.checked = !!s.doubleSentence;
        markSwatch();
        refreshValues();
        loadVoices((hasVoices) => {
            if (s.voiceName) voiceSelect.value = s.voiceName;
            // 中文音色:用户没设过、或者存的是个非中文音色,就默认挑系统里第一个中文语音
            let zhName = s.zhVoiceName;
            const storedIsZh = !!zhName && voices.some(v => v.name === zhName && /^zh/i.test(v.lang || ''));
            if (!storedIsZh) {
                const auto = firstChineseVoiceName();
                if (auto) {
                    zhName = auto;
                    saveSettings({ zhVoiceName: auto });
                }
            }
            if (zhName) zhVoiceSelect.value = zhName;
            updateZhHint(zhName);
            if (!hasVoices) {
                setStatus('没读到系统语音。Windows:设置 → 时间和语言 → 语音 → 添加语音');
            }
        });
    });
})();
