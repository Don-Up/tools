import { MarkdownView, Notice, Plugin } from 'obsidian';
import { EditorView } from '@codemirror/view';
import { DEFAULT_SETTINGS, ReadAloudSettings } from './settings';
import { prepareText, detectLang } from './text';
import { SpeechEngine } from './speech';
import { EdgeTtsEngine } from './edgeTts';
import { WordTracker } from './wordTracker';
import { WordOverlay } from './overlay';
import { HoverRange, hoverExtension, paragraphRange, setHoverRange } from './hover';
import { ReadAloudSettingTab } from './settingsTab';

export default class ReadAloudPlugin extends Plugin {
    settings: ReadAloudSettings = { ...DEFAULT_SETTINGS };

    private engine = new SpeechEngine();
    private edge = new EdgeTtsEngine();
    private tracker = new WordTracker();
    private overlay = new WordOverlay();

    private editorHover: { range: HoverRange; text: string } | null = null;
    private editorHoverKey = '';
    private lastEditorView: EditorView | null = null;
    private readingHover: { el: HTMLElement; text: string } | null = null;
    private hoverOwner: 'editor' | 'reading' | null = null;

    private rightClickConsumed = false;
    private edgeErrorShown = false;
    private rafPending = false;
    private lastMouseEvent: MouseEvent | null = null;
    private editorRafPending = false;
    private lastEditorEvent: { event: MouseEvent; view: EditorView } | null = null;

    async onload() {
        await this.loadSettings();
        this.applyHighlightStyle();

        this.registerEditorExtension(
            hoverExtension(
                (event, view) => this.onEditorMouseMove(event, view),
                (view) => this.setEditorHover(null, view)
            )
        );

        // 语音引擎的事件 → 单词跟踪
        this.engine.onStart = () => this.tracker.onUtteranceStart();
        this.engine.onWord = (e) => this.tracker.onBoundary(e.charIndex, e.charName);
        this.engine.onEnd = () => {
            this.tracker.stop();
            this.overlay.hide();
        };
        this.tracker.onWord = (w) => {
            if (!this.settings.showCurrentWord || !w) {
                this.overlay.hide();
                return;
            }
            this.overlay.show(w);
        };

        // Edge 云端语音:它自己就带词边界,直接照着显示,不用估算
        this.edge.onWord = (e) => {
            if (!this.settings.showCurrentWord || !e.text) {
                this.overlay.hide();
                return;
            }
            this.overlay.show(e.text);
        };
        this.edge.onEnd = () => {
            this.overlay.hide();
        };
        this.edge.onError = (msg) => {
            this.overlay.hide();
            this.edgeErrorShown = true;
            new Notice(`Edge 语音:${msg}`);
        };

        this.addCommand({
            id: 'read',
            name: '朗读选中文字(没有选区就读鼠标所在的那一段)',
            hotkeys: [{ modifiers: ['Alt'], key: '2' }],
            callback: () => this.read(),
        });
        this.addCommand({
            id: 'stop',
            name: '停止朗读',
            hotkeys: [{ modifiers: ['Ctrl'], key: '.' }],
            callback: () => this.stop(),
        });

        // 空格停止(只在没有输入焦点的时候)
        this.registerDomEvent(document, 'keydown', (e) => this.onKeyDown(e));
        // 鼠标中键/右键当朗读键
        this.registerDomEvent(document, 'mousedown', (e) => this.onMouseDown(e));
        this.registerDomEvent(document, 'contextmenu', (e) => this.onContextMenu(e));
        // 阅读模式的悬浮高亮
        this.registerDomEvent(document, 'mousemove', (e) => this.onDocMouseMove(e));
        this.registerDomEvent(document, 'mouseleave', () => this.clearReadingHover());

        this.addSettingTab(new ReadAloudSettingTab(this.app, this));
    }

    onunload() {
        this.stop();
        this.overlay.destroy();
        document.body.style.removeProperty('--read-aloud-hover-bg');
    }

    // ---------- 设置 ----------

    async loadSettings() {
        const raw: any = (await this.loadData()) || {};

        // 老版本只有一个 edgeVoice 音色,迁移成两个角色:
        // 中文音色归中文角色,英文音色归英文角色,速度/音调/音量两边都继承原来的。
        if (!raw.edgeEnglish || !raw.edgeChinese) {
            const old = String(raw.edgeVoice || '');
            const zh = /^zh/i.test(old) ? old : DEFAULT_SETTINGS.edgeChinese.voice;
            const en = /^en/i.test(old) ? old : DEFAULT_SETTINGS.edgeEnglish.voice;
            const rate = typeof raw.rate === 'number' ? raw.rate : DEFAULT_SETTINGS.edgeEnglish.rate;
            const pitch = typeof raw.pitch === 'number' ? raw.pitch : DEFAULT_SETTINGS.edgeEnglish.pitch;
            const volume = typeof raw.volume === 'number' ? raw.volume : DEFAULT_SETTINGS.edgeEnglish.volume;
            raw.edgeEnglish = { voice: en, rate, pitch, volume };
            raw.edgeChinese = { voice: zh, rate, pitch, volume };
            delete raw.edgeVoice;
        }

        this.settings = Object.assign({}, DEFAULT_SETTINGS, raw);
        // 角色是嵌套对象,浅拷贝合并不了,得单独合
        this.settings.edgeEnglish = Object.assign({}, DEFAULT_SETTINGS.edgeEnglish, raw.edgeEnglish);
        this.settings.edgeChinese = Object.assign({}, DEFAULT_SETTINGS.edgeChinese, raw.edgeChinese);
        this.applyHighlightStyle();
    }

