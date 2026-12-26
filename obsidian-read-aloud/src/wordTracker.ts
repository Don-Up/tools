// 跟踪当前念到的单词。
//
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

import { isCjkChar } from './text';

export interface Seg {
    kind: 'word' | 'num' | 'cjk' | 'gap';
    text: string;
    start: number;
    end: number;
    dur: number;
    cum: number;
}

// 语音开始后多久还没等到词级事件,就当这个浏览器根本不发,改用按语速估算
const WORD_GRACE_MS = 1200;

export function buildTimeline(text: string, rate: number): Seg[] {
    const r = Math.min(10, Math.max(0.1, Number(rate) || 1));
    const segs: Seg[] = [];
    let pendingGap: { start: number; end: number; dur: number } | null = null;

    // 一段空格标点:并进前一段(没有前一段就先留着)
    function addGap(start: number, end: number) {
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
    function addCjk(start: number, end: number) {
        let count = 0;
        for (let i = start; i < end; i++) {
            const cp = text.codePointAt(i);
            i += cp && cp > 0xffff ? 1 : 0;
            count++;
        }
        segs.push({ kind: 'cjk', text: '', start: start, end: end, dur: (230 * count) / r, cum: 0 });
    }

    // 把一段非字母数字的字符拆成"中文"和"空格标点"两类
    function addNonWord(start: number, end: number) {
        let i = start;
        while (i < end) {
            const cp = text.codePointAt(i) || 0;
            const size = cp > 0xffff ? 2 : 1;
            const cjk = isCjkChar(String.fromCodePoint(cp));
            let j = i + size;
            while (j < end) {
                const cp2 = text.codePointAt(j) || 0;
                const size2 = cp2 > 0xffff ? 2 : 1;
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
    let m: RegExpExecArray | null;
    let pos = 0;
    while ((m = re.exec(text)) !== null) {
        if (m.index > pos) addNonWord(pos, m.index);
        const raw = m[0];
        const hasLetter = /[A-Za-z]/.test(raw);
        const seg: Seg = {
            kind: hasLetter ? 'word' : 'num',
            text: raw,
            start: m.index,
            end: m.index + raw.length,
            dur: (hasLetter ? 120 + 45 * raw.length : 140 + 60 * raw.length) / r,
            cum: 0,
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
        segs.push({
            kind: 'gap',
            text: '',
            start: pendingGap.start,
            end: pendingGap.end,
            dur: pendingGap.dur,
            cum: 0,
        });
    }

    let acc = 0;
    for (const seg of segs) {
        seg.cum = acc;
        acc += seg.dur;
    }
    return segs;
}

// charIndex 落在哪个词段。
// 词后面的空格标点已经并进了词段,所以"落在词自己那几个字符里"和
// "落在词后面那块空白里"都归到同一个词 —— 两种口径都能落到同一个词。
export function findWordIdx(tl: Seg[], ci: number): number {
    if (!tl || !tl.length || ci < 0) return -1;
    for (let i = 0; i < tl.length; i++) {
        if (ci >= tl[i].start && ci < tl[i].end) return i;
    }
    // 越界(比如整段的最后一个字符之后):往前退一格再找
    for (let i = 0; i < tl.length; i++) {
        if (ci - 1 >= tl[i].start && ci - 1 < tl[i].end) return i;
    }
    // 实在对不上就当这个事件没意义,直接丢掉。
    // 千万别"猜一个" —— 猜错就会把浮层甩到文章结尾。
    return -1;
}

// 第一个"起点在 ci 之后(含 ci 自己)"的段。
// 句子级事件的 charIndex 指的是句首,而句首前面那个空格是并进上一段的,
// 按"包含 charIndex"去查会查到上一句的最后一个词 —— 所以要往后找。
export function findSegAtOrAfter(tl: Seg[], ci: number): number {
    if (!tl || !tl.length) return -1;
    for (let i = 0; i < tl.length; i++) {
        if (tl[i].start >= ci) return i;
    }
    return -1;
}

// 位置指针落在第几段
export function segIdxAtPos(tl: Seg[], pos: number): number {
    if (!tl || !tl.length) return -1;
    for (let i = 0; i < tl.length; i++) {
        if (pos < tl[i].cum + tl[i].dur) return i;
    }
    return -1; // 念完了
}

// 这一段该显示什么:英文单词和数字显示,中文不显示(开关对中文无效)
function wordOfSeg(seg: Seg): string | null {
    if (!seg) return null;
    if (seg.kind === 'word' || seg.kind === 'num') return seg.text;
    return null;
}

// 当前位置该显示哪个词。
// 中文/符号那一段不换词,保留上一个英文词 —— 这样中英混排时
// 浮层不会一会儿消失一会儿出现(那种闪烁最像"错乱")。
export function displayTextAt(tl: Seg[], idx: number): string | null {
    if (!tl || idx < 0) return null;
    for (let i = idx; i >= 0; i--) {
        const t = wordOfSeg(tl[i]);
        if (t) return t;
    }
    return null;
}

export class WordTracker {
    private tl: Seg[] = [];
    private mode: 'none' | 'estimate' | 'word' = 'none';
    private truthIdx = -1;   // 词级事件确认的第几段(权威位置)
    private dispIdx = -1;    // 现在显示着第几段
    private anchorPos = 0;   // 估算锚点:时间线上的位置
    private anchorT = 0;     // 估算锚点:对应的真实时刻
    private k = 1;           // 语速系数:时间线 1ms 对应真实多少ms
    private prevCum = -1;
    private prevT = 0;
    private sentCum = -1;
    private sentT = 0;
    private startT = 0;      // 语音真正开始的时刻
    private trackT = 0;      // 开始跟踪的时刻(onstart 没来时用它兜底)
    private timer: number | null = null;

    onWord: ((w: string | null) => void) | null = null;

    start(text: string, rate: number) {
        this.stop();
        const tl = buildTimeline(text, rate);
        // 整段都是中文/符号的话,这个开关对本次朗读无效
        if (!tl.some((s) => s.kind === 'word')) return;
        this.tl = tl;
        this.mode = 'none';
        this.truthIdx = -1;
        this.dispIdx = -1;
        this.anchorPos = 0;
        this.anchorT = 0;
        this.k = 1;
        this.prevCum = -1;
        this.prevT = 0;
        this.sentCum = -1;
        this.sentT = 0;
        this.startT = 0;
        this.trackT = Date.now();

        // 一个定时器负责按时间往前推。
        // 词级事件在的时候它什么都不做(显示完全交给权威位置),
        // 只有浏览器不给词级事件时才靠它估算 —— 两种来源不会同时写显示。
        this.timer = window.setInterval(() => this.tick(), 100);
    }

    private tick() {
        const now = Date.now();
        const t0 = this.startT || this.trackT;

        if (this.mode === 'none') {
            // 语音开始后一会儿还没收到词级事件,就当这个浏览器根本不发。
            // 这段等待期间什么都不显示 —— 免得先显示一个猜的词,
            // 等下真的词级事件来了又跳一下,那种跳动看起来最像"错乱"。
            if (now - t0 < WORD_GRACE_MS) return;
            this.mode = 'estimate';
            if (this.sentCum >= 0) {
                this.anchorPos = this.sentCum;
                this.anchorT = this.sentT;
            } else {
                this.anchorPos = 0;
                this.anchorT = t0;
            }
        } else if (this.mode === 'word') {
            // 已经拿到权威位置了,定时器什么都不做。
            // 定时器和 boundary 事件同时写显示,就会互相抢 ——
            // 一个往前推一个往回拉,浮层来来回回地跳,这就是"错乱"的根源。
            return;
        }

        const pos = this.anchorPos + (now - this.anchorT) / this.k;
        const idx = segIdxAtPos(this.tl, pos);
        if (idx < 0) {
            this.onWord?.(null);
            return;
        }
        this.showEst(idx);
    }

    // 语音真正开始出声的时刻才是"位置 0",之前的时间不算
    onUtteranceStart() {
        this.startT = Date.now();
        if (this.truthIdx < 0) {
            this.anchorPos = 0;
            this.anchorT = this.startT;
        }
    }

    onBoundary(charIndex: number, charName: string) {
        if (!this.tl.length) return;
        const now = Date.now();

        // 有些语音只发句子级事件,charIndex 指的是句首。那种事件不能当成
        // "当前词",否则一整句都停在第一个词上。
        if (charName && charName !== 'word') {
            const sIdx = findSegAtOrAfter(this.tl, charIndex || 0);
            if (sIdx < 0) return;
            const sCum = this.tl[sIdx].cum;
            if (this.sentCum >= 0) {
                const tlDelta = sCum - this.sentCum;
                const realDelta = now - this.sentT;
                if (tlDelta > 0 && realDelta > 0) {
                    // 句与句之间隔得长,校准出来的语速比词与词之间准
                    const k = realDelta / tlDelta;
                    this.k = this.k ? this.k * 0.7 + k * 0.3 : k;
                    this.k = Math.min(20, Math.max(0.05, this.k));
                }
            }
            this.sentCum = sCum;
            this.sentT = now;
            // 只往前挪 —— 迟到的句首事件不能把锚点拉回去
            if (this.mode === 'estimate' && sCum >= this.anchorPos) {
                this.anchorPos = sCum;
                this.anchorT = now;
            }
            return;
        }

        // 词级事件 = 权威位置
        const idx = findWordIdx(this.tl, charIndex || 0);
        if (idx < 0) return;
        const wasEstimate = this.mode !== 'word';
        this.mode = 'word';
        this.calibrateSpeed(idx, now);
        this.anchorPos = this.tl[idx].cum;
        this.anchorT = now;
        this.showTruth(idx, wasEstimate);
    }

    // 用两次事件的间隔校准语速
    private calibrateSpeed(idx: number, now: number) {
        const cum = this.tl[idx].cum;
        if (this.prevCum >= 0) {
            const tlDelta = cum - this.prevCum;
            const realDelta = now - this.prevT;
            if (tlDelta > 0 && realDelta > 0) {
                const k = realDelta / tlDelta;
                this.k = this.k ? this.k * 0.6 + k * 0.4 : k;
                this.k = Math.min(20, Math.max(0.05, this.k));
            }
        }
        this.prevCum = cum;
        this.prevT = now;
    }

    // 权威位置。只增不减 —— 往回跳一下再跳回来,看起来就是"错乱"。
    // force 是"刚从估算模式切到权威模式"时的一次性纠正。
    private showTruth(idx: number, force: boolean) {
        if (idx < 0) return;
        if (idx < this.truthIdx) return;
        this.truthIdx = idx;
        if (!force && idx < this.dispIdx) return;
        this.dispIdx = idx;
        this.onWord?.(displayTextAt(this.tl, idx));
    }

    // 估算位置。只允许往前推,也不能退到已经确认过的权威位置后面。
    private showEst(idx: number) {
        if (idx < 0) return;
        if (idx < this.dispIdx) return;
        if (idx < this.truthIdx) return;
        this.dispIdx = idx;
        this.onWord?.(displayTextAt(this.tl, idx));
    }

    stop() {
        if (this.timer !== null) {
            clearInterval(this.timer);
            this.timer = null;
        }
        this.tl = [];
        this.mode = 'none';
        this.truthIdx = -1;
        this.dispIdx = -1;
        this.anchorPos = 0;
        this.anchorT = 0;
        this.k = 1;
        this.prevCum = -1;
        this.prevT = 0;
        this.sentCum = -1;
        this.sentT = 0;
        this.startT = 0;
        this.trackT = 0;
    }
}
