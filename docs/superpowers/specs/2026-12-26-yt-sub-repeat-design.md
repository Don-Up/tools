# YT Sub Repeat — YouTube 字幕分句复读扩展（设计）

**目标：** 做一个新的浏览器扩展（MV3，Chrome/Edge），在 YouTube 播放页把当前字幕按标点切成"分句"，**每段分句自动回退重播两遍**——不是 TTS 念字幕文字，而是把**视频原声**倒回去重听。

例：字幕 `I'm lilei, what's your name?` → 切成 `I'm lilei,` 和 `what's your name?` 两段，每段播两遍，实际听到的是：

> I'm lilei, → *（倒回）* → I'm lilei, → what's your name? → *（倒回）* → what's your name?

画面也会跟着倒回那句话的开头（就是普通的 `currentTime` 跳转），字幕由 YouTube 自己重新渲染。

---

## 与已确认的决策

| 问题 | 答案 |
| --- | --- |
| 复读方式 | **原声复读**：播到分句末尾，把 `video.currentTime` 拨回该分句开头重播 |
| 切分单位 | 标点级分句，最小单位 = 一个标点 |
| 切分标点 | `;` `:` `—` `.` `?` `!` + 中文全角 `；：。？！` 和 `…`；**逗号默认不算边界**，由开关决定（默认关，打开后 `,` `，` 也算） |
| 每段遍数 | **总播放 2 遍**（可调 2~5，默认 2；即"听两遍"而不是"额外重复两次"） |
| 开关 | popup 全局开关 + 快捷键 `Alt+R` |
| 标签页在后台 | **只在前台复读**（后台定时器被浏览器降频，准不了；回到前台自动恢复） |
| 人工字幕（无逐词时间） | **接受估算**：切分点按字符位置线性插值，误差约 100~300ms，偶尔切在词中间 |
| 代码基础 | **全新插件**，不复用 `yt-sub-color` 的代码 |

---

## 文件结构

```
yt-sub-repeat/
├── manifest.json    # MV3
├── background.js    # service worker：替内容脚本发跨域请求
├── content.js       # 隔离世界：存储、复读引擎、popup 数据源
├── page-hook.js     # MAIN 世界：读 YouTube 播放器数据
├── lib/             # 纯逻辑，能脱离浏览器测
│   ├── timedtext.js          # timedtext/json3/srv3/srv1 解析
│   ├── caption-split.js      # cue → 分句
│   ├── replay-state.js       # 复读状态机
│   ├── track-match.js        # 字幕轨匹配
│   └── caption-observer.js   # 屏幕字幕观察（兜底模式）
├── popup.html
├── popup.css
├── popup.js
└── README.md        # 加载方式 + 使用说明
```

放在仓库根目录，与 `yt-sub-color/`、`edge-read-aloud/` 平级。

> 注意：本仓库里**没有**现成的 timedtext/json3 抓取代码（`youtube-subtitle-panel` 只有设计文档，代码没进仓库），所以取字幕这一层是全新写的。可以参考那个 spec 里的 URL 拼法，但不要假设代码已经存在。

---

## `manifest.json`

```json
{
  "manifest_version": 3,
  "name": "YT Sub Repeat",
  "version": "0.1.0",
  "description": "在 YouTube 上把字幕按标点切句，每句自动回退重播两遍。",
  "minimum_chrome_version": "111",
  "permissions": ["storage"],
  "host_permissions": ["*://*.youtube.com/*", "*://video.google.com/*"],
  "background": { "service_worker": "background.js" },
  "action": { "default_popup": "popup.html", "default_title": "YT Sub Repeat" },
  "content_scripts": [
    {
      "matches": ["*://*.youtube.com/*"],
      "js": ["page-hook.js"],
      "run_at": "document_start",
      "world": "MAIN"
    },
    {
      "matches": ["*://*.youtube.com/*"],
      "js": ["lib/caption-split.js", "lib/replay-state.js", "lib/track-match.js", "lib/timedtext.js", "lib/caption-observer.js", "content.js"],
      "run_at": "document_start"
    }
  ]
}
```

