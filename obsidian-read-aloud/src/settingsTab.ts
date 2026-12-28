import { App, PluginSettingTab, Setting } from 'obsidian';
import ReadAloudPlugin from './main';
import { loadVoices } from './voices';
import { EdgeVoice, loadEdgeVoices } from './edgeTts';
import { TtsRole } from './settings';

export class ReadAloudSettingTab extends PluginSettingTab {
    plugin: ReadAloudPlugin;

    constructor(app: App, plugin: ReadAloudPlugin) {
        super(app, plugin);
        this.plugin = plugin;
    }

    display() {
        const { containerEl } = this;
        containerEl.empty();

        containerEl.createEl('h3', { text: '语音引擎' });

        new Setting(containerEl)
            .setName('用哪个引擎')
            .setDesc('系统语音:用操作系统装好的那批音色,离线也能用。Edge 云端语音:微软 Edge 朗读用的那套接口,音色多得多,需要联网。')
            .addDropdown((dd) => {
                dd.addOption('system', '系统语音(离线)');
                dd.addOption('edge', 'Edge 云端语音(音色多,需要联网)');
                dd.setValue(this.plugin.settings.engine);
                dd.onChange(async (v) => {
                    this.plugin.settings.engine = v === 'edge' ? 'edge' : 'system';
                    await this.plugin.saveSettings();
                    // 换引擎之后下面要显示的东西不一样了,重画一遍
                    this.display();
                });
            });

        if (this.plugin.settings.engine === 'edge') {
            this.addRole(containerEl, '英文角色', '内容开头(跳过标点、数字这些特殊字符)第一个是英文字母时,用这一套参数念。', this.plugin.settings.edgeEnglish);
            this.addRole(containerEl, '中文角色', '内容开头(跳过标点、数字这些特殊字符)第一个是汉字时,自动换成这一套参数念。', this.plugin.settings.edgeChinese);
        } else {
            this.addSystemVoiceSetting(containerEl);
            this.addProsody(containerEl, this.plugin.settings);
        }

        containerEl.createEl('h3', { text: '悬浮' });

        new Setting(containerEl)
            .setName('鼠标悬浮自动高亮段落')
            .setDesc('鼠标移到哪一段,哪一段就高亮;朗读键直接读这一段。不动光标和选区。')
            .addToggle((t) =>
                t.setValue(this.plugin.settings.hoverSelect).onChange(async (v) => {
                    this.plugin.settings.hoverSelect = v;
                    await this.plugin.saveSettings();
                })
            );

        new Setting(containerEl).setName('高亮色').addColorPicker((c) =>
            c.setValue(this.plugin.settings.highlightColor).onChange(async (v) => {
                this.plugin.settings.highlightColor = v;
                await this.plugin.saveSettings();
            })
        );

        new Setting(containerEl)
            .setName('高亮深浅')
            .setDesc('越大越浓')
            .addSlider((s) => {
                s.setLimits(0.05, 1, 0.05)
                    .setValue(this.plugin.settings.highlightOpacity)
                    .setDynamicTooltip()
                    .onChange(async (v) => {
                        this.plugin.settings.highlightOpacity = v;
                        await this.plugin.saveSettings();
                    });
            });

        new Setting(containerEl)
            .setName('鼠标朗读键')
            .setDesc('中键任何时候都能读;右键只在鼠标停在某一段(有高亮)时才接管右键菜单')
            .addDropdown((dd) => {
                dd.addOption('middle', '鼠标中键');
                dd.addOption('right', '鼠标右键');
                dd.addOption('none', '不接管鼠标');
                dd.setValue(this.plugin.settings.mouseReadKey);
                dd.onChange(async (v) => {
                    this.plugin.settings.mouseReadKey = v;
                    await this.plugin.saveSettings();
                });
            });

        containerEl.createEl('h3', { text: '朗读' });

        new Setting(containerEl)
            .setName('过滤中文')
            .setDesc('朗读前把中文、中文标点和全角字符去掉,只念英文/数字')
            .addToggle((t) =>
                t.setValue(this.plugin.settings.filterChinese).onChange(async (v) => {
                    this.plugin.settings.filterChinese = v;
                    await this.plugin.saveSettings();
                })
            );

        new Setting(containerEl)
            .setName('过滤字符')
            .setDesc('朗读前把这些字符替换成空字符(不念)。多个字符用英文逗号分开,例如:#,*,|。留空就是不过滤。')
            .addText((t) =>
                t.setPlaceholder('#,*,|')
                    .setValue(this.plugin.settings.filterChars)
                    .onChange(async (v) => {
                        this.plugin.settings.filterChars = v;
                        await this.plugin.saveSettings();
                    })
            );

        new Setting(containerEl)
            .setName('替换字符')
            .setDesc('朗读前把某些字符换成别的字符。多条规则用英文逗号分开,规则里"要替换的"和"换成什么"用下划线隔开,例如://_*, &&_^ 表示把所有 // 换成 *、把所有 && 换成 ^。想替换的就是下划线时可以用 =>,例如:_=>, &=>^。留空就是不替换。')
            .addText((t) =>
                t.setPlaceholder('//_*, &&_^')
                    .setValue(this.plugin.settings.replaceChars)
                    .onChange(async (v) => {
                        this.plugin.settings.replaceChars = v;
                        await this.plugin.saveSettings();
                    })
            );

        new Setting(containerEl)
            .setName('复读')
            .setDesc('按英文句号/问号/感叹号/分号断句,每个句子念两遍')
            .addToggle((t) =>
                t.setValue(this.plugin.settings.doubleSentence).onChange(async (v) => {
                    this.plugin.settings.doubleSentence = v;
                    await this.plugin.saveSettings();
                })
            );

        new Setting(containerEl)
            .setName('朗读时显示当前单词')
            .setDesc('屏幕正中间浮出当前念到的单词。')
            .addToggle((t) =>
                t.setValue(this.plugin.settings.showCurrentWord).onChange(async (v) => {
                    this.plugin.settings.showCurrentWord = v;
                    await this.plugin.saveSettings();
                })
            );

        new Setting(containerEl)
            .setName('空格键停止朗读')
            .setDesc('正在朗读时按空格停掉。正在打字的地方(输入框、编辑器)不受影响。')
            .addToggle((t) =>
                t.setValue(this.plugin.settings.spaceStops).onChange(async (v) => {
                    this.plugin.settings.spaceStops = v;
                    await this.plugin.saveSettings();
                })
            );
    }

