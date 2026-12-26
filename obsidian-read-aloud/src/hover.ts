// 鼠标悬浮高亮。
//
// Live Preview(CodeMirror 6):用一个 StateField 存当前高亮的文档范围,
// 用 Decoration.mark 画出来 —— 不动编辑器的选区,光标不会被打断。
//
// 阅读模式:直接给 DOM 元素加 class。
import { EditorState, Extension, RangeSetBuilder, StateEffect, StateField } from '@codemirror/state';
import { Decoration, EditorView } from '@codemirror/view';

export interface HoverRange {
    from: number;
    to: number;
}

export const setHoverRange = StateEffect.define<HoverRange | null>();

export const hoverHighlightField = StateField.define<HoverRange | null>({
    create: () => null,
    update(value, tr) {
        // 文档变了,之前记的范围就失效了,直接丢掉(不然范围会越界)
        if (tr.docChanged) return null;
        for (const eff of tr.effects) {
            if (eff.is(setHoverRange)) value = eff.value;
        }
        return value;
    },
    provide: (f) =>
        EditorView.decorations.from(f, (v) => {
            if (!v || v.from >= v.to) return Decoration.none;
            const b = new RangeSetBuilder<Decoration>();
            b.add(v.from, v.to, Decoration.mark({ class: 'read-aloud-hover' }));
            return b.finish();
        }),
});

// 新起一段块(标题/列表/引用/表格/代码块)的行,不能并进上一段
function isBlockStart(text: string): boolean {
    return /^\s*(#{1,6}\s|[-*+]\s|\d+[.)]\s|>|```|~~~|\||---\s*$|===)/.test(text);
}

// 光标位置所在的"段落"。
// 一段硬换行的 Markdown 段落由好几行组成,这里向上向下并成一段。
export function paragraphRange(state: EditorState, pos: number): HoverRange {
    const doc = state.doc;
    const line = doc.lineAt(Math.max(0, Math.min(pos, doc.length)));
    let from = line.from;
    let to = line.to;
    while (from > 0) {
        const prev = doc.lineAt(from - 1);
        if (!prev.text.trim() || isBlockStart(prev.text)) break;
        from = prev.from;
    }
    while (to < doc.length) {
        const next = doc.lineAt(to + 1);
        if (!next.text.trim() || isBlockStart(next.text)) break;
        to = next.to;
    }
    return { from, to };
}

export function hoverExtension(onMove: (event: MouseEvent, view: EditorView) => void, onLeave: (view: EditorView) => void): Extension {
    return [
        hoverHighlightField,
        EditorView.domEventHandlers({
            mousemove: (event, view) => {
                onMove(event as MouseEvent, view);
                return false;
            },
            mouseleave: (_event, view) => {
                onLeave(view);
                return false;
            },
        }),
    ];
}
