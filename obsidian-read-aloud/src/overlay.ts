// 视口正中间显示当前念到的单词。
// 用 popover(top layer)挂上去,免得被 Obsidian 自己的层叠上下文盖住或者带偏。
const OVERLAY_ID = 'read-aloud-word-overlay';

export class WordOverlay {
    private el: HTMLElement | null = null;
    private shown = '';
    private popoverOk: boolean | null = null;
    private popoverOpen = false;

    private ensure(): HTMLElement | null {
        if (this.el && this.el.isConnected) return this.el;
        const el = document.createElement('div');
        el.id = OVERLAY_ID;
        el.className = 'read-aloud-word-overlay';
        if (this.popoverSupported()) {
            try {
                el.setAttribute('popover', 'manual');
            } catch (e) {
                this.popoverOk = false;
            }
        }
        if (!el.hasAttribute('popover')) {
            el.style.setProperty('display', 'none', 'important');
        }
        document.body.appendChild(el);
        this.el = el;
        this.popoverOpen = false;
        return el;
    }

    private popoverSupported(): boolean {
        if (this.popoverOk === null) {
            try {
                this.popoverOk = typeof HTMLElement !== 'undefined' && 'popover' in HTMLElement.prototype;
            } catch (e) {
                this.popoverOk = false;
            }
        }
        return this.popoverOk;
    }

    private usesPopover(): boolean {
        return !!(this.el && this.el.hasAttribute('popover'));
    }

    private isOpen(): boolean {
        if (!this.el) return false;
        try {
            return this.el.matches(':popover-open');
        } catch (e) {
            return this.popoverOpen;
        }
    }

    show(text: string) {
        const el = this.ensure();
        if (!el) return;
        if (text === this.shown && el.textContent === text) return;
        el.textContent = text;
        this.shown = text;
        if (this.usesPopover()) {
            try {
                if (!this.isOpen()) el.showPopover();
                this.popoverOpen = true;
                return;
            } catch (e) {
                this.popoverOk = false;
                this.popoverOpen = false;
                try {
                    el.removeAttribute('popover');
                } catch (e2) {
                    /* 忽略 */
                }
                el.style.setProperty('display', 'block', 'important');
                return;
            }
        }
        el.style.setProperty('display', 'block', 'important');
    }

    hide() {
        if (this.el) {
            if (this.usesPopover()) {
                try {
                    if (this.isOpen()) this.el.hidePopover();
                } catch (e) {
                    /* 忽略 */
                }
                this.popoverOpen = false;
            } else {
                this.el.style.setProperty('display', 'none', 'important');
            }
        }
        this.shown = '';
    }

    destroy() {
        this.hide();
        if (this.el) {
            this.el.remove();
            this.el = null;
        }
    }
}