- **只在 `/watch*` 页面生效**（Shorts 不做）—— 这条限制由 `content.js` 里判断 `location.pathname` 来保证，而不是靠 manifest 的 `matches`。
  - manifest 的 `matches` 必须覆盖整个 `*.youtube.com`：首页 → 视频是 SPA 跳转，内容脚本**不会**重新注入，
    只匹配 `/watch*` 的话从首页点进视频时扩展根本不会被加载（用户必须手动刷新页面）。
- `page-hook.js` 用 `world: "MAIN"`（Chrome/Edge 111+ 支持，manifest 里用 `minimum_chrome_version` 写明）。
- `content.js` 在隔离世界，能用 `chrome.storage`，**读不到页面世界的全局变量**（见下）。
- `background.js` 是 service worker，只做一件事：**替内容脚本发跨域请求**
  （`{type:'ysr:fetch-text', url}` → `{ok, status, contentType, body}`）。
  跨源的内容脚本 fetch 会被页面同源策略挡掉，`video.google.com` 的老接口必须走这里。
  后台只允许取 `video.google.com` / `youtube.com` 这几个域 —— 别把后台变成开放代理。

---

## 数据来源：字幕轨 + 逐词时间轴

### 取播放器数据

**关键约束（已核实）：** 内容脚本跑在**隔离世界**（isolated world），和页面共享 DOM，但不共享 JS 全局变量——隔离世界里 `window.ytInitialPlayerResponse` **是 undefined**（DevTools 里能看到它，是因为 DevTools 默认在页面世界）。所以 MAIN 世界的 `page-hook.js` 是**必需的**通道，不是可选兜底。

两条通道：

1. **`page-hook.js`（MAIN 世界，主通道）**
   - 在页面上下文里轮询 `document.getElementById('movie_player')`，一旦出现就调 `getPlayerResponse()` 拿播放器响应（含 `captions`）。
   - 页面派发 `yt-navigate-finish` 时（SPA 换视频）重新取一次并推送。
   - 也监听 `window.postMessage` 的请求（content.js 可以随时问"现在的播放器响应是什么"）。
   - 用 `window.postMessage` 把结果交给 content.js，**载荷必须是字符串**（跨世界传对象会被拒）：

     ```js
     window.postMessage({ source: 'ysr-page', type: 'player-response', payload: JSON.stringify(resp) }, '*');
     ```

   - content.js 收到后校验 `event.source === window` 且 `event.origin` 是当前站点，只认自己的 `source` 标记。
   - `ytInitialPlayerResponse` 只在整页加载时存在，SPA 换视频后靠 `getPlayerResponse()` / `yt-navigate-finish`。

2. **隔离世界直接调 `document.getElementById('movie_player').getPlayerResponse()`（次要通道）**
   - 元素上的 DOM 方法，调用时在页面世界执行；返回的普通对象在隔离世界里读属性没问题（跨上下文只影响对象身份，不影响属性读取）。
   - 拿不到就靠通道 1。

两条都拿不到时，每 1 秒重试一次，最多 10 秒，然后放弃并在 popup 里显示"取不到播放器数据"。

### 取字幕轨清单

从播放器响应的 `captions.playerCaptionsTracklistRenderer.captionTracks` 读，每条轨有：

| 字段 | 用途 |
| --- | --- |
| `vssId` | 唯一标识，存进设置 |
| `languageCode` | 语言 |
| `name.simpleText` | 显示名（如 `English (auto-generated)`） |
| `baseUrl` | 拉字幕用的签名地址 |

### 取 cue 和逐词时间轴

用 `baseUrl` 加上 `fmt=json3` 拉 JSON：

```js
const u = new URL(baseUrl);
u.searchParams.set('fmt', 'json3');
const res = await fetch(u.toString(), { credentials: 'same-origin' });
```

