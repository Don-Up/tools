// Edge "朗读"（Read Aloud）消费者接口的实现。
//
// 服务地址和 edge-tts 插件用的是同一个:微软 Edge 浏览器自己念书用的那个接口,
// 免费、不用 key、音色是全部的 Neural 音色。
//
// 最要紧的一步是 Sec-MS-GEC 这个令牌 —— 服务端拿它做校验,没有它或者算错了就直接 403。
// 令牌格式换过一版:老的是 v1(单纯一个 SHA-256),现在服务端只认 v2 ——
// v2 = SHA-256(Edge 版权行 + 时间戳 + token),前面再拼一段 8 字节的校验和。
//
// 握手还有两个坑:
//   1. 服务端看 User-Agent,必须是 Edge 的(带 "Edg/"),Chromium 的 UA 会被拒;
//   2. 浏览器自带的 WebSocket 不让改请求头,所以握手和帧都得自己实现(edgeSocket.ts)。

import { EdgeSocket, nodeAvailable } from './edgeSocket';

const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const HOST = 'speech.platform.bing.com/consumer/speech/synthesize/readaloud';
const EDGE_COPYRIGHT = 'Copyright (C) Microsoft Corporation. All rights reserved.';

// 服务端认的 Edge 版本不能太老(实测 137 以下会被拒),先试新的,不行再退一点
const EDGE_CLIENTS = [
    { major: 143, gecVersion: '2-143.0.3650.96' },
    { major: 160, gecVersion: '2-160.0.0.0' },
];

export interface EdgeVoice {
    shortName: string;
    locale: string;
    localeName: string;
    gender: string;
    friendlyName: string;
}

export interface EdgeWordEvent {
    text: string;
    start: number; // 秒
    duration: number; // 秒
}

export interface EdgeSpeakOptions {
    voice: string;
    rate: number;
    pitch: number;
    volume: number;
}

// ---------- SHA-256(自己写一份,免得依赖 crypto.subtle 在某些环境里不可用) ----------

const SHA_K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function rotr(x: number, n: number): number {
    return ((x >>> n) | (x << (32 - n))) >>> 0;
}

// 出原始字节,给 v2 校验和用
function sha256Bytes(msg: Uint8Array): Uint8Array {
    const len = msg.length;
    const padded = new Uint8Array(Math.ceil((len + 9) / 64) * 64);
    padded.set(msg);
    padded[len] = 0x80;
    const dv = new DataView(padded.buffer);
    dv.setUint32(padded.length - 8, Math.floor(len / 536870912));
    dv.setUint32(padded.length - 4, (len << 3) >>> 0);

    const h = new Uint32Array([
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ]);
    const w = new Uint32Array(64);
    for (let off = 0; off < padded.length; off += 64) {
        for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
        for (let i = 16; i < 64; i++) {
            const x = w[i - 15];
            const y = w[i - 2];
            const s0 = (rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)) >>> 0;
            const s1 = (rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10)) >>> 0;
            w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
        }
        let a = h[0], b = h[1], c = h[2], d = h[3];
        let e = h[4], f = h[5], g = h[6], hh = h[7];
        for (let i = 0; i < 64; i++) {
            const S1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
            const ch = ((e & f) ^ (~e & g)) >>> 0;
            const t1 = (hh + S1 + ch + SHA_K[i] + w[i]) >>> 0;
            const S0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
            const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
            const t2 = (S0 + maj) >>> 0;
            hh = g; g = f; f = e;
            e = (d + t1) >>> 0;
            d = c; c = b; b = a;
            a = (t1 + t2) >>> 0;
        }
        h[0] = (h[0] + a) >>> 0; h[1] = (h[1] + b) >>> 0;
        h[2] = (h[2] + c) >>> 0; h[3] = (h[3] + d) >>> 0;
        h[4] = (h[4] + e) >>> 0; h[5] = (h[5] + f) >>> 0;
        h[6] = (h[6] + g) >>> 0; h[7] = (h[7] + hh) >>> 0;
    }
    const out = new Uint8Array(32);
    const ov = new DataView(out.buffer);
    for (let i = 0; i < 8; i++) ov.setUint32(i * 4, h[i]);
    return out;
}

