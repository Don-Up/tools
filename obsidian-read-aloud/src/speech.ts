// 语音合成:用 Electron 自带的 speechSynthesis。
// token 用来甩掉旧 utterance 的回调 —— 不然上一次的 onend 会把新一次的"正在念"清掉。
import { ReadAloudSettings } from "./settings";

export interface WordEvent {
    charIndex: number;
    charName: string;
}

export class SpeechEngine {
    private token = 0;
    private utter: SpeechSynthesisUtterance | null = null;
    speaking = false;

    onStart: (() => void) | null = null;
    onWord: ((e: WordEvent) => void) | null = null;
    onEnd: (() => void) | null = null;

    get available(): boolean {
        return typeof speechSynthesis !== 'undefined' && typeof SpeechSynthesisUtterance !== 'undefined';
    }

    getVoices(): SpeechSynthesisVoice[] {
        if (!this.available) return [];
        try {
            return speechSynthesis.getVoices() || [];
        } catch (e) {
            return [];
        }
    }

    speak(text: string, s: ReadAloudSettings): boolean {
        if (!this.available || !text) return false;
        const token = ++this.token;
        try {
            speechSynthesis.cancel();
        } catch (e) {
            /* 忽略 */
        }
        const u = new SpeechSynthesisUtterance(text);
        const voice = this.getVoices().find((v) => v.name === s.voiceName);
        if (voice) {
            u.voice = voice;
            u.lang = voice.lang;
        }
        u.rate = clamp(s.rate, 0.1, 10);
        u.pitch = clamp(s.pitch, 0, 2);
        u.volume = clamp(s.volume, 0, 1);

        u.onstart = () => {
            if (this.token !== token) return;
            this.speaking = true;
            this.onStart?.();
        };
        u.onboundary = (e) => {
            if (this.token !== token) return;
            // charName 是 Chromium 加的字段,DOM 的类型定义里没有
            const name = (e as any).charName as string | undefined;
            this.onWord?.({ charIndex: e.charIndex, charName: name || 'word' });
        };
        u.onend = () => {
            if (this.token !== token) return;
            this.speaking = false;
            this.utter = null;
            this.onEnd?.();
        };
        u.onerror = () => {
            if (this.token !== token) return;
            this.speaking = false;
            this.utter = null;
            this.onEnd?.();
        };
        this.utter = u;

        // cancel() 之后马上 speak(),Chromium 偶尔会把这次朗读吞掉 —— 隔一帧再说。
        setTimeout(() => {
            if (this.token !== token) return;
            try {
                speechSynthesis.speak(u);
            } catch (e) {
                /* 忽略 */
            }
        }, 60);
        return true;
    }

    stop() {
        this.token++;
        this.speaking = false;
        this.utter = null;
        try {
            speechSynthesis.cancel();
        } catch (e) {
            /* 忽略 */
        }
    }
}

function clamp(v: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, Number(v)));
}