**格式要能换着试。** timedtext 接口对格式很挑，同一个时刻可能只认其中一种，
而且失败时经常是 **HTTP 200 但 body 是空的**（签名过期、限流、格式不被接受）。
所以依次尝试：

1. `fmt=json3`
2. `fmt=srv3`（XML，`<p t d>` + `<s t d>`，带逐词时间）
3. `baseUrl` 自带的格式（YouTube 给的 `baseUrl` 通常已经带了 `fmt=srv3`）
4. 兜底：不用签名的老地址 `https://www.youtube.com/api/timedtext?v=<视频id>&lang=<语言码>&fmt=json3`
   （自动字幕再加 `&kind=asr`）
5. **新签名**：自己调 inner-tube 的 `youtubei/v1/player` 再要一份播放器响应，
   拿里面**新签名**的字幕地址（页面手里那份的签名可能已经过期/被换掉）。
   页面把自己的 `INNERTUBE_API_KEY` / `INNERTUBE_CLIENT_VERSION` 交给内容脚本；
   WEB 客户端不灵就换 ANDROID 客户端（它一般不要求 poToken，字幕链接常常不带签名）。
   **只认跟原来那条同一条轨的** —— 先按 `vssId` 对，再按语言码对。取第一条能解析的
   会拿到别的语言的字幕，切分点就跟着错的语言走了。
6. 另一个主机的老接口 `https://video.google.com/timedtext?lang=&v=`
   —— **跨源**，内容脚本里的 fetch 会被页面的同源策略挡掉，交给后台 service worker
   代拉（manifest 里加 `video.google.com` 的 host 权限）。
7. 最后退到**屏幕字幕兜底**（见下）

失败时把每一条地址的实际情况（状态码、是否跳转、content-type、长度、内容开头）
汇总进报错信息里 —— 用户把报错贴回来就能定位是哪一层出的问题。

请求要**带 cookie**（`credentials: 'same-origin'`）——不带的话有些视频会返回 200 + 空 body。

解析放在 `lib/timedtext.js`（纯函数，能脱离浏览器测）：

- `parseJson3(data)` —— JSON。事件结束时间：优先 `dDurationMs`，缺失就用下一个事件的 `tStartMs`。
- `parseSrv3(xml)` —— XML。`<p>` 装一条字幕，`<s>` 装一个词（`<s t>` 是词的绝对开始时间，`<s d>` 是时长）。
- `parseSrv1(xml)` —— XML。`<text start dur>` 装一条字幕，秒为单位，没有逐词时间（交给线性插值）。
- `parseTimedtextBody(body)` —— body 是 JSON 走 json3，是 XML 走 XML；空 body 返回空数组，不抛异常。

- `tOffsetMs` 是**相对该事件 `tStartMs` 的偏移**（json3 格式如此）。若某个 seg 没有 `tOffsetMs`，当作 0。
- 判断"这条 cue 有没有内部时间"：所有 seg 的 `tOffsetMs` 都是 0 且只有一个 seg → 当作**没有内部时间**（人工字幕常见）。
- 翻译轨：同一个 `baseUrl` 加 `&tlang=zh-CN` 之类就是翻译后的字幕，自动选轨时要能取到（见下）。

### 拿不到的时候：屏幕字幕兜底

接口在某些网络环境下（代理、地区限制、签名策略变化）会一直返回空内容，
这时插件不能直接罢工 —— 字幕总要显示在屏幕上，**屏幕上字幕出现/被顶掉的时刻
本身就是一份时间轴**。

- 观察 `.ytp-caption-segment` 的文字，每 100ms 读一次；文字变了就是换了一句。
- 一句话从"出现"到"被下一句顶掉"之间就是一条 cue 的起止时间。
- 文字没变但变得更长（字幕窗口滚动）算同一条拉长，不算换句。
- **靠字幕窗口元素（`.ytp-caption-window`）的身份分"同一句在变长"和"换了一句"**：
  换句时 YouTube 新建一个窗口、旧的还在淡出；同一句变长时窗口不变。
  只看文字分不出来 —— `"I think"` → `"I think so"` 既是前缀扩展也是两句。
  注意别拿行元素（`.ytp-caption-segment`）的身份当依据，YouTube 每次重绘都会换掉那些 span。
