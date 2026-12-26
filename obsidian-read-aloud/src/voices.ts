// 系统语音列表。
// speechSynthesis.getVoices() 第一次调用经常返回空数组,
// 要等 'voiceschanged' 事件(或者轮询几次)才有内容 —— 所以这里做成异步的。
export function getVoices(): SpeechSynthesisVoice[] {
    if (typeof speechSynthesis === 'undefined') return [];
    try {
        const list = speechSynthesis.getVoices() || [];
        return list.slice().sort(
            (a, b) =>
                (a.lang || '').localeCompare(b.lang || '') || (a.name || '').localeCompare(b.name || '')
        );
    } catch (e) {
        return [];
    }
}

// 拿到语音列表再回调。列表一直不来的话,最多等 4 秒。
export function loadVoices(cb: (voices: SpeechSynthesisVoice[]) => void): void {
    if (typeof speechSynthesis === 'undefined') {
        cb([]);
        return;
    }
    const initial = getVoices();
    if (initial.length) {
        cb(initial);
        return;
    }

    let finished = false;
    let tries = 0;

    const finish = (voices: SpeechSynthesisVoice[]) => {
        if (finished) return;
        finished = true;
        clearInterval(timer);
        try {
            speechSynthesis.removeEventListener('voiceschanged', onChange);
        } catch (e) {
            /* 忽略 */
        }
        cb(voices);
    };

    const onChange = () => {
        const voices = getVoices();
        if (voices.length) finish(voices);
    };

    const timer = window.setInterval(() => {
        tries++;
        const voices = getVoices();
        if (voices.length) finish(voices);
        else if (tries > 26) finish([]);
    }, 150);

    try {
        speechSynthesis.addEventListener('voiceschanged', onChange);
    } catch (e) {
        /* 忽略 */
    }
}
