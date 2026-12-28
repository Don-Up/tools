// 文本处理:去 Markdown 标记、滤中文、断句复读
import { ReadAloudSettings } from "./settings";

// 中日韩文字 + 中文标点(U+3000-303F) + 全角字符(U+FF00-FFEF) + 扩展区汉字
const CJK_RE =
    /[⺀-⿿぀-ゟ゠-ヿ㄀-ㄯ㄰-㆏ㆠ-ㆿㇰ-ㇿ㐀-䶿一-鿿豈-﫿　-〿︰-﹏＀-￯]|\u{20000}-\u{2FFFF}/gu;
// 同一个字符集,但不带 g —— 带 g 的正则用 test() 会记住 lastIndex,不能拿来反复判断
const CJK_CHAR_RE = new RegExp(CJK_RE.source, 'u');

// 单个字符是不是中文
export function isCjkChar(ch: string): boolean {
    return CJK_CHAR_RE.test(ch);
}

// 汉字/假名/谚文 —— 不含中文标点(U+3000-303F)和全角符号(U+FF00-FFEF),
// 那两类是"特殊字符",不能拿来判断内容是中文还是英文
const HAN_RE = /[⺀-⿿぀-ゟ゠-ヿ㄀-ㄯㆠ-ㆿㇰ-ㇿ㐀-䶿一-鿿豈-﫿]|\u{20000}-\u{2FFFF}/u;

// 内容是中文还是英文 —— 用来挑中文角色还是英文角色。
// 开头往往是标点、空行、数字这类"看不出语言"的字符(比如「“引号」开头、
// 「—— 破折号」开头),所以从头往后找,直到碰到第一个英文字母或者汉字:
//   碰到汉字 → 中文角色;碰到英文字母 → 英文角色;
//   一路都是符号数字 → 按英文处理。
export function detectLang(text: string): 'zh' | 'en' {
    const s = String(text || '');
    for (const ch of s) {
        if (HAN_RE.test(ch)) return 'zh';
        if (/[A-Za-z]/.test(ch)) return 'en';
    }
    return 'en';
}

// 去掉中文,只留英文/数字/常用符号
export function filterChineseText(text: string): string {    return String(text || '')
        .replace(CJK_RE, '')
        // 中文被挖掉之后会留下一堆空格和空行,顺手收一下
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

// 把设置里填的过滤字符(英文逗号分开)全部替换成空字符。
// 不用正则,免得用户填的 [ ] \ 这类字符被当成正则语法。
export function removeFilterChars(text: string, list: string): string {
    let t = String(text || '');
    const items = String(list || '')
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
    for (const item of items) {
        t = t.split(item).join('');
    }
    return t;
}

// 解析「字符替换」设置。
// 多条规则用英文逗号分开,每条规则里"要替换的"和"换成什么"用下划线隔开:
//   //_*, &&_^   →  把所有 // 换成 *,把所有 && 换成 ^
// 下划线不好写(比如想替换的就是下划线)时,可以用 => :
//   _=>, &=>^
// 不用正则,免得用户填的 [ ] \ 这类字符被当成正则语法。
export interface ReplaceRule {
    from: string;
    to: string;
}

export function parseReplaceRules(spec: string): ReplaceRule[] {
    const rules: ReplaceRule[] = [];
    for (const raw of String(spec || '').split(',')) {
        // 只去掉前面的空格,后面的空格可能是要替换成的字符,不能丢
        const item = raw.replace(/^\s+/, '');
        if (!item) continue;
        let from = '';
        let to = '';
        const arrow = item.indexOf('=>');
        if (arrow > 0) {
            from = item.slice(0, arrow).replace(/\s+$/, '');
            to = item.slice(arrow + 2);
        } else {
            const u = item.indexOf('_');
            if (u > 0) {
                from = item.slice(0, u).replace(/\s+$/, '');
                to = item.slice(u + 1);
            }
        }
        if (!from) continue; // 没写清楚要替换什么,这条跳过
        rules.push({ from, to });
    }
    return rules;
}

// 按规则做替换,按填的先后顺序一条一条来。
// 用 split/join 做字面替换,用户填的字符不会被当成正则。
export function applyReplacements(text: string, rules: ReplaceRule[]): string {
    let t = String(text || '');
    for (const r of rules) {
        if (!r.from) continue;
        t = t.split(r.from).join(r.to);
    }
    return t;
}

// 以英文句号/问号/感叹号/分号切句。
// 这些标点后面必须紧跟空白、或者已经到文本末尾了,才算句末 ——
// 这样 "3.14" 里的点不会被误当成句号("Dr." 这种缩写还是会切,无所谓)。
export function splitSentences(text: string): string[] {
    const s = String(text || '');
    const parts: string[] = [];
    let start = 0;
    for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (ch !== '.' && ch !== '?' && ch !== '!' && ch !== ';') continue;
        const next = s[i + 1];
        if (next !== undefined && !/\s/.test(next)) continue; // 后面不是空白,不是句末
        const piece = s.slice(start, i + 1).trim();
        if (piece) parts.push(piece);
        let j = i + 1;
        while (j < s.length && /\s/.test(s[j])) j++;
        start = j;
        i = j - 1; // for 循环自己会再 +1
    }
    const tail = s.slice(start).trim();
    if (tail) parts.push(tail);
    return parts;
}