- **"当前字幕是哪个窗口"的判定顺序**（`content.js` 的 `readCaption()`）：
  1. **没露过面的窗口**（元素不在 `captionSeen` 里）= 刚换上来的那句；
  2. 没有新窗口 → 还是上次那个窗口（`captionPrevHost`）→ 同一句在变长；
  3. 上次的窗口已经不在了 → 退到 DOM 顺序里最后一个。
  淡出中的旧窗口早就记进 `captionSeen` 了，所以不会被选中 ——
  这样旧句和新句不会被粘成一条，也不会在淡出期间来回跳。
  换视频、退到兜底模式时 `captionSeen` 要清空。
- 观察逻辑放在 `lib/caption-observer.js`（纯函数，能脱离浏览器测）：
  `createObserver()` / `observe(obs, text, tMs, opts)` / `resetOpen(obs)`。
  `opts` 带 `segments`（每一行的文字）和 `sameWindow`（还是上次那个窗口吗）。
- **换了窗口就算换句，文字一样也算换句** —— `"Yes."` → `"Yes."` 是两句一样的话，
  观察器不能因为"文字没变"就跳过，否则两句粘成一条、时间也对不上。
- 播放位置往回跳（插件自己的倒回、用户拖进度条）时，挂着的 cue 作废，重新观察。
- 倒回重播时同一段字幕会被重新观察到一次 —— 同文字且时间重叠的分句只留一条，
  否则遍数从头数，会变成永远复读。
- 兜底模式下用户**必须把字幕显示打开**，否则没有可观察的文字。
- 兜底模式只有 cue 级别的时间，没有逐词时间 —— 一条 cue 里的分句点按字符比例估算。

---

## 切分：cue → 分句（piece）

### 切分点

在 cue 文本里找这些字符作为分句边界（一直算边界）：

```
; : — . ? ! ；：。？！ …
```

**逗号（`,` `，`）默认不算边界**，由 popup 的「逗号也算分句」开关决定（默认关）。
打开之后逗号跟别的标点一样算边界。

- 标点**归前一段**（逗号跟着前一个分句走，重播时连逗号一起重听）。
- 连续标点（`?!`、`...`）算一个边界，不拆出空段。
- 标点后面没有文字（段尾）就不产生新段。
- 开关变了要重新切一次分句（接口模式和屏幕字幕兜底模式都要）。

**有些 `.` 不算边界**，否则会把一个词或一个数字切成两半：

- 小数、版本号 —— 前后都是数字（`3.50`、`v2.0`）。
- 缩写 —— `Dr.` `Mr.` `e.g.` `i.e.` `U.S.` 这些。缩写表只收"几乎不会出现在句末"
  的那批，`etc.` / `co.` 这种句末常见的不收（不然两句会被连成一段，切分点反而
  落在句子中间）。

### cue 内部时间 → piece 时间

先把 cue 的 seg 摊平成"字符 → 时间"的映射：

```
segCharStart[i]  = 该 seg 在 cue 全文里的起始字符下标
segCharEnd[i]    = 起始下标 + 该 seg 文本长度
segStart[i]      = cue.startMs + seg[i].offsetMs
segEnd[i]        = (i+1 < n) ? segStart[i+1] : cue.endMs
```

分句是在 **cue 全文**（`segs.map(s => s.utf8).join('')`，不 trim）上按字符下标切的，所以每个分句有一对字符下标 `[s, e)`。

**分句边界不一定落在 seg 边界上**（例如自动字幕的 seg 是 `"lilei,"`，逗号在 seg 内部）。所以两个边界都按"落在哪个 seg 里 + 在这个 seg 里的字符比例"插值：

```
timeAt(charIndex):
  找到包含该字符的 seg i（字符下标落在 [segCharStart[i], segCharEnd[i])）
  ratio = (charIndex - segCharStart[i]) / (segCharEnd[i] - segCharStart[i])
  return segStart[i] + ratio * (segEnd[i] - segStart[i])
```