export function sha256Hex(msg: string): string {
    let out = '';
    for (const b of sha256Bytes(new TextEncoder().encode(msg))) {
        out += b.toString(16).padStart(2, '0');
    }
    return out;
}

// ---------- Sec-MS-GEC v2 ----------

const SWAP_FIRST_WORD = { swappedWord: 0xef0569fb, swappedSum: 0x76f50f34, swappedProduct: 0xc3efea97 };
const SWAP_SECOND_WORD = { swappedWord: 0xc31713db, swappedSum: 0x1881ce3c, swappedProduct: 0x35bd1ec9 };
const MIX_FIRST_WORD = [0xcf98b111, 0x87085b9f, 0x12ceb96d, 0x257e1d83];
const MIX_SECOND_WORD = [0xa27416f5, 0xd38396ff, 0x7c932b89, 0xbfa49f69];

function swapTerm(word: number, key: number, m: typeof SWAP_FIRST_WORD): number {
    const sum = (Math.imul(word, key) + Math.imul(swapHalves(word), m.swappedWord)) >>> 0;
    const product = Math.imul(swapHalves(sum), m.swappedSum) >>> 0;
    return (Math.imul(swapHalves(product), m.swappedProduct) + product) >>> 0;
}

function swapAndMultiply(value: number, multipliers: number[]): number {
    let v = value;
    for (const m of multipliers) v = Math.imul(swapHalves(v), m) >>> 0;
    return v;
}

function swapHalves(value: number): number {
    return ((value << 16) | (value >>> 16)) >>> 0;
}

function toUpperHex(bytes: Uint8Array): string {
    let out = '';
    for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
    return out.toUpperCase();
}

// 8 字节校验和:把消息按 8 字节一组、每组两个小端 32 位整数过一遍混淆运算
function cs64(message: Uint8Array, digest: Uint8Array): Uint8Array {
    const dv = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
    const firstKey = (dv.getUint32(0, true) | 1) >>> 0;
    const secondKey = (dv.getUint32(4, true) | 1) >>> 0;
    const padded = new Uint8Array(Math.ceil(message.length / 8) * 8);
    padded.set(message);
    const words = new DataView(padded.buffer);
    let swapSum = 0;
    let lastSwap = 0;
    let mix = 0;
    let mixSum = 0;
    for (let off = 0; off < padded.length; off += 8) {
        const firstWord = words.getUint32(off, true);
        const secondWord = words.getUint32(off + 4, true);
        const firstSwap = swapTerm(firstWord, firstKey, SWAP_FIRST_WORD);
        lastSwap = swapTerm(secondWord, secondKey, SWAP_SECOND_WORD);
        swapSum = (swapSum + firstSwap + lastSwap) >>> 0;
        mix = swapAndMultiply(Math.imul(mix + firstWord, firstKey), MIX_FIRST_WORD);
        mixSum = (mixSum + mix) >>> 0;
        mix = swapAndMultiply(Math.imul(mix + secondWord, secondKey), MIX_SECOND_WORD);
        mixSum = (mixSum + mix) >>> 0;
    }
    const checksum = new Uint8Array(8);
    const cv = new DataView(checksum.buffer);
    cv.setUint32(0, (lastSwap ^ mix) >>> 0, true);
    cv.setUint32(4, (swapSum ^ mixSum) >>> 0, true);
    return checksum;
}

// 时间戳:Windows 纪元(1601)起的秒数,对齐到 5 分钟,再换算成 100 纳秒
export function generateSecMsGec(gecVersion: string): string {
    const ticks = Math.floor(Date.now() / 1000) + 11644473600;
    const rounded = ticks - (ticks % 300);
    const windowsTicks = rounded * 10000000;
    const message = new TextEncoder().encode(EDGE_COPYRIGHT + windowsTicks + TRUSTED_CLIENT_TOKEN);
    const digest = sha256Bytes(message);
    return `${toUpperHex(cs64(message, digest))}-${toUpperHex(digest)}`;
}

