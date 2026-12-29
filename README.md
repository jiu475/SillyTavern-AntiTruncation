# SillyTavern 防截断助手

一个可直接通过 GitHub 仓库安装的 SillyTavern UI 扩展，专门处理这类问题：

- 模型只输出标题，正文没有出来；
- 回复写到一半突然停下，句子或对话没有写完；
- 流式输出已经出了正文，但中途长时间不再动；
- 思考 token 把输出额度吃光，最后只剩很少正文。

它保留 SillyTavern 原生流式传输，不代理 API、不读取或保存 API 密钥。检测到截断后，它会调用酒馆自己的 **Continue** 继续同一条回复，并有续写次数、总字数和无进展检测三道止损线。

## 功能

- **扩展面板**：状态、流式片段数、已收到字数、本轮续写次数和最近记录一目了然。
- **截断检测**：空正文、只有标题、未闭合引号/括号/代码块、句子中途结束。
- **自动续写**：生成结束后自动 Continue，默认最多 3 次。
- **流式看门狗**：已经收到正文后，若默认 45 秒没有新片段，停止卡住的生成并续写。模型还没出字、正在思考时不会误停。
- **请求防截断**：Chat Completion 请求强制 `stream: true`，并保证最低 `max_tokens` / `max_completion_tokens`。
- **Reasoning Effort 注入**：可选把 `reasoning_effort: low` 等写入本次请求，解决自定义中转站不发送酒馆下拉框值的问题。
- **防截断提示注入**：提醒模型不要只写标题；续写时从断点接上、不要重复。
- **模型过滤**：可以只对 `argon` 等指定模型启用，不影响其他线路。
- **一键推荐设置**：把 Context Size、Max Response Length、Streaming、Reasoning Effort 应用到当前酒馆面板。
- **梨量 Argon 预设**：一键载入适合 `【梨量】gemini-4-argon` 的参数。

## 安装

### 方法一：从 GitHub 仓库安装（推荐）

把本目录发布为一个 GitHub 仓库后：

1. 打开 SillyTavern。
2. 点击顶部的 **Extensions（扩展）** 图标。
3. 点击 **Install extension（安装扩展）**。
4. 粘贴仓库地址，例如：

   ```text
   https://github.com/jiu475/SillyTavern-AntiTruncation
   ```

5. 选择只为自己安装或为所有用户安装，完成后刷新酒馆。
6. 在扩展面板中找到 **防截断助手**。

仓库根目录必须直接包含 `manifest.json`、`index.js`、`settings.html` 和 `style.css`，不要再套一层文件夹。

### 方法二：手动安装 ZIP

解压后，把整个 `SillyTavern-AntiTruncation` 文件夹放到以下任一位置，然后重启或刷新 SillyTavern：

```text
SillyTavern/data/default-user/extensions/SillyTavern-AntiTruncation
```

或：

```text
SillyTavern/public/scripts/extensions/third-party/SillyTavern-AntiTruncation
```

最终结构应类似：

```text
SillyTavern-AntiTruncation/
├── manifest.json
├── index.js
├── settings.html
├── style.css
└── lib/
    └── detect.js
```

## 快速使用

### 梨量 Argon

1. 正常在酒馆里连接你的中转站并选择 `【梨量】gemini-4-argon`。
2. 打开 **Extensions → 防截断助手**。
3. 点 **梨量 Argon 推荐**。
4. 正常发送消息。

该预设会设置：

| 项目 | 值 |
| --- | --- |
| 模型过滤 | `argon` |
| Context Size | `32768` |
| Max Response Length | `4096` |
| Streaming | 开启 |
| Reasoning Effort | `low` |
| 目标字数 | `1200` |
| 最多自动续写 | `3` 次 |
| 流停滞超时 | `45` 秒 |

插件不会修改 API 地址、模型名或密钥，也不需要站主权限。

### 其他模型

默认会对全部模型启用。若只想处理某条线路，在面板的“只对这些模型启用”中填写模型名片段，例如：

```text
argon, opus
```

留空表示全部模型。

## 工作原理

1. 生成开始时记录类型，并注入防截断提示。
2. Chat Completion 请求发出前，请求守卫确保流式开启、输出额度不低于面板设定值。
3. 流式生成期间统计片段和正文字数；正文停滞超时则停止本轮。
4. 生成结束或消息落入聊天后，分析最后一条 AI 回复。
5. 若疑似截断，等待设定时间后执行 `/continue`。
6. 续写仍不完整时重复检测，直到回复完整、达到次数上限、达到总字数上限，或续写没有新增正文。

用户主动点停止时，本轮不会再自动续写。面板中的“停止本轮自动续写”只阻止后续 Continue，不会强行停止正在生成的文字。

## 重要说明

- 自动续写会产生额外 API 请求，因此可能增加费用。默认最多 3 次，请按你的线路计费方式调整。
- 按次计费线路尤其要注意：每一次 Continue 都可能再算一次。
- 插件只能在酒馆侧检测和续写，不能修复中转站或上游模型本身的掉线、额度不足、429、402 或超时。
- 如果回复结尾本来就故意不使用标点，可能被误判为截断。可以关闭“句子没写完时续写”，或降低自动续写次数。
- “结尾完整但未达目标字数也续写”默认关闭。打开后，短回复也会被续到目标字数附近。
- 请求中的 `reasoning_effort` 不是所有中转站都接受。若开启后出现 400，请在面板中改回“不修改”。
- 最低 Max Tokens 太高可能让某些站预扣更多余额，或超过模型上限。默认 4096，可按线路调整。

## 常见问题

### 只出标题，还是不续写？

确认面板状态不是“模型不匹配”，并检查模型过滤是否包含当前模型名。也可以点“检测上一条并续写”手动测试。

### 回复完整，却被续写了？

多半是结尾没有完整标点，或打开了“未达目标字数也续写”。关闭对应选项即可。

### 一直续写、费用涨得快？

把“最多续写次数”降到 1 或 2。插件也会在续写几乎没有新增正文、或重复上一段结尾时自动停止。

### 开了 Reasoning Effort 后报 400？

把“请求中的 Reasoning Effort”改回“不修改”。不同中转站接受的参数名和值并不统一。

### 流式输出很慢，会不会被看门狗误停？

看门狗只在已经收到正文片段后计时。线路经常停顿超过 45 秒时，把超时改成 90 或 120 秒；填 0 可关闭。

### 它会把我的密钥发到哪里吗？

不会。插件没有自己的服务器，不读取密钥字段，不上传聊天内容。所有检测都在浏览器内的 SillyTavern 页面完成；续写请求仍走你原本配置的 API。

## 开发与测试

无需构建步骤。纯检测逻辑位于 `lib/detect.js`，可用 Node 运行测试：

```bash
npm test
npm run check
```

## 兼容性

- SillyTavern `1.12.0` 或更高版本。
- 主要针对 Chat Completion / OpenAI 兼容中转站。
- Text Completion 可使用截断检测、流式看门狗和自动续写；请求守卫只处理 Chat Completion 请求。

## License

MIT