于是 `piece.startMs = timeAt(s)`、`piece.endMs = timeAt(e)`。

**没有内部时间时**（人工字幕：只有一个 seg、无 offset）：整条 cue 按字符数线性插值：

```
piece.startMs = cue.startMs + cueDuration * (s / textLength)
piece.endMs   = cue.startMs + cueDuration * (e / textLength)
```

误差约 100~300ms，偶尔切在词中间——**这是接受的**（已确认）。

### 过滤

- 时长 < `minPieceSec`（默认 0.25 秒）的段**不单独重播**，直接播过去（避免"Uh-huh."这种不到一秒的小段反复倒带）。
- 算出来时间非法（`endMs <= startMs`，或与上一段重叠）的段丢弃并记一条警告。
- cue 文本里没有标点 → 整条当作一段（照样重播两遍）。

---

## 复读引擎

### 全局时间线

所有 piece 按 `startMs` 排成一条数组：

```js
{ startMs, endMs, text, plays }
// plays = 已经听完几遍（0 = 还没听完第一遍）
// 需要总共听 repeatTimes 遍 → 需要重播 repeatTimes - 1 次
```

### 主循环

- `requestAnimationFrame` 循环（前台约 16ms 精度）——主要驱动。
- 同时监听 `video` 的 `timeupdate`（约 4Hz）作为补充。
- **只在前台工作**：`document.hidden` 为真时不做倒回（后台定时器被降频到 1 秒/次，倒回会晚很多；而且用户也听不见）。回到前台立刻从当前时间继续。

每 tick：

```js
const t = video.currentTime * 1000;
if (t < lastT) { lastT = t; return; }          // 往回走了 → 交给 seeking 处理
const crossed = pieces.filter(p => lastT < p.endMs && t >= p.endMs)  // 可能多个
for (const p of crossed.sort(byEndMs)) {
  if (p.plays >= repeatTimes) continue;         // 遍数够了，继续往前
  p.plays++;
  if (p.plays < repeatTimes) {                  // 还需要再听一遍 → 倒回
    internalSeek(p.startMs);                    // 记住目标时间 + video.currentTime = p.startMs/1000
    lastT = p.startMs;
    return;                                     // 本 tick 到此为止：倒回后时间线从 p 重新开始
  }
}
lastT = t;
```

- "本 tick 到此为止"很重要：倍速播放或掉帧时，一个 tick 可能跨过两个分句的边界。先处理最早的那个并倒回，倒回后自然会重新经过后面的边界。
- 一次跨越里 `plays++` 只加在被处理的那一段上，后面的段等重新经过时再算——所以每段恰好听 `repeatTimes` 遍。

### 倒回的实现

- 视频元素：`.html5-main-video` → 退回 `#movie_player video` → 退回 `video`。
- 倒回 = `video.currentTime = p.startMs / 1000`（直接赋值，YouTube 上可靠）。
- `internalSeek(targetMs)`：记下 `pendingInternal = { targetMs, at: Date.now() }`，用于识别"这次 seek 是插件自己发起的"。

### 用户 seek 的处理

监听 `video` 的 `seeking` 事件。判断是不是插件自己倒的：

```js
const internal = pendingInternal
  && Math.abs(video.currentTime * 1000 - pendingInternal.targetMs) < 500
  && Date.now() - pendingInternal.at < 2000;
```

- **是插件自己倒的** → 只把 `lastT` 同步成新的 `currentTime`，不动任何 `plays`。
- **是用户 seek**（或 YouTube 自己的跳转：广告、清晰度切换）→ 按新位置重置：
  - `plays` 在新位置**之前**的段 → 标成"已听够"（`plays = repeatTimes`）。
  - 新位置**之后**的段 → `plays = 0`（用户往回拖想重听，这些段要重新按规则复读）。
  - 跨在新位置上的那一段 → `plays = 1`（已经听过一部分，不再倒回，避免把用户刚跳过的那截又倒回去）。
  - `lastT` = 新的 `currentTime`。

