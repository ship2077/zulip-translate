# Zulip 话题与消息翻译

在侧栏把话题标题翻成中文，在消息下方对照原文读译文。支持 Chrome 本地翻译（免费、正文不出本机）和自选 AI 接口（内置 DeepSeek 预设，其余填自定义地址）。

目前只在 `rust-lang.zulipchat.com` 实测过。

![左侧中文标题，右侧原文对照译文](docs/screenshot-hero.png)

## 安装

1. 安装 [Tampermonkey](https://www.tampermonkey.net/)。
2. 二选一：
   - 打开 [zulip-translate.user.js](https://raw.githubusercontent.com/ship2077/zulip-translate/main/zulip-translate.user.js)，Tampermonkey 会弹出安装页；
   - 或下载 [v1.0.0 精简包](https://github.com/ship2077/zulip-translate/releases/latest)，解压后在 Tampermonkey 管理面板 →「实用工具」→「从文件导入」选择 `.user.js`。
3. **Chrome / Edge 138+ 必须开「允许用户脚本」**：`chrome://extensions`（Edge 是 `edge://extensions`）→ Tampermonkey →「详细信息」→ 打开「允许用户脚本」→ 回 Zulip 按 `Ctrl+Shift+R`。
4. 打开 Zulip，右上角出现「译」即安装成功。

## 图片与格式

原文里的图片、行内代码、链接、引用、列表、表格、公式都会原样保留到译文里；公式和表格整块克隆，不会被翻译或吞掉。

![图片 + 引用 + 行内代码，原文与译文](docs/screenshot-rich.png)

## 公式与格式

行内 LaTeX / KaTeX 公式整块当不可译片段：只把占位符发给引擎，译文里原样还原，公式内容不会被翻译或吞掉。

![公式与译文](docs/screenshot-math.png)

## 使用

- **正文**：每条消息一个「译」按钮，点哪条翻哪条，再点切回原文。
- **标题**：频道 `⋮` →「翻译话题标题」按频道开启；行尾「译/原」按钮可单条翻。
- **AI 模型**：面板里选服务商，地址和模型名会自动填好；填 API key，点「同意发送」。

详细说明（引擎选择、术语表、隐私、已知限制）见 [安装说明.md](安装说明.md)。

## 许可

[MIT](LICENSE)
