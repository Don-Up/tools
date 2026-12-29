// 朗读选中文字:Alt+2 / 右键用英文角色,鼠标中键用中文角色。
// 用页面自己的 speechSynthesis(不用 chrome.tts):不用 background、不用 offscreen,
// 按键 → 取选区 → 直接念,和 cn2en-json.html 里用的是同一批系统语音。
(function () {
    'use strict';

    const DEFAULTS = {
        voiceName: '',        // 英文角色的音色
        rate: 1,              // 英文角色的速度
        zhVoiceName: '',      // 中文角色的音色
        zhRate: 1,            // 中文角色的速度
        pitch: 1,
        volume: 1,
        hoverSelect: false,        // 鼠标悬浮自动选中当前段落
        hoverColor: '#4a7c59',    // 悬浮高亮背景色(hex,暗护眼绿)
        hoverOpacity: 0.5,        // 高亮背景不透明度(越大越浓)
        ignoreChars: '',          // 朗读时要忽略掉的字符,多个用英文逗号分隔
        whitelistOn: false,       // 开着白名单时,名单外的网页不启用本扩展
        whitelist: '',            // 白名单域名,多个用英文逗号分隔,包含关系即可
        rightClickRead: true,     // 右键当朗读键(会拦掉右键菜单)
        swapLang: false,          // 反转中英:右键用中文角色、中键用英文角色(默认相反)
        wordOverlay: false,       // 朗读时在视口中间显示当前念到的英文单词
        doubleSentence: false     // 复读:按句号/问号切句,每句念两遍
    };
    let settings = { ...DEFAULTS };
    let speaking = false;         // 现在是不是正在念
    let speakToken = 0;           // 防止旧的 onend 把新一次的"正在念"清掉

    // 白名单:开着时只有域名在名单里的网页才启用本扩展的功能。
    // 域名只要"包含"就算命中(比如填 x.com,www.x.com / mobile.x.com 都算)。
    // 名单留空时不限制 —— 免得刚打开开关就把所有网页都关掉。
    let active = true;
    function hostAllowed() {
        if (!settings.whitelistOn) return true;
        const list = String(settings.whitelist || '')
            .split(/[,，]/)
            .map((s) => s.trim().toLowerCase())
            .filter((s) => s.length > 0);
        if (!list.length) return true;
        const host = String(location.hostname || '').toLowerCase();
        return list.some((d) => host.indexOf(d) >= 0);
    }

    // 重新判断当前网页能不能用;不能用了就把朗读、高亮、浮层都收掉
    function applyActive() {
        const on = hostAllowed();
        if (on === active) return;
        active = on;
        if (!on) {
            try { stop(); } catch (e) { /* 忽略 */ }
            clearHighlight();
            pendingPoint = null;
        }
    }

    // 旧版本存过的高亮色(浅绿)换成新的暗绿
    const OLD_COLORS = ['#a3d9a5', '#79b17e', '#ffd000'];
    function migrateColor(color) {
        const c = String(color || '').toLowerCase();
        return OLD_COLORS.indexOf(c) >= 0 ? DEFAULTS.hoverColor : color;
    }

    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
        chrome.storage.local.get(DEFAULTS, (res) => {
            if (res) settings = { ...DEFAULTS, ...res };
            settings.hoverColor = migrateColor(settings.hoverColor);
            applyActive();
            if (settings.hoverSelect && active) {
                ensureHlStyle();
                applyHlColor();
            }
        });
        // 面板改完设置立刻生效,不用刷新页面
        chrome.storage.onChanged.addListener((changes, area) => {
            if (area !== 'local') return;
            Object.keys(DEFAULTS).forEach(k => {
                if (Object.prototype.hasOwnProperty.call(changes, k)) {
                    settings[k] = changes[k].newValue;
                }
            });
            if (Object.prototype.hasOwnProperty.call(changes, 'whitelistOn') ||
                Object.prototype.hasOwnProperty.call(changes, 'whitelist')) {
                applyActive();
            }
            if (Object.prototype.hasOwnProperty.call(changes, 'hoverSelect')) {
                setHoverEnabled(!!settings.hoverSelect);
            }
            if (Object.prototype.hasOwnProperty.call(changes, 'hoverColor') ||
                Object.prototype.hasOwnProperty.call(changes, 'hoverOpacity')) {
                applyHlColor();
            }
            if (Object.prototype.hasOwnProperty.call(changes, 'wordOverlay')) {
                if (!settings.wordOverlay) stopWordTracking();
            }
        });
    }

    function isTextField(el) {
        if (!el) return false;
        const tag = el.tagName;
        return tag === 'INPUT' || tag === 'TEXTAREA';
    }

    // 输入框/文本域里有没有选中东西
    function hasTextSelection(el) {
        if (!isTextField(el)) return false;
        const start = el.selectionStart;
        const end = el.selectionEnd;
        return typeof start === 'number' && typeof end === 'number' && end > start;
    }

    // 输入框/文本域里取 selectionStart~End,普通页面取窗口选区
    function getSelectedText(target) {
        if (hasTextSelection(target)) {
            return target.value.slice(target.selectionStart, target.selectionEnd);
        }
        // 输入框里没选东西(比如焦点还留在输入框,但选的是页面上的字)时看页面选区
        const sel = window.getSelection && window.getSelection();
        return sel ? sel.toString() : '';
    }

    // 拿到文字之后把选区清掉:输入框把光标缩到选区末尾,页面正文去掉高亮
    function clearSelection(target) {
        if (hasTextSelection(target)) {
            const end = target.selectionEnd;
            try { target.setSelectionRange(end, end); } catch (e) {}
            return;
        }
        const sel = window.getSelection && window.getSelection();
        if (sel && typeof sel.removeAllRanges === 'function') {
            sel.removeAllRanges();
        }
    }

    function clamp(n, min, max) {
        const v = Number(n);
        if (!isFinite(v)) return min;
        return Math.min(max, Math.max(min, v));
    }

    // 语音列表不是同步就有的:页面刚打开时 getVoices() 常常还是空的,
    // 要等 voiceschanged 才有。缓存一份,列表变了再刷新。
    let voiceCache = null;
    function getVoices() {
        if (voiceCache === null) {
            voiceCache = (typeof speechSynthesis !== 'undefined' && speechSynthesis.getVoices()) || [];
        }
        return voiceCache;
    }
    if (typeof speechSynthesis !== 'undefined' && speechSynthesis.addEventListener) {
        speechSynthesis.addEventListener('voiceschanged', () => { voiceCache = null; });
    }

    function findVoice(name) {
        if (!name) return null;
        const voices = getVoices();
        for (const v of voices) {
            if (v.name === name) return v;
        }
        return null;
    }

    // 中日韩文字 + 中文标点(U+3000-303F) + 全角字符(U+FF00-FFEF) + 扩展区汉字
    const CJK_RE = /[⺀-⿿぀-ゟ゠-ヿ㄀-ㄯ㄰-㆏ㆠ-ㆿㇰ-ㇿ㐀-䶿一-鿿豈-﫿　-〿︰-﹏＀-￯]|\u{20000}-\u{2FFFF}/gu;
    // 上面那个带 g,拿来判断单个字符不好用(lastIndex 会串),单独来一个不带 g 的
    const CJK_TEST_RE = new RegExp(CJK_RE.source, 'u');

    // 这个音色是不是中文语音(zh 开头)
    function isZhVoice(v) {
        return !!v && /^zh/i.test(v.lang || '');
    }

    // 系统里的中文语音(zh 开头)。用户没设中文音色时拿它兜底。
    // 优先简体中文(zh-CN),没有再退到别的中文语音。
    function findChineseVoice() {
        const list = getVoices();
        let fallback = null;
        for (const v of list) {
            const lang = v.lang || '';
            if (/^zh[-_]CN/i.test(lang)) return v;
            if (/^zh/i.test(lang) && !fallback) fallback = v;
        }
        return fallback;
    }

    // 在第一次出现中文(汉字/中文标点/全角字符)的地方截断,后面的全部不要
    function truncateAtChinese(text) {
        const s = String(text || '');
        for (let i = 0; i < s.length; ) {
            const cp = s.codePointAt(i);
            if (isCjkChar(String.fromCodePoint(cp))) return s.slice(0, i).trim();
            i += cp > 0xffff ? 2 : 1;
        }
        return s.trim();
    }

    // 面板里填的"要忽略的字符":多个用英文逗号(中文逗号也行)分隔,
    // 朗读前把它们从文本里挖掉。每一项按"原样字符串"去掉,不是正则 ——
    // 所以填 . * [ 之类的字符不会把正则搞坏。
    function ignoredCharList() {
        const raw = String(settings.ignoreChars || '');
        if (!raw.trim()) return [];
        return raw.split(/[,，]/)
            .map((s) => s.trim())
            .filter((s) => s.length > 0);
    }

    function stripIgnoredChars(text) {
        const list = ignoredCharList();
        if (!list.length) return text;
        const escaped = list.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        try {
            return String(text).replace(new RegExp(escaped.join('|'), 'g'), '');
        } catch (e) {
            return text;   // 正则万一构造不出来就不滤,别把朗读搞没
        }
    }

    // 以英文句号/问号/感叹号/分号切句。
    // 这些标点后面必须紧跟空白、或者已经到文本末尾了,才算句末 ——
    // 这样 "3.14" 里的点不会被误当成句号("Dr." 这种缩写还是会切,无所谓)。
    function splitSentences(text) {
        const s = String(text || '');
        const parts = [];
        let start = 0;
        for (let i = 0; i < s.length; i++) {
            const ch = s[i];
            if (ch !== '.' && ch !== '?' && ch !== '!' && ch !== ';') continue;
            const next = s[i + 1];
            if (next !== undefined && !/\s/.test(next)) continue;   // 后面不是空白,不是句末
            const piece = s.slice(start, i + 1).trim();
            if (piece) parts.push(piece);
            // 跳到下一个句子的开头
            let j = i + 1;
            while (j < s.length && /\s/.test(s[j])) j++;
            start = j;
            i = j - 1;   // for 循环自己会再 +1
        }
        const tail = s.slice(start).trim();
        if (tail) parts.push(tail);
        return parts;
    }

    // 复读:每个句子念两遍,拼成一段连续的文本
    function repeatSentences(text) {
        const parts = splitSentences(text);
        if (!parts.length) return String(text || '').trim();
        return parts.map((p) => p + ' ' + p).join(' ');
    }

    // 拿到要念的文本:先挖掉面板里填的"要忽略的字符",英文角色再在第一次出现中文处截断,
    // 开了"复读"最后切成句子重复两遍。
    // 英文角色(右键 / Alt+2 / 面板「朗读选中」)只念第一个中文之前的英文/数字;
    // 中文角色(中键)不截断,免得把中文段落截空。
    function prepareText(text, isZh) {
        let t = String(text || '').trim();
        if (!t) return '';
        t = stripIgnoredChars(t).trim();
        if (!t) return '';
        if (!isZh) t = truncateAtChinese(t).trim();
        if (!t) return '';
        if (settings.doubleSentence) t = repeatSentences(t);
        return t;
    }

    // ---- 视口中间的当前单词 ----
    // 把要念的文字切成一条"时间线":英文单词一段、纯数字一段、中文一段,
    // 词后面的空格标点并进词里。这样 charIndex 落到哪一段是唯一的。
    //
    // 浏览器报 charIndex 的口径不统一 —— Chrome 报词的首字符,
    // Firefox 报词后面那个位置。所以不能直接拿 charIndex 查表,
    // 靠"词后面的空格标点并进词段"让几种口径都落到同一个词上。
    //
    // 位置只有一个指针,而且只增不减(只往前,绝不往回跳):
    //   词级 boundary 事件 = 权威位置,直接定;
    //   浏览器不发词级事件 = 退化成按语速估算。
    // 两种来源不会同时写同一个位置,也就不会互相抢、不会一闪一闪。

    const WORD_OVERLAY_ID = 'era-word-overlay';
    // 语音开始后多久还没等到词级事件,就当这个浏览器根本不发,改用按语速估算
    const WORD_GRACE_MS = 1200;

    let wordOverlay = null;      // 页面里那个浮层元素
    let wordTimer = 0;           // 推进用的定时器
    let wordTl = null;           // 时间线:[{kind, text, start, end, dur, cum}]
    let wordMode = 'none';       // 'none'(还没定) | 'estimate'(按语速估) | 'word'(以词级事件为准)
    let wordTruthIdx = -1;       // 词级事件确认的第几段(权威位置)
    let wordDispIdx = -1;        // 现在显示着第几段
    let wordAnchorPos = 0;       // 估算锚点:时间线上的位置
    let wordAnchorT = 0;         // 估算锚点:对应的真实时刻
    let wordK = 1;               // 语速系数:时间线 1ms 对应真实多少ms(用 boundary 校准)
    let wordPrevCum = -1;        // 上一次校准时的时间线位置
    let wordPrevT = 0;           // 上一次校准时的真实时刻
    let wordSentCum = -1;        // 上一次句子级事件的时间线位置
    let wordSentT = 0;           // 上一次句子级事件的真实时刻
    let wordStartT = 0;          // 语音真正开始的时刻
    let wordTrackT = 0;          // 开始跟踪的时刻(onstart 没来时用它兜底)
    let wordShown = '';          // 现在显示着的词
    let wordPopoverOk = null;    // 浏览器支不支持 popover(top layer),null = 还没试过
    let wordPopoverOpen = false; // 浮层的 popover 现在是不是开着(自己记,不用 :popover-open 选择器)

    // 这个字符是不是中文(含中文标点和全角字符)
    function isCjkChar(ch) {
        const cp = ch.codePointAt(0);
        if (cp >= 0x20000 && cp <= 0x2ffff) return true;
        return CJK_TEST_RE.test(ch);
    }

    // 把要念的文字切成一段段:英文单词一段、纯数字一段、中文一段,
    // 单词后面的空格标点并进单词里。这样 charIndex 落在哪一段是唯一的,
    // 而且浏览器报 charIndex 的几种口径(词首 / 词尾 / 词尾+1)都落在同一个词上,
    // 不会在词和词之间闪。
    function buildTimeline(text, rate) {
        const r = clamp(rate, 0.1, 10);
        const segs = [];
        let pendingGap = null;    // 开头的空格,等下一段来认领

        // 一段空格标点:并进前一段(没有前一段就先留着)
        function addGap(start, end) {
            const dur = (45 * (end - start)) / r;
            const prev = segs[segs.length - 1];
            if (prev) {
                prev.end = end;
                prev.dur += dur;
            } else {
                pendingGap = { start: start, end: end, dur: dur };
            }
        }

        // 一段中文
        function addCjk(start, end) {
            let count = 0;
            for (let i = start; i < end; i++) {
                const cp = text.codePointAt(i);
                i += (cp > 0xffff) ? 1 : 0;
                count++;
            }
            segs.push({ kind: 'cjk', text: '', start: start, end: end, dur: (230 * count) / r });
        }

        // 把一段非字母数字的字符拆成"中文"和"空格标点"两类
        function addNonWord(start, end) {
            let i = start;
            while (i < end) {
                const cp = text.codePointAt(i);
                const size = (cp > 0xffff) ? 2 : 1;
                const cjk = isCjkChar(String.fromCodePoint(cp));
                let j = i + size;
                while (j < end) {
                    const cp2 = text.codePointAt(j);
                    const size2 = (cp2 > 0xffff) ? 2 : 1;
                    if (isCjkChar(String.fromCodePoint(cp2)) !== cjk) break;
                    j += size2;
                }
                if (cjk) addCjk(i, j);
                else addGap(i, j);
                i = j;
            }
        }

        // 词和数字:don't、well-known、2024 各自算一段
        const re = /[A-Za-z0-9]+(?:['’\-][A-Za-z0-9]+)*/g;
        let m;
        let pos = 0;
        while ((m = re.exec(text)) !== null) {
            if (m.index > pos) addNonWord(pos, m.index);
            const raw = m[0];
            const hasLetter = /[A-Za-z]/.test(raw);
            const seg = {
                kind: hasLetter ? 'word' : 'num',
                text: raw,
                start: m.index,
                end: m.index + raw.length,
                // 这个词自己占的字符范围(不含后面的空格标点),
                // 用来对浏览器各种 charIndex 口径
                wStart: m.index,
                wEnd: m.index + raw.length - 1,
                dur: (hasLetter ? 120 + 45 * raw.length : 140 + 60 * raw.length) / r
            };
            if (pendingGap) {
                seg.start = pendingGap.start;
                seg.dur += pendingGap.dur;
                pendingGap = null;
            }
            segs.push(seg);
            pos = m.index + raw.length;
        }
        if (pos < text.length) addNonWord(pos, text.length);
        if (pendingGap) {
            // 整段都是空格标点
            segs.push({ kind: 'gap', text: '', start: pendingGap.start, end: pendingGap.end, dur: pendingGap.dur });
        }

        let acc = 0;
        for (const seg of segs) {
            seg.cum = acc;
            acc += seg.dur;
        }
        return segs;
    }

    // charIndex 落在哪个词段。
    // 浏览器报 charIndex 的口径不统一,常见两种:
    //   A 词的首字符(Chrome 多半是这个)
    //   B 词后面那个位置(Firefox 多半是这个)
    // 词后面的空格标点已经并进了词段,所以"落在词自己那几个字符里"和
    // "落在词后面那块空白里"都归到同一个词 —— 两种口径都能落到同一个词。
    function findWordIdx(ci) {
        if (!wordTl || !wordTl.length) return -1;
        if (ci < 0) return -1;
        for (let i = 0; i < wordTl.length; i++) {
            if (ci >= wordTl[i].start && ci < wordTl[i].end) return i;
        }
        // 越界(比如整段的最后一个字符之后):往前退一格再找。
        // 词后面那个位置的口径正好会落到这儿。
        for (let i = 0; i < wordTl.length; i++) {
            if (ci - 1 >= wordTl[i].start && ci - 1 < wordTl[i].end) return i;
        }
        // 实在对不上就当这个事件没意义,直接丢掉。
        // 千万别"猜一个" —— 猜错就会把浮层甩到文章结尾,
        // 那一下跳过去最像"错乱"。
        return -1;
    }

    // 第一个"起点在 ci 之后(含 ci 自己)"的段。
    // 句子级事件的 charIndex 指的是句首,而句首前面那个空格是并进上一段的,
    // 按"包含 charIndex"去查会查到上一句的最后一个词 —— 所以要往后找。
    function findSegAtOrAfter(ci) {
        if (!wordTl || !wordTl.length) return -1;
        for (let i = 0; i < wordTl.length; i++) {
            if (wordTl[i].start >= ci) return i;
        }
        return -1;
    }

    // 这一段该显示什么:英文单词和数字显示,中文不显示
    function wordOfSeg(seg) {
        if (!seg) return null;
        if (seg.kind === 'word' || seg.kind === 'num') return seg.text;
        return null;
    }

    // 位置指针落在第几段
    function segIdxAtPos(pos) {
        if (!wordTl || !wordTl.length) return -1;
        for (let i = 0; i < wordTl.length; i++) {
            if (pos < wordTl[i].cum + wordTl[i].dur) return i;
        }
        return -1;   // 念完了
    }

    // 当前位置该显示哪个词。
    // 中文/符号那一段不换词,保留上一个英文词 —— 这样中英混排时
    // 浮层不会一会儿消失一会儿出现(那种闪烁最像"错乱")。
    function displayTextAt(idx) {
        if (!wordTl || idx < 0) return null;
        for (let i = idx; i >= 0; i--) {
            const t = wordOfSeg(wordTl[i]);
            if (t) return t;
        }
        return null;
    }

    // 显示第 idx 段对应的词(权威位置用)。
    // 权威位置只增不减 —— 往回跳一下再跳回来,看起来就是"错乱"。
    // 迟到的旧事件(charIndex 比上一次还小)直接丢掉。
    //
    // force = true 是"刚从估算模式切到权威模式"时的一次性纠正:
    // 权威位置比估算准,哪怕要往回退一格,也比一直卡在错的词上强。
    // 除此之外显示指针只往前,不跳回去。
    function showTruth(idx, force) {
        if (idx < 0) return;
        if (idx < wordTruthIdx) return;
        wordTruthIdx = idx;
        if (!force && idx < wordDispIdx) return;
        wordDispIdx = idx;
        applyWord(displayTextAt(idx));
    }

    // 显示估算出来的第 idx 段。
    // 估算只允许往前推,而且不能退到已经确认过的权威位置后面 ——
    // 免得估算和权威位置互相抢,浮层来来回回地跳。
    function showEst(idx) {
        if (idx < 0) return;
        if (idx < wordDispIdx) return;
        if (idx < wordTruthIdx) return;
        wordDispIdx = idx;
        applyWord(displayTextAt(idx));
    }

    function applyWord(text) {
        if (!text) {
            hideWordOverlay();
            return;
        }
        ensureWordOverlay();
        // 同一个词不重复写 DOM,免得页面重绘时抖。
        // 也比一下 DOM 里的实际内容 —— 页面重绘把浮层换掉了的话得重写。
        if (text === wordShown && wordOverlay.textContent === text) return;
        wordOverlay.textContent = text;
        showWordOverlay();
        wordShown = text;
    }

    // 浮层能不能用 top layer(popover)。
    // top layer 里的元素不受祖先的 transform / filter / contain 影响,
    // position:fixed 一定相对视口 —— 页面上有 transform 的容器时浮层才不会跑偏。
    function popoverSupported() {
        if (wordPopoverOk === null) {
            try {
                wordPopoverOk = typeof HTMLElement !== 'undefined' &&
                    'popover' in HTMLElement.prototype;
            } catch (e) {
                wordPopoverOk = false;
            }
        }
        return wordPopoverOk;
    }

    // 这个浮层走的是 popover 吗(元素上有没有 popover 属性)
    function usesPopover() {
        return !!(wordOverlay && wordOverlay.hasAttribute('popover'));
    }

    // popover 现在是不是开着。
    // 用 :popover-open 判断最准,但老浏览器不认这个选择器,
    // 那就退回自己记的标志。
    function popoverIsOpen() {
        if (!wordOverlay) return false;
        try {
            return wordOverlay.matches(':popover-open');
        } catch (e) {
            return wordPopoverOpen;
        }
    }

    function showWordOverlay() {
        if (!wordOverlay) return;
        if (usesPopover()) {
            try {
                if (!popoverIsOpen()) wordOverlay.showPopover();
                wordPopoverOpen = true;
                return;
            } catch (e) {
                // popover 用不了:把属性摘掉,彻底退回普通的 fixed 元素
                wordPopoverOk = false;
                wordPopoverOpen = false;
                try { wordOverlay.removeAttribute('popover'); } catch (e2) { /* 忽略 */ }
                wordOverlay.style.setProperty('display', 'block', 'important');
                return;
            }
        }
        wordOverlay.style.setProperty('display', 'block', 'important');
    }

    function hideWordOverlay() {
        if (wordOverlay) {
            if (usesPopover()) {
                try {
                    if (popoverIsOpen()) wordOverlay.hidePopover();
                } catch (e) { /* 忽略 */ }
                wordPopoverOpen = false;
            } else {
                wordOverlay.style.setProperty('display', 'none', 'important');
            }
        }
        wordShown = '';
    }

    function ensureWordOverlay() {
        if (wordOverlay && wordOverlay.isConnected) return wordOverlay;
        const el = document.createElement('div');
        el.id = WORD_OVERLAY_ID;
        // 先定 popover:走 popover 的话显示/隐藏由浏览器管,
        // 不能自己写 display,否则会跟 :popover-open 打架(浮层就再也不显示了)。
        const usePopover = popoverSupported();
        if (usePopover) {
            try {
                el.setAttribute('popover', 'manual');
            } catch (e) {
                wordPopoverOk = false;
            }
        }
        // 用 important 写,免得页面自己的 CSS(尤其是带 !important 的)把这个浮层改乱
        const css = {
            position: 'fixed',
            left: '50%',
            top: '50%',
            transform: 'translate(-50%, -50%)',
            'margin': '0',
            'padding': '12px 28px',
            // popover 的浏览器默认样式里是 inset:0(上下左右都贴边),
            // 不把 right/bottom 放开的话元素会被拉宽、位置也不对
            'right': 'auto',
            'bottom': 'auto',
            'border': 'none',
            'border-radius': '10px',
            // width 用 max-content:单词多长盒子就多宽,再用 max-width 兜住,
            // 免得长单词把盒子撑到屏幕外面去。
            'width': 'max-content',
            'height': 'auto',
            'overflow': 'visible',
            background: '#181c21',
            color: '#f2f6f2',
            'font-family': 'system-ui, "Segoe UI", "Microsoft YaHei", Roboto, Arial, sans-serif',
            'font-size': '42px',
            'font-weight': '600',
            'line-height': '1.25',
            'letter-spacing': '0.5px',
            'text-align': 'center',
            // 这几个是从页面继承下来的,页面一改就会把浮层里的词显示得莫名其妙
            // (全大写、多余的缩进、字间距被改),所以自己钉死
            'text-transform': 'none',
            'text-indent': '0',
            'white-space': 'pre',
            'direction': 'ltr',
            'max-width': '80vw',
            'word-break': 'break-word',
            'z-index': '2147483647',
            'pointer-events': 'none'
        };
        Object.keys(css).forEach((k) => {
            el.style.setProperty(k, css[k], 'important');
        });
        if (!el.hasAttribute('popover')) {
            // 不用 popover 的话,显示/隐藏自己管
            el.style.setProperty('display', 'none', 'important');
        }
        // 挂在 documentElement 底下,别挂 body —— body 上有 transform/filter/contain 的话,
        // 里面的 fixed 元素会以 body 为参照,浮层就跑到别的地方去了。
        // 走 popover 的话浮层在 top layer 里,本来也不受祖先影响,
        // 这里只是给不支持 popover 的老浏览器兜底。
        document.documentElement.appendChild(el);
        wordOverlay = el;
        wordPopoverOpen = false;
        return el;
    }

    // 用两次事件的间隔校准语速。
    // 时间线上每段估的时长是猜的,真实语速跟它不一定成正比,
    // 校准过之后估算才不会越跑越偏(偏了就会显示到别的词上)。
    function calibrateSpeed(idx, now) {
        const cum = wordTl[idx].cum;
        if (wordPrevCum >= 0) {
            const tlDelta = cum - wordPrevCum;
            const realDelta = now - wordPrevT;
            if (tlDelta > 0 && realDelta > 0) {
                // 时间线上走了 tlDelta,真实过了 realDelta,比值就是语速系数
                const k = realDelta / tlDelta;
                // 一次校准可能有噪声(句尾停顿之类),做个平滑
                wordK = wordK ? (wordK * 0.6 + k * 0.4) : k;
                if (wordK < 0.05) wordK = 0.05;
                if (wordK > 20) wordK = 20;
            }
        }
        wordPrevCum = cum;
        wordPrevT = now;
    }

    function startWordTracking(text, utterance, token, rate) {
        stopWordTracking();
        const tl = buildTimeline(text, rate === undefined ? settings.rate : rate);
        // 整段都没有英文单词的话,这个开关对本次朗读无效
        if (!tl.some(s => s.kind === 'word')) return;
        wordTl = tl;
        wordMode = 'none';
        wordTruthIdx = -1;        // 权威位置:词级事件确认到第几段
        wordDispIdx = -1;         // 现在显示着第几段
        wordAnchorPos = 0;        // 估算锚点:时间线上的位置
        wordAnchorT = 0;          // 估算锚点:对应的真实时刻
        wordK = 1;                // 语速系数:时间线 1ms 对应真实多少ms
        wordPrevCum = -1;
        wordPrevT = 0;
        wordSentCum = -1;
        wordSentT = 0;
        wordStartT = 0;
        wordTrackT = Date.now();  // 开始跟踪的时刻(onstart 没来时用它兜底)
        ensureWordOverlay();

        // 语音真正开始出声的时刻才是"位置 0",之前的时间不算
        utterance.onstart = () => {
            if (speakToken !== token) return;
            wordStartT = Date.now();
            // 还没确认过位置的话,估算锚点重设到"位置 0"
            if (wordTruthIdx < 0) {
                wordAnchorPos = 0;
                wordAnchorT = wordStartT;
            }
        };

        // boundary 事件 = 权威位置。charIndex 有几种口径(词首 / 词尾 / 词尾+1),
        // 靠时间线把相邻的口径都归到同一个词,所以无论浏览器报哪种,显示都稳。
        utterance.onboundary = (e) => {
            if (speakToken !== token) return;
            const now = Date.now();

            // 有些语音只发句子级事件,charIndex 指的是句首。那种事件不能当成
            // "当前词",否则一整句都停在第一个词上。
            // 在估算模式下,它反而是唯一的准位置 —— 拿来当锚点;
            // 在权威模式下它只用来校准语速。
            if (e.charName && e.charName !== 'word') {
                // 句首要往后找那一段:句首前面那个空格并进了上一段,
                // 按"包含 charIndex"查会查到上一句最后一个词。
                const sIdx = findSegAtOrAfter(e.charIndex || 0);
                if (sIdx < 0) return;
                const sCum = wordTl[sIdx].cum;
                if (wordSentCum >= 0) {
                    const tlDelta = sCum - wordSentCum;
                    const realDelta = now - wordSentT;
                    if (tlDelta > 0 && realDelta > 0) {
                        // 句与句之间隔得长,校准出来的语速比词与词之间准
                        const k = realDelta / tlDelta;
                        wordK = wordK ? (wordK * 0.7 + k * 0.3) : k;
                        if (wordK < 0.05) wordK = 0.05;
                        if (wordK > 20) wordK = 20;
                    }
                }
                wordSentCum = sCum;
                wordSentT = now;
                // 只往前挪 —— 迟到的句首事件不能把锚点拉回去
                if (wordMode === 'estimate' && sCum >= wordAnchorPos) {
                    wordAnchorPos = sCum;
                    wordAnchorT = now;
                }
                return;
            }

            // 词级事件 = 权威位置
            const idx = findWordIdx(e.charIndex || 0);
            if (idx < 0) return;
            const wasEstimate = (wordMode !== 'word');
            wordMode = 'word';
            calibrateSpeed(idx, now);
            // 估算的锚点跟着对齐,万一后面退化成估算也不会偏太多
            wordAnchorPos = wordTl[idx].cum;
            wordAnchorT = now;
            // 从估算切到权威时,允许把显示位置一次性纠正回来
            showTruth(idx, wasEstimate);
        };

        // 一个定时器负责按时间往前推。
        // 词级事件在的时候它什么都不做(显示完全交给权威位置),
        // 只有浏览器不给词级事件时才靠它估算 —— 两种来源不会同时写显示。
        wordTimer = setInterval(() => {
            if (speakToken !== token) { stopWordTracking(); return; }
            const now = Date.now();
            // 语音开始的时刻:onstart 没来就用开始跟踪的时刻兜底
            const t0 = wordStartT || wordTrackT;

            if (wordMode === 'none') {
                // 语音开始后一会儿还没收到词级事件,就当这个浏览器根本不发。
                // 这段等待期间什么都不显示 —— 免得先显示一个猜的词,
                // 等下真的词级事件来了又跳一下,那种跳动看起来最像"错乱"。
                if (now - t0 < WORD_GRACE_MS) return;
                wordMode = 'estimate';
                // 从"位置 0"开始按真实时间推。
                // 中途收到过句子级事件的话,拿句首当锚点比从 0 重新算准得多。
                if (wordSentCum >= 0) {
                    wordAnchorPos = wordSentCum;
                    wordAnchorT = wordSentT;
                } else {
                    wordAnchorPos = 0;
                    wordAnchorT = t0;
                }
            } else if (wordMode === 'word') {
                // 已经拿到权威位置了,定时器什么都不做。
                // 定时器和 boundary 事件同时写显示,就会互相抢 ——
                // 一个往前推一个往回拉,浮层来来回回地跳,这就是"错乱"的根源。
                // 词级事件停发的时候(句尾停顿、或者语音中途改主意),
                // 就停在最后一个词上,不猜、不乱跳。
                return;
            }

            // 估算位置:锚点 + 经过的真实时间(按校准过的语速折算成时间线上的距离)
            const pos = wordAnchorPos + (now - wordAnchorT) / wordK;
            const idx = segIdxAtPos(pos);
            if (idx < 0) { applyWord(null); return; }
            // 估算只负责往前推,倒退的一律不认
            showEst(idx);
        }, 100);
    }

    function stopWordTracking() {
        if (wordTimer) {
            clearTimeout(wordTimer);
            clearInterval(wordTimer);
            wordTimer = 0;
        }
        wordTl = null;
        wordMode = 'none';
        wordTruthIdx = -1;
        wordDispIdx = -1;
        wordAnchorPos = 0;
        wordAnchorT = 0;
        wordK = 1;
        wordPrevCum = -1;
        wordPrevT = 0;
        wordSentCum = -1;
        wordSentT = 0;
        wordStartT = 0;
        wordTrackT = 0;
        hideWordOverlay();
    }

    // isZh 由调用方直接给:鼠标按键看下面的 roleFor* 取角色,
    // 其余入口(Alt+2、面板「朗读选中」)= 英文角色。不再猜内容是哪种语言。
    function speak(text, isZh) {
        const zh = !!isZh;
        const t = prepareText(text, zh);
        if (!t) return false;
        if (typeof speechSynthesis === 'undefined') return false;

        // 语音列表还没加载出来的时候(刚打开的页面常常是这样),
        // 先等它一下 —— 不等的话挑不到音色,浏览器就拿页面默认的音色念,
        // 念中文就变成英文音色了,听着像"中文角色没生效"。
        if (!getVoices().length) {
            waitVoices(() => speakNow(t, zh));
            return true;
        }
        speakNow(t, zh);
        return true;
    }

    // 等系统语音列表出来(最多等 800ms),等不到就按语言兜底
    function waitVoices(cb) {
        if (typeof speechSynthesis === 'undefined' || !speechSynthesis.addEventListener) {
            cb();
            return;
        }
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            voiceCache = null;
            cb();
        };
        try {
            speechSynthesis.addEventListener('voiceschanged', finish, { once: true });
        } catch (e) {
            /* 忽略 */
        }
        setTimeout(finish, 800);
    }

    function speakNow(t, isZh) {
        const u = new SpeechSynthesisUtterance(t);
        let voice = null;
        if (isZh) {
            // 中文角色只认中文音色:面板里存的中文音色要是被换成了英文的
            // (下拉里混着所有语音),这里直接丢掉,免得拿英文音色念中文。
            voice = findVoice(settings.zhVoiceName);
            if (!isZhVoice(voice)) voice = null;
            if (!voice) voice = findChineseVoice();   // 没设中文音色就自己找一个中文语音
        } else {
            voice = findVoice(settings.voiceName);
        }
        if (voice) {
            u.voice = voice;
            u.lang = voice.lang;
        } else {
            // 找不到指定音色(比如系统里没装对应语音),
            // 至少把语言告诉浏览器,让它自己按语言挑一个合适的音色,
            // 不然会用页面默认的英文音色念中文。
            u.lang = isZh ? 'zh-CN' : 'en-US';
        }
        const rate = clamp(isZh ? settings.zhRate : settings.rate, 0.1, 10);
        u.rate = rate;
        u.pitch = clamp(settings.pitch, 0, 2);
        u.volume = clamp(settings.volume, 0, 1);

        // 重新念之前清掉队列,免得连按几次排成一串
        // token 先加再加标记:speakToken 一变,上一次的 onend/onerror 就都失效了,
        // 不管那个 onend 是同步来的还是异步来的。
        const token = ++speakToken;
        try { speechSynthesis.cancel(); } catch (e) {}
        speaking = true;
        u.onend = () => {
            if (speakToken !== token) return;   // 已经被新的一次取代了,别去动当前的跟踪
            speaking = false;
            stopWordTracking();
        };
        u.onerror = () => {
            if (speakToken !== token) return;
            speaking = false;
            stopWordTracking();
        };
        stopWordTracking();
        // 中文角色念的时候不显示当前词:浮层只在英文朗读时用
        if (settings.wordOverlay && !isZh) startWordTracking(t, u, token, rate);
        speechSynthesis.speak(u);
    }

    function stop() {
        speaking = false;
        speakToken++;
        stopWordTracking();
        try { speechSynthesis.cancel(); } catch (e) {}
    }

    // 读当前选中的文字,读完把选区清掉(isZh:用中文角色还是英文角色)。
    // 没有手动选区时,开着悬浮就念当前高亮的那一段。
    function speakSelection(target, isZh) {
        let text = getSelectedText(target);
        if (!text || !text.trim()) text = highlightedText();
        if (!text || !text.trim()) return false;
        // 全是符号数字、截完就空了,这时候不该清选区
        if (!prepareText(text, isZh)) return false;
        const ok = speak(text, isZh);
        // 朗读后清掉手动选区,免得高亮还在但蓝色选区还留着
        if (ok) clearSelection(target);
        return ok;
    }

    // Alt+2:念当前选中的文字(英文角色);没选区时念悬浮高亮的那一段
    document.addEventListener('keydown', (e) => {
        if (!active) return;
        if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
        // Alt 按住时 e.key 在有些布局上不是数字,主要看 e.code
        if (e.code !== 'Digit2' && e.code !== 'Numpad2' && e.key !== '2') return;

        let text = getSelectedText(e.target);
        if (!text || !text.trim()) text = highlightedText();
        // 没选到字就不管,也不拦页面自己的 Alt+2
        if (!text || !text.trim()) return;
        // 英文角色会在中文处截断,截完只剩符号数字的话没什么可念的,别拦页面自己的 Alt+2
        if (!prepareText(text, false)) return;

        e.preventDefault();
        speakSelection(e.target, false);
    }, true);

    // Alt+3:打开/关闭「悬浮」开关(和面板里的勾选是同一个设置)
    document.addEventListener('keydown', (e) => {
        if (!active) return;
        if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
        if (e.code !== 'Digit3' && e.code !== 'Numpad3' && e.key !== '3') return;
        if (e.repeat) return;

        e.preventDefault();
        toggleHover();
    }, true);

    // 空格:停止朗读。
    // 空格在网页里默认是"往下滚一页",所以只在正在念的时候才拦,
    // 没在念的时候空格照常滚页面,不影响正常浏览。
    document.addEventListener('keydown', (e) => {
        if (!active) return;
        if (e.code !== 'Space' && e.key !== ' ') return;
        if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
        if (e.repeat) return;
        if (!speaking && !(typeof speechSynthesis !== 'undefined' && speechSynthesis.speaking)) return;

        stop();
        // 输入框/文本域里不拦默认行为,免得空格打不进去
        if (!isEditable(e.target) && e.cancelable) e.preventDefault();
    }, true);

    // ---- 鼠标点击朗读 ----
    // 中键 → 中文角色;右键点高亮文本 → 英文角色。左键不做任何事。
    // 打开面板里的「反转中英」后,这两个角色对调:右键 → 中文角色,中键 → 英文角色。

    // 两个鼠标键用哪个角色:默认右键英文、中键中文;开了「反转中英」就反过来。
    function rightIsZh() {
        return !!settings.swapLang;
    }

    function middleIsZh() {
        return !settings.swapLang;
    }

    // 鼠标这一点是不是落在当前高亮块上
    function pointInHighlight(e) {
        if (!hlBlock) return false;
        const x = e.clientX, y = e.clientY;
        if (typeof x !== 'number' || typeof y !== 'number') return false;
        const el = document.elementFromPoint(x, y);
        return !!(el && (el === hlBlock || hlBlock.contains(el)));
    }

    // 点击时真正要念的那一段。
    // 不能只信 hlBlock:X 的列表页会在鼠标移动时重排、替换节点(React 重渲染),
    // 高亮块可能已经不是鼠标底下那个了 —— 这时 elementFromPoint 拿到的元素不在
    // hlBlock 里面,右键就被当成"没有高亮"放行,菜单就弹出来了(详情页是静态的所以没事)。
    // 但也不能一上来就重新找段落:X 的列表页上重新找会挑到包住整条帖子的大容器,
    // 高亮一下子变大,连发帖者名字、互动数一起念了。所以按下面的顺序来:
    function blockForClick(e) {
        const x = e.clientX, y = e.clientY;
        if (typeof x !== 'number' || typeof y !== 'number') return null;
        if (!settings.hoverSelect) return pointInHighlight(e) ? hlBlock : null;

        const stack = (typeof document.elementsFromPoint === 'function')
            ? document.elementsFromPoint(x, y)
            : [document.elementFromPoint(x, y)];

        if (hlBlock && hlBlock.isConnected) {
            // 1) 鼠标底下有元素在高亮块里 → 就是它
            for (const el of stack) {
                if (el && (el === hlBlock || hlBlock.contains(el))) return hlBlock;
            }
            // 2) 元素对不上(被 X 的悬浮层盖住 / 节点被换过),但鼠标还在高亮块的范围内
            //    → 仍然念原来这一段,别把高亮撑大
            const r = hlBlock.getBoundingClientRect();
            if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return hlBlock;
        }

        // 3) 高亮块真的没了:在这一点的所有元素里各找一次段落,挑文字最少的那一个,
        //    免得挑到包住整条帖子的大容器
        let best = null;
        for (const el of stack) {
            if (!el) continue;
            const b = findBlock(el);
            if (!b) continue;
            const len = (b.textContent || '').length;
            if (!best || len < best.len) best = { block: b, len: len };
        }
        return best ? best.block : null;
    }

    // 右键只有在"有高亮 / 悬浮开着且鼠标底下有段落"的时候才接管:
    // 没开悬浮、或者鼠标不在段落上,右键菜单照常弹出来。
    function rightClickBlock(e) {
        if (!settings.rightClickRead) return null;
        return blockForClick(e);
    }

    // ---- 鼠标中键:用中文角色朗读 ----
    // 不需要有高亮:有手动选区念选区,没有就念鼠标底下那一段。
    // 输入框/文本域里不拦,免得中键粘贴用不了。

    // 打开/关闭「悬浮」。Alt+3 调用它;打开时顺手把鼠标底下那一段高亮上,
    // 不用等鼠标再动一下。开关状态写回 chrome.storage.local,面板里的勾选框跟着同步。
    let lastPoint = null;
    document.addEventListener('mousemove', (e) => {
        lastPoint = { x: e.clientX, y: e.clientY };
    }, true);

    function toggleHover() {
        const on = !settings.hoverSelect;
        settings.hoverSelect = on;
        setHoverEnabled(on);
        if (on && lastPoint) {
            const block = findBlock(document.elementFromPoint(lastPoint.x, lastPoint.y));
            if (block) highlightBlock(block);
        }
        if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
            try {
                chrome.storage.local.set({ hoverSelect: on }, () => { void chrome.runtime.lastError; });
            } catch (e) { /* 存不上也不影响本次使用 */ }
        }
    }

    document.addEventListener('mousedown', (e) => {
        if (!active) return;
        if (e.button !== 1) return;
        if (isEditable(e.target)) return;
        // 拦掉自动滚动、中键粘贴
        if (e.cancelable) e.preventDefault();
    }, true);

    document.addEventListener('mouseup', (e) => {
        if (!active) return;
        if (e.button !== 1) return;
        if (isEditable(e.target)) return;
        if (e.cancelable) e.preventDefault();

        // 优先念选区;没选东西就念鼠标底下那一段
        let text = getSelectedText(e.target);
        if (!text || !text.trim()) {
            const block = findBlock(document.elementFromPoint(e.clientX, e.clientY));
            text = block ? (block.textContent || '') : '';
        }
        if (!text || !text.trim()) return;
        // 中键默认用中文角色;开了「反转中英」就改用英文角色
        speak(text, middleIsZh());
    }, true);

    // 中键在链接上是"新标签页打开",这里也拦掉
    document.addEventListener('auxclick', (e) => {
        if (!active) return;
        if (e.button !== 1) return;
        if (isEditable(e.target)) return;
        if (e.cancelable) e.preventDefault();
    }, true);

    // ---- 鼠标右键:用英文角色朗读 ----
    document.addEventListener('mousedown', (e) => {
        if (!active) return;
        if (e.button !== 2) return;
        // 输入框里放过右键,不然没法粘贴复制
        if (isEditable(e.target)) return;
        // 右键只在有高亮的时候才拦,平时别动浏览器的右键菜单
        const block = rightClickBlock(e);
        if (!block) return;
        // 高亮块和鼠标底下的段落对不上(X 列表页重排过节点)时,把高亮挪到这一段
        if (settings.hoverSelect && block !== hlBlock) highlightBlock(block);
        if (e.cancelable) e.preventDefault();
    }, true);

    document.addEventListener('mouseup', (e) => {
        if (!active) return;
        if (e.button !== 2) return;
        if (isEditable(e.target)) return;
        // 右键没高亮就不接管,让它正常弹菜单
        const block = rightClickBlock(e);
        if (!block) return;
        if (e.cancelable) e.preventDefault();

        // 优先念选区;没选东西就念这一段
        let text = getSelectedText(e.target);
        if (!text || !text.trim()) text = block.textContent || '';
        if (!text || !text.trim()) return;
        // 右键默认用英文角色;开了「反转中英」就改用中文角色
        // 朗读后不清选区,方便再点一次
        speak(text, rightIsZh());
    }, true);

    // 右键在链接上也是"新标签页打开",这里也拦掉
    document.addEventListener('auxclick', (e) => {
        if (!active) return;
        if (e.button !== 2) return;
        // 右键同理:没高亮就放行
        if (!rightClickBlock(e)) return;
        if (e.cancelable) e.preventDefault();
    }, true);

    // 右键菜单单独再拦一次:浏览器的 contextmenu 是独立事件,
    // 光拦 mousedown 拦不干净。输入框里放过,不然没法粘贴复制。
    document.addEventListener('contextmenu', (e) => {
        if (!active) return;
        if (isEditable(e.target)) return;
        // 没有高亮背景就别拦,右键菜单正常弹出
        if (!rightClickBlock(e)) return;
        if (e.cancelable) e.preventDefault();
    }, true);

    // 面板上的"朗读选中"和"停止"
    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
        chrome.runtime.onMessage.addListener((msg) => {
            if (!msg) return;
            if (msg.type === 'speak-selection') {
                if (!active) return;
                speakSelection(document.activeElement, false);
            } else if (msg.type === 'stop') {
                stop();
            }
        });
    }

    // ---- 悬浮自动选中段落 ----

    const HL_CLASS = 'era-hover-highlight';
    const HL_DARK = 'era-hover-dark';
    let hlStyle = null;          // 注入到页面里的 <style>
    let hlBlock = null;          // 当前高亮的块元素
    let pendingPoint = null;     // 鼠标位置(等下一帧处理)
    let rafId = 0;

    const BLOCK_TAGS = /^(P|LI|BLOCKQUOTE|H1|H2|H3|H4|H5|H6|DD|DT|FIGCAPTION|TD|TH|PRE|ADDRESS)$/;

    function isEditable(el) {
        if (!el) return false;
        const tag = el.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
        return !!el.isContentEditable;
    }

    // 元素里"自己的"文字长度(不含内部块级子元素的文字)
    function ownTextLength(el) {
        let len = 0;
        for (const node of el.childNodes) {
            if (node.nodeType === 3) {
                len += node.nodeValue.length;
            } else if (node.nodeType === 1) {
                const d = getComputedStyle(node).display;
                const inline = d === 'inline' || d === 'inline-block' || d === 'inline-flex' || d === 'contents';
                if (inline) len += (node.textContent || '').length;
            }
        }
        return len;
    }

    // 找鼠标下面的"段落"元素
    function findBlock(start) {
        if (!start || start.nodeType !== 1) return null;
        let cur = start;
        let fallback = null;
        while (cur && cur.nodeType === 1 && cur !== document.body && cur !== document.documentElement) {
            if (isEditable(cur)) return null;
            const tag = cur.tagName;
            if (BLOCK_TAGS.test(tag)) return cur;
            const d = getComputedStyle(cur).display;
            const isBlock = d !== 'inline' && d !== 'none' && d !== 'contents';
            if (isBlock && !fallback) {
                fallback = cur;
                // 没有 <p> 这类标签时,用"文字主要在自己身上"的容器当段落
                const total = (fallback.textContent || '').length;
                const own = ownTextLength(fallback);
                if (own > 0 && own / total >= 0.6 && total <= 4000) return fallback;
            }
            cur = cur.parentElement;
        }
        return null;
    }

    function ensureHlStyle() {
        if (hlStyle && hlStyle.isConnected) return hlStyle;
        hlStyle = document.createElement('style');
        hlStyle.id = 'era-hover-style';
        hlStyle.textContent =
            '.' + HL_CLASS + ' {' +
            '  background: var(--era-hover-bg, rgba(74, 124, 89, 0.5)) !important;' +
            '  border-radius: 3px;' +
            '}' +
            // 背景够暗的时候正文得换浅色才看得清
            '.' + HL_CLASS + '.' + HL_DARK + ' {' +
            '  color: #f2f6f2 !important;' +
            '}';
        (document.head || document.documentElement).appendChild(hlStyle);
        return hlStyle;
    }

    // 十六进制颜色 + 一点透明度,别把正文盖得太死
    function toRgba(hex, alpha) {
        const h = String(hex || '').replace('#', '').trim();
        const full = h.length === 3 ? h.split('').map(c => c + c).join('') : h;
        if (!/^[0-9a-fA-F]{6}$/.test(full)) return 'rgba(74, 124, 89, ' + alpha + ')';
        const n = parseInt(full, 16);
        return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + alpha + ')';
    }

    function hexToRgb(hex) {
        const h = String(hex || '').replace('#', '').trim();
        const full = h.length === 3 ? h.split('').map(c => c + c).join('') : h;
        if (!/^[0-9a-fA-F]{6}$/.test(full)) return { r: 74, g: 124, b: 89 };
        const n = parseInt(full, 16);
        return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
    }

    // 高亮是半透明的,实际看到的颜色要跟白底混一下再算亮度,
    // 免得"看着还挺亮"但混完其实已经暗到黑字看不清了
    function compositeBg(hex, alpha) {
        const { r, g, b } = hexToRgb(hex);
        return {
            r: Math.round(r * alpha + 255 * (1 - alpha)),
            g: Math.round(g * alpha + 255 * (1 - alpha)),
            b: Math.round(b * alpha + 255 * (1 - alpha))
        };
    }

    // WCAG 相对亮度
    function relLuminance({ r, g, b }) {
        const f = (c) => {
            const s = c / 255;
            return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        };
        return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    }

    function contrastRatio(l1, l2) {
        const hi = Math.max(l1, l2), lo = Math.min(l1, l2);
        return (hi + 0.05) / (lo + 0.05);
    }

    // 背景够暗就把正文换成浅色:比较黑字和浅字哪个对比度更高
    function isDarkBg(hex, alpha) {
        const bg = relLuminance(compositeBg(hex, alpha));
        const dark = contrastRatio(bg, relLuminance({ r: 31, g: 35, b: 40 }));
        const light = contrastRatio(bg, relLuminance({ r: 242, g: 246, b: 242 }));
        return light > dark;
    }

    function applyHlColor() {
        const root = document.documentElement;
        if (!root) return;
        const alpha = clamp(settings.hoverOpacity, 0.05, 1);
        root.style.setProperty('--era-hover-bg', toRgba(settings.hoverColor, alpha));
        // 背景够暗就把当前高亮块的正文换成浅色
        const dark = isDarkBg(settings.hoverColor, alpha);
        if (hlBlock) hlBlock.classList.toggle(HL_DARK, dark);
    }

    function clearHighlight() {
        if (hlBlock) {
            hlBlock.classList.remove(HL_CLASS);
            hlBlock.classList.remove(HL_DARK);
            hlBlock = null;
        }
    }

    // 悬浮高亮时不再动浏览器的选区(那样有些网页会露出蓝色的选中效果),
    // 要念的文字直接从高亮块里拿。
    function highlightedText() {
        return hlBlock ? (hlBlock.textContent || '') : '';
    }

    function highlightBlock(el) {
        if (!el) return;
        ensureHlStyle();
        if (hlBlock === el) return;
        clearHighlight();
        el.classList.add(HL_CLASS);
        hlBlock = el;
        applyHlColor();
    }

    function processHover() {
        rafId = 0;
        if (!pendingPoint) return;
        const { x, y } = pendingPoint;
        pendingPoint = null;
        const el = document.elementFromPoint(x, y);
        const block = findBlock(el);
        if (!block) {
            clearHighlight();
            return;
        }
        highlightBlock(block);
    }

    function onMouseMove(e) {
        if (!active) return;
        if (!settings.hoverSelect) return;
        // 用户正在拖拽选择时别抢
        if (e.buttons) return;
        pendingPoint = { x: e.clientX, y: e.clientY };
        if (!rafId) rafId = requestAnimationFrame(processHover);
    }

    document.addEventListener('mousemove', onMouseMove, true);

    // 开关关掉时清掉残留的高亮(不动你手动选中的文字)
    function setHoverEnabled(on) {
        if (!on) {
            clearHighlight();
            pendingPoint = null;
        }
    }

    // 给 tests/ 用:浏览器里 module 是 undefined,这段不执行
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = {
            getSelectedText, clearSelection, clamp, speak, stop, speakSelection,
            findBlock, ownTextLength, highlightBlock, clearHighlight,
            truncateAtChinese, prepareText
        };
    }
})();