（**向后拖**的情况上面已经覆盖：往回拖时"新位置之后的段"被重置成 0，所以它们会重新复读。）

### 开关中途打开

打开开关的那一刻，跨在当前位置的那一段 `plays = 1`（不复读它），之后的段 `plays = 0` → 从下一段开始，每段听两遍。

### 装好分句时对齐播放位置

重新拉字幕、换字幕轨、改阈值之后，分句会重建一遍。重建时必须把状态对齐到用户现在的位置：

- 位置**之前**的段 → `plays = repeatTimes`（已经听过了）。
- 位置**之后**的段（包括正在播的这一段）→ `plays = 0`（还没听）。
- `lastT` = 当前的 `currentTime`。

**这一步不能省。** `lastT` 如果停在 0，下一次 `step()` 会把"从头到现在的所有段"都当成刚跨过的边界，
一口气把视频倒回开头 —— 用户只是改了个阈值，播放位置就丢了。

（`plays = 0` 而不是"当前这段 `plays = 1`"：从头开始听时，第一句也要照常读两遍。）

**但播放中途重建分句时**，正在播的那一段用户已经听过一截了 —— 上面那套把它清成 `plays = 0`，
它就会平白再重复一遍。所以重建之后要把旧状态里这一段的 `plays` 搬过来
（`carryOverCurrentPiece`）。没有旧状态（第一次装配）就保持 `plays = 0`。

### 暂停 / 播放 / 结束

- 视频暂停时不做任何倒回。
- `ended` 时停止循环。
- 播放速度（`playbackRate`）不受影响，倒回后按当前速度播。

### 换视频（SPA）

- 页面派发 `yt-navigate-finish`（或 URL 变化 + `<video>` 的 `src` 变化）→ 清空 `pieces`、重置所有 `plays`、重新取轨和 cue、`lastT` 重置。
- 拖进度条会改 URL 参数（`t=`），所以 URL 变化要去抖 500ms 再判断，否则拖进度条会被误当成换视频。

---

## 字幕轨的选择

复读的"切分点"来自字幕文本，重播的是**视频原声**。所以切分点应该跟**用户当前在看的那条轨**一致。

- **自动选择（默认）**：
  1. 读当前画面上的字幕文本（`.ytp-caption-segment` 的 `textContent`）。
     —— 字幕是播放起来之后才渲染到页面上的，页面刚加载时屏幕上还没有字幕，
     所以**先按"语种相符的第一条"装上（保证立刻能复读），等字幕出现后再重新选一次**（最多 5 次）。
  2. 由文本判断语种（有中日韩字符 → `zh`/`ja`/`ko`，否则 `en` 等），**只拉语种相符的轨，最多拉 4 条**（不要把几十条轨全拉一遍）。
  3. 逐条比对：哪条轨的 cue 文本和屏幕上的一致（忽略大小写、多余空格、换行），就用哪条。
     **不能要求完全相等** —— 自动字幕是滚动显示的，屏幕上只有一句的一部分
     （`hello world how are`），而 json3 里的 cue 是完整的一句。完全相等永远匹配不上，
     自动选轨就退化成"取第一条"（可能是错的那条）。
     所以改成"一方是另一方的子串就算命中"，再配一个长度门槛（太短的公共片段不算）。
  4. 都不匹配（可能用户开了自动翻译，屏幕上是翻译轨）→ 试**翻译轨**：取主轨的 `baseUrl` 加 `&tlang=<屏幕语种>` 再比对。
     —— `tlang` 里的语言是**屏幕上显示的语言**，不是原轨的语言。
  5. 还不行 → 用语种相符的第一条。
- **手动覆盖**：popup 下拉框列出本视频的所有原声轨（`English`、`English (auto-generated)`、`中文（简体）`…）。存 `vssId`；下一个视频没有这条轨就退回自动选择。

---

