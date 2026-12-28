// 插件设置

// 一个 TTS 角色 = 一套朗读参数(音色、速度、音调、音量)
export interface TtsRole {
    voice: string;
    rate: number;
    pitch: number;
    volume: number;
}

export interface ReadAloudSettings {
    voiceName: string;          // 系统语音名
    rate: number;               // 速度(系统语音)
    pitch: number;              // 音调(系统语音)
    volume: number;             // 音量(系统语音)
    edgeEnglish: TtsRole;       // Edge 引擎:英文角色
    edgeChinese: TtsRole;       // Edge 引擎:中文角色
    engine: 'system' | 'edge';  // 用系统语音还是 Edge 云端语音
    hoverSelect: boolean;       // 鼠标悬浮自动高亮段落
    highlightColor: string;     // 高亮背景色
    highlightOpacity: number;   // 高亮不透明度
    filterChinese: boolean;     // 朗读时过滤中文
    filterChars: string;        // 朗读时要替换成空字符的字符,多个用英文逗号分开
    replaceChars: string;       // 朗读时的字符替换规则,多条用英文逗号分开,例如 //_*, &&_^
    mouseReadKey: string;       // 鼠标朗读键: 'middle' | 'right' | 'none'
    showCurrentWord: boolean;   // 视口中间显示当前英文单词
    doubleSentence: boolean;    // 复读:断句后每句念两遍
    spaceStops: boolean;        // 空格键停止朗读
}

export const DEFAULT_SETTINGS: ReadAloudSettings = {
    voiceName: '',
    rate: 1,
    pitch: 1,
    volume: 1,
    edgeEnglish: { voice: 'en-US-AvaMultilingualNeural', rate: 1, pitch: 1, volume: 1 },
    edgeChinese: { voice: 'zh-CN-XiaoxiaoNeural', rate: 1, pitch: 1, volume: 1 },
    engine: 'system',
    hoverSelect: true,
    highlightColor: '#4a7c59',
    highlightOpacity: 0.5,
    filterChinese: false,
    filterChars: '',
    replaceChars: '',
    mouseReadKey: 'middle',
    showCurrentWord: false,
    doubleSentence: false,
    spaceStops: true,
};