    // ---------- 系统语音 ----------

    private addSystemVoiceSetting(containerEl: HTMLElement) {
        new Setting(containerEl).setName('语音').setDesc('用系统里装好的那批语音朗读').addDropdown(async (dd) => {
            const fill = (voices: SpeechSynthesisVoice[]) => {
                // 面板被关掉了就别再往里塞东西
                if (!dd.selectEl.isConnected) return;
                dd.selectEl.empty();
                dd.addOption('', '默认');
                for (const v of voices) {
                    dd.addOption(v.name, v.lang ? `${v.name} (${v.lang})` : v.name);
                }
                dd.setValue(this.plugin.settings.voiceName);
                if (!voices.length) {
                    dd.selectEl.createEl('option', {
                        value: '__none__',
                        text: '系统里一个语音都没有',
                    });
                    dd.selectEl.value = '__none__';
                }
            };
            // 语音列表是异步才来的,别同步读一次就完事
            loadVoices((voices) => fill(voices));
            dd.onChange(async (val) => {
                if (val === '__none__') return;
                this.plugin.settings.voiceName = val;
                await this.plugin.saveSettings();
            });
        });
    }

    // ---------- Edge 角色 ----------

    private addRole(containerEl: HTMLElement, title: string, desc: string, role: TtsRole) {
        containerEl.createEl('h4', { text: title });

        new Setting(containerEl)
            .setName('音色')
            .setDesc(desc)
            .addDropdown((dd) => {
                dd.addOption('', '加载中…');
                dd.setValue(role.voice);

                const fill = (voices: EdgeVoice[] | null, err: string | null) => {
                    if (!dd.selectEl.isConnected) return;
                    dd.selectEl.empty();
                    if (err) {
                        dd.addOption('__error__', `拿不到音色列表:${err}`);
                        dd.selectEl.value = '__error__';
                        return;
                    }
                    if (!voices || !voices.length) {
                        dd.addOption('__empty__', '一个音色都没有');
                        dd.selectEl.value = '__empty__';
                        return;
                    }
                    // 按语言分组,同一个语言里排在一起好找
                    const sorted = voices.slice().sort((a, b) => {
                        if (a.locale === b.locale) return a.shortName.localeCompare(b.shortName);
                        return a.locale.localeCompare(b.locale);
                    });
                    const byLocale = new Map<string, EdgeVoice[]>();
                    for (const v of sorted) {
                        const arr = byLocale.get(v.locale) || [];
                        arr.push(v);
                        byLocale.set(v.locale, arr);
                    }
                    for (const [locale, list] of byLocale) {
                        const og = dd.selectEl.createEl('optgroup', { attr: { label: locale } });
                        for (const v of list) {
                            og.createEl('option', {
                                value: v.shortName,
                                text: `${v.shortName} (${v.gender === 'Female' ? '女' : v.gender === 'Male' ? '男' : v.gender})`,
                            });
                        }
                    }
                    const exists = role.voice && !!dd.selectEl.querySelector(`option[value="${role.voice}"]`);
                    dd.setValue(exists ? role.voice : sorted[0].shortName);
                };

                loadEdgeVoices(fill);
                dd.onChange(async (val) => {
                    if (!val || val.startsWith('__')) return;
                    role.voice = val;
                    await this.plugin.saveSettings();
                });
            });

        this.addProsody(containerEl, role);
    }

    // ---------- 速度 / 音调 / 音量 ----------

    private addProsody(containerEl: HTMLElement, target: { rate: number; pitch: number; volume: number }) {
        new Setting(containerEl)
            .setName('速度')
            .setDesc('念得快慢')
            .addSlider((s) => {
                s.setLimits(0.5, 2, 0.1)
                    .setValue(target.rate)
                    .setDynamicTooltip()
                    .onChange(async (v) => {
                        target.rate = v;
                        await this.plugin.saveSettings();
                    });
            });

        new Setting(containerEl)
            .setName('音调')
            .setDesc('声音高低')
            .addSlider((s) => {
                s.setLimits(0.5, 1.5, 0.1)
                    .setValue(target.pitch)
                    .setDynamicTooltip()
                    .onChange(async (v) => {
                        target.pitch = v;
                        await this.plugin.saveSettings();
                    });
            });

        new Setting(containerEl)
            .setName('音量')
            .addSlider((s) => {
                s.setLimits(0, 1, 0.05)
                    .setValue(target.volume)
                    .setDynamicTooltip()
                    .onChange(async (v) => {
                        target.volume = v;
                        await this.plugin.saveSettings();
                    });
            });
    }
}