## 设置（`chrome.storage.local`）

| 键 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `repeatEnabled` | bool | `false` | 总开关（popup 和快捷键共用） |
| `repeatTimes` | number | `2` | 每段**总播放遍数**，2~5 |
| `minPieceSec` | number | `0.25` | 短于此长度的段不重播 |
| `trackVssId` | string | `""` | 手动指定的字幕轨；空 = 自动选择 |

`content.js` 监听 `chrome.storage.onChanged`，改开关立刻生效（开着时切到下一个视频自动继续）。

---

## popup ↔ content script

popup 通过 `chrome.tabs` 直接问当前标签页的内容脚本（不走 background —— background 只管代拉跨域请求）：

```js
// popup.js
const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
const status = await chrome.tabs.sendMessage(tab.id, { type: 'ysr:status' });
// → { ok, trackCount, tracks: [{vssId, name, languageCode}], currentTrack, videoTitle, error }
```

- `chrome.tabs.query` 拿 tab id **不需要** `tabs` 权限（只有拿 url/title 才需要），所以 manifest 不加权限。
- 内容脚本没响应（不是播放页 / 还没注入）→ popup 显示"当前页面不是 YouTube 播放页"。
- popup 里的下拉框改动 → 写 `chrome.storage.local`，content.js 监听后生效。

popup 布局：

```
┌────────────────────────────┐
│ YT Sub Repeat              │
│                            │
│ [ ● ] 启用分句复读         │
│                            │
│ 每段遍数      [ 2 ▼ ]      │
│ 最短重播时长  [ 0.25 秒 ]  │
│ 字幕轨        [ 自动 ▼ ]   │
│                            │
│ 状态: 当前视频 3 条字幕轨   │
│ 快捷键 Alt+R                │
└────────────────────────────┘
```

---

## 快捷键

`Alt+R` 切换总开关。

- 在 `content.js` 里用 `document.addEventListener('keydown', ...)` 实现（本仓库其它扩展都是这么做的）。
- 焦点在输入框/文本域（评论框、搜索框）时不拦截。
- 按下后立刻写 `chrome.storage.local.repeatEnabled`，popup 里的开关同步显示。
- 页面里不显示任何提示（避免遮挡视频）。
- 已知限制：只有页面本身有焦点时有效（后台标签页按不到）。**这是有意为之**：后台本来就不复读。

---

## 边界情况

| 场景 | 行为 |
| --- | --- |
| 视频没有字幕 | 不复读；popup 显示"本视频无字幕" |
| 只有一条字幕轨 | 正常复读 |
| 手动指定的轨在本视频不存在 | 退回自动选择 |
| 人工字幕没有逐词时间 | 按字符数线性插值（误差 100~300ms，已确认可接受） |
| 自动字幕的标点落在 seg 内部 | 按 seg 内的字符比例插值（见"cue 内部时间 → piece 时间"） |
| json3 事件缺 `dDurationMs` | 用下一个事件的 `tStartMs` 当结束时间 |
| 用户在复读过程中拖动进度条 | 识别为用户 seek → 重置各段 `plays`，从新位置继续 |
| 用户往回拖 | 新位置之后的段 `plays` 重置为 0 → 会重新复读 |
| YouTube 自己的跳转（广告、清晰度切换） | 当成用户 seek 处理，重置后继续，不崩 |
| 用户在复读过程中暂停 | 不倒回；恢复播放后继续 |
| 标签页在后台 | **不复读**（已确认）；回到前台从当前时间继续 |
| 播放速度被调成 2 倍 | 一个 tick 可能跨过多个边界 → 只处理最早的那个并倒回，倒回后自然重新经过后面的边界 |
| `movie_player` 元素还没建好 | 每秒重试，最多 10 秒 |
| YouTube 改了播放器数据结构 | 取不到数据 → 不复读，popup 显示错误，不抛未捕获异常 |
| `baseUrl` 签名过期 | 拉取失败 → 重新取一次播放器响应再试；仍失败则放弃本次视频 |
| 一条 cue 里没有任何标点 | 整条当作一段，照样重播两遍 |