    async saveSettings() {
        await this.saveData(this.settings);
        this.applyHighlightStyle();
    }

    applyHighlightStyle() {
        document.body.style.setProperty(
            '--read-aloud-hover-bg',
            hexToRgba(this.settings.highlightColor, this.settings.highlightOpacity)
        );
    }

    // ---------- 悬浮高亮 ----------

    private onEditorMouseMove(event: MouseEvent, view: EditorView) {
        // mousemove 一秒钟能来几十次,攒到下一帧再算,不然长文档会卡
        this.lastEditorEvent = { event, view };
        if (this.editorRafPending) return;
        this.editorRafPending = true;
        requestAnimationFrame(() => {
            this.editorRafPending = false;
            const e = this.lastEditorEvent;
            if (e) this.handleEditorMouseMove(e.event, e.view);
        });
    }

    private handleEditorMouseMove(event: MouseEvent, view: EditorView) {
        this.lastEditorView = view;
        if (!this.settings.hoverSelect) {
            this.setEditorHover(null, view);
            return;
        }
        const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
        if (pos === null || pos === undefined) {
            this.setEditorHover(null, view);
            return;
        }
        this.setEditorHover(paragraphRange(view.state, pos), view);
    }

    private setEditorHover(range: HoverRange | null, view: EditorView) {
        const key = range ? `${range.from}:${range.to}` : '';
        if (key === this.editorHoverKey && this.lastEditorView === view) return;
        this.editorHoverKey = key;
        this.lastEditorView = view;
        this.editorHover = range
            ? { range, text: view.state.doc.sliceString(range.from, range.to) }
            : null;
        this.hoverOwner = range ? 'editor' : this.hoverOwner === 'editor' ? null : this.hoverOwner;
        view.dispatch({ effects: setHoverRange.of(range) });
        if (range) this.clearReadingHover();
    }

    private clearEditorHover() {
        this.editorHover = null;
        this.editorHoverKey = '';
        if (this.hoverOwner === 'editor') this.hoverOwner = null;
        const view = this.lastEditorView;
        if (view && view.dom && view.dom.isConnected) {
            try {
                view.dispatch({ effects: setHoverRange.of(null) });
            } catch (e) {
                /* 忽略 */
            }
        }
    }

    private onDocMouseMove(e: MouseEvent) {
        this.lastMouseEvent = e;
        if (this.rafPending) return;
        this.rafPending = true;
        requestAnimationFrame(() => {
            this.rafPending = false;
            const ev = this.lastMouseEvent;
            if (ev) this.handleDocMouseMove(ev);
        });
    }

    private handleDocMouseMove(e: MouseEvent) {
        const target = e.target as HTMLElement | null;
        if (!target || typeof target.closest !== 'function') return;
        const preview = target.closest('.markdown-preview-view');
        if (!preview || !this.settings.hoverSelect) {
            this.clearReadingHover();
            return;
        }
        const el = target.closest(
            'p, li, h1, h2, h3, h4, h5, h6, blockquote, pre, td, th, figcaption'
        ) as HTMLElement | null;
        if (!el || !preview.contains(el)) {
            this.clearReadingHover();
            return;
        }
        this.setReadingHover(el);
    }

    private setReadingHover(el: HTMLElement) {
        if (this.readingHover && this.readingHover.el === el) return;
        this.clearReadingHover();
        this.readingHover = { el, text: el.textContent || '' };
        this.hoverOwner = 'reading';
        el.classList.add('read-aloud-hover');
        this.clearEditorHover();
    }

    private clearReadingHover() {
        if (this.readingHover) {
            this.readingHover.el.classList.remove('read-aloud-hover');
            this.readingHover = null;
        }
        if (this.hoverOwner === 'reading') this.hoverOwner = null;
    }

    private currentHover(): { text: string; plain: boolean } | null {
        if (this.hoverOwner === 'editor' && this.editorHover) {
            return { text: this.editorHover.text, plain: false };
        }
        if (this.hoverOwner === 'reading' && this.readingHover) {
            return { text: this.readingHover.text, plain: true };
        }
        return null;
    }

    // ---------- 朗读 ----------