function edgeUserAgent(major: number): string {
    return (
        `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ` +
        `Chrome/${major}.0.0.0 Safari/537.36 Edg/${major}.0.0.0`
    );
}

// ---------- 音色列表 ----------

let voiceCache: EdgeVoice[] | null = null;
let voiceLoading: Promise<EdgeVoice[]> | null = null;

export async function fetchEdgeVoices(): Promise<EdgeVoice[]> {
    const client = EDGE_CLIENTS[0];
    const gec = generateSecMsGec(client.gecVersion);
    const url =
        `https://${HOST}/voices/list?trustedclienttoken=${TRUSTED_CLIENT_TOKEN}` +
        `&Sec-MS-GEC=${encodeURIComponent(gec)}&Sec-MS-GEC-Version=${client.gecVersion}`;
    const res = await fetch(url, { headers: { 'User-Agent': edgeUserAgent(client.major) } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const raw = (await res.json()) as any[];
    return raw.map((v) => ({
        shortName: v.ShortName || '',
        locale: v.Locale || '',
        localeName: v.LocaleName || '',
        gender: v.Gender || '',
        friendlyName: v.FriendlyName || '',
    }));
}

// 拉一次就缓存住,设置面板反复打开不用每次都联网
export function loadEdgeVoices(cb: (voices: EdgeVoice[] | null, error: string | null) => void): void {
    if (voiceCache) {
        cb(voiceCache, null);
        return;
    }
    if (!voiceLoading) {
        voiceLoading = fetchEdgeVoices()
            .then((v) => {
                voiceCache = v;
                voiceLoading = null;
                return v;
            })
            .catch((e) => {
                voiceLoading = null;
                throw e;
            });
    }
    voiceLoading.then(
        (v) => cb(v, null),
        (e) => cb(null, e && e.message ? e.message : String(e))
    );
}

// ---------- 合成引擎 ----------

function uuid(): string {
    try {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
            return crypto.randomUUID();
        }
    } catch (e) {
        /* 忽略 */
    }
    const e = new Uint8Array(16);
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(e);
    e[6] = (e[6] & 15) | 64;
    e[8] = (e[8] & 63) | 128;
    const t = Array.from(e, (x) => x.toString(16).padStart(2, '0')).join('');
    return `${t.slice(0, 8)}-${t.slice(8, 12)}-${t.slice(12, 16)}-${t.slice(16, 20)}-${t.slice(20, 32)}`;
}

function escapeXml(s: string): string {
    return s
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

// 从音色名里抠出语言标记:zh-CN-XiaoxiaoNeural → zh-CN
function localeOfVoice(voice: string): string {
    const m = /^([a-z]{2,3}-[A-Za-z]{2,4})-/.exec(voice || '');
    return m ? m[1] : 'en-US';
}

// 系统那边的速度是倍数(1 = 正常),Edge 这边要的是相对百分比
function toPercent(value: number, base: number, min: number, max: number): string {
    const v = Math.min(max, Math.max(min, Number(value) || base));
    const pct = Math.round((v - base) * 100);
    return `${pct >= 0 ? '+' : ''}${pct}%`;
}

type RunResult = 'ok' | 'rejected' | 'failed' | 'stopped';

export class EdgeTtsEngine {
    speaking = false;

    onStart: (() => void) | null = null;
    onWord: ((e: EdgeWordEvent) => void) | null = null;
    onEnd: (() => void) | null = null;
    onError: ((msg: string) => void) | null = null;

    private token = 0;
    private connTimer: number | null = null;
    private socket: EdgeSocket | null = null;
    private audio: HTMLAudioElement | null = null;
    private objUrl = '';
    private timer: number | null = null;
    private boundaries: EdgeWordEvent[] = [];
    private chunks: BlobPart[] = [];
    private cursor = 0;

    get available(): boolean {
        return nodeAvailable() && typeof Blob !== 'undefined';
    }

    async speak(text: string, opt: EdgeSpeakOptions): Promise<boolean> {
        if (!text) return false;
        if (!nodeAvailable()) {
            this.onError?.('Edge 云端语音只能在桌面版 Obsidian 里用');
            return false;
        }
        const token = ++this.token;
        this.cleanup();

        for (const client of EDGE_CLIENTS) {
            const r = await this.runOnce(text, opt, client, token);
            if (r === 'ok') return true;
            if (r === 'stopped') return false;
            if (r !== 'rejected') break; // 只有"被拒了"才换个版本再试
        }
        return false;
    }

    private runOnce(
        text: string,
        opt: EdgeSpeakOptions,
        client: { major: number; gecVersion: string },
        token: number
    ): Promise<RunResult> {
        return new Promise<RunResult>((resolve) => {
            let settled = false;
            const settle = (r: RunResult) => {
                if (settled) return;
                settled = true;
                if (this.connTimer !== null) {
                    window.clearTimeout(this.connTimer);
                    this.connTimer = null;
                }
                if (this.token !== token) {
                    resolve('stopped');
                    return;
                }
                resolve(r);
            };

            const gec = generateSecMsGec(client.gecVersion);
            const url =
                `wss://${HOST}/edge/v1?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}` +
                `&Sec-MS-GEC=${encodeURIComponent(gec)}&Sec-MS-GEC-Version=${client.gecVersion}` +
                `&ConnectionId=${uuid()}`;

            const socket = new EdgeSocket(url, edgeUserAgent(client.major), {
                onOpen: () => {
                    if (this.token !== token) return;
                    const config =
                        'Content-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n' +
                        JSON.stringify({
                            context: {
                                synthesis: {
                                    audio: {
                                        metadataoptions: {
                                            sentenceBoundaryEnabled: 'false',
                                            wordBoundaryEnabled: 'true',
                                        },
                                        outputFormat: 'audio-24khz-48kbitrate-mono-mp3',
                                    },
                                },
                            },
                        });
                    const locale = localeOfVoice(opt.voice);
                    const ssml =
                        `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" ` +
                        `xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="${locale}">` +
                        `<voice name="${escapeXml(opt.voice)}">` +
                        `<prosody pitch="${toPercent(opt.pitch, 1, 0.5, 1.5)}" ` +
                        `rate="${toPercent(opt.rate, 1, 0.5, 2)}" ` +
                        `volume="${toPercent(opt.volume, 1, 0.1, 1)}">` +
                        `${escapeXml(text)}</prosody></voice></speak>`;
                    const frame =
                        `X-RequestId:${uuid()}\r\nContent-Type:application/ssml+xml\r\nPath:ssml\r\n\r\n` +
                        ssml.trim();
                    socket.send(config);
                    socket.send(frame);
                },
                onText: (data) => {
                    if (this.token !== token) return;
                    this.handleText(data, token, settle);
                },
                onBinary: (data) => {
                    if (this.token !== token) return;
                    this.handleBinary(data);
                },
                onClose: () => {
                    // 已经开始播了就不管,音频自己会走完
                    if (this.speaking) return;
                    settle('failed');
                },
                onError: (msg) => {
                    if (this.token !== token) return;
                    const rejected = /HTTP 403/.test(msg);
                    if (rejected) settle('rejected');
                    else settle('failed');
                    if (!rejected) this.onError?.(msg);
                },
            });
            this.socket = socket;

            this.connTimer = window.setTimeout(() => {
                if (this.token !== token || settled) return;
                try {
                    socket.close();
                } catch (e) {
                    /* 忽略 */
                }
                settle('failed');
                this.onError?.('连接 Edge 语音服务超时');
            }, 20000);

            socket.connect();
        });
    }

    private handleText(data: string, token: number, settle: (r: RunResult) => void) {
        const i = data.indexOf('\r\n\r\n');
        const head = i < 0 ? data : data.slice(0, i);
        const body = i < 0 ? '' : data.slice(i + 4);
        const m = /Path:([^\r\n]+)/.exec(head);
        const path = m ? m[1] : '';

        if (path === 'audio.metadata') {
            try {
                const j = JSON.parse(body);
                const list = (j && j.Metadata) || [];
                for (const item of list) {
                    if (!item || item.Type !== 'WordBoundary' || !item.Data) continue;
                    const d = item.Data;
                    const txt = d.text && d.text.Text ? d.text.Text : '';
                    if (!txt) continue;
                    this.boundaries.push({
                        text: txt,
                        start: (Number(d.Offset) || 0) / 1e7,
                        duration: (Number(d.Duration) || 0) / 1e7,
                    });
                }
            } catch (e) {
                /* 解析失败就当没有词边界,不影响朗读 */
            }
            return;
        }

        if (path === 'turn.end') {
            this.play(token, settle);
        }
    }

    private handleBinary(data: Uint8Array) {
        // 二进制帧的排布:[2 字节头长度][头][音频数据]
        try {
            if (data.length < 2) return;
            const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
            const headerLen = view.getUint16(0, false);
            const start = 2 + headerLen;
            if (start > data.length) return;
            this.chunks.push(data.slice(start));
        } catch (e) {
            /* 忽略 */
        }
    }

    private play(token: number, settle: (r: RunResult) => void) {
        if (!this.chunks.length) {
            settle('failed');
            this.onError?.('没有收到音频');
            return;
        }
        const blob = new Blob(this.chunks, { type: 'audio/mpeg' });
        this.chunks = [];
        try {
            this.objUrl = URL.createObjectURL(blob);
        } catch (e) {
            settle('failed');
            this.onError?.('音频创建失败');
            return;
        }
        const audio = new Audio(this.objUrl);
        this.audio = audio;

        audio.onended = () => {
            if (this.token !== token) return;
            this.speaking = false;
            this.cleanup();
            this.onEnd?.();
        };
        audio.onerror = () => {
            if (this.token !== token) return;
            this.speaking = false;
            this.cleanup();
            settle('failed');
            this.onError?.('播放失败');
        };

        const p = audio.play();
        if (p && typeof p.then === 'function') {
            p.then(
                () => {
                    if (this.token !== token) return;
                    this.speaking = true;
                    this.onStart?.();
                    this.watchWords(token, audio);
                    settle('ok');
                },
                () => {
                    if (this.token !== token) return;
                    this.speaking = false;
                    this.cleanup();
                    settle('failed');
                    this.onError?.('浏览器不让播音频');
                }
            );
        }
    }

    // 按播放进度把词边界一个个报出来 —— 元数据是提前发过来的,得自己对齐时间
    private watchWords(token: number, audio: HTMLAudioElement) {
        if (this.timer !== null) window.clearInterval(this.timer);
        this.timer = window.setInterval(() => {
            if (this.token !== token) return;
            const t = audio.currentTime;
            while (this.cursor < this.boundaries.length && this.boundaries[this.cursor].start <= t + 0.05) {
                const b = this.boundaries[this.cursor++];
                this.onWord?.(b);
            }
        }, 60);
    }

    stop() {
        this.token++;
        this.speaking = false;
        try {
            if (this.audio) {
                this.audio.pause();
                this.audio.currentTime = 0;
            }
        } catch (e) {
            /* 忽略 */
        }
        this.cleanup();
    }

    private cleanup() {
        if (this.timer !== null) {
            window.clearInterval(this.timer);
            this.timer = null;
        }
        if (this.connTimer !== null) {
            window.clearTimeout(this.connTimer);
            this.connTimer = null;
        }
        try {
            if (this.socket) {
                this.socket.close();
                this.socket = null;
            }
        } catch (e) {
            /* 忽略 */
        }
        this.audio = null;
        this.boundaries = [];
        this.chunks = [];
        this.cursor = 0;
        if (this.objUrl) {
            try {
                URL.revokeObjectURL(this.objUrl);
            } catch (e) {
                /* 忽略 */
            }
            this.objUrl = '';
        }
    }
}
