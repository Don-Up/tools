// 自己实现 Edge 语音服务用的 WebSocket。
//
// 为什么不用浏览器自带的 WebSocket:服务端的握手会检查 User-Agent,
// 必须是 Edge 的(得带 "Edg/")。浏览器发出去的 UA 是 Chromium 的,直接被 403 掉;
// 而且浏览器的 WebSocket 也不让改请求头。所以只能自己握手、自己拼帧 ——
// 好在握手和帧格式都不复杂。

export interface EdgeSocketHandlers {
    onOpen: () => void;
    onText: (data: string) => void;
    onBinary: (data: Uint8Array) => void;
    onClose: () => void;
    onError: (msg: string) => void;
}

const EDGE_ORIGIN = 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold';

// 桌面版 Obsidian 里 node 是通的;手机版没有,这里就返回 null
function nodeRequire(name: string): any {
    try {
        if (typeof require === 'function') return require(name);
    } catch (e) {
        /* 忽略 */
    }
    return null;
}

export function nodeAvailable(): boolean {
    return !!nodeRequire('https');
}

function randomBytes(n: number): Uint8Array {
    const out = new Uint8Array(n);
    try {
        if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
            crypto.getRandomValues(out);
            return out;
        }
    } catch (e) {
        /* 忽略 */
    }
    for (let i = 0; i < n; i++) out[i] = Math.floor(Math.random() * 256);
    return out;
}

function toBase64(bytes: Uint8Array): string {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    try {
        if (typeof btoa === 'function') return btoa(bin);
    } catch (e) {
        /* 忽略 */
    }
    const B = nodeRequire('buffer');
    if (B) return B.Buffer.from(bytes).toString('base64');
    return bin;
}

export class EdgeSocket {
    private socket: any = null;
    private req: any = null;
    private closed = false;
    private buf: Uint8Array = new Uint8Array(0);
    private fragOpcode = 0;
    private frags: Uint8Array[] = [];

    constructor(
        private url: string,
        private ua: string,
        private handlers: EdgeSocketHandlers
    ) {}

    connect() {
        const https = nodeRequire('https');
        if (!https) {
            this.handlers.onError('这个版本没有网络模块,Edge 云端语音只能在桌面版 Obsidian 里用');
            return;
        }
        let parsed: URL;
        try {
            parsed = new URL(this.url);
        } catch (e) {
            this.handlers.onError('地址不对');
            return;
        }
        const headers = {
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Version': '13',
            'Sec-WebSocket-Key': toBase64(randomBytes(16)),
            Origin: EDGE_ORIGIN,
            'User-Agent': this.ua,
            'Accept-Language': 'en-US,en;q=0.9',
        };
        try {
            this.req = https.request(
                {
                    host: parsed.hostname,
                    port: parsed.port || 443,
                    path: parsed.pathname + parsed.search,
                    method: 'GET',
                    headers,
                },
                (res: any) => {
                    // 没升级成功就是被拒了(多半是 User-Agent 不对)
                    try {
                        res.resume();
                    } catch (e) {
                        /* 忽略 */
                    }
                    this.handlers.onError(`服务端拒绝连接(HTTP ${res.statusCode})`);
                }
            );
        } catch (e) {
            this.handlers.onError('连不上 Edge 语音服务');
            return;
        }
        this.req.on('upgrade', (res: any, socket: any) => {
            this.socket = socket;
            socket.setNoDelay?.(true);
            socket.on('data', (chunk: any) => this.onData(chunk));
            socket.on('error', () => this.fail('连接断了'));
            socket.on('close', () => this.onClosed());
            this.handlers.onOpen();
        });
        this.req.on('error', () => this.fail('连不上 Edge 语音服务'));
        this.req.end();
    }

    send(text: string) {
        if (!this.socket || this.closed) return;
        const payload = new TextEncoder().encode(text);
        try {
            this.socket.write(this.frame(0x1, payload));
        } catch (e) {
            this.fail('发送失败');
        }
    }