    private isReadingMode(view: MarkdownView): boolean {
        try {
            const anyView = view as any;
            if (typeof anyView.getMode === 'function') return anyView.getMode() === 'preview';
        } catch (e) {
            /* 忽略 */
        }
        return !!view.contentEl.querySelector('.markdown-preview-view');
    }

    private getSelectionText(view: MarkdownView): { text: string; plain: boolean } | null {
        if (this.isReadingMode(view)) {
            const sel = window.getSelection();
            const t = sel ? sel.toString().trim() : '';
            return t ? { text: t, plain: true } : null;
        }
        const t = (view.editor.getSelection() || '').trim();
        return t ? { text: t, plain: false } : null;
    }

    // 用户主动选中的文本优先于鼠标悬浮的那一段:
    // 选中了就读选中的,没选才读鼠标停着的那段。
    read() {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (!view) {
            new Notice('没有打开笔记');
            return;
        }
        const sel = this.getSelectionText(view);
        const hover = this.currentHover();
        const target = sel || hover;
        if (!target) {
            new Notice('先选中文字,或者把鼠标移到某一段上');
            return;
        }
        const text = prepareText(target.text, this.settings, target.plain);
        if (!text) {
            new Notice('这里没有可以朗读的内容');
            return;
        }
        this.startReading(text);
        // 念的是选中的那部分,就把选区收掉 ——
        // 下次再按朗读键,读的就是鼠标停着的那一段了。
        if (sel) this.clearSelection(view);
    }

    // 取消选区
    private clearSelection(view: MarkdownView) {
        try {
            if (this.isReadingMode(view)) {
                const s = window.getSelection();
                if (s) s.removeAllRanges();
                return;
            }
            const ed = view.editor;
            const pos = ed.getCursor('head');
            ed.setSelection(pos, pos);
        } catch (e) {
            /* 忽略 */
        }
    }

    private async startReading(text: string) {
        this.stop();

        if (this.settings.engine === 'edge') {
            this.edgeErrorShown = false;
            // 内容的第一个"有语言线索"的字是中文就用中文角色,否则用英文角色
            // (开头是标点、数字这些特殊字符就往后跳,碰到汉字或英文字母才算)
            const role = detectLang(text) === 'zh' ? this.settings.edgeChinese : this.settings.edgeEnglish;
            let ok = false;
            try {
                ok = await this.edge.speak(text, {
                    voice: role.voice || 'en-US-AvaMultilingualNeural',
                    rate: role.rate,
                    pitch: role.pitch,
                    volume: role.volume,
                });
            } catch (e) {
                ok = false;
            }
            if (!ok && !this.edgeErrorShown) {
                new Notice('Edge 语音没念起来,检查一下网络或者换个引擎试试');
            }
            return;
        }

        const ok = this.engine.speak(text, this.settings);
        if (!ok) {
            new Notice('这个环境不支持语音合成');
            return;
        }
        if (this.settings.showCurrentWord) this.tracker.start(text, this.settings.rate);
    }

    stop() {
        this.engine.stop();
        this.edge.stop();
        this.tracker.stop();
        this.overlay.hide();
    }

    // ---------- 键盘 / 鼠标 ----------

    private onKeyDown(e: KeyboardEvent) {
        if (!this.settings.spaceStops) return;
        if (e.code !== 'Space' && e.key !== ' ') return;
        if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
        const t = e.target as HTMLElement | null;
        // 正在打字的地方不管
        if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
        if (!this.engine.speaking && !this.edge.speaking) return;
        e.preventDefault();
        this.stop();
    }

    private onMouseDown(e: MouseEvent) {
        this.rightClickConsumed = false;
        const key = this.settings.mouseReadKey;
        if (key !== 'middle' && key !== 'right') return;
        const button = e.button === 1 ? 'middle' : e.button === 2 ? 'right' : null;
        if (!button || button !== key) return;
        const target = e.target as HTMLElement | null;
        if (!target || typeof target.closest !== 'function') return;
        // 只在笔记区域接管
        if (!target.closest('.workspace-leaf-content')) return;
        // 输入框里不接管
        if (target.closest('input, textarea, [contenteditable="true"]')) return;
        // 右键:只有当前真的有高亮段落才接管(和扩展一个规矩)
        if (button === 'right' && !this.currentHover()) return;
        e.preventDefault();
        if (button === 'right') this.rightClickConsumed = true;
        this.read();
    }

    private onContextMenu(e: MouseEvent) {
        if (this.rightClickConsumed) {
            e.preventDefault();
            this.rightClickConsumed = false;
        }
    }
}

function hexToRgba(hex: string, alpha: number): string {
    let h = String(hex || '#4a7c59').trim();
    if (h[0] === '#') h = h.slice(1);
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    const n = parseInt(h, 16);
    if (isNaN(n)) return 'rgba(74,124,89,0.5)';
    const r = (n >> 16) & 255;
    const g = (n >> 8) & 255;
    const b = n & 255;
    return `rgba(${r},${g},${b},${Math.min(1, Math.max(0, Number(alpha) || 0))})`;
}