---

## 不做的事

- 不做 TTS 朗读（要的是原声复读）
- 不做 Shorts 页面
- 不做字幕翻译、字幕面板、单词高亮（那是 `yt-sub-color` 的事）
- 不做倍速控制、不做整段循环
- 不做账号同步（用 `storage.local`）
- 不做后台标签页的精确复读
- 不写单元测试框架；**验证由用户手动做**

---

## 验证（用户手动）

| 用例 | 怎么看 |
| --- | --- |
| 英文视频 + 英文自动字幕 | 打开开关 → 逗号处自动倒回重播，听感是每段两遍 |
| 逗号级切分 | 字幕 `A, B? C.` → 听到 `A,` `A,` `B?` `B?` `C.` `C.` |
| 人工字幕 | 切分点略粗，但仍在标点附近倒回 |
| 播放中按 `Alt+R` | 立刻停止复读；再按恢复 |
| popup 关掉开关 | 立即停止复读 |
| 换视频（SPA） | 换完后自动重新加载字幕并继续复读 |
| 无字幕视频 | 不倒回，popup 显示"本视频无字幕" |
| 拖动进度条 | 不卡死，从新位置继续；往回拖能重新复读 |
| 暂停 | 不倒回 |
| 切到后台标签页 | 不倒回（音频正常播，只是没有复读）；切回来恢复 |

控制台日志统一前缀 `[ysr]`，不出现未捕获异常。

---

## 评审后已定的事（2026-12-26）

设计文档交给一个没参与过讨论的 agent 审了一遍，提了 12 个问题，逐条落定：

| 问题 | 结论 |
| --- | --- |
| 隔离世界能不能读 `getPlayerResponse()` / `ytInitialPlayerResponse` | 隔离世界读不到页面全局变量 → MAIN 世界的 `page-hook.js` 是主通道，隔离世界直接调 `getPlayerResponse()` 是次要通道；`page-hook.js` 必须支持"随时请求 + SPA 换视频后重推"，不能只推一次 |
| json3 的 seg 里标点是独立 seg 还是粘在前一个词上 | 两种都可能 → 分句边界按"落在哪个 seg + seg 内字符比例"插值，不假设边界 = seg 边界 |
| `tOffsetMs` 是相对还是绝对、末条 event 缺 `dDurationMs` | 相对 `tStartMs`；缺 `dDurationMs` 时用下一个 event 的 `tStartMs`；解析要容错 |
| popup 怎么拿到当前视频的轨列表和状态 | `chrome.tabs.query` + `chrome.tabs.sendMessage`（不加 `tabs` 权限），无响应就提示不是播放页 |
| "当前段"的定义冲突、一个 tick 跨多个边界 | 统一定义为"所有 `lastT < endMs <= t` 的段"；一次只处理最早的一个并倒回，倒回后自然重新经过后面的 |
| 往后拖进度条 / `internalSeek` 标志有竞态 | 用户 seek → 之后的段 `plays` 重置为 0，跨在新位置上的段 `plays = 1`；插件自己的 seek 用"目标时间对得上"来认，不用布尔标志 |
| `repeatTimes` 2~5 怎么建模、开关中途打开怎么办 | `plays` 计数器（总遍数）；中途打开时当前段 `plays = 1`，从下一段开始复读 |
| 翻译轨要不要支持 | 支持：自动选轨时可以用 `&tlang=` 拿翻译后的字幕去和屏幕比对；popup 下拉只列原声轨 |
| 人工字幕的插值误差 | 接受（100~300ms） |
| 后台标签页 | 只在前台复读 |
| 用哪个 video 元素、怎么 seek | `.html5-main-video` → `#movie_player video` → `video`；直接赋 `currentTime` |
| 快捷键用页面监听还是 `chrome.commands` | 页面内 `keydown`（跟本仓库其它扩展一致）；已知"页面失焦就失效"，但后台本来就不复读，可以接受 |