// 复读:每个句子念两遍,拼成一段连续的文本
export function repeatSentences(text: string): string {
    const parts = splitSentences(text);
    if (!parts.length) return String(text || '').trim();
    return parts.map((p) => p + ' ' + p).join(' ');
}

// 把 Markdown 源码变成"念出来像人话"的纯文本。
// 阅读模式拿到的本来就是渲染后的文字,不用走这个。
export function stripMarkdown(md: string): string {
    let t = String(md || '');
    t = t.replace(/<!--[\s\S]*?-->/g, ' ');      // 注释
    t = t.replace(/%%[\s\S]*?%%/g, ' ');          // 高亮注释
    t = t.replace(/```[\s\S]*?```/g, ' ');        // 代码块
    t = t.replace(/`([^`]*)`/g, '$1');            // 行内代码
    t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');  // 图片
    t = t.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1'); // 链接
    t = t.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2'); // 别名链接
    t = t.replace(/\[\[([^\]]+)\]\]/g, '$1');     // wiki 链接
    t = t.replace(/==([^=]+)==/g, '$1');          // 高亮
    t = t.replace(/~~([^~]+)~~/g, '$1');          // 删除线
    t = t.replace(/\*\*([^*]+)\*\*/g, '$1');       // 粗体
    t = t.replace(/(^|[^\w*])\*([^*\n]+)\*(?!\w)/g, '$1$2');   // 斜体
    t = t.replace(/(^|[^\w_])_([^_\n]+)_(?!\w)/g, '$1$2');     // 斜体(下划线)
    t = t.replace(/^\s{0,3}>\s?/gm, '');          // 引用
    t = t.replace(/^\s{0,3}#{1,6}\s+/gm, '');      // 标题
    t = t.replace(/^\s*([-*+]|\d+[.)])\s+/gm, ''); // 列表
    t = t.replace(/^\s*([-*_]\s*){3,}$/gm, ' ');   // 分隔线
    t = t.replace(/^\s*\|(.+)\|\s*$/gm, (_m, inner: string) => ' ' + inner.split('|').join(', ') + ' '); // 表格行
    t = t.replace(/\[\^[^\]]+\]/g, ' ');           // 脚注
    t = t.replace(/\s+/g, ' ').trim();
    return t;
}

// 拿到真正要念的文本:去标记 → 滤中文 → 滤自定义字符 → 字符替换 → 断句复读
export function prepareText(raw: string, s: ReadAloudSettings, isPlain = false): string {
    let t = isPlain ? String(raw || '').replace(/\s+/g, ' ').trim() : stripMarkdown(raw);
    if (!t) return '';
    if (s.filterChinese) t = filterChineseText(t);
    if (s.filterChars) t = removeFilterChars(t, s.filterChars);
    if (s.replaceChars) t = applyReplacements(t, parseReplaceRules(s.replaceChars));
    if (!t) return '';
    if (s.doubleSentence) t = repeatSentences(t);
    return t;
}