    close() {
        this.closed = true;
        try {
            if (this.socket) {
                this.socket.destroy();
                this.socket = null;
            }
        } catch (e) {
            /* 忽略 */
        }
        try {
            if (this.req) {
                this.req.destroy?.();
                this.req = null;
            }
        } catch (e) {
            /* 忽略 */
        }
    }

    // ---------- 帧 ----------

    private frame(opcode: number, payload: Uint8Array): Uint8Array {
        const len = payload.length;
        let header: Uint8Array;
        if (len < 126) {
            header = new Uint8Array(2);
            header[1] = 0x80 | len;
        } else if (len < 65536) {
            header = new Uint8Array(4);
            header[1] = 0x80 | 126;
            new DataView(header.buffer).setUint16(2, len, false);
        } else {
            header = new Uint8Array(10);
            header[1] = 0x80 | 127;
            new DataView(header.buffer).setBigUint64(2, BigInt(len), false);
        }
        header[0] = 0x80 | opcode;
        const mask = randomBytes(4);
        const masked = new Uint8Array(len);
        for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i % 4];
        const out = new Uint8Array(header.length + 4 + len);
        out.set(header, 0);
        out.set(mask, header.length);
        out.set(masked, header.length + 4);
        return out;
    }

    private onData(chunk: any) {
        const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        const merged = new Uint8Array(this.buf.length + bytes.length);
        merged.set(this.buf, 0);
        merged.set(bytes, this.buf.length);
        this.buf = merged;
        for (;;) {
            if (this.buf.length < 2) return;
            const dv = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
            const fin = (this.buf[0] & 0x80) !== 0;
            const opcode = this.buf[0] & 0x0f;
            const masked = (this.buf[1] & 0x80) !== 0;
            let len = this.buf[1] & 0x7f;
            let off = 2;
            if (len === 126) {
                if (this.buf.length < off + 2) return;
                len = dv.getUint16(off, false);
                off += 2;
            } else if (len === 127) {
                if (this.buf.length < off + 8) return;
                len = Number(dv.getBigUint64(off, false));
                off += 8;
            }
            let mask: Uint8Array | null = null;
            if (masked) {
                if (this.buf.length < off + 4) return;
                mask = this.buf.subarray(off, off + 4);
                off += 4;
            }
            if (this.buf.length < off + len) return;
            const payload = new Uint8Array(this.buf.subarray(off, off + len));
            if (mask) {
                for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
            }
            this.buf = this.buf.subarray(off + len);

            if (opcode === 0x8) {
                this.onClosed();
                return;
            }
            if (opcode === 0x9) {
                // ping 回一个 pong
                try {
                    if (this.socket) this.socket.write(this.frame(0xa, payload));
                } catch (e) {
                    /* 忽略 */
                }
                continue;
            }
            if (opcode === 0xa) continue; // pong,不用管
            if (opcode === 0x0) {
                this.frags.push(payload);
                if (!fin) continue;
                const full = this.concat(this.frags);
                this.frags = [];
                this.deliver(this.fragOpcode, full);
                continue;
            }
            if (!fin) {
                this.fragOpcode = opcode;
                this.frags = [payload];
                continue;
            }
            this.deliver(opcode, payload);
        }
    }

    private concat(parts: Uint8Array[]): Uint8Array {
        let total = 0;
        for (const p of parts) total += p.length;
        const out = new Uint8Array(total);
        let off = 0;
        for (const p of parts) {
            out.set(p, off);
            off += p.length;
        }
        return out;
    }

    private deliver(opcode: number, payload: Uint8Array) {
        if (opcode === 0x1) {
            this.handlers.onText(new TextDecoder('utf-8').decode(payload));
        } else if (opcode === 0x2) {
            this.handlers.onBinary(payload);
        }
    }

    private onClosed() {
        if (this.closed) return;
        this.closed = true;
        this.handlers.onClose();
    }

    private fail(msg: string) {
        if (this.closed) return;
        this.closed = true;
        this.handlers.onError(msg);
    }
}
