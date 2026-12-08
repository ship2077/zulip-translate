// ==UserScript==
// @name         Zulip 话题与消息翻译
// @namespace    rb.zulip
// @version      1.0.0
// @description  在侧栏翻译话题标题，在消息下方对照原文读译文。支持 Chrome 本地翻译和自选 AI 接口。
// @author       ship2077
// @license      MIT
// @homepageURL  https://github.com/ship2077/zulip-translate
// @supportURL   https://github.com/ship2077/zulip-translate/issues
// @match        *://*.zulipchat.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @connect      api.openai.com
// @connect      *
// @run-at       document-idle
// @noframes
// ==/UserScript==
// 行数：总 3789；空行 252；注释 214

(() => {
  'use strict';
  // 改名后旧脚本可能仍在 TM 里，两者同时运行时只允许先到者生效，避免出现两套按钮。
  // 用 DOM 标记而不是 window 变量：油猴的沙箱里各脚本的 window 是隔离的，只有 DOM 是共享的。
  if (document.documentElement.dataset.rbActive) return;
  document.documentElement.dataset.rbActive = '1';
/* ============================================================
 * 常量与默认值：所有可调参数集中在这里，避免逻辑里散落魔法值。
 * 默认术语和提示词都能被 GM 设置覆盖，这里只提供首次运行的初值。
 * ============================================================ */
  const SELECTORS = { row: '.message_row', md: '.rendered_markdown' };
  const DEFAULT_GLOSSARY = 'rustc\ncargo\nrustup\nbootstrap\nLLVM\nMIR\nZulip\nrebase\npatch';
  const DEFAULT_SYSTEM_PROMPT = [
    '你是一个翻译器。把用户给的文本翻译成简体中文，只输出译文本身，不要解释、不要注释、不要加“译文：”之类前缀。',
    '这是 Rust 编译器开发社区（rust-lang）的技术讨论，专有名词、代码标识符、命令行参数、路径、文件名、URL、版本号保持英文原文。',
    '中文与英文单词、代码标识符之间保留一个空格；数字和单位原样保留。',
    '必须完整翻译：不许省略、不许总结、不许合并句子，原文每一句都要有对应的中文；同一术语全文译法保持一致。',
    '格式要求：',
    '1. 保留原文的换行结构：原文有 N 行就输出 N 行，不要把连续的行合并成一段，也不要给短行之间塞空行。',
    '2. 编号列表（1) (2) 3. - * 等）原样保留编号和缩进，一条一行。',
    '3. 引用块（以 > 开头的行）保留引用结构，不要摊平成普通段落。',
    '4. tbh / imo / obv / iirc / yolo / footgun 这类英文口语按意思译成中文，不要原样保留；但命令、路径、函数名、类型名不译。',
    '5. 形如 [[0]]、[[12]] 的标记是代码/链接/公式的占位符：每个标记必须原样出现，且在译文里恰好出现一次。',
    '   - 不要翻译标记、不要改数字、不要合并或拆分标记。',
    '   - 不要写成 [[ 0 ]]（不许加空格），不要用全角括号（［［0］］），不要写成（0）或【0】。',
    '   - 标记与相邻中文之间不要加空格，例如写「见[[0]]」。',
    '   - 标记原来在哪一行，译文中仍在同一行。',
    '6. 输出前自检：原文里每个 [[数字]] 都出现了吗？有没有多出原文没有的标记？有没有漏译的句子？',
  ].join('\n');
  // 输出被拒后只追加这些约束，不覆盖用户自定义 prompt。
  const MARKER_RETRY_SUFFIX = '\n\n再次强调：只输出译文，所有 [[数字]] 占位符必须原样保留，每个恰好出现一次，不要增删、不要加空格、不要换成全角括号。';
  const COMPRESSION_RETRY_SUFFIX = '\n\n这次必须逐句完整翻译，不要压缩、不要总结、不要合并句子；译文的行数和每句内容都要与原文对应。';
  const TOPIC_SYSTEM_PROMPT = [
    '你是一个翻译器。用户会给一个 Zulip 讨论频道里的话题标题，把它翻译成简体中文。',
    '要求：',
    '1. 只输出译文本身，不要引号、不要解释、不要加“标题：”之类前缀。',
    '2. 译成简短、自然的中文标题，控制在原文长度附近，不要扩写成句子。',
    '3. 保留原文的疑问语气（问号要保留）和技术名词、代码标识符、产品名。',
    '4. 这是讨论标题。遇到省略或歧义，保留原意，不要替发帖人补出结论。',
    '5. 不要给原文没有的动作、情态或许可含义（例如不要凭空加“可以”“应该”“禁止”“必须”）。',
    '6. 原文是名词短语就译成名词短语，不要补成完整的疑问句或陈述句。',
  ].join('\n');
  const DEFAULTS = {
    engine: 'chrome',                 // chrome 本地模型免费，作为默认
    auto: false,                      // 自动翻译默认关闭，避免误耗额度
    interval: 1,                      // 队列启动间隔，单位秒
    skip_self: true,                  // 自己发的消息不翻译
    skip_dm: true,                    // 私信默认不翻译
    keep_media: true,                 // 译文里保留代码块和图片
    openai_base_url: '',
    openai_key: '',
    openai_key_origin: '',            // 保存 key 时绑定的完整 origin（协议+主机+端口），变了 key 就作废
    openai_model: '',
    openai_provider: '',              // 面板选中的服务商预设；空 = 自定义
    self_name: '',                    // 留空时尝试从导航栏读显示名
    privacy_ack: false,               // 本地引擎的隐私提示是否已确认
    consent_origins: [],              // 允许把正文发送到的远程服务 origin（本地同意不算远程同意）
    glossary: DEFAULT_GLOSSARY,       // 一行一个、大小写敏感的术语
    system_prompt: DEFAULT_SYSTEM_PROMPT,
    topic_streams: [],                // 开启话题标题翻译的站点频道键列表
    topic_limit: 200,                 // 每个频道每会话最多发起多少个话题标题请求
    topic_translations: {},           // 持久化的话题标题译文：{ "origin|streamId:topic": "译文" }
    topic_manual: {},                 // 手动点行按钮翻过的标题：{ "origin|streamId:topic": true }
    keep_manual_on_disable: false,     // 关闭频道时是否保留手动翻译（默认全关，与 0.8.14 一致）
  };
  // 常见服务商的预设：面板里选中就把 Base URL 和模型名一起填好，省得手填错模型吃 400。
  // 只保留真正端到端验证过的服务商：DeepSeek 用真实 key 跑通过。
  // 其它平台（OpenAI / 硅基流动 / Ollama）没有实测过，不做预设，用户走「自定义」手填地址和模型名。
  const PROVIDERS = {
    deepseek: { label: 'DeepSeek（已实测）', base: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  };
  // 按 Base URL 的主机名反推服务商；认不出来就当自定义，绝不瞎填模型名。
  const HOST_PROVIDERS = [
    [/^(.+\.)?deepseek\.com$/i, 'deepseek'],
  ];
  function providerFromBase(base) {
    let url = null;
    try { url = new URL(String(base || '')); } catch (error) { return ''; }
    const host = url.hostname;
    for (const [pattern, key] of HOST_PROVIDERS) {
      if (!pattern.test(host)) continue;
      // 本机地址只有 11434 才是 Ollama；别的端口多半是本地代理，当自定义
      if (key === 'ollama' && url.port !== '11434') return '';
      return key;
    }
    return '';
  }
  // 站点隔离：开关和缓存都带完整 origin。协议、主机或端口任一不同就是另一份状态。
  const SITE_SCOPE = String(location.origin || '').toLowerCase();
  const SCOPED_KEY_PATTERN = /^[a-z][a-z0-9+.-]*:\/\/[^|/?#]+\|/i;
  const isScopedKey = (key) => typeof key === 'string' && SCOPED_KEY_PATTERN.test(key);
  const topicStreamKey = (streamId) => `${SITE_SCOPE}|${streamId}`;
  const topicCacheKey = (streamId, topic) => `${SITE_SCOPE}|${streamId}:${topic}`;
  // 同一个 GM 存储在多个站点间共享：只保留带 origin 前缀的键，旧的无前缀键一律丢弃。
  function isScopedTopicKey(key) {
    return isScopedKey(key) && key.slice(key.indexOf('|') + 1).includes(':');
  }
  const ASCII_OPEN = '[[', ASCII_CLOSE = ']]';
  const QUOTE_OPEN = '[[9001]]';
  const QUOTE_CLOSE = '[[9002]]';
  const QUOTE_STRIP = /\[\[900[12]\]\]/g;
  const STRAY_STRIP = /\[\[\d{4,}\]\]/g;
  // 只把汉/日/韩文字算作需要加空格的邻居；中文标点不触发补空格
  const isCjkText = (character) => /[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(character);
  const HAN_CHAR = /[\u4e00-\u9fff\u3400-\u4dbf]/;
  const HALF_TO_FULL_PUNCT = { ',': '，', '?': '？', '!': '！', ':': '：', ';': '；' };
  const TITLE_CODE_SPAN = new RegExp([
    /https?:\/\/[^\s，。！？；：）】]+/.source,
    /[A-Za-z_$][\w.$-]*(?:::{1,2}[\w:<>]+)+/.source,
    /[A-Za-z_$][\w$]*<[^<>\n]{0,60}>/.source,
    /[A-Za-z_$][\w$]*!/.source,
  ].join('|'), 'g');
  const CHROME_OPTIONS = { sourceLanguage: 'en', targetLanguage: 'zh' };
  const CHROME_CREATE_TIMEOUT = 60000;
  const CHROME_TRANSLATE_TIMEOUT = 30000;
  const STATE_LIMIT = 2000;
  const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // 真实模型（Chrome 内置翻译、DeepSeek 等）都会删掉 PUA 字符；所有引擎统一用 ASCII 标记

  // 生成标记的正则和字面量必须共用同一份 open/close，避免两套标记漂移；现在固定 ASCII
  function placeholderMarker() {
    return { open: ASCII_OPEN, close: ASCII_CLOSE };
  }

  function placeholderPattern() {
    const marker = placeholderMarker();
    return new RegExp(`${escapeRegExp(marker.open)}(\\d+)${escapeRegExp(marker.close)}`, 'g');
  }
  const ENV = { container: null, rowRelative: null, nav: null, debug: /[?&]rb=debug\b/.test(location.search) };
  const STATE = new Map(), CLASS = new Map(), BUTTONS = new WeakMap();
  const translated = new Set(), inFlight = new Set(), learnedSelf = new Set();
  const queue = [];
  // 2 秒窗口内的自动入队计数：用速率而不是绝对队列长度判断刷屏
  const burst = { at: 0, count: 0 };
  let cfg = null, panelEl = null, translatorPromise = null;
  let pumping = false, paused = false, pauseReason = '', lastStart = 0, bannerState = null;
  // Chrome 语言模型可用性：'n/a' 不适用（AI 引擎/没有 Translator API），'checking' 探测中，
  // 'ready' 可用，其余是 Chrome 返回的 downloadable/downloading/unavailable。
  // 模型没就绪时自动翻译会触发几百 MB 下载（CPU/磁盘一起卡），必须拦在 enqueueAuto 之前。
  let chromeModelGate = 'n/a';
let providerHint = '';
  const CSS = `
/* ============================================================
 * 按钮：默认在文档流里，grid 第 2 列右对齐，避免 absolute 定位被裁切。
 * ============================================================ */
.rb-translate-btn {
  position: relative;
  grid-column: 2 / 3;
  justify-self: end;
  margin-top: 2px;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: rgba(127, 127, 127, .16);
  color: inherit;
  font-size: 12px;
  line-height: 22px;
  text-align: center;
  cursor: pointer;
  opacity: .5;
  transition: opacity .12s;
  user-select: none;
}

.message_row:hover .rb-translate-btn,
.rb-translate-btn:focus-visible {
  opacity: 1;
}

.rb-translate-btn[data-state=loading],
.rb-translate-btn[data-state=error] {
  opacity: 1;
}

.rb-translate-btn[data-state=done] {
  opacity: .85;
}

.rb-translate-btn[data-state=error] {
  color: #d9534f;
  font-weight: 700;
}

.rb-translate-btn[data-state=loading] {
  color: transparent;
  background: transparent;
}

.rb-translate-btn[data-state=loading]::after {
  content: "";
  position: absolute;
  left: 5px;
  top: 5px;
  width: 8px;
  height: 8px;
  border: 2px solid rgba(127, 127, 127, .9);
  border-top-color: transparent;
  border-radius: 50%;
  animation: rb-spin .7s linear infinite;
}

@keyframes rb-spin {
  to {
    transform: rotate(360deg);
  }
}

/* 折叠行与普通行统一 22px；rb-compact 只保留语义标记，不再改变尺寸。 */

/* 兜底分支：没有 .messagebox-content 时退回 absolute 定位。 */
/* 话题行按钮复用消息行按钮的 22×22 外观；放在未读数左侧，默认更低对比。
 * 绝对定位避免 4714 行逐行插入按钮时改变 grid 列宽、触发整棵树重排。 */
.rb-topic-row {
  position: relative;
}

/* 行尾按钮是绝对定位的，标题盒子会一直铺到行右边、被按钮盖住最后几个字。
 * 给标题留出按钮的宽度，让文字在按钮左边结束；只加 padding，不改行高、不参与排版。 */
.topic-list-item.rb-topic-row .sidebar-topic-name-inner {
  padding-right: 26px;
  box-sizing: border-box;
}

.rb-topic-btn {
  position: absolute;
  right: 56px;
  top: 50%;
  width: 16px;
  height: 16px;
  line-height: 16px;
  font-size: 10px;
  justify-self: auto;
  grid-column: auto;
  margin: 0;
  transform: translateY(-50%);
  opacity: .55;
}

/* 按未读数字宽度把按钮留在它左侧；不进入 flex/grid 流。 */
.topic-list-item.rb-topic-unread-0 .rb-topic-btn { right: 32px; }
.topic-list-item.rb-topic-unread-1 .rb-topic-btn { right: 50px; }
.topic-list-item.rb-topic-unread-2 .rb-topic-btn { right: 56px; }
.topic-list-item.rb-topic-unread-3 .rb-topic-btn { right: 63px; }
.topic-list-item.rb-topic-unread-4 .rb-topic-btn { right: 70px; }

.rb-topic-btn[data-state=loading]::after {
  left: 3px;
  top: 3px;
  width: 6px;
  height: 6px;
}

.topic-list-item:hover .rb-topic-btn,
.rb-topic-btn:focus-visible {
  opacity: .9;
}

.rb-topic-btn[data-state=done] {
  opacity: .75;
}

/* 深色侧栏里继承来的文字色对比不足；只给话题按钮补一套深色对比色。 */
@media (prefers-color-scheme: dark) {
  .rb-topic-btn {
    color: #fff;
    background: rgba(255, 255, 255, .18);
  }
}

.rb-absolute {
  position: absolute;
  right: 8px;
  bottom: 8px;
  z-index: 2;
}

/* ============================================================
 * 译文块：grid-column 必须限定在正文列（2 / 3），否则会落进头像列。
 * ============================================================ */
.rb-translation {
  margin: 4px 8px 8px;
  padding-left: 8px;
  border-left: 2px solid rgba(127, 127, 127, .55);
  opacity: .82;
  line-height: 1.6;
  overflow-wrap: anywhere;
  max-width: 100%;
  box-sizing: border-box;
  grid-column: 2 / 3;
  min-width: 0;
}

.rb-translation[hidden] {
  display: none;
}

.rb-tr-line {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.rb-translation .rb-tr-line {
  margin: 0 0 7px;
}

/* 表格是从原文整块克隆过来的，Zulip 的表格样式只作用于 .rendered_markdown，
 * 这里补一套最小边框，保证译文里的表格和原文一样有格子。 */
.rb-translation .rb-table-wrap {
  max-width: 100%;
  margin: 0 0 7px;
  overflow-x: auto;
}

.rb-translation table {
  border-collapse: collapse;
}

.rb-translation table th,
.rb-translation table td {
  border: 1px solid rgba(120, 120, 120, .45);
  padding: 3px 8px;
  vertical-align: top;
}

.rb-translation .rb-tr-line:last-child {
  margin-bottom: 0;
}

/* 引用块按 Zulip 原生观感：4px 左边框、opacity 1，不使用斜体。 */
.rb-translation blockquote {
  margin: 0 0 7px;
  padding-left: 10px;
  border-left: 4px solid rgba(127, 127, 127, .35);
  opacity: 1;
}

.rb-translation ul,
.rb-translation ol {
  margin: 0 0 7px;
  padding-left: 22px;
}

.rb-translation li {
  margin: 2px 0;
}

.rb-translation li > .rb-tr-line {
  margin: 0 0 3px;
}

.rb-translation h1,
.rb-translation h2,
.rb-translation h3,
.rb-translation h4,
.rb-translation h5,
.rb-translation h6 {
  margin: 0 0 7px;
  line-height: 1.35;
}

.rb-translation hr {
  border: 0;
  border-top: 1px solid rgba(127, 127, 127, .35);
  margin: 8px 0;
}

/* 剧透是整块克隆，默认保持收起，避免把隐藏内容直接展开。 */
.rb-translation .spoiler {
  margin: 0 0 7px;
}

.rb-translation .spoiler-content {
  display: none;
}

/* 行内 code：只命中译文行直接子节点，避免影响 <pre> 里的 code。 */
.rb-translation .rb-tr-line > code {
  font-family: monospace;
  background: rgba(127, 127, 127, .16);
  padding: 1px 4px;
  border-radius: 3px;
}

.rb-translation a {
  color: inherit;
  text-decoration: underline;
}

.rb-translation .user-mention {
  font-weight: 600;
}

/* 块级代码与图片：自建 .rb-pre 容器，不继承 Zulip 的装饰和间距。 */
.rb-translation .rb-pre {
  margin: 4px 0;
  padding: 8px 10px;
  max-width: 100%;
  overflow: auto;
  background: rgba(127, 127, 127, .10);
  border-radius: 4px;
  font-size: 12px;
  line-height: 1.5;
}

.rb-translation .rb-pre code {
  background: none;
  padding: 0;
}

.rb-translation img {
  max-width: 100%;
  height: auto;
  border-radius: 4px;
}

/* ============================================================
 * 导航入口：优先插到 #personal-menu 前；找不到时退回右下角浮动。
 * ============================================================ */
.rb-nav-btn {
  margin-left: 6px;
  align-self: center;
  height: 24px;
  padding: 0 7px;
  border: 0;
  border-radius: 4px;
  background: rgba(127, 127, 127, .16);
  color: inherit;
  font-size: 12px;
  cursor: pointer;
}

/* 暂停时即使面板没打开，导航按钮也要能看出状态 */
.rb-nav-btn[data-paused="1"] {
  color: #d9534f;
  font-weight: 700;
}

.rb-nav-float {
  position: fixed;
  right: 12px;
  bottom: 12px;
  z-index: 1000;
  opacity: .9;
}

/* ============================================================
 * 设置面板：固定定位，避免被 Zulip 的 overflow 裁切。
 * ============================================================ */
.rb-panel {
  position: fixed;
  top: 48px;
  right: 16px;
  z-index: 1001;
  width: 320px;
  max-height: 74vh;
  overflow: auto;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--color-background, Canvas);
  color: var(--color-text, CanvasText);
  border: 1px solid rgba(127, 127, 127, .4);
  box-shadow: 0 8px 24px rgba(0, 0, 0, .25);
  font-size: 13px;
  text-align: left;
}

.rb-panel[hidden],
.rb-panel [hidden] {
  display: none;
}

/* 旧版本 UI 没有 data-rb-build，纯 CSS 隐藏，避免两套脚本打架 */
.rb-nav-btn:not([data-rb-build]),
.rb-panel:not([data-rb-build]),
.rb-translate-btn:not([data-rb-build]),
.rb-translation:not([data-rb-build]) {
  display: none !important;
}

.rb-panel-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-weight: 600;
  margin-bottom: 6px;
}

.rb-close {
  border: 0;
  background: transparent;
  color: inherit;
  font-size: 16px;
  cursor: pointer;
}

.rb-field {
  display: block;
  margin: 6px 0;
}

.rb-field select,
.rb-field input:not([type]),
.rb-field input[type=password],
.rb-field input[type=number] {
  margin-left: 6px;
  width: 150px;
}

.rb-field input[type=checkbox] {
  margin-right: 6px;
}

/* 静态值用文本渲染，避开 disabled input 在深色下的白字浅底 */
.rb-static {
  margin-left: 6px;
  font-size: 12px;
  opacity: .8;
}

.rb-field textarea {
  display: block;
  width: 100%;
  min-height: 64px;
  margin-top: 4px;
  box-sizing: border-box;
  font: inherit;
  resize: vertical;
}

.rb-prompt-field {
  position: relative;
}

.rb-reset-prompt {
  position: absolute;
  top: -2px;
  right: 0;
  padding: 1px 6px;
  border: 1px solid rgba(127, 127, 127, .5);
  border-radius: 4px;
  background: transparent;
  color: inherit;
  font-size: 12px;
  cursor: pointer;
}

.rb-reset-prompt:disabled {
  opacity: .55;
  cursor: default;
}

.rb-hint {
  font-size: 11px;
  opacity: .65;
  margin: -2px 0 8px;
}

.rb-engine {
  border: 0;
  padding: 0;
  margin: 6px 0;
}

.rb-privacy {
  padding: 8px;
  margin: 6px 0;
  border: 1px solid rgba(127, 127, 127, .5);
  border-radius: 4px;
}

/* 未确认隐私提示时，用红框提醒用户先阅读 */
.rb-privacy.rb-privacy-attention {
  border-color: #d9534f;
  box-shadow: 0 0 0 2px rgba(217, 83, 79, .25);
}

.rb-banner {
  padding: 6px 8px;
  margin: 6px 0;
  border-radius: 4px;
  background: #d9534f;
  color: #fff;
  font-size: 12px;
}

.rb-banner[data-kind=warn] {
  background: #8a6d1a;
  cursor: pointer;
}

.rb-self-note {
  margin: -2px 0 8px;
  border: 0;
  background: none;
  color: inherit;
  font-size: 11px;
  opacity: .7;
}

.rb-status {
  position: sticky;
  bottom: -10px;
  z-index: 2;
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 6px -12px -10px;
  padding: 6px 12px;
  background: inherit;
  border-top: 1px solid rgba(127, 127, 127, .25);
  opacity: 1;
  font-size: 12px;
}

.rb-resume,
.rb-pause-auto {
  border: 1px solid rgba(127, 127, 127, .5);
  background: transparent;
  color: inherit;
  border-radius: 4px;
  padding: 1px 6px;
  cursor: pointer;
  font-size: 12px;
}`;
  const readSetting = (key, fallback) => { try { return GM_getValue(key, fallback); } catch { return fallback; } };
  const writeSetting = (key, value) => { try { GM_setValue(key, value); } catch {} };
  // key 绑定完整 origin（协议 + 主机 + 端口）：https 改 http、换端口都必须重新填 key。
  // 本地服务（localhost / 127.0.0.1）允许用户显式配置，不做额外放行。
  function baseOrigin(value) {
    try {
      const url = new URL(String(value || ''));
      return `${url.protocol}//${url.host}`.toLowerCase();
    } catch { return ''; }
  }

  function normalizeConsentOrigins(value) {
    if (!Array.isArray(value)) return [];
    return [...new Set(value.map(item => baseOrigin(item)).filter(Boolean))];
  }

  // 只保存在内存里的"origin → 已验证 key"映射：切回旧服务时可以恢复 key，
  // 但落盘仍然只有当前这一份，避免把多个服务的密钥长期留在存储里。
  const keyByOrigin = new Map();

  const settings = {
    load() {
      const value = {};
      for (const key of Object.keys(DEFAULTS)) value[key] = readSetting(key, DEFAULTS[key]);
      if (!['chrome', 'openai'].includes(value.engine)) value.engine = 'chrome';
      value.interval = Math.min(30, Math.max(1, Number(value.interval) || 1));
      value.glossary = String(value.glossary ?? '');
      if (!String(value.system_prompt || '').trim()) value.system_prompt = DEFAULT_SYSTEM_PROMPT;
      const rawStreams = Array.isArray(value.topic_streams) ? value.topic_streams.map(String) : [];
      // 只识别带站点前缀的开关；旧的裸 streamId 丢弃，不猜它属于哪个站点。
      value.topic_streams = [...new Set(rawStreams.filter(isScopedKey))];
      if (value.topic_streams.length !== rawStreams.length) writeSetting('topic_streams', value.topic_streams);
      value.topic_limit = Math.min(1000, Math.max(1, Math.floor(Number(value.topic_limit) || DEFAULTS.topic_limit)));
      const origin = baseOrigin(value.openai_base_url);
      value.openai_key_origin = String(value.openai_key_origin || '').toLowerCase();
      // 旧版本只记了主机名（openai_key_host）。无法判断当时是 http 还是 https，
      // 按"证据不足就作废"处理：清掉旧 key，让用户重填一次，绝不把它沿用到别的 origin。
      if (value.openai_key && !value.openai_key_origin) {
        value.openai_key = '';
        writeSetting('openai_key', '');
      }
      if (value.openai_key && (!origin || value.openai_key_origin !== origin)) {
        value.openai_key = '';
        value.openai_key_origin = '';
        writeSetting('openai_key', '');
        writeSetting('openai_key_origin', '');
      }
      // 存储里可能有未知的服务商值（旧数据/手改存储）：归一成"自定义"，别让界面和配置打架。
      if (!Object.prototype.hasOwnProperty.call(PROVIDERS, String(value.openai_provider || ''))) {
        value.openai_provider = '';
      }
      // 老用户升级上来：地址认得出、模型却是空的，直接按地址补一次，省得第一次翻译才报错。
      if (!String(value.openai_model || '').trim()) {
        const guessed = providerFromBase(value.openai_base_url);
        if (guessed) {
          value.openai_provider = guessed;
          value.openai_model = PROVIDERS[guessed].model;
          writeSetting('openai_model', value.openai_model);
          writeSetting('openai_provider', value.openai_provider);
        }
      }
      const hadConsent = Array.isArray(readSetting('consent_origins', null));
      value.consent_origins = normalizeConsentOrigins(hadConsent ? readSetting('consent_origins', []) : []);
      // 升级时只有"已确认 + 已存 key + key 绑定当前 origin"才复用授权；
      // 缺任何一项都重新问，绝不把本地同意当成远程同意。
      if (!hadConsent && value.privacy_ack && value.openai_key && origin && value.openai_key_origin === origin) {
        value.consent_origins = [origin];
        writeSetting('consent_origins', value.consent_origins);
      }
      if (value.openai_key && value.openai_key_origin) keyByOrigin.set(value.openai_key_origin, value.openai_key);
      // 从没选过引擎 + 已经配好可用 key：默认用 AI 模型。本地 Chrome 翻译对技术文本质量明显差一档。
      if (readSetting('engine', null) === null && value.openai_key && value.openai_model) {
        value.engine = 'openai';
      }
      return value;
    },
    save(patch) {
      Object.assign(cfg, patch);
      for (const key of Object.keys(patch)) writeSetting(key, cfg[key]);
    },
  };

  // 三条入口共用的授权判定：本地只认 privacy_ack，远程必须当前服务 origin 在 consent_origins。
  function consentOk() {
    if (!cfg) return false;
    if (cfg.engine !== 'openai') return !!cfg.privacy_ack;
    const origin = baseOrigin(cfg.openai_base_url);
    return !!origin && normalizeConsentOrigins(cfg.consent_origins).includes(origin);
  }

  function probe() {
    // 唯一一次全局查询，只用来定位消息容器；之后所有查询都限定在容器内
    const rows = [...document.querySelectorAll(SELECTORS.row)];
    ENV.container = document.querySelector('.message-list') || document.querySelector('#message_feed_container');
    if (!ENV.container && rows[0]) ENV.container = rows[0].parentElement;
    ENV.rowRelative = rows[0] ? getComputedStyle(rows[0]).position !== 'static' : null;
    ENV.nav = document.querySelector('#personal-menu') || document.querySelector('.navbar-right');
    if (!ENV.debug) return;
    console.info('[rb] probe', {
      rows: rows.length,
      container: ENV.container?.className || ENV.container?.id || null,
      rowRelative: ENV.rowRelative,
      nav: ENV.nav?.className || ENV.nav?.id || null,
      selfNames: selfNames().length,
    });
  }
  const isBlock = (element) => /^(P|LI|H[1-6]|TD)$/.test(element.tagName);
  const normalize = (text) => text.replace(/[ \t\f]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();

  // 关闭片段时统一套引用区间，保证标记只出现在段首和段尾
  function closeSegment(context) {
    if (context.current === null) return;
    let text = normalize(context.current);
    if (text) {
      if (context.pendingPrefix) {
        text = context.pendingPrefix + text;
        context.pendingPrefix = '';
      }
      context.segments.push(context.quote ? `${QUOTE_OPEN} ${text} ${QUOTE_CLOSE}` : text);
    }
    context.current = null;
  }

  // blockquote 需要自己的 quote 状态，块结束时恢复父级状态
  function walkBlock(context, child, inQuote, prefix) {
    closeSegment(context);
    const savedQuote = context.quote;
    context.quote = inQuote;
    if (prefix) context.pendingPrefix = prefix;
    walkMarkdown(context, child, true, inQuote);
    closeSegment(context);
    context.quote = savedQuote;
  }

  function pushPart(context, part) {
    context.parts.push(part);
    return context.parts.length - 1;
  }

  // 统一从 context 取 open/close，保证 ASCII/PUA 切换时 extract 不会写错
  function partMarker(context, index) {
    return context.open + index + context.close;
  }

  // 公式整块当不可译片段：只发占位符给引擎，译文里原样克隆 KaTeX 节点。
  function addMathPart(context, child, inside) {
    if (!inside) return;
    const part = { kind: 'math', node: child, text: '', label: '〔公式〕' };
    context.current = (context.current ?? '') + partMarker(context, pushPart(context, part));
  }

  // 行内 code/link/mention/img 都替换成 parts 索引，翻译不会破坏节点
  function addInlinePart(context, child, inside) {
    const directImage = child.matches('img');
    const image = directImage ? child : (child.tagName === 'A' ? child.querySelector('img') : null);
    if (!inside && !image) return;
    let part;
    if (image) {
      const href = child.tagName === 'A' ? (child.href || child.getAttribute('href') || '') : '';
      part = { kind: 'image', node: image, href, text: '', label: '〔图片〕' };
    } else {
      part = { kind: 'code', text: (child.textContent || '').trim() };
      if (child.matches('.user-mention')) part.kind = 'mention';
      else if (child.tagName === 'A') { part.kind = 'link'; part.href = child.href || child.getAttribute('href') || ''; }
    }
    context.current = (context.current ?? '') + partMarker(context, pushPart(context, part));
  }

  // 行内强调/列表/标题/分隔线用 part 标记；译文里标记还在时按结构重建。
  function addInlineMarker(context, part, data = {}) {
    const marker = partMarker(context, pushPart(context, { kind: part, text: '', ...data }));
    context.current = (context.current ?? '') + marker;
    return marker;
  }

  function addBlockPart(context, node, kind) {
    closeSegment(context);
    const label = kind === 'pre' ? '〔代码块〕'
      : (kind === 'table' ? '〔表格〕'
        : (kind === 'hr' ? '〔分隔线〕' : (kind === 'spoiler' ? '〔剧透〕' : '〔图片〕')));
    const part = { kind, node, text: '', label };
    let marker = partMarker(context, pushPart(context, part));
    if (context.pendingPrefix) {
      marker = context.pendingPrefix + marker;
      context.pendingPrefix = '';
    }
    context.segments.push(context.quote ? `${QUOTE_OPEN} ${marker} ${QUOTE_CLOSE}` : marker);
  }

  // 正文字面量 [[n]] 先换成真占位符，避免被渲染层当成索引吞掉
  function appendTextWithLiterals(context, text) {
    const literal = /\[\[\d+\]\]/g;
    const protectedText = text.replace(literal, match => {
      const index = pushPart(context, { kind: 'text', text: match });
      return partMarker(context, index);
    });
    context.current = (context.current ?? '') + protectedText;
  }

  function listItemInfo(item, parent, depth) {
    const ordered = parent.tagName === 'OL';
    const start = ordered ? Math.max(1, Number(parent.getAttribute('start')) || 1) : 0;
    const position = [...parent.children].filter(child => child.tagName === 'LI').indexOf(item);
    return { kind: 'listItem', ordered, start, position: Math.max(0, position), depth };
  }

  function walkHeading(context, child, inQuote) {
    const level = Math.min(6, Math.max(1, Number(child.tagName.slice(1)) || 3));
    const marker = partMarker(context, pushPart(context, { kind: 'heading', level, text: '' }));
    walkBlock(context, child, inQuote, marker);
  }

  function walkListItem(context, child, inQuote, parent) {
    const depth = Math.max(1, Number(context.listDepth) || 1);
    const marker = partMarker(context, pushPart(context, { ...listItemInfo(child, parent, depth), text: '' }));
    walkBlock(context, child, inQuote, marker);
  }

  function walkMarkdown(context, node, inside, inQuote) {
    for (const child of node.childNodes) {
      if (child.nodeType === 3) { if (inside) appendTextWithLiterals(context, child.nodeValue); continue; }
      if (child.nodeType !== 1) continue;
      // 剧透整体（含标题）和 aria-hidden 副本（如 KaTeX MathML）不可见，翻译它们等于泄露/乱码
      if (child.matches('.katex, .katex-display')) { addMathPart(context, child, inside); continue; }
      // 表格整块克隆：行/列/表头结构原样保留，单元格文字不翻（翻错结构比不翻更糟）
      if (child.matches('table')) { addBlockPart(context, child, 'table'); continue; }
      // 剧透和表格一样整块克隆：内容不可译，但绝不能从译文里消失。
      if (child.matches('.spoiler')) { addBlockPart(context, child, 'spoiler'); continue; }
      if (child.matches('script, style, .spoiler-content, [aria-hidden="true"]')) continue;
      if (child.matches('pre')) { addBlockPart(context, child, 'pre'); continue; }
      if (child.matches('hr')) { addBlockPart(context, child, 'hr'); continue; }
      if (child.matches('img')) { addInlinePart(context, child, inside); continue; }
      if (child.matches('br')) { if (inside) addInlineMarker(context, 'br'); continue; }
      if (child.matches('strong, em, del')) {
        if (inside) addInlineMarker(context, 'formatOpen', { tag: child.tagName.toLowerCase() });
        walkMarkdown(context, child, inside, inQuote);
        if (inside) addInlineMarker(context, 'formatClose');
        continue;
      }
      if (child.matches('code, .user-mention, a')) { addInlinePart(context, child, inside); continue; }
      if (child.matches('h1, h2, h3, h4, h5, h6')) { walkHeading(context, child, inQuote); continue; }
      if (child.matches('ul, ol')) {
        const savedDepth = context.listDepth;
        context.listDepth = (Number(context.listDepth) || 0) + 1;
        walkMarkdown(context, child, inside, inQuote);
        context.listDepth = savedDepth;
        continue;
      }
      if (child.matches('li')) {
        walkListItem(context, child, inQuote, node);
        continue;
      }
      if (child.matches('blockquote')) { walkBlock(context, child, true); continue; }
      if (!isBlock(child)) { walkMarkdown(context, child, inside, inQuote); continue; }
      walkBlock(context, child, inQuote);
    }
  }

  // 只遍历 .rendered_markdown 子树，绝不碰 compose 预览
  function extract(md) {
    const marker = placeholderMarker();
    const context = { parts: [], segments: [], current: null, quote: false, pendingPrefix: '', listDepth: 0, open: marker.open, close: marker.close };
    walkMarkdown(context, md, false, false);
    closeSegment(context);
    return { parts: context.parts, segments: context.segments, open: context.open, close: context.close };
  }
  // 把一个 part 还原成纯文本；用于把占位符从译文中剥掉后比较
  const partToString = (part) => (part && typeof part === 'object' ? part.text || '' : String(part ?? ''));
  // 把文本里的 part 占位符就地替换成纯文本，用于标题和比较
  const stripPlaceholdersFromText = (text, parts) => text
    .replace(placeholderPattern(), (match, index) => {
      const position = Number(index);
      if (position >= 9001 || position >= parts.length) return match; // 越界保留原标记，不静默吞字
      return partToString(parts[position]);
    })
    .replace(QUOTE_STRIP, '')
    .replace(STRAY_STRIP, '');
  // 把整条消息的所有 segments 拼成纯文本，用于跳过规则
  const segmentsToPlainText = ({ parts, segments }) => stripPlaceholdersFromText(segments.join('\n'), parts);

  // 占位符都在时保留标记交给 renderTr；丢失时把缺失标记补回，交给渲染层重建链接/代码/图片
  function restoreText(text, parts) {
    const pattern = placeholderPattern();
    const seen = new Set([...text.matchAll(pattern)].map(match => Number(match[1])));
    const missingIndexes = parts
      .map((part, index) => ({ part, index }))
      .filter(({ part, index }) => !seen.has(index) && (part.text || part.label))
      .map(({ index }) => index);
    if (!missingIndexes.length) return text.trim();
    const output = text.replace(/[\uE000\uE001]/g, '');
    const marker = placeholderMarker();
    const restoredMarkers = missingIndexes.map(index => `${marker.open}${index}${marker.close}`).join(' ');
    // 不再把缺失片段拼成纯文本，否则 <a>/<code>/<img> 的结构会丢失
    console.warn('[rb] placeholder lost', { engine: cfg.engine, expected: parts.length, found: seen.size });
    return `${output}\n${restoredMarkers}`.trim();
  }
  // 模型偶发把占位符写成全角、带空格或 【n】；先归一化再校验，不直接渲染残缺译文。
  function normalizeTranslationMarkers(text) {
    const asciiDigits = (value) => String(value).replace(/[０-９]/g, (digit) => String(digit.charCodeAt(0) - 0xFEE0));
    let output = String(text || '');
    output = output.replace(/(?:［［|【)\s*([０-９0-9]+)\s*(?:］］|】)/g, (match, digits) => `[[${asciiDigits(digits)}]]`);
    output = output.replace(/\[\[\s*([０-９0-9]+)\s*\]\]/g, (match, digits) => `[[${asciiDigits(digits)}]]`);
    return output;
  }

  function markerCounts(text) {
    const counts = new Map();
    for (const match of String(text || '').matchAll(/\[\[(\d+)\]\]/g)) {
      const index = Number(match[1]);
      counts.set(index, (counts.get(index) || 0) + 1);
    }
    return counts;
  }

  function markerVerdict(source, output) {
    const expected = markerCounts(source);
    const actual = markerCounts(output);
    const missing = [];
    const extra = [];
    for (const [index, count] of expected) {
      const found = actual.get(index) || 0;
      if (found < count) missing.push(`[[${index}]]`);
      if (found > count) extra.push(`[[${index}]]×${found}`);
    }
    for (const [index, count] of actual) {
      if (!expected.has(index)) extra.push(`[[${index}]]×${count}`);
    }
    const detail = [
      missing.length ? `缺少 ${missing.join('、')}` : '',
      extra.length ? `多出 ${extra.join('、')}` : '',
    ].filter(Boolean).join('；');
    return { ok: !detail, detail };
  }

  // 无法拿到 page_params.user_id，只能从导航栏用户名和手填显示名里找自己
  const UI_TEXT = /menu|settings|profile|account|logout|notification|personal|用户菜单|个人|设置|退出|通知|帮助/i;
  // 术语复用占位符：渲染时按 parts 回填，三个引擎都不用改

  function protectGlossary(info) {
    const terms = (cfg.glossary || '')
      .split('\n')
      .map(term => term.trim())
      .filter(Boolean)
      .sort((left, right) => right.length - left.length);
    if (!terms.length) return info;
    const alternation = terms.map(escapeRegExp).join('|');
    // 占位符分支放在前面：已生成的占位符整段跳过，不会在标记内部做替换
    const open = escapeRegExp(info.open), close = escapeRegExp(info.close);
    // 不能用 \b：C++ 以非单词字符结尾、中文不是单词字符，都会被 \b 挡掉。
    // 改成"左右都不是 ASCII 标识符字符"，这样 C++、中文、LLVM 都能命中，
    // 而 rustc_lint 里的 rustc 仍然不会被误伤。
    const pattern = new RegExp(`${open}\\d+${close}|\\[\\[900[12]\\]\\]|(?<![A-Za-z0-9_])(?:${alternation})(?![A-Za-z0-9_])`, 'g');
    info.segments = info.segments.map(segment => segment.replace(pattern, match => {
      if (match.startsWith(info.open) || match === QUOTE_OPEN || match === QUOTE_CLOSE) return match;
      const index = info.parts.length;
      info.parts.push({ kind: 'text', text: match });
      return info.open + index + info.close;
    }));
    return info;
  }

  // 兼容拿不到 page_params.user_id 的部署：从导航栏和手填名字推断
  function selfNames() {
    const names = [];
    const custom = (cfg.self_name || '').trim();
    if (custom) names.push(custom);
    const menu = document.querySelector('#personal-menu');
    if (!menu) return names;
    const scope = menu.closest('#navbar, #top_navbar, .navbar-right') || menu.parentElement;
    if (!scope) return names;
    for (const element of scope.querySelectorAll('.user-name, [class*="user-name"], [class*="user_name"], [class*="full-name"]')) {
      const text = (element.textContent || '').trim();
      if (text) names.push(text);
    }
    const avatar = menu.querySelector('img[alt]');
    if (avatar) names.push((avatar.getAttribute('alt') || '').trim());
    for (const value of [menu.getAttribute('aria-label'), menu.getAttribute('title'), menu.textContent]) {
      const text = (value || '').trim();
      if (text) names.push(text);
    }
    return [...new Set(names)].map(name => name.trim()).filter(name => name.length >= 2 && name.length <= 80 && !UI_TEXT.test(name));
  }

  // 私信窄视图 URL 固定为 #narrow/dm/...；class 只作兜底
  const isDmNarrow = () => /^#narrow\/dm\//.test(location.hash);

  // 跳过规则放在请求前，命中就不消耗额度
  function skipReason(row, info) {
    if (row.classList.contains('locally-echoed')) return '本地回显未确认';
    if (cfg.skip_dm && (isDmNarrow() || row.classList.contains('private-message'))) return '私信不翻译';
    if (cfg.skip_self) {
      const sender = (row.querySelector('.message_sender')?.textContent || '').trim().replace(/[:：]$/, '').toLowerCase();
      if (sender && (learnedSelf.has(sender) || selfNames().some(name => name.toLowerCase() === sender))) return '自己发的消息';
    }
    const text = segmentsToPlainText(info).trim();
    if (!text) return '没有可翻译的文字';
    if (text.length < 3) return '文本过短';
    const characters = text.replace(/\s+/g, '').length || 1;
    const chinese = (text.match(/[\u4e00-\u9fff]/g) || []).length;
    if (chinese / characters > 0.3) return '中文占比过高';
    if (!/[A-Za-z\u0400-\u04ff]/.test(text)) return '没有可翻译的字母';
    return '';
  }

  function skipRow(row, id, reason) {
    const btn = BUTTONS.get(row);
    if (btn) btn.title = `跳过：${reason}`;
    if (ENV.debug) console.info('[rb] skip', id, reason);
    return null;
  }
  /* ============================================================
 * 引擎与错误：chrome / chat 两种后端统一抛带 kind 的 Error，
 * 上层只按 kind 决定是否重试或常驻横幅，不关心 HTTP 细节。
 * ============================================================ */

  // 统一错误对象附带 kind/retryable，上层据此决定重试或横幅
  function makeError(kind, message, retryable, status) {
    const error = new Error(message);
    error.kind = kind;
    error.retryable = !!retryable;
    error.status = status;
    return error;
  }
  const parseJson = (text) => { try { return JSON.parse(text); } catch { return null; } };

  // 给任意 Promise 加硬上限；超时抛可分类错误，避免单条卡死串行队列
  function withTimeout(promise, ms, message, retryable) {
    let timer;
    const timeout = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(makeError('timeout', message, retryable)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  // GM_xmlhttpRequest 不存在时的 fetch 兜底，20s 超时用 AbortController
  async function fetchJson(url, headers, payload) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const response = await fetch(url, { method: 'POST', headers, body: payload, signal: controller.signal });
      const text = await response.text();
      return { status: response.status, data: parseJson(text) };
    } catch (error) {
      if (error.name === 'AbortError') throw makeError('timeout', '请求超时（20s）', true);
      throw makeError('network', '网络错误', true);
    } finally {
      clearTimeout(timer);
    }
  }

  // 优先走 GM 请求绕开 CORS；@connect 已覆盖 openai 和 *
  function transport(url, headers, body) {
    const payload = JSON.stringify(body);
    const mergedHeaders = Object.assign({ 'Content-Type': 'application/json', Accept: 'application/json' }, headers);
    if (typeof GM_xmlhttpRequest !== 'function') return fetchJson(url, mergedHeaders, payload);
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'POST',
        url,
        headers: mergedHeaders,
        data: payload,
        timeout: 20000,
        onload: response => resolve({ status: response.status, data: parseJson(response.responseText) }),
        onerror: () => reject(makeError('network', '网络错误', true)),
        ontimeout: () => reject(makeError('timeout', '请求超时（20s）', true)),
      });
    });
  }

  // HTTP 状态到错误 kind 的唯一映射点，401/403 视为 key 无效
  async function postJson(url, headers, body) {
    const response = await transport(url, headers, body);
    const { status, data } = response;
    if (status === 401 || status === 403) throw makeError('auth', 'API key 无效', false, status);
    if (status === 429) {
      const code = data?.error?.code || '';
      const type = data?.error?.type || '';
      const quota = /insufficient_quota|credit_balance_exhausted|billing/i.test(`${code} ${type}`);
      if (quota) throw makeError('quota', '账户余额不足，请到服务商后台充值', false, status);
      throw makeError('rate', '请求过于频繁，请稍后再试', true, status);
    }
    // 服务端 4xx/5xx 的 error.message 要露出来：400 多半是模型名不对，只显示"请求失败"没法排查
    const serverMessage = String(
      (typeof data?.error === 'string' ? data.error : data?.error?.message) || data?.message || '',
    ).trim().slice(0, 160);
    if (status >= 500) throw makeError('http', `翻译服务错误（${status}）${serverMessage ? '：' + serverMessage : ''}`, true, status);
    if (status >= 400) throw makeError('http', `请求失败（${status}）${serverMessage ? '：' + serverMessage : ''}`, false, status);
    if (!data) throw makeError('empty', '翻译结果为空或与原文相同', false);
    return data;
  }

  async function chromeTranslate(text, row) {
    const chromeApi = window.Translator;
    if (!chromeApi) throw makeError('noapi', '当前浏览器不支持 Chrome 内置翻译，请在设置里换引擎', false);
    try {
      // availability 返回的是字符串（available / downloadable / downloading / unavailable），不能当布尔用
      if (typeof chromeApi.availability === 'function') {
        const state = String(await chromeApi.availability(CHROME_OPTIONS));
        if (state === 'unavailable') throw makeError('noapi', '当前浏览器不可用该引擎，请改用 AI 模型（chat 接口）', false);
        if (state === 'downloadable' || state === 'downloading') {
          const btn = row ? BUTTONS.get(row) : null;
          if (btn) btn.title = '首次使用需下载语言模型，请稍候';
        }
      }
      if (!translatorPromise) {
        // downloadable 状态下 create() 可能长时间不返回；60s 兜底，超时后允许重试
        translatorPromise = withTimeout(chromeApi.create(CHROME_OPTIONS), CHROME_CREATE_TIMEOUT, '语言模型下载超时，请重试', true);
      }
      const translator = await translatorPromise;
      // translate 本身没有超时，卡死会阻塞串行队列；30s 后按不可重试错误跳过
      return await withTimeout(translator.translate(text), CHROME_TRANSLATE_TIMEOUT, 'Chrome 翻译超时（30s）', false);
    } catch (error) {
      translatorPromise = null;
      if (error && error.kind) throw error;
      throw makeError('engine', `Chrome 翻译失败：${error?.message || error}`, true);
    }
  }

  // chat/completions 形态才支持 system_prompt，这里只发纯文本
  async function openaiTranslate(text, systemPromptOverride, context, markerRetry, compressionRetry, withMeta) {
    // 第二道闸：即使某个入口漏判，也绝不把正文发到未授权的远程服务。
    if (!consentOk()) throw makeError('config', '请先在设置面板同意发送到当前 AI 服务', false);
    const base = (cfg.openai_base_url || '').replace(/\/+$/, '');
    const key = (cfg.openai_key || '').trim();
    if (!base) throw makeError('config', '请先在设置里填写 Base URL（例如 https://api.deepseek.com/v1）', false);
    if (!key) throw makeError('config', '请先在设置里填写 OpenAI API key', false);
    const model = String(cfg.openai_model || '').trim();
    // 不再回落到 gpt-4o-mini：模型和地址是配套的，猜错了只会得到 400
    if (!model) throw makeError('config', '请先在设置里填写模型名（例如 deepseek-chat）', false);
    const origin = baseOrigin(base);
    if (cfg.openai_key_origin !== origin) throw makeError('config', '服务地址已变更（协议/主机/端口），请重新填写 API key', false);
    const basePrompt = systemPromptOverride || (cfg.system_prompt || '').trim() || DEFAULT_SYSTEM_PROMPT;
    const retryPrompt = `${markerRetry ? MARKER_RETRY_SUFFIX : ''}${compressionRetry ? COMPRESSION_RETRY_SUFFIX : ''}`;
    // 带上话题上下文：短句里的省略主语、代词、术语选择都靠它，Chrome 纯翻译接口吃不到这一层。
    const systemPrompt = context
      ? `${basePrompt}${retryPrompt}\n\n当前讨论话题：${context}\n（这条消息是上述话题里的一句发言，可能省略主语或依赖上文；术语和用词要与话题保持一致。）`
      : `${basePrompt}${retryPrompt}`;
    // 长文本显式给输出上限；短文本给足 1024，长文本最高 4096 后由 translateBody 分段。
    const maxTokens = Math.min(4096, Math.max(1024, Math.ceil(String(text).length / 2) + 512));
    const data = await postJson(`${base}/chat/completions`, { Authorization: `Bearer ${key}` }, {
      model,
      messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: text }],
      temperature: 0,
      max_tokens: maxTokens,
    });
    const choice = data.choices && data.choices[0];
    const content = choice && choice.message ? choice.message.content : '';
    if (!content) throw makeError('empty', '翻译结果为空或与原文相同', false);
    const result = { text: content, finishReason: String(choice?.finish_reason || '') };
    return withMeta ? result : content;
  }

  // 引擎分发：openai 走 chat，其余回落到 chrome 本地模型
  // 当前话题名：优先读渲染出来的话题标题（空格是原样的），退回 hash 里的 topic 段。
  function currentTopicContext() {
    const el = document.querySelector('.message-header-stream-topic, .message-header .topic-name, #topic-header');
    const text = (el?.textContent || '').trim();
    if (text) return text;
    const hash = decodeURIComponent(location.hash || '');
    const match = hash.match(/\/topic\/([^/]+)/);
    if (!match) return '';
    return match[1].replace(/\.20/g, ' ').replace(/\./g, ' ').replace(/\s+/g, ' ').trim();
  }

  async function translate(text, { engine, row, systemPrompt, context, markerRetry, compressionRetry, withMeta }) {
    if (engine === 'openai') return openaiTranslate(text, systemPrompt, context, markerRetry, compressionRetry, withMeta);
    const output = await chromeTranslate(text, row);
    return withMeta ? { text: output, finishReason: '' } : output;
  }
  /* ============================================================
 * 按钮与译文：按钮常驻文档流，译文只追加在 markdown 之后，
 * 任何情况下都不修改 Zulip 原有的 .rendered_markdown 内容。
 * ============================================================ */

  // 折叠行没有 messagebox-includes-sender，按钮缩小避免压住正文
  function compact(btn) {
    if (btn) btn.classList.remove('rb-compact');
  }

  // 按钮优先挂进 messagebox-content 的 grid；没有容器才走 absolute 兜底
  function ensureBtn(row) {
    const existing = BUTTONS.get(row);
    if (existing && existing.isConnected) return existing;
    // 极端情况下行里已有旧按钮但 WeakMap 丢了（重挂载/旧构建），先复用，避免重复 append。
    const inDom = row.querySelector('.rb-translate-btn[data-rb-build]:not([data-rb-topic-btn])');
    if (inDom) {
      BUTTONS.set(row, inDom);
      syncBtn(row, inDom);
      return inDom;
    }
    if (!row.querySelector(SELECTORS.md)) return null;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'rb-translate-btn'; btn.dataset.rbBuild = '1';
    btn.textContent = '译';
    btn.title = '翻译这条消息';
    btn.dataset.state = 'idle';
    btn.addEventListener('pointerdown', event => event.stopPropagation());
    btn.addEventListener('click', event => {
      event.stopPropagation();
      event.preventDefault();
      handleClick(row);
    });
    const content = row.querySelector('.messagebox-content');
    if (content) {
      content.appendChild(btn);
    } else {
      // 兜底：没有 .messagebox-content 的布局仍然用原来的 absolute 定位
      if (ENV.rowRelative === null) ENV.rowRelative = getComputedStyle(row).position !== 'static';
      if (!ENV.rowRelative) row.style.position = 'relative';
      btn.classList.add('rb-absolute');
      row.appendChild(btn);
    }
    BUTTONS.set(row, btn);
    compact(btn, row);
    return btn;
  }

  // marker 缓存避免每帧 scan 都重写 textContent，减少无谓 DOM 变更
  function syncBtn(row, btn) {
    if (!btn) return;
    const state = STATE.get(row.dataset.messageId);
    const phase = state?.phase || 'idle';
    const marker = `${phase}|${state?.hidden ? 'h' : 's'}|${state?.error || ''}`;
    if (btn.dataset.marker === marker) return;
    btn.dataset.marker = marker;
    btn.dataset.state = phase;
    btn.disabled = phase === 'loading';
    if (phase === 'loading') { btn.textContent = ''; btn.title = '翻译中…'; return; }
    if (phase === 'error') { btn.textContent = '!'; btn.title = `${state.error || '翻译失败'}（点击重试）`; return; }
    if (phase === 'done') {
      btn.textContent = state.hidden ? '译' : '原';
      btn.title = state.hidden ? '显示译文' : '显示原文';
      return;
    }
    btn.textContent = '译';
    btn.title = '翻译这条消息';
  }

  // 不克隆 Zulip 的 pre，自己建容器，去掉复制按钮/外链图标等装饰
  function appendPre(container, node) {
    const source = node.querySelector('code') || node;
    const clone = document.createElement('pre');
    clone.className = 'rb-pre';
    clone.appendChild(source.cloneNode(true));
    clone.querySelectorAll('button, svg, .code-buttons, [class*="copy"]').forEach(element => element.remove());
    container.appendChild(clone);
  }

  // 只克隆 img；有 href 时外层再包一个干净 a，不带遮罩层
  function appendImage(container, part) {
    const clone = part.node.cloneNode(true);
    if (!part.href) { container.appendChild(clone); return; }
    const link = document.createElement('a');
    link.href = part.href;
    link.appendChild(clone);
    container.appendChild(link);
  }

  function appendPart(container, part) {
    if (!part) return;
    if (part.kind === 'br') { container.appendChild(document.createElement('br')); return; }
    if (part.kind === 'hr') { container.appendChild(part.node.cloneNode(true)); return; }
    if (part.kind === 'spoiler') {
      // 剧透整块克隆；展开/收起交给 Zulip 自己的 spoiler CSS/交互，不翻译内部文字。
      container.appendChild(part.node.cloneNode(true));
      return;
    }
    if (part.kind === 'math' || part.kind === 'table') {
      // 公式和表格不翻译，原样克隆整块（表格保留行列/表头结构）。
      // 表格不是 code/image，所以不受 keep_media 影响；关掉 keep_media 仍保留表格结构。
      const clone = part.node.cloneNode(true);
      if (part.kind === 'table') {
        const wrap = document.createElement('div');
        wrap.className = 'rb-table-wrap';
        wrap.appendChild(clone);
        container.appendChild(wrap);
        return;
      }
      container.appendChild(clone);
      return;
    }
    if (part.kind === 'pre' || part.kind === 'image') {
      // keep_media 关闭时退化为文字占位，避免在大消息里复制整段代码/图片
      if (!cfg.keep_media) { container.appendChild(document.createTextNode(part.label || '')); return; }
      if (part.kind === 'pre') appendPre(container, part.node);
      else appendImage(container, part);
      return;
    }
    let element = null;
    if (part.kind === 'link') { element = document.createElement('a'); element.href = part.href || '#'; }
    else if (part.kind === 'mention') { element = document.createElement('span'); element.className = 'user-mention'; }
    else if (part.kind === 'code') element = document.createElement('code');
    if (element) { element.textContent = part.text || ''; container.appendChild(element); return; }
    container.appendChild(document.createTextNode(part.text || ''));
  }

  // 两种情况都换：汉字后的标点、数字/字母后但紧接汉字的标点；不动 . 和引号
  function normalizePunctuation(text, previousChar) {
    const afterHan = /(?<=[\u4e00-\u9fff\u3400-\u4dbf])([,?!:;])/g;
    const beforeHan = /(?<=[A-Za-z0-9])([,?!:;])(?=[\u4e00-\u9fff\u3400-\u4dbf])/g;
    let normalized = text.replace(afterHan, character => HALF_TO_FULL_PUNCT[character]);
    normalized = normalized.replace(beforeHan, character => HALF_TO_FULL_PUNCT[character]);
    const first = normalized[0];
    const previous = previousChar || '';
    const crossHan = HAN_CHAR.test(previous);
    const crossAscii = /[A-Za-z0-9\]\)]/.test(previous) && HAN_CHAR.test(normalized[1] || '');
    if (HALF_TO_FULL_PUNCT[first] && (crossHan || crossAscii)) {
      normalized = HALF_TO_FULL_PUNCT[first] + normalized.slice(1);
    }
    return normalized;
  }

  function appendTextNode(container, text, state) {
    const normalized = normalizePunctuation(text, state.lastChar);
    container.appendChild(document.createTextNode(normalized));
    state.lastChar = normalized ? normalized[normalized.length - 1] : '';
  }

  // 按占位符切片，中文与 Latin part 之间补空格文本节点
  function appendLine(container, line, parts) {
    const pattern = placeholderPattern();
    const state = { lastChar: '' };
    const stack = [container];
    let target = container;
    let last = 0;
    const writeText = (text) => { if (text) appendTextNode(target, text, state); };
    for (const match of line.matchAll(pattern)) {
      const index = Number(match[1]);
      // 引用标记已在上层剥除；这里防御 9001/9002 被当成 parts 索引
      if (index >= 9001) continue;
      if (match.index > last) writeText(line.slice(last, match.index));
      if (index >= parts.length) {
        writeText(match[0]);
        last = match.index + match[0].length;
        continue;
      }
      const part = parts[index];
      if (part?.kind === 'formatOpen') {
        const element = document.createElement(part.tag || 'strong');
        target.appendChild(element);
        stack.push(element);
        target = element;
      } else if (part?.kind === 'formatClose') {
        if (stack.length > 1) target = stack.pop();
      } else if (part?.kind === 'listItem' || part?.kind === 'heading') {
        // 结构标记只用于行级重建，不生成文本。
      } else {
        const inline = part && part.kind !== 'pre' && part.kind !== 'image'
          && part.kind !== 'table' && part.kind !== 'hr' && part.kind !== 'spoiler';
        const content = inline ? part.text || '' : '';
        const left = line[match.index - 1] || '';
        const right = line[match.index + match[0].length] || '';
        if (inline && content.trim()) {
          if (isCjkText(left)) writeText(' ');
          appendPart(target, part);
          state.lastChar = content[content.length - 1] || '';
          if (isCjkText(right)) writeText(' ');
        } else {
          appendPart(target, part);
          state.lastChar = '';
        }
      }
      last = match.index + match[0].length;
    }
    if (last < line.length) writeText(line.slice(last));
    while (stack.length > 1) target = stack.pop();
  }

  function rerenderAll() {
    // keep_media 是渲染期开关，切换后要立即重绘已翻译的行
    const container = ENV.container;
    if (!container) return;
    for (const row of container.querySelectorAll(SELECTORS.row)) {
      const state = STATE.get(row.dataset.messageId);
      if (!state || state.phase !== 'done') continue;
      renderTr(row, state.text, state.hidden, state.parts);
    }
  }

  function linePart(line, parts, kind) {
    if (!Array.isArray(parts)) return null;
    const pattern = placeholderPattern();
    for (const match of line.matchAll(pattern)) {
      const part = parts[Number(match[1])];
      if (part && part.kind === kind) return part;
    }
    return null;
  }

  function createListElement(meta) {
    const list = document.createElement(meta.ordered ? 'ol' : 'ul');
    if (meta.ordered && Number(meta.start) > 1) list.setAttribute('start', String(meta.start));
    return list;
  }

  // 译文按行重建；原文 .rendered_markdown 全程只读
  function renderTr(row, text, hidden, parts) {
    const md = row.querySelector(SELECTORS.md);
    if (!md) return;
    let box = row.querySelector('.rb-translation[data-rb-build]');
    if (!box) {
      box = document.createElement('div');
      box.className = 'rb-translation';
      box.dataset.rbBuild = '1';
      md.after(box);
    }
    box.hidden = !!hidden;
    box.textContent = '';
    let currentQuote = false;
    let quoteEl = null;
    const listStack = [];

    const closeLists = () => {
      while (listStack.length) listStack.pop().li = null;
    };
    const ensureList = (meta) => {
      const depth = Math.max(0, Number(meta.depth || 1) - 1);
      // depth 是 0-based；保留当前层，只关掉更深的层。
      while (listStack.length > depth + 1) listStack.pop();
      if (listStack.length === depth + 1 && listStack[depth].type !== (meta.ordered ? 'ol' : 'ul')) {
        listStack.pop();
      }
      while (listStack.length <= depth) {
        const parent = listStack.length ? listStack[listStack.length - 1].li : (currentQuote && quoteEl ? quoteEl : box);
        if (!parent) return null;
        const list = createListElement(meta);
        parent.appendChild(list);
        listStack.push({ el: list, li: null, type: meta.ordered ? 'ol' : 'ul' });
      }
      return listStack[depth];
    };

    const rawLines = text.split('\n');
    const quoteFlags = [];
    let inQuoteRun = false;
    for (const raw of rawLines) {
      const opens = raw.includes(QUOTE_OPEN);
      const closes = raw.includes(QUOTE_CLOSE);
      quoteFlags.push(inQuoteRun || opens || closes);
      if (opens) inQuoteRun = true;
      if (closes) inQuoteRun = false;
    }
    for (let index = 0; index < rawLines.length; index++) {
      const raw = rawLines[index];
      const inQuote = quoteFlags[index];
      currentQuote = inQuote;
      // 标记可能被模型挪到行中间，所以用「包含」判断而不是只看行首
      const line = raw.replace(QUOTE_STRIP, '').replace(STRAY_STRIP, '');
      const listMeta = linePart(line, parts, 'listItem');
      const heading = linePart(line, parts, 'heading');
      if (inQuote && !quoteEl) {
        quoteEl = document.createElement('blockquote');
        box.appendChild(quoteEl);
      } else if (!inQuote && quoteEl) {
        closeLists();
        quoteEl = null;
      }
      if (listMeta) {
        const entry = ensureList(listMeta);
        if (entry) {
          const li = document.createElement('li');
          entry.el.appendChild(li);
          entry.li = li;
          const element = document.createElement('div');
          element.className = 'rb-tr-line';
          if (Array.isArray(parts)) appendLine(element, line, parts);
          else element.textContent = line;
          if (element.textContent.trim() || element.querySelector('img, pre, table, hr, .spoiler, br')) li.appendChild(element);
        }
      } else if (heading) {
        closeLists();
        const element = document.createElement(`h${Math.min(6, Math.max(1, Number(heading.level) || 3))}`);
        element.className = 'rb-tr-line';
        if (Array.isArray(parts)) appendLine(element, line, parts);
        else element.textContent = line;
        (inQuote && quoteEl ? quoteEl : box).appendChild(element);
      } else {
        closeLists();
        const element = document.createElement('div');
        element.className = 'rb-tr-line';
        if (Array.isArray(parts)) appendLine(element, line, parts);
        else element.textContent = line;
        if (element.textContent.trim() || element.querySelector('img, pre, table, hr, .spoiler, br')) {
          (inQuote && quoteEl ? quoteEl : box).appendChild(element);
        }
      }
    }
    closeLists();
  }
  /* ============================================================
 * 队列：自动翻译统一进队列，chrome 本地也串行，
 * 避免同一个 Translator 实例被数百个请求同时打到。
 * 固定间隔同时约束上游 API 和本地模型。
 * ============================================================ */
  const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

  function findRow(id) {
    const container = ENV.container;
    if (!container) return null;
    // 不用 CSS.escape：jsdom 等测试环境里没有它，取第一条时就会抛错，pump 会停摆
    for (const row of container.querySelectorAll(SELECTORS.row)) {
      if (row.dataset.messageId === id) return row;
    }
    return null;
  }

  function resetBurst() {
    burst.at = 0;
    burst.count = 0;
  }

  // 用户做了任何可能解除暂停的动作后统一复位；重排和 UI 同步仍由调用方负责
  function clearPauseState() {
    paused = false;
    pauseReason = '';
    resetBurst();
    banner(null);
  }

  // 认证/余额错误后清空队列并保持暂停，等用户改设置/充值
  function stopQueue(reason = 'auth') {
    paused = true;
    pauseReason = reason;
    queue.length = 0;
    resetBurst();
    syncPanel();
    syncNavState();
  }

  // 恢复时先补排当前视口内漏掉的行，再启动 pump
  function resumeQueue() {
    clearPauseState();
    requeueVisible();
    pump();
    syncPanel();
    syncNavState();
  }

  // 元素矩形本来就是视口坐标；margin 用于提前翻译即将滚到的行
  function isNearViewport(row, margin = 400) {
    const rect = row.getBoundingClientRect();
    return rect.bottom > -margin && rect.top < window.innerHeight + margin;
  }
  // 暂停期间新到的行没有入队；恢复时把视口内、未翻译、未被跳过的行补排一次
  function requeueVisible() {
    const container = ENV.container;
    if (!container || paused || document.hidden) return;
    for (const row of container.querySelectorAll(SELECTORS.row)) {
      const id = row.dataset.messageId;
      if (!id || !isNearViewport(row, 0)) continue;
      const md = row.querySelector(SELECTORS.md);
      if (!md || skipReason(row, extract(md))) continue;
      enqueueAuto(id, true);
    }
  }

  // Chrome 引擎 + 自动翻译：语言模型没就绪时会触发下载（几百 MB，CPU/磁盘都会卡），
  // 所以启动先探测一次；不是 available 就关掉自动翻译并提示，由用户手动点「译」触发下载。
  function pauseAutoForChromeModel(state) {
    if (!cfg.auto) return;
    queue.length = 0;
    scheduleSave('auto', false);
    banner(`Chrome 语言模型未就绪（${state}），已暂停自动翻译；点任意一条消息的「译」会手动触发下载`, 'warn');
    syncPanel();
    syncNavState();
  }

  async function gateAutoOnChromeModel() {
    if (cfg.engine !== 'chrome') return;
    const api = window.Translator;
    if (!api || typeof api.availability !== 'function') {
      chromeModelGate = 'unavailable';
      pauseAutoForChromeModel('unavailable');
      return;
    }
    chromeModelGate = 'checking';
    let state = 'unavailable';
    try {
      state = String(await api.availability(CHROME_OPTIONS));
    } catch {
      chromeModelGate = 'unknown';
      pauseAutoForChromeModel('unknown');
      return;
    }
    if (state === 'available') { chromeModelGate = 'ready'; return; }
    chromeModelGate = state;
    pauseAutoForChromeModel(state);
  }

  // 入队前做去重；按 2 秒窗口内的入队速率保护，恢复时不会被旧积压立刻再次暂停
  function enqueueAuto(id, force) {
    if (!cfg.auto || document.hidden) return;
    // Chrome 引擎：模型没确认可用之前不入队，避免自动翻译把语言模型下载拉起来
    if (cfg.engine === 'chrome' && chromeModelGate !== 'n/a' && chromeModelGate !== 'ready') return;
    if (!consentOk()) return;
    if (paused || queue.includes(id) || translated.has(id) || inFlight.has(id) || STATE.get(id)?.phase) return;
    queue.push(id);
    if (!force) {
      const now = Date.now();
      if (now - burst.at > 2000) {
        burst.at = now;
        burst.count = 0;
      }
      burst.count++;
      if (burst.count > 20) {
        paused = true;
        pauseReason = 'flood';
        banner('自动翻译积压，已暂停', 'warn');
        syncPanel();
        syncNavState();
        return;
      }
    }
    pump();
    syncPanel();
  }

  // 队列内允许一次 3s 退避重试；复用 translateRow 的按钮错误态
  async function runQueued(id) {
    if (!cfg.auto) return;
    const row = findRow(id);
    if (!row || STATE.get(id)?.phase === 'done') return;
    const firstError = await translateRow(row);
    if (!firstError || !firstError.retryable || paused || !cfg.auto) return;
    await sleep(3000);
    if (!row.isConnected || !cfg.auto) return;
    await translateRow(row);
  }

  // 严格串行 + 启动间隔；finally 保证 pumping 一定复位
  async function pump() {
    if (pumping || !queue.length || !cfg.auto || document.hidden) return;
    pumping = true;
    try {
      while (!paused && !document.hidden && cfg.auto && queue.length) {
        const id = queue.shift();
        const wait = lastStart + cfg.interval * 1000 - Date.now();
        if (wait > 0) await sleep(wait);
        if (!cfg.auto) break;
        lastStart = Date.now();
        try {
          await runQueued(id);
        } catch (error) {
          console.warn('[rb] queue item failed', { id, error: error?.message || String(error) });
        }
      }
    } finally {
      pumping = false;
      syncPanel();
      // 运行期间可能又有新行入队；pumping 复位后再踢一次，避免队列只进不出
      if (!paused && cfg.auto && queue.length) pump();
    }
  }
  /* ============================================================
 * 单条翻译：抽取 → 跳过规则 → 占位符/术语保护 → 请求 → 回填渲染。
 * 失败只标记当前按钮，不让一条消息拖垮整个队列。
 * ============================================================ */

  // 错误只标记当前按钮；auth 才常驻横幅并停队列
  function markError(row, id, error) {
    const kind = error?.kind || 'engine';
    const state = STATE.get(id) || { hidden: false, text: '' };
    Object.assign(state, { phase: 'error', error: error?.message || String(error) });
    STATE.set(id, state);
    console.warn('[rb] translate failed', { messageId: id, engine: cfg.engine, kind, status: error?.status, error: state.error });
    if (kind === 'auth') { banner('API key 无效', 'error'); stopQueue('auth'); }
    if (kind === 'quota') { banner('账户余额不足，请到服务商后台充值', 'error'); stopQueue('quota'); }
    // 配置/HTTP 错误只影响这一条，但要把服务端原话显示在横幅里，否则用户只看到「请求失败（400）」
    if ((kind === 'config' || kind === 'http') && state.error && bannerState?.message !== state.error) {
      banner(state.error, 'error');
    }
    syncBtn(row, BUTTONS.get(row));
  }

  // 文字 + 链接/图片地址一起做快照，避免只改 href 时被误判为未变
  function sourceFingerprint(md) {
    if (!md) return '';
    const links = [...md.querySelectorAll('a[href]')].map(link => link.getAttribute('href')).join(',');
    const images = [...md.querySelectorAll('img[src]')].map(image => image.getAttribute('src')).join(',');
    return `${md.textContent || ''}|${links}|${images}`;
  }

  // 抽取和跳过判断单独一层，translateRow 只负责请求和状态
  function prepareTranslation(row) {
    const id = row.dataset.messageId;
    if (!id || inFlight.has(id)) return null;
    const md = row.querySelector(SELECTORS.md);
    if (!md) return null;
    const info = extract(md);
    const reason = skipReason(row, info);
    if (reason) {
      skipRow(row, id, reason);
      return null;
    }
    protectGlossary(info);
    return { id, md, info };
  }

  function applyTranslation(row, id, md, state, info, output, sourceSnapshot) {
    // 请求期间正文/链接/图片变了：丢弃这次结果，让按钮回到可翻译状态
    if (!md.isConnected || sourceFingerprint(md) !== sourceSnapshot) {
      STATE.delete(id);
      return null;
    }
    const text = restoreText(output, info.parts);
    if (!text || stripPlaceholdersFromText(text, info.parts).trim() === segmentsToPlainText(info).trim()) throw makeError('empty', '翻译结果为空或与原文相同', false);
    Object.assign(state, { phase: 'done', text, hidden: false, source: sourceSnapshot, parts: info.parts });
    translated.add(id);
    handleSuccessRecovery();
    renderTr(row, text, false, info.parts);
    return null;
  }

  function markerError(verdict) {
    return makeError('markers', `译文占位符不完整（${verdict.detail}），已保留原文，请重试`, false);
  }

  function lengthText(text) {
    return String(text || '').replace(/\[\[\d+\]\]/g, '').replace(/\s+/g, ' ').trim();
  }

  function translationLooksCompressed(source, output) {
    const input = lengthText(source);
    const translated = lengthText(output);
    if (input.length < 400) return false;
    if (translated.length / input.length < 0.3) return true;
    const sourceLines = source.split('\n').filter((line) => line.trim()).length;
    const outputLines = output.split('\n').filter((line) => line.trim()).length;
    return sourceLines >= 4 && outputLines < sourceLines * 0.75;
  }

  function splitTranslationSource(source) {
    const lines = source.split('\n');
    if (lines.length >= 4) {
      const parts = lines.length >= 80 ? 3 : 2;
      const size = Math.ceil(lines.length / parts);
      const chunks = [];
      for (let index = 0; index < lines.length; index += size) {
        chunks.push(lines.slice(index, index + size).join('\n'));
      }
      return chunks;
    }
    if (source.length > 3000) {
      const sentences = source.split(/(?<=[.!?。！？])\s*/).filter(Boolean);
      if (sentences.length >= 2) {
        const middle = Math.ceil(sentences.length / 2);
        return [sentences.slice(0, middle).join(' '), sentences.slice(middle).join(' ')];
      }
    }
    return [source];
  }

  async function translateAttempt(row, source, flags = {}) {
    const context = currentTopicContext();
    const result = await translate(source, {
      engine: cfg.engine,
      row,
      context,
      markerRetry: !!flags.markerRetry,
      compressionRetry: !!flags.compressionRetry,
      withMeta: true,
    });
    const text = normalizeTranslationMarkers(result.text);
    return { text, finishReason: result.finishReason || '', verdict: markerVerdict(source, text) };
  }

  async function translateAttemptWithRetry(row, source, flags = {}) {
    let attempt = await translateAttempt(row, source, flags);
    if (!attempt.verdict.ok) {
      console.warn('[rb] body markers invalid, retrying', { missingOrExtra: attempt.verdict.detail });
      attempt = await translateAttempt(row, source, { ...flags, markerRetry: true });
    }
    return attempt;
  }

  async function translateInChunks(row, source) {
    const chunks = splitTranslationSource(source);
    if (chunks.length < 2) {
      throw makeError('truncated', '译文被截断且无法安全分段，已保留原文，请重试', false);
    }
    const outputs = [];
    for (const chunk of chunks) {
      const attempt = await translateAttemptWithRetry(row, chunk, { compressionRetry: true });
      if (!attempt.verdict.ok) throw markerError(attempt.verdict);
      if (attempt.finishReason === 'length') {
        throw makeError('truncated', '分段译文仍被截断，已保留原文，请缩短消息后重试', false);
      }
      if (translationLooksCompressed(chunk, attempt.text)) {
        throw makeError('compressed', '分段译文疑似被压缩，已保留原文，请重试', false);
      }
      outputs.push(attempt.text);
    }
    const joined = outputs.join('\n');
    const verdict = markerVerdict(source, joined);
    if (!verdict.ok) throw markerError(verdict);
    return joined;
  }

  async function translateBody(row, source) {
    let attempt = await translateAttemptWithRetry(row, source);
    if (!attempt.verdict.ok) throw markerError(attempt.verdict);
    const canCheckLength = cfg.engine === 'openai';
    if (canCheckLength && attempt.finishReason === 'length') {
      console.warn('[rb] body output hit max tokens, splitting', { chars: source.length });
      return translateInChunks(row, source);
    }
    if (canCheckLength && translationLooksCompressed(source, attempt.text)) {
      console.warn('[rb] body output looks compressed, retrying', { chars: source.length, outputChars: attempt.text.length });
      attempt = await translateAttemptWithRetry(row, source, { compressionRetry: true });
      if (!attempt.verdict.ok) throw markerError(attempt.verdict);
      if (attempt.finishReason === 'length') return translateInChunks(row, source);
      if (translationLooksCompressed(source, attempt.text)) {
        throw makeError('compressed', '译文疑似被压缩（输出过短或行数不足），已保留原文，请重试', false);
      }
    }
    return attempt.text;
  }

  // 单条消息从抽取到渲染的唯一入口，失败只影响这一条
  async function translateRow(row) {
    if (!consentOk()) {
      // 未确认当前服务的隐私提示前不发送任何正文；showPanel 会高亮提示
      showPanel();
      return null;
    }
    const prepared = prepareTranslation(row);
    if (!prepared) return null;
    const { id, md, info } = prepared;
    const state = STATE.get(id) || { hidden: false, text: '' };
    const sourceSnapshot = sourceFingerprint(md);
    Object.assign(state, { phase: 'loading', error: '', source: sourceSnapshot });
    STATE.set(id, state); inFlight.add(id);
    syncBtn(row, BUTTONS.get(row));
    try {
      const output = await translateBody(row, info.segments.join('\n'));
      return applyTranslation(row, id, md, state, info, output, sourceSnapshot);
    } catch (error) {
      markError(row, id, error);
      return error;
    } finally {
      inFlight.delete(id);
      syncBtn(row, BUTTONS.get(row));
    }
  }

  // done 状态只切换显示，不发新请求
  function handleClick(row) {
    commitPendingKey();
    const id = row.dataset.messageId;
    if (inFlight.has(id)) return;
    const state = STATE.get(id);
    if (state?.phase === 'done') {
      state.hidden = !state.hidden;
      const box = row.querySelector('.rb-translation[data-rb-build]');
      if (box) box.hidden = state.hidden;
      syncBtn(row, BUTTONS.get(row));
      return;
    }
    if (state?.phase === 'error') STATE.delete(id);
    translateRow(row);
  }
  /* ============================================================
 * 话题标题翻译：按频道开启，只处理侧栏里真正可见的标题。
 * 使用独立的串行小队列，避免一次性把整个频道的话题发出去。
 * ============================================================ */
  const topicCache = new Map();
  const topicQueue = [];
  const topicInFlight = new Set();
  const topicVisibleRows = new Set();
  const topicTranslatedRows = new Set();
  // 只有第一次进入视口的行才建按钮；dirty 只包含需要重新判断标题的行。
  const topicSeenRows = new Set();
  const topicDirtyRows = new Set();
  // 按钮不在刷新回合里插 DOM；这里只记“需要按钮”，由滚动停稳后的空闲队列分批物化。
  const topicButtonWanted = new Set();
  const topicHiddenKeys = new Set();
  const topicManualKeys = new Set();
  const topicManualLive = new Set();
  const topicManualWanted = new Set();
  const topicButtons = new WeakMap();
  const topicDelegateBound = new WeakSet();
  let topicPumping = false, lastTopicStart = 0, topicRefreshTimer = 0, topicScrollAt = 0;
  let topicRefreshRuns = 0, topicApplyCalls = 0, topicScrollEvents = 0;
  let topicButtonTimer = 0, topicButtonPaused = false;
  const TOPIC_BUTTON_BATCH = 20;
  // 页面处理批大小（不是 API 请求上限）：每批最多处理多少行脏话题
  const TOPIC_REFRESH_BATCH = 200;
  // 滚动期间先不写标题：4714 行列表里每批 textContent 写回都会触发布局，
  // 等滚动停 450ms 后只处理最终可见的一批，滚动过程不再反复排版。
  const TOPIC_SCROLL_SETTLE = 450;
  let topicObserver = null, topicSidebar = null, pageObserver = null, lastStreamMenuId = '';
  let topicIo = null, topicObserveTimer = 0, topicObserveQueue = [], topicObservedRows = new WeakSet(), topicObservedCount = 0;

  // topicCache 管“已有结果”（空字符串=译文与原文相同）；topicRequested 管“本会话花过请求额度”
  const isResolved = (key) => topicCache.has(key);
  const topicEnabled = (streamId) => Array.isArray(cfg.topic_streams) && cfg.topic_streams.includes(topicStreamKey(streamId));
  // 只有"整体就是一个标识符"的标题才跳过翻译（如 rustup#2598）。
  // 带空格的就是正常短句（I agree / A fix / Is it OK?），不能因为词短就跳过。
  const looksLikeIdentifier = (topic) => {
    const text = String(topic || '').trim();
    if (!text) return true;
    if (/\s/.test(text)) return false;
    if (/[\u4e00-\u9fff\u3400-\u4dbf]/.test(text)) return false;
    return /^[A-Za-z0-9_.:+#@()\[\]{}\/\\-]+$/.test(text);
  };
  const stripResolved = (text) => String(text || '').replace(/^(?:\s*[✔☑✓]\s*)+/, '');
  const topicRequested = new Map();
  // 认证/配置类失败后先把话题钉住，等用户改设置再释放；否则可见集合的刷新会无限重试。
  const topicBlocked = new Set();
  const topicLimit = () => Math.min(1000, Math.max(1, Math.floor(Number(cfg.topic_limit) || DEFAULTS.topic_limit)));
  const topicLimitReached = (streamId) => (topicRequested.get(String(streamId)) || new Set()).size >= topicLimit();
  const TOPIC_TRANSLATION_LIMIT = 500;

  function restoreTopicTranslations() {
    const saved = cfg.topic_translations;
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return;
    const clean = {};
    for (const [key, value] of Object.entries(saved)) {
      // 旧版本的无前缀键不属于任何站点，重载时直接丢弃；其他站点的带前缀键保留。
      if (!isScopedTopicKey(key) || typeof value !== 'string' || !value) continue;
      clean[key] = value;
    }
    // 旧版本可能留下上千条；启动时按现有 500 上限裁剪，避免一次解析/应用整张无限表。
    const keys = Object.keys(clean);
    while (keys.length > TOPIC_TRANSLATION_LIMIT) delete clean[keys.shift()];
    for (const [key, value] of Object.entries(clean)) topicCache.set(key, value);
    if (Object.keys(clean).length !== Object.keys(saved).length) {
      cfg.topic_translations = clean;
      scheduleSave('topic_translations', clean);
    }
  }

  function restoreTopicManual() {
    const saved = cfg.topic_manual;
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return;
    const clean = {};
    for (const [key, value] of Object.entries(saved)) {
      if (!isScopedTopicKey(key) || value !== true) continue;
      clean[key] = true;
    }
    const keys = Object.keys(clean);
    while (keys.length > TOPIC_TRANSLATION_LIMIT) delete clean[keys.shift()];
    for (const key of Object.keys(clean)) topicManualKeys.add(key);
    if (Object.keys(clean).length !== Object.keys(saved).length) {
      cfg.topic_manual = clean;
      scheduleSave('topic_manual', clean);
    }
  }

  function mergeTopicTranslations(...sources) {
    const map = {};
    for (const source of sources) {
      if (!source || typeof source !== 'object' || Array.isArray(source)) continue;
      for (const [key, value] of Object.entries(source)) {
        // 共享存储里可能有别的站点的键：保留它们，但不能让旧格式混回来。
        if (isScopedTopicKey(key) && typeof value === 'string' && value) map[key] = value;
      }
    }
    return map;
  }

  function persistTopicTranslation(key, text) {
    // 内存里先合并，GM 写入交给 scheduleSave 的 400ms 防抖；批量翻译不会每条都读整张表。
    const map = { ...(cfg.topic_translations || {}) };
    map[key] = text;
    const keys = Object.keys(map);
    while (keys.length > TOPIC_TRANSLATION_LIMIT) delete map[keys.shift()];
    cfg.topic_translations = map;
    scheduleSave('topic_translations', map);
  }

  function mergeTopicManual(...sources) {
    const map = {};
    for (const source of sources) {
      if (!source || typeof source !== 'object' || Array.isArray(source)) continue;
      for (const [key, value] of Object.entries(source)) {
        if (isScopedTopicKey(key) && value === true) map[key] = true;
      }
    }
    return map;
  }

  function persistTopicManual(key) {
    const map = { ...(cfg.topic_manual || {}) };
    map[key] = true;
    const keys = Object.keys(map);
    while (keys.length > TOPIC_TRANSLATION_LIMIT) delete map[keys.shift()];
    topicManualKeys.add(key);
    cfg.topic_manual = map;
    scheduleSave('topic_manual', map);
  }

  function forgetTopicManual(key) {
    topicManualKeys.delete(key);
    const map = { ...(cfg.topic_manual || {}) };
    if (!map[key]) return;
    delete map[key];
    cfg.topic_manual = map;
    scheduleSave('topic_manual', map);
  }

  // 标题是单行短文本：先保护代码/URL，再做中英补空格与标点，最后还原
  // 标题排版是纯函数；滚动时同一批标题会被反复处理，缓存结果避免重复跑正则。
  const normalizedTitleCache = new Map();
  function normalizeTitleCached(text) {
    const key = String(text || '');
    if (normalizedTitleCache.has(key)) return normalizedTitleCache.get(key);
    const value = normalizeTitle(key);
    if (normalizedTitleCache.size < 2000) normalizedTitleCache.set(key, value);
    return value;
  }

  function normalizeTitle(text) {
    let out = String(text || '').replace(/\s+/g, ' ').trim();
    out = out.replace(/^["'“”‘’「」]+|["'“”‘’「」]+$/g, '');
    // 保护顺序很重要：URL 里带中文（如 /文档v2）时，先补空格会把地址改坏
    const spans = [];
    out = out.replace(TITLE_CODE_SPAN, match => {
      spans.push(match);
      return `\u0000${spans.length - 1}\u0000`;
    });
    out = out.replace(/([\u4e00-\u9fff])([A-Za-z0-9])/g, '$1 $2');
    out = out.replace(/([A-Za-z0-9])([\u4e00-\u9fff])/g, '$1 $2');
    out = out.replace(/([\u4e00-\u9fff\u3400-\u4dbf])([,?!:;])/g, (match, han, punct) => han + HALF_TO_FULL_PUNCT[punct]);
    out = out.replace(/([,?!:;])(?=[\u4e00-\u9fff\u3400-\u4dbf])/g, (match, punct) => HALF_TO_FULL_PUNCT[punct]);
    // 代码片段后的句末问号等仍属于标题标点，转全角但不动代码本身
    out = out.replace(/(\u0000\d+\u0000)([,?!:;])$/g, (match, marker, punct) => marker + HALF_TO_FULL_PUNCT[punct]);
    out = out.replace(/([，？！：；、])\s+/g, '$1');
    out = out.replace(/\s+/g, ' ').trim();
    return out.replace(/\u0000(\d+)\u0000/g, (match, index) => spans[Number(index)]);
  }

  function topicInfo(row) {
    const meta = row.querySelector('[data-stream-id]');
    const inner = row.querySelector('.sidebar-topic-name-inner');
    const topic = stripResolved(String(row.dataset.topicName || inner?.dataset.rbOrig || inner?.textContent || '')).trim();
    return { streamId: meta ? String(meta.dataset.streamId || '') : '', topic, inner };
  }

  function queueTopicRows(root) {
    if (!root || !root.querySelectorAll) return;
    if (root.matches?.('li[data-topic-name]')) { queueTopicRow(root); return; }
    for (const row of root.querySelectorAll('li[data-topic-name]')) queueTopicRow(row);
  }

  function queueTopicRow(row) {
    if (!topicIo || topicObservedRows.has(row)) return;
    topicObservedRows.add(row);
    topicObserveQueue.push(row);
    if (!topicObserveTimer) topicObserveTimer = setTimeout(flushTopicObservation, 0);
  }

  function flushTopicObservation() {
    topicObserveTimer = 0;
    if (document.hidden) return;
    const batch = topicObserveQueue.splice(0, 200);
    for (const row of batch) {
      if (!row.isConnected) { topicObservedRows.delete(row); continue; }
      topicIo.observe(row);
      topicObservedCount++;
    }
    if (topicObserveQueue.length) topicObserveTimer = setTimeout(flushTopicObservation, 0);
  }

  function handleTopicIntersections(entries) {
    let changed = false;
    for (const entry of entries) {
      if (entry.isIntersecting) {
        topicVisibleRows.add(entry.target);
        topicSeenRows.add(entry.target);
        topicDirtyRows.add(entry.target);
        changed = true;
      } else {
        topicVisibleRows.delete(entry.target);
        topicDirtyRows.delete(entry.target);
        changed = true;
      }
    }
    if (changed) scheduleTopicRefresh();
  }

  function handleTopicMutations(records) {
    let dirty = false;
    for (const record of records) {
      for (const node of record.addedNodes) queueTopicRows(node);
      if (record.type === 'attributes' && record.target.matches?.('li[data-topic-name]')) {
        topicDirtyRows.add(record.target);
        dirty = true;
      }
    }
    if (dirty) scheduleTopicRefresh();
  }

  // 按钮贴到未读数左侧的空隙里：right 由未读徽标的实际位置算，标题那侧再用 padding 留出宽度。
  // 只读两个 rect、只在可见行上跑，不参与 4714 行的排版。
  function placeTopicButton(row, button) {
    if (!button) return;
    const rowRect = row.getBoundingClientRect();
    if (!rowRect.width) return;
    const badge = row.querySelector('.topic-markers-and-unreads');
    const badgeLeft = badge ? badge.getBoundingClientRect().left : rowRect.right;
    const right = Math.max(18, Math.round(rowRect.right - badgeLeft + 4));
    button.style.right = right + 'px';
  }
  function updateTopicButton(row, info) {
    const button = topicButtons.get(row);
    if (!button || !button.isConnected) return;
    const unreadText = (row.querySelector('.unread_count')?.textContent || '').trim();
    const unreadClass = String(Math.min(4, unreadText.length));
    if (button.dataset.unreadClass !== unreadClass) {
      for (let index = 0; index <= 4; index++) row.classList.remove(`rb-topic-unread-${index}`);
      row.classList.add(`rb-topic-unread-${unreadClass}`);
      button.dataset.unreadClass = unreadClass;
    }
    placeTopicButton(row, button);
    const data = info || topicInfo(row);
    const translated = !!data.inner?.dataset.rbOrig;
    button.dataset.state = translated ? 'done' : 'idle';
    button.textContent = translated ? '原' : '译';
    button.title = translated ? '显示原标题' : '翻译这个标题';
  }

  function scheduleTopicButtons() {
    if (topicButtonPaused || topicButtonTimer) return;
    topicButtonTimer = setTimeout(flushTopicButtons, 0);
  }

  function flushTopicButtons() {
    topicButtonTimer = 0;
    if (document.hidden) { topicButtonPaused = true; return; }
    // 又开始滚了：这一轮不插，等下一次 settle 的刷新重新排队。
    if (topicButtonPaused || Date.now() - topicScrollAt < TOPIC_SCROLL_SETTLE) {
      topicButtonPaused = true;
      return;
    }
    const batch = [];
    let remaining = false;
    for (const row of topicButtonWanted) {
      if (!row.isConnected) { topicButtonWanted.delete(row); continue; }
      if (topicButtons.has(row)) { topicButtonWanted.delete(row); continue; }
      if (!topicTranslatedRows.has(row) && !topicVisibleRows.has(row)) continue;
      if (batch.length >= TOPIC_BUTTON_BATCH) { remaining = true; break; }
      batch.push(row);
    }
    for (const row of batch) {
      topicButtonWanted.delete(row);
      if (row.isConnected) ensureTopicButton(row);
    }
    if (remaining) scheduleTopicButtons();
  }

  function ensureTopicButton(row) {
    let button = topicButtons.get(row);
    if (button && button.isConnected) return button;
    button = document.createElement('button');
    button.type = 'button';
    button.className = 'rb-translate-btn rb-topic-btn';
    button.dataset.rbBuild = '1';
    button.dataset.rbTopicBtn = '1';
    button.dataset.state = 'idle';
    button.textContent = '译';
    button.title = '翻译这个标题';
    row.classList.add('rb-topic-row');
    row.appendChild(button);
    topicButtons.set(row, button);
    updateTopicButton(row);
    return button;
  }

  function setTopicButtonLoading(row) {
    const button = topicButtons.get(row);
    if (!button) return;
    button.dataset.state = 'loading';
    button.textContent = '';
    button.title = '翻译中…';
  }

  function setTopicButtonError(row, message) {
    const button = topicButtons.get(row);
    if (!button) return;
    button.dataset.state = 'error';
    button.textContent = '!';
    button.title = `${message || '翻译失败'}（点击重试）`;
  }

  function handleTopicButtonClick(event) {
    const button = event.target.closest?.('[data-rb-topic-btn]');
    if (!button) return;
    event.preventDefault();
    event.stopPropagation();
    const row = button.closest('li[data-topic-name]');
    if (!row) return;
    const info = topicInfo(row);
    if (!info.inner || !info.streamId || !info.topic) return;
    const key = topicCacheKey(info.streamId, info.topic);
    if (info.inner.dataset.rbOrig) {
      // 手动还原不是关闭频道：保留缓存，只把这一条标成 hidden，避免自动刷新又盖回来。
      topicHiddenKeys.add(key);
      topicManualLive.delete(key);
      forgetTopicManual(key);
      restoreTopicRow(row);
      return;
    }
    if (!consentOk()) {
      showPanel();
      return;
    }
    topicHiddenKeys.delete(key);
    if (isResolved(key)) {
      const cached = topicCache.get(key);
      if (cached) {
        persistTopicManual(key);
        if (!topicEnabled(info.streamId)) topicManualLive.add(key);
        applyTopicTranslation(row, cached, info);
      } else {
        forgetTopicManual(key);
        restoreTopicRow(row);
      }
      return;
    }
    if (looksLikeIdentifier(info.topic)) return;
    if (topicLimitReached(info.streamId)) {
      button.title = `已达上限 ${topicLimit()}，不能再翻译`;
      return;
    }
    setTopicButtonLoading(row);
    enqueueTopic(info.streamId, info.topic, { manual: true, row });
  }

  function resetTopicObservation(sidebar) {
    if (topicIo) topicIo.disconnect();
    topicIo = new IntersectionObserver(handleTopicIntersections, { threshold: 0 });
    topicVisibleRows.clear();
    topicSeenRows.clear();
    topicDirtyRows.clear();
    topicButtonWanted.clear();
    topicButtonPaused = false;
    if (topicButtonTimer) { clearTimeout(topicButtonTimer); topicButtonTimer = 0; }
    topicObservedRows = new WeakSet();
    topicObservedCount = 0;
    topicObserveQueue = [];
    if (topicObserveTimer) { clearTimeout(topicObserveTimer); topicObserveTimer = 0; }
    queueTopicRows(sidebar);
  }

  function applyTopicTranslation(row, translation, knownInfo) {
    if (ENV.debug) topicApplyCalls++;
    const info = knownInfo || topicInfo(row);
    const text = normalizeTitleCached(stripResolved(translation));
    if (!info.inner || !info.topic || !text) return;
    if (text === normalizeTitleCached(info.topic)) {
      restoreTopicRow(row);
      return;
    }
    if (!info.inner.dataset.rbOrig) info.inner.dataset.rbOrig = stripResolved(info.topic).trim();
    if (info.inner.textContent !== text) {
      // 复用原文本节点，避免 textContent 触发 childList 重建；Zulip 的侧栏观察器
      // 在滚动时对 childList 的反应明显比 characterData 贵。
      const textNode = info.inner.firstChild;
      if (textNode && textNode.nodeType === 3 && info.inner.childNodes.length === 1) textNode.nodeValue = text;
      else info.inner.textContent = text;
    }
    if (info.inner.title !== info.inner.dataset.rbOrig) info.inner.title = info.inner.dataset.rbOrig;
    topicTranslatedRows.add(row);
    updateTopicButton(row, info);
  }

  function restoreTopicRow(row) {
    topicTranslatedRows.delete(row);
    const inner = row.querySelector('.sidebar-topic-name-inner');
    if (!inner) return;
    if (!inner.dataset.rbOrig) { updateTopicButton(row); return; }
    const original = stripResolved(row.dataset.topicName || inner.dataset.rbOrig).trim();
    if (inner.textContent !== original) {
      const textNode = inner.firstChild;
      if (textNode && textNode.nodeType === 3 && inner.childNodes.length === 1) textNode.nodeValue = original;
      else inner.textContent = original;
    }
    if (inner.hasAttribute('title')) inner.removeAttribute('title');
    delete inner.dataset.rbOrig;
    updateTopicButton(row);
  }

  function applyTopicByKey(streamId, topic, translation) {
    for (const row of topicVisibleRows) {
      const info = topicInfo(row);
      if (info.streamId === streamId && info.topic === topic) applyTopicTranslation(row, translation, info);
    }
  }

  function restoreStreamTopics(streamId, keepManual) {
    for (const row of topicTranslatedRows) {
      const info = topicInfo(row);
      if (info.streamId !== streamId) continue;
      if (keepManual && topicManualKeys.has(topicCacheKey(info.streamId, info.topic))) continue;
      restoreTopicRow(row);
    }
  }

  function hasVisibleTopic(item) {
    for (const row of topicVisibleRows) {
      if (!row.isConnected) continue;
      const info = topicInfo(row);
      if (info.streamId === item.streamId && info.topic === item.topic) return true;
    }
    return false;
  }

  function releaseTopicRequest(item) {
    const requested = topicRequested.get(item.streamId);
    if (!requested) return;
    requested.delete(item.topic);
    if (!requested.size) topicRequested.delete(item.streamId);
    ensureTopicMenu();
  }

  function blockTopicUntilConfigChange(item) {
    topicBlocked.add(item.key);
    releaseTopicRequest(item);
  }

  function forgetTopicBlocks() {
    topicBlocked.clear();
  }

  function markVisibleTopicDirty() {
    for (const row of topicVisibleRows) topicDirtyRows.add(row);
    scheduleTopicRefresh();
  }

  function enqueueTopic(streamId, topic, options = {}) {
    const manual = !!options.manual;
    if (!consentOk()) return false;
    if (!manual && !topicEnabled(streamId)) return false;
    if (looksLikeIdentifier(topic) || topicLimitReached(streamId)) return false;
    const key = topicCacheKey(streamId, topic);
    if (isResolved(key)) {
      const cached = topicCache.get(key);
      if (cached) {
        if (manual) {
          persistTopicManual(key);
          topicHiddenKeys.delete(key);
          if (!topicEnabled(streamId)) topicManualLive.add(key);
        }
        if (manual && options.row) applyTopicTranslation(options.row, cached, topicInfo(options.row));
        else applyTopicByKey(streamId, topic, cached);
      }
      return true;
    }
    // 401/缺 key 后不能靠刷新定时器自动重试；等用户改设置时再清除。
    if (topicBlocked.has(key)) return false;
    const queued = topicQueue.find(item => item.key === key);
    if (queued) {
      if (manual) {
        queued.manual = true;
        queued.row = options.row || queued.row;
        if (queued.row) setTopicButtonLoading(queued.row);
      }
      return true;
    }
    if (topicInFlight.has(key)) {
      if (manual) topicManualWanted.add(key);
      return true;
    }
    topicQueue.push({ streamId, topic, key, manual, row: options.row || null });
    pumpTopics();
    return true;
  }

  // 用户标题里可能自带 [[0]]、[[lit0]] 这类字面量。用"原文里不存在的随机前缀"转义，
  // 既不会和程序生成的占位符（[[0]]…）撞号，也不会和用户自己写的 [[lit0]] 撞号。
  const TOPIC_LITERAL_PREFIX = '[[u';
  // 不限制字面量长度：截断会让超长 [[...]] 既不被转义也不被校验，等于漏检。
  const LITERAL_PATTERN = /\[\[[^\[\]\n]*\]\]/g;
  function literalNonce(text) {
    const source = String(text || '');
    for (let attempt = 0; attempt < 16; attempt++) {
      const nonce = Math.random().toString(36).slice(2, 8);
      if (!nonce) continue;
      if (!source.includes(`${TOPIC_LITERAL_PREFIX}${nonce}_`)) return nonce;
    }
    return `n${Date.now().toString(36)}`;
  }
  const literalToken = (nonce, index) => `${TOPIC_LITERAL_PREFIX}${nonce}_${index}]]`;
  function escapeLiteralMarkers(text, store, nonce) {
    return String(text).replace(LITERAL_PATTERN, (match) => {
      const token = literalToken(nonce, store.length);
      store.push(match);
      return token;
    });
  }

  // 还原前按"本次请求实际生成的标记"逐个点名核对：每个恰好出现一次，不许多也不许少，
  // 也不允许出现别的标记；顺序不作要求（模型可以调整语序）。
  function validateTopicMarkers(raw, partCount, literals, nonce) {
    const counts = new Map();
    for (const token of String(raw).match(LITERAL_PATTERN) || []) {
      counts.set(token, (counts.get(token) || 0) + 1);
    }
    const expected = new Set();
    for (let index = 0; index < partCount; index++) expected.add(`[[${index}]]`);
    for (let index = 0; index < literals.length; index++) expected.add(literalToken(nonce, index));
    for (const token of counts.keys()) {
      if (!expected.has(token)) return { ok: false, reason: 'unknown-marker' };
    }
    for (const token of expected) {
      const count = counts.get(token) || 0;
      if (count === 1) continue;
      const literal = token.startsWith(TOPIC_LITERAL_PREFIX);
      return { ok: false, reason: count === 0 ? (literal ? 'literal-marker-lost' : 'marker-lost') : 'marker-duplicated' };
    }
    return { ok: true };
  }

  // 引擎输出不可信时返回 { ok: false }：调用方保留原标题，且不写缓存
  async function translateTopic(topic) {
    const marker = placeholderMarker();
    const literals = [];
    const nonce = literalNonce(topic);
    const source = escapeLiteralMarkers(topic, literals, nonce);
    const info = { parts: [], segments: [source], open: marker.open, close: marker.close };
    protectGlossary(info);
    const output = await translate(info.segments.join('\n'), { engine: cfg.engine, systemPrompt: TOPIC_SYSTEM_PROMPT });
    const raw = output == null ? '' : String(output);
    const verdict = validateTopicMarkers(raw, info.parts.length, literals, nonce);
    if (!verdict.ok) return verdict;
    // 先还原术语占位符（STRAY_STRIP 只认 4 位以上数字，不会误伤用户的 [[0]]），
    // 再把用户字面量换回原文。此后不再扫"残留标记"——原文本来就可以含 [[...]]。
    let text = stripPlaceholdersFromText(raw, info.parts);
    for (let index = 0; index < literals.length; index++) {
      text = text.split(literalToken(nonce, index)).join(literals[index]);
    }
    const normalized = normalizeTitle(text);
    if (!normalized) return { ok: false, reason: 'empty' };
    return { ok: true, text: normalized };
  }

  function finishTopicTranslation(item, text) {
    const manual = item.manual || topicManualWanted.has(item.key);
    topicManualWanted.delete(item.key);
    if (!text || text === normalizeTitleCached(item.topic)) {
      topicCache.set(item.key, '');
      if (manual) {
        forgetTopicManual(item.key);
        topicHiddenKeys.delete(item.key);
        if (item.row && item.row.isConnected) restoreTopicRow(item.row);
      }
      return;
    }
    topicCache.set(item.key, text);
    persistTopicTranslation(item.key, text);
    if (manual) {
      persistTopicManual(item.key);
      topicHiddenKeys.delete(item.key);
      if (!topicEnabled(item.streamId)) topicManualLive.add(item.key);
      if (item.row && item.row.isConnected) applyTopicTranslation(item.row, text, topicInfo(item.row));
      else applyTopicByKey(item.streamId, item.topic, text);
    } else if (topicEnabled(item.streamId)) {
      applyTopicByKey(item.streamId, item.topic, text);
    }
  }

  function reserveTopicRequest(item) {
    const requested = topicRequested.get(item.streamId) || new Set();
    if (requested.has(item.topic) || requested.size >= topicLimit()) return false;
    requested.add(item.topic);
    topicRequested.set(item.streamId, requested);
    if (requested.size === topicLimit()) ensureTopicMenu();
    return true;
  }

  function shouldSkipTopic(item) {
    if (item.manual) {
      // 手动单条不依赖频道开关；但仍要遵守授权、配额和 401 后的钉住状态。
      if (!item.row || !item.row.isConnected) return true;
      if (isResolved(item.key)) {
        const cached = topicCache.get(item.key);
        if (cached) applyTopicTranslation(item.row, cached, topicInfo(item.row));
        else restoreTopicRow(item.row);
        return true;
      }
      return topicLimitReached(item.streamId) || topicBlocked.has(item.key);
    }
    // 等待期间用户可能关掉频道翻译或改了上限，所以真正发请求前再判一次
    return !topicEnabled(item.streamId)
      || topicLimitReached(item.streamId)
      || isResolved(item.key)
      || !hasVisibleTopic(item);
  }

  async function pumpTopics() {
    if (topicPumping || !topicQueue.length) return;
    topicPumping = true;
    try {
      while (topicQueue.length) {
        const item = topicQueue.shift();
        if (shouldSkipTopic(item)) continue;
        const wait = lastTopicStart + cfg.interval * 1000 - Date.now();
        if (wait > 0) await sleep(wait);
        if (shouldSkipTopic(item)) continue;
        if (!reserveTopicRequest(item)) {
          if (item.manual && item.row?.isConnected) setTopicButtonError(item.row, '已达上限');
          continue;
        }
        lastTopicStart = Date.now();
        topicInFlight.add(item.key);
        try {
          const result = await translateTopic(item.topic);
          if (result && result.ok) {
            finishTopicTranslation(item, result.text);
          } else {
            // 输出不可信：保留原标题、不写缓存。自动路径保留额度避免循环；
            // 手动路径释放额度并回到「译」，否则用户再点会被 topicRequested 直接挡掉。
            console.warn('[rb] topic output rejected', { topic: item.topic, reason: result && result.reason });
            if (item.manual) {
              releaseTopicRequest(item);
              if (item.row?.isConnected) {
                restoreTopicRow(item.row);
                updateTopicButton(item.row);
              }
            }
          }
        } catch (error) {
          console.warn('[rb] topic translate failed', { topic: item.topic, error: error?.message || String(error) });
          const kind = error?.kind;
          if (item.manual && item.row?.isConnected) setTopicButtonError(item.row, error?.message || '翻译失败');
          // 配置/认证类失败先钉住这个话题，避免刷新定时器自动重试；
          // 用户改 key、引擎或服务地址时由 forgetTopicBlocks() 解钉。
          if (['auth', 'quota', 'config', 'noapi'].includes(kind)) {
            blockTopicUntilConfigChange(item);
            topicQueue.length = 0;
            // 配置类失败要把原因亮出来（例如 400 的模型名错、缺 key），否则只有行按钮一个 !
            if (error?.message) banner(error.message, 'error');
            return;
          }
        } finally {
          topicInFlight.delete(item.key);
          topicManualWanted.delete(item.key);
        }
      }
    } finally {
      topicPumping = false;
      if (topicQueue.length) pumpTopics();
    }
  }

  function processTopicRow(row) {
    const info = topicInfo(row);
    if (!info.inner || !info.streamId || !info.topic) return;
    const key = topicCacheKey(info.streamId, info.topic);
    if (topicHiddenKeys.has(key)) {
      restoreTopicRow(row);
      return;
    }
    if (!topicEnabled(info.streamId)) {
      const showManual = (cfg.keep_manual_on_disable && topicManualKeys.has(key)) || topicManualLive.has(key);
      const cached = showManual ? topicCache.get(key) : '';
      if (cached) applyTopicTranslation(row, cached, info);
      else restoreTopicRow(row);
      return;
    }
    if (looksLikeIdentifier(info.topic)) {
      if (info.inner.dataset.rbOrig) restoreTopicRow(row);
      return;
    }
    if (isResolved(key)) {
      const text = topicCache.get(key);
      if (!text) {
        restoreTopicRow(row);
        return;
      }
      // 已经显示同一条缓存译文时不再重复走排版/比对，滚动刷新只处理真正换行的行。
      if (info.inner.dataset.rbOrig && info.inner.textContent === normalizeTitleCached(stripResolved(text))) return;
      applyTopicTranslation(row, text, info);
      return;
    }
    if (info.inner.dataset.rbOrig) restoreTopicRow(row);
    enqueueTopic(info.streamId, info.topic);
  }

  function refreshTopicRows() {
    if (document.hidden) return;
    if (ENV.debug) topicRefreshRuns++;
    // 滚动过程中不写标题 DOM；等停止后再处理最终可见集合，减少 textContent 布局。
    const scrollWait = TOPIC_SCROLL_SETTLE - (Date.now() - topicScrollAt);
    if (scrollWait > 0) {
      scheduleTopicRefresh(scrollWait);
      return;
    }
    for (const row of topicTranslatedRows) if (!row.isConnected) topicTranslatedRows.delete(row);
    for (const row of topicVisibleRows) if (!row.isConnected) { topicVisibleRows.delete(row); topicDirtyRows.delete(row); }
    for (const row of topicDirtyRows) if (!row.isConnected) topicDirtyRows.delete(row);
    for (const row of topicSeenRows) {
      if (!row.isConnected) {
        topicSeenRows.delete(row);
        topicButtonWanted.delete(row);
      } else if (!topicButtons.has(row)) {
        topicButtonWanted.add(row);
      }
    }
    topicButtonPaused = false;
    if (topicButtonWanted.size) scheduleTopicButtons();

    // 只处理脏行：新进视口、缓存到达、开关/上限变化。每批最多 200 行，避免
    // 201 行以上的首屏被一个 300ms 定时器一次吃完；剩余脏行继续排下一批。
    const batch = [];
    for (const row of topicDirtyRows) {
      topicDirtyRows.delete(row);
      if (row.isConnected) batch.push(row);
      if (batch.length >= TOPIC_REFRESH_BATCH) break;
    }
    for (const row of batch) processTopicRow(row);
    if (topicDirtyRows.size) scheduleTopicRefresh();
  }

  function scheduleTopicRefresh(delay = 300) {
    if (document.hidden || topicRefreshTimer) return;
    topicRefreshTimer = setTimeout(() => {
      topicRefreshTimer = 0;
      if (!topicSidebar || !topicSidebar.isConnected) ensureTopicObserver();
      refreshTopicRows();
    }, Math.max(0, delay));
  }

  function parseMenuStreamId(menu) {
    for (const link of menu.querySelectorAll('a[href]')) {
      const href = link.getAttribute('href') || '';
      const match = href.match(/#(?:channels|topics\/channel|narrow\/channel)\/(\d+)/);
      if (match) return match[1];
    }
    return '';
  }

  function createTopicMenuItem() {
    const item = document.createElement('li');
    item.className = 'link-item popover-menu-list-item';
    item.dataset.rbTopicToggle = '1';
    const link = document.createElement('a');
    link.className = 'popover-menu-link';
    link.setAttribute('role', 'menuitem');
    link.tabIndex = 0;
    const label = document.createElement('span');
    link.appendChild(label);
    item.appendChild(link);
    link.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      if (item.dataset.streamId) toggleTopicStream(item.dataset.streamId);
    });
    return item;
  }

  function createTopicClearItem() {
    const item = document.createElement('li');
    item.className = 'link-item popover-menu-list-item';
    item.dataset.rbTopicClear = '1';
    const link = document.createElement('a');
    link.className = 'popover-menu-link';
    link.setAttribute('role', 'menuitem');
    link.tabIndex = 0;
    const label = document.createElement('span');
    label.textContent = '清除本频道标题缓存';
    link.appendChild(label);
    item.appendChild(link);
    link.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      if (item.dataset.streamId) clearTopicCacheForStream(item.dataset.streamId);
    });
    return item;
  }

  function ensureTopicMenu() {
    const menus = document.querySelectorAll('#stream-actions-menu-popover');
    const menu = menus[menus.length - 1];
    if (!menu) return;
    const streamId = lastStreamMenuId || parseMenuStreamId(menu);
    if (!streamId) return;
    let item = menu.querySelector('[data-rb-topic-toggle]');
    if (!item) {
      const list = menu.querySelector('ul');
      if (!list) return;
      item = createTopicMenuItem();
      const separator = list.querySelector('.popover-menu-separator');
      if (separator) separator.after(item);
      else if (list.firstElementChild) list.firstElementChild.after(item);
      else list.appendChild(item);
    }
    item.dataset.streamId = String(streamId);
    const label = item.querySelector('span');
    if (label) {
      const base = topicEnabled(streamId) ? '显示原标题' : '翻译话题标题';
      label.textContent = topicLimitReached(streamId) ? `${base}（已达上限 ${topicLimit()}）` : base;
    }
    let clear = menu.querySelector('[data-rb-topic-clear]');
    if (!clear) {
      const list = menu.querySelector('ul');
      if (!list) return;
      clear = createTopicClearItem();
      item.after(clear);
    }
    clear.dataset.streamId = String(streamId);
  }

  function clearTopicCacheForStream(streamId) {
    const id = String(streamId);
    const prefix = `${SITE_SCOPE}|${id}:`;
    const translations = { ...(cfg.topic_translations || {}) };
    const manual = { ...(cfg.topic_manual || {}) };
    let removed = 0;
    let manualRemoved = 0;
    for (const key of Object.keys(translations)) {
      if (!key.startsWith(prefix)) continue;
      delete translations[key];
      topicCache.delete(key);
      removed++;
    }
    for (const key of Object.keys(manual)) {
      if (!key.startsWith(prefix)) continue;
      delete manual[key];
      topicManualKeys.delete(key);
      manualRemoved++;
    }
    for (const key of topicHiddenKeys) if (key.startsWith(prefix)) topicHiddenKeys.delete(key);
    for (const key of topicManualLive) if (key.startsWith(prefix)) topicManualLive.delete(key);
    for (const key of topicBlocked) if (key.startsWith(prefix)) topicBlocked.delete(key);
    for (let index = topicQueue.length - 1; index >= 0; index--) {
      if (String(topicQueue[index].streamId) === id) topicQueue.splice(index, 1);
    }
    topicRequested.delete(id);
    // 直接落盘，避免 flushSaves 的“合并旧存储”把刚删掉的键又加回来。
    pendingSaves.delete('topic_translations');
    pendingSaves.delete('topic_manual');
    cfg.topic_translations = translations;
    cfg.topic_manual = manual;
    settings.save({ topic_translations: translations, topic_manual: manual });
    restoreStreamTopics(id, false);
    if (topicEnabled(id)) {
      for (const row of topicVisibleRows) topicDirtyRows.add(row);
      scheduleTopicRefresh();
    }
    console.info('[rb] topic cache cleared', {
      site: SITE_SCOPE,
      streamId: id,
      translations: removed,
      manual: manualRemoved,
    });
    ensureTopicMenu();
  }

  function toggleTopicStream(streamId) {
    const id = String(streamId);
    const enabled = !topicEnabled(id);
    const ids = new Set(Array.isArray(cfg.topic_streams) ? cfg.topic_streams.map(String) : []);
    const key = topicStreamKey(id);
    if (enabled) ids.add(key); else ids.delete(key);
    cfg.topic_streams = [...ids];
    settings.save({ topic_streams: cfg.topic_streams });
    if (!enabled) {
      for (let index = topicQueue.length - 1; index >= 0; index--) {
        if (!topicQueue[index].manual && topicQueue[index].streamId === id) topicQueue.splice(index, 1);
      }
      // 关频道 = 还原该频道所有标题（含手动），并清掉手动隐藏状态；
      // 再次开启时按批量语义重新应用缓存/翻译。
      for (const hiddenKey of topicHiddenKeys) {
        if (hiddenKey.startsWith(`${SITE_SCOPE}|${id}:`)) topicHiddenKeys.delete(hiddenKey);
      }
      for (const liveKey of topicManualLive) {
        if (liveKey.startsWith(`${SITE_SCOPE}|${id}:`)) topicManualLive.delete(liveKey);
      }
      restoreStreamTopics(id, !!cfg.keep_manual_on_disable);
    } else {
      // 开启频道是第三类“需要重新判断”的入口：可见行重新进脏集合。
      for (const row of topicVisibleRows) topicDirtyRows.add(row);
    }
    scheduleTopicRefresh();
    ensureTopicMenu();
  }

  function handleTopicMenuClick(event) {
    if (event.target.closest?.('#left-sidebar')) scheduleTopicRefresh();
    const icon = event.target.closest?.('.stream-sidebar-menu-icon');
    if (!icon) return;
    const row = icon.closest('[data-stream-id]');
    if (row) lastStreamMenuId = String(row.dataset.streamId || '');
    setTimeout(ensureTopicMenu, 0);
    setTimeout(ensureTopicMenu, 100);
    setTimeout(ensureTopicMenu, 300);
  }

  function ensureTopicObserver() {
    if (document.hidden) return;
    const sidebar = document.querySelector('#left-sidebar');
    if (!sidebar) return;
    if (sidebar === topicSidebar) return;
    if (topicObserver) topicObserver.disconnect();
    topicSidebar = sidebar;
    if (!topicDelegateBound.has(sidebar)) {
      // 一个委托监听器覆盖整条侧栏；按钮本身不再各自挂 click。
      sidebar.addEventListener('click', handleTopicButtonClick);
      topicDelegateBound.add(sidebar);
    }
    topicObserver = new MutationObserver(handleTopicMutations);
    topicObserver.observe(sidebar, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-topic-name'] });
    resetTopicObservation(sidebar);
    scheduleTopicRefresh();
  }

  function pausePageObservers() {
    if (observer) observer.disconnect();
    if (topicObserver) topicObserver.disconnect();
    if (topicIo) topicIo.disconnect();
    if (pageObserver) pageObserver.disconnect();
    if (frameId) { cancelAnimationFrame(frameId); frameId = 0; }
    if (timer) { clearTimeout(timer); timer = 0; }
    if (topicRefreshTimer) { clearTimeout(topicRefreshTimer); topicRefreshTimer = 0; }
    if (topicObserveTimer) { clearTimeout(topicObserveTimer); topicObserveTimer = 0; }
    if (topicButtonTimer) { clearTimeout(topicButtonTimer); topicButtonTimer = 0; }
    topicButtonPaused = true;
  }

  function resumePageObservers() {
    if (pageObserver) pageObserver.observe(document.body, { childList: true });
    startObs();
    const sidebar = document.querySelector('#left-sidebar');
    if (sidebar) {
      ensureTopicObserver();
      if (topicObserver) {
        topicObserver.observe(sidebar, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['data-topic-name'],
        });
      }
      resetTopicObservation(sidebar);
      scheduleTopicRefresh(0);
    }
    dirty = true;
    pending.clear();
    lastScanAt = 0;
    schedule();
    if (cfg.auto) { requeueVisible(); pump(); }
  }

  function handleVisibilityChange() {
    if (document.hidden) pausePageObservers();
    else resumePageObservers();
  }

  function startTopicFeatures() {
    document.addEventListener('click', handleTopicMenuClick, true);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    document.addEventListener('scroll', () => {
      topicScrollAt = Date.now();
      // 滚动期间暂停按钮物化，避免按钮插入落在滚动帧里。
      topicButtonPaused = true;
      if (topicButtonTimer) { clearTimeout(topicButtonTimer); topicButtonTimer = 0; }
      if (ENV.debug) topicScrollEvents++;
      if (!topicSidebar || !topicSidebar.isConnected) ensureTopicObserver();
    }, { capture: true, passive: true });
    pageObserver = new MutationObserver(() => {
      if (!document.hidden) ensureTopicObserver();
    });
    if (document.hidden) return;
    pageObserver.observe(document.body, { childList: true });
    ensureTopicObserver();
    scheduleTopicRefresh();
  }

  /* ============================================================
 * 扫描与观察：Zulip 只渲染视窗附近约 250 行，滚动会反复卸载/挂载，
 * 因此状态必须按 message-id 存在内存里，不能依赖 DOM 节点存活。
 * 观察器只挂 childList，class 变化在 scan 里用快照比对。
 * ============================================================ */


  function learnSelfName(row, className) {
    if (!className.includes('locally-echoed')) return;
    const sender = (row.querySelector('.message_sender')?.textContent || '').trim().replace(/[:：]$/, '');
    if (sender) learnedSelf.add(sender.toLowerCase());
  }

  function refreshRow(row, id, newIds) {
    const className = row.className;
    const previous = CLASS.get(id);
    CLASS.set(id, className);
    learnSelfName(row, className); // 本地回显是唯一能稳定读到发送者名的时机，只记内存
    if (previous !== undefined && previous !== className) {
      const compactBefore = !previous.includes('messagebox-includes-sender');
      const compactNow = !className.includes('messagebox-includes-sender');
      if (compactBefore !== compactNow) compact(BUTTONS.get(row), row);
      // 本地回显确认时行不会重新挂载，只能靠 class 快照变化补一次自动翻译
      if (previous.includes('locally-echoed') && !className.includes('locally-echoed') && cfg.auto && newIds) newIds.add(id);
    }
    const state = STATE.get(id);
    if (!state || state.phase === 'loading') return;
    const md = row.querySelector(SELECTORS.md);
    const stale = !md || !md.isConnected || state.source !== sourceFingerprint(md);
    if (stale) {
      // 编辑后旧译文必须失效；不自动重翻，避免消耗额度或打断用户正在写的编辑
      const box = row.querySelector('.rb-translation[data-rb-build]');
      if (box) box.remove();
      STATE.delete(id);
      translated.delete(id);
      syncBtn(row, BUTTONS.get(row));
      return;
    }
    if (state.phase !== 'done') return;
    if (!row.querySelector('.rb-translation[data-rb-build]')) renderTr(row, state.text, state.hidden, state.parts);
  }

  // 每帧只做注入/状态同步；编辑检测靠 source 指纹比对
  function scan(newIds) {
    if (document.hidden) { dirty = true; return; }
    if (scanning) { dirty = true; return; }
    scanning = true;
    scanRuns++;
    try {
      mountNav();
      if (!ENV.container || !ENV.container.isConnected) {
        if (observer) observer.disconnect();
        probe();
        if (!ENV.container) return;
        startObs();
      }
      const container = ENV.container;
      if (!container) return;
      const alive = new Set();
      for (const row of container.querySelectorAll(SELECTORS.row)) {
        const id = row.dataset.messageId;
        if (!id) continue;
        alive.add(id);
        const seenBefore = SEEN.has(id);
        SEEN.add(id);
        const existing = BUTTONS.get(row);
        const btn = existing && existing.isConnected ? existing : ensureBtn(row);
        refreshRow(row, id, newIds);
        syncBtn(row, btn);
        if (!cfg.auto || !newIds) continue;
        if (STATE.get(id)?.phase) continue;
        // 新行/本地回显确认即使没进 pending，也补一次自动翻译；老行不重复排队
        if (!newIds.has(id) && seenBefore) continue;
        if (!isNearViewport(row, 0)) continue;
        enqueueAuto(id);
      }
      pruneState(alive);
    } finally {
      scanning = false;
      if (dirty && !document.hidden) schedule();
    }
  }

  // 不在 DOM 的 error/idle 状态及时清掉，done 留作重挂载缓存
  function pruneState(alive) {
    for (const id of CLASS.keys()) {
      if (!alive.has(id)) CLASS.delete(id);
    }
    for (const id of SEEN) {
      if (!alive.has(id)) SEEN.delete(id);
    }
    for (const [id, state] of STATE) {
      if (alive.has(id)) continue;
      if (state.phase === 'error' || state.phase === 'idle') STATE.delete(id);
    }
    while (STATE.size > STATE_LIMIT) {
      let removed = false;
      for (const [id, state] of STATE) {
        if (state.phase !== 'done') continue;
        STATE.delete(id);
        removed = true;
        break;
      }
      if (!removed) break;
    }
  }
  // 文本节点没有 closest，先取 parentElement；否则 characterData 永远被当成“外部变化”
  function isOwnNode(node) {
    const element = node.nodeType === 3 ? node.parentElement : node;
    return !!(element && element.nodeType === 1 && element.closest('.rb-translation, .rb-translate-btn, .rb-nav-btn, .rb-panel'));
  }
  let observer = null;
  let frameId = 0;
  let timer = 0;
  let dirty = false;
  let scanning = false;
  let scanRuns = 0;
  let lastScanAt = 0;
  let pending = new Set();
  const SEEN = new Set();
  const SCAN_MIN_INTERVAL = 200;

  function schedule() {
    dirty = true;
    if (document.hidden) return;
    // rAF 只负责尽快醒一次；真正扫描受 200ms 最小间隔约束，连续 mutation 最多 5 次/秒。
    if (!frameId) frameId = requestAnimationFrame(() => { frameId = 0; flush(); });
    if (!timer) timer = setTimeout(flush, SCAN_MIN_INTERVAL);
  }

  // rAF 合并后的统一扫描入口，pending 在这里一次性取走
  function flush() {
    if (!dirty || document.hidden) return;
    const wait = SCAN_MIN_INTERVAL - (Date.now() - lastScanAt);
    if (wait > 0) {
      if (!timer) timer = setTimeout(flush, wait);
      return;
    }
    dirty = false;
    lastScanAt = Date.now();
    if (timer) { clearTimeout(timer); timer = 0; }
    const ids = pending;
    pending = new Set();
    scan(ids);
  }

  function classMutationChanged(record) {
    const element = record.target;
    if (!(element instanceof Element) || !element.matches(SELECTORS.row)) return false;
    const id = element.dataset.messageId;
    if (!id) return false;
    const before = CLASS.get(id) || '';
    const after = element.className;
    const echoChanged = before.includes('locally-echoed') !== after.includes('locally-echoed');
    if (!echoChanged) return false;
    pending.add(id);
    return true;
  }

  function handleMutations(records) {
    if (document.hidden) return;
    let changed = false;
    for (const record of records) {
      if (isOwnNode(record.target)) continue;
      if (record.type === 'attributes') {
        if (record.attributeName === 'class') {
          if (classMutationChanged(record)) changed = true;
        } else {
          // href/src 变了说明正文可能没变但链接目的地变了，也要触发失效检查
          if (record.target.closest?.(SELECTORS.row)) changed = true;
        }
        continue;
      }
      if (record.type === 'characterData') {
        if (record.target.parentElement?.closest(SELECTORS.row)) changed = true;
        continue;
      }
      for (const node of record.addedNodes) {
        if (isOwnNode(node)) continue;
        changed = true;
        if (node.nodeType !== 1) continue;
        const rows = node.matches(SELECTORS.row) ? [node] : [...node.querySelectorAll(SELECTORS.row)];
        for (const row of rows) if (row.dataset.messageId) pending.add(row.dataset.messageId);
      }
      for (const node of record.removedNodes) {
        if (!isOwnNode(node)) changed = true;
      }
    }
    if (changed) schedule();
  }

  function startObs() {
    if (!ENV.container || document.hidden) return;
    if (observer) observer.disconnect();
    // 观察 childList / characterData / class：unread 也会改 class，
    // 但回调里只在 locally-echoed 变化时才真正 schedule。
    observer = new MutationObserver(handleMutations);
    observer.observe(ENV.container, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['class', 'href', 'src'],
    });
  }
  /* ============================================================
 * 设置面板：所有输入都通过 data-k 走同一套 GM 读写，
 * 引擎切换只控制 fieldset 显隐，不销毁用户已填的内容。
 * ============================================================ */
  const PANEL_HTML = `
  <div class="rb-panel-head">
    <span>逐条翻译设置</span>
    <button type="button" class="rb-close">×</button>
  </div>
  <div class="rb-banner" hidden></div>
  <div class="rb-privacy" hidden>
    <p></p>
    <button type="button" class="rb-privacy-ok">我知道了</button>
  </div>
  <label class="rb-field">引擎
    <select data-k="engine">
      <option value="chrome">chrome（本地）</option>
      <option value="openai" title="OpenAI / DeepSeek / Ollama 等兼容实现">AI 模型（chat 接口）</option>
    </select>
  </label>
  <div class="rb-hint">AI 模型 = OpenAI / DeepSeek / Ollama 等兼容实现</div>
  <label class="rb-field">目标语言（简体中文）
    <span class="rb-static">zh-CN</span>
  </label>
  <label class="rb-field">
    <input type="checkbox" data-k="auto">默认自动翻译
  </label>
  <button type="button" class="rb-pause-auto" hidden>暂停自动翻译</button>
  <label class="rb-field">限速
    <input type="number" data-k="interval" min="1" max="30"> 秒/请求
  </label>
  <label class="rb-field">话题上限
    <input type="number" data-k="topic_limit" min="1" max="1000"> 条/频道
  </label>
  <label class="rb-field">
    <input type="checkbox" data-k="keep_manual_on_disable">关闭频道开关时保留手动翻译的标题
  </label>
  <label class="rb-field">
    <input type="checkbox" data-k="skip_self">跳过自己发的消息
  </label>
  <label class="rb-field">
    <input type="checkbox" data-k="skip_dm">私信不翻译
  </label>
  <label class="rb-field">
    <input type="checkbox" data-k="keep_media">译文里保留代码和图片
  </label>
  <label class="rb-field">我的显示名
    <input data-k="self_name" placeholder="留空则从导航栏读取">
  </label>
  <div class="rb-self-note" hidden>未识别到你的显示名，暂时无法自动跳过自己发的消息；可在上方手动填写。</div>
  <label class="rb-field">术语保护
    <textarea data-k="glossary" rows="4"></textarea>
  </label>
  <div class="rb-hint">一行一个，这些词不会被翻译</div>
  <label class="rb-field rb-prompt-field">翻译提示词
    <button type="button" class="rb-reset-prompt" disabled>默认</button>
    <textarea data-k="system_prompt" rows="4"></textarea>
  </label>
  <div class="rb-hint rb-prompt-hint"></div>
  <div class="rb-hint rb-ai-hint"></div>
  <fieldset class="rb-engine">
    <label class="rb-field">服务商 <select data-k="openai_provider">
      <option value="">自定义</option>
      <option value="deepseek">DeepSeek（已实测）</option>
    </select></label>
    <div class="rb-hint rb-provider-hint"></div>
    <label class="rb-field">Base URL <input data-k="openai_base_url"></label>
    <label class="rb-field">API key <input type="password" data-k="openai_key"></label>
    <button type="button" class="rb-clear-key" title="删除已保存在本机的 API key">清除已存 key</button>
    <label class="rb-field">模型 <input data-k="openai_model"></label>
  </fieldset>
  <div class="rb-status">
    <span class="rb-status-text"></span>
    <button type="button" class="rb-resume" hidden>继续</button>
  </div>`;

  function renderBanner() {
    if (!panelEl) return;
    const element = panelEl.querySelector('.rb-banner');
    element.hidden = !bannerState;
    element.textContent = bannerState ? bannerState.message : '';
    element.dataset.kind = bannerState ? bannerState.kind : 'error';
  }

  function banner(message, kind) {
    bannerState = message ? { message, kind: kind || 'error' } : null;
    renderBanner();
  }

  function clearBanner() {
    banner(null);
  }

  // 成功说明认证/余额条件已恢复；积压暂停则保留横幅，等用户手动继续
  function handleSuccessRecovery() {
    if (!paused) {
      clearBanner();
      return;
    }
    if (pauseReason !== 'auth' && pauseReason !== 'quota') return;
    paused = false;
    pauseReason = '';
    clearBanner();
    syncNavState();
    // 等当前 translateRow 的 finally 清掉 inFlight 后再补排视口
    setTimeout(resumeQueue, 0);
  }

  function syncPrivacy(isChatEngine) {
    const privacy = panelEl.querySelector('.rb-privacy');
    const origin = baseOrigin(cfg.openai_base_url);
    const approved = consentOk();
    privacy.querySelector('p').textContent = isChatEngine
      ? `使用 AI 模型时，消息正文和你的 API key 会发送到 ${origin || '你配置的 Base URL'}。请只填写你信任的服务地址。`
      : 'Chrome 本地引擎在浏览器内完成翻译，消息正文不会离开这台电脑。';
    const confirm = privacy.querySelector('.rb-privacy-ok');
    if (confirm) confirm.textContent = isChatEngine ? '同意发送' : '我知道了';
    privacy.hidden = approved;
    privacy.classList.toggle('rb-privacy-attention', !approved);
  }

  function syncPanel() {
    if (!panelEl) return;
    for (const field of panelEl.querySelectorAll('[data-k]')) {
      if (field.dataset.k === 'openai_key') {
        field.placeholder = cfg.openai_key ? '已配置（留空表示不修改）' : '粘贴你的 API key';
        if (field !== document.activeElement) field.value = '';
        continue;
      }
      const value = cfg[field.dataset.k];
      if (field.type === 'checkbox') field.checked = !!value;
      else if (field !== document.activeElement) field.value = value ?? '';
    }
    const isChatEngine = cfg.engine === 'openai';
    const aiHint = panelEl.querySelector('.rb-ai-hint');
    aiHint.hidden = isChatEngine;
    aiHint.textContent = isChatEngine ? '' : '当前用本地引擎，以下四项仅在切到「AI 模型」后生效';
    const providerSelect = panelEl.querySelector('[data-k="openai_provider"]');
    if (providerSelect && document.activeElement !== providerSelect) {
      providerSelect.value = String(cfg.openai_provider || '');
    }
    const providerHintEl = panelEl.querySelector('.rb-provider-hint');
    if (providerHintEl) {
      const preset = PROVIDERS[cfg.openai_provider];
      providerHintEl.textContent = providerHint
        || (preset ? `已选 ${preset.label}：地址和模型都是预设，可手动改` : '选服务商可自动填好地址和模型名；模型为空时不会发请求');
    }
    // 能带 system prompt 的是 chat/completions 接口形态；Chrome 是纯翻译接口，没有 messages
    const promptField = panelEl.querySelector('[data-k="system_prompt"]');
    const promptHint = panelEl.querySelector('.rb-prompt-hint');
    promptField.disabled = !isChatEngine;
    if (isChatEngine) promptHint.textContent = '仅对 chat 接口（OpenAI / DeepSeek / Ollama 等）生效';
    else promptHint.textContent = '当前引擎是纯翻译接口，不支持自定义提示词';
    const resetPrompt = panelEl.querySelector('.rb-reset-prompt');
    if (resetPrompt) resetPrompt.disabled = String(cfg.system_prompt || '') === DEFAULT_SYSTEM_PROMPT;
    const pauseAutoButton = panelEl.querySelector('.rb-pause-auto');
    if (pauseAutoButton) pauseAutoButton.hidden = !cfg.auto;
    syncPrivacy(isChatEngine);
    panelEl.querySelector('.rb-self-note').hidden = !cfg.skip_self || selfNames().length > 0 || learnedSelf.size > 0;
    panelEl.querySelector('.rb-status-text').textContent = `已翻译 ${translated.size} 条 · 队列 ${queue.length}${paused ? ' · 已暂停' : ''}`;
    panelEl.querySelector('.rb-resume').hidden = !paused;
    renderBanner();
  }

  let saveTimer = 0;
  let keySaveTimer = 0;
  const pendingSaves = new Map();

  // 输入时立即更新 cfg 供界面/请求使用，但 GM_setValue 400ms 合并一次
  function flushSaves() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = 0;
    }
    if (!pendingSaves.size) return;
    const patch = Object.fromEntries(pendingSaves);
    pendingSaves.clear();
    if (patch.topic_translations) {
      // 落盘前再合并一次，覆盖两个标签页在同一防抖窗口内各自写入的情况
      const merged = mergeTopicTranslations(readSetting('topic_translations', {}), patch.topic_translations);
      const keys = Object.keys(merged);
      while (keys.length > TOPIC_TRANSLATION_LIMIT) delete merged[keys.shift()];
      patch.topic_translations = merged;
      cfg.topic_translations = merged;
    }
    if (patch.topic_manual) {
      const mergedManual = mergeTopicManual(readSetting('topic_manual', {}), patch.topic_manual);
      const keys = Object.keys(mergedManual);
      while (keys.length > TOPIC_TRANSLATION_LIMIT) delete mergedManual[keys.shift()];
      patch.topic_manual = mergedManual;
      cfg.topic_manual = mergedManual;
    }
    settings.save(patch);
  }

  function scheduleSave(key, value) {
    cfg[key] = value;
    pendingSaves.set(key, value);
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(flushSaves, 400);
  }

  function clearKeySaveTimer() {
    if (keySaveTimer) clearTimeout(keySaveTimer);
    keySaveTimer = 0;
  }

  function persistKey(key) {
    const origin = baseOrigin(cfg.openai_base_url);
    if (origin) keyByOrigin.set(origin, key);
    scheduleSave('openai_key', key);
    scheduleSave('openai_key_origin', origin);
    flushSaves();
    clearPauseState();
    forgetTopicBlocks();
    markVisibleTopicDirty();
    syncNavState();
    // 认证失败后改好 key：让当前可见但未缓存的话题重新入队一次（不刷新页面）。
    scheduleTopicRefresh();
  }

  // 输入 key 时 500ms 防抖保存，但不碰输入框内容；失焦/关闭时才清空
  function scheduleKeySave(field) {
    clearKeySaveTimer();
    keySaveTimer = setTimeout(() => {
      keySaveTimer = 0;
      const value = String(field.value || '').trim();
      if (!value) return;
      persistKey(value);
      syncPanel();
    }, 500);
  }

  function clearStoredKey(options = {}) {
    clearKeySaveTimer();
    const origin = cfg.openai_key_origin || baseOrigin(cfg.openai_base_url);
    if (options.forget !== false && origin) keyByOrigin.delete(origin);
    scheduleSave('openai_key', '');
    scheduleSave('openai_key_origin', '');
    const field = panelEl ? panelEl.querySelector('[data-k="openai_key"]') : null;
    if (field) field.value = '';
    flushSaves();
  }

  // 失焦/关闭时提交 key，并清空输入框避免明文长期留在页面 DOM
  function saveKeyOnBlur(field, value) {
    clearKeySaveTimer();
    const key = String(value || '').trim();
    if (!key) {
      syncPanel();
      return;
    }
    persistKey(key);
    field.value = '';
    syncPanel();
  }

  // Base URL 的 origin（协议+主机+端口）变化时作废已保存的密钥，避免把 key 发到新地址
  function invalidateKeyOnHostChange(value) {
    const nextOrigin = baseOrigin(value);
    if (!nextOrigin) return;
    const currentOrigin = cfg.openai_key_origin || baseOrigin(cfg.openai_base_url);
    if (currentOrigin && cfg.openai_key) keyByOrigin.set(currentOrigin, cfg.openai_key);
    if (nextOrigin === currentOrigin) return;
    // 落盘仍只保留当前 key；切回本次会话里用过的 origin 时从内存映射恢复，
    // 避免把同一个 key 发给别的服务，也避免用户来回切换时反复重填。
    clearStoredKey({ forget: false });
    const nextKey = keyByOrigin.get(nextOrigin);
    if (!nextKey) return;
    cfg.openai_key = nextKey;
    cfg.openai_key_origin = nextOrigin;
    scheduleSave('openai_key', nextKey);
    scheduleSave('openai_key_origin', nextOrigin);
    flushSaves();
  }

  function handleAutoDisabled() {
    queue.length = 0;
    if (pauseReason !== 'flood') return;
    paused = false;
    pauseReason = '';
    banner(null);
    syncNavState();
  }

  function readFieldValue(field) {
    let value = field.type === 'checkbox' ? field.checked : field.value;
    if (field.type === 'number') {
      const min = Number(field.min) || 1;
      const max = Number(field.max) || 30;
      value = Math.min(max, Math.max(min, Number(value) || min));
    }
    return value;
  }

  function handleKeyField(field, event) {
    const value = readFieldValue(field);
    if (event.type === 'change') saveKeyOnBlur(field, value);
    else scheduleKeySave(field);
  }

  function handleNumberField(field, event) {
    const value = readFieldValue(field);
    scheduleSave(field.dataset.k, value);
    if (event.type === 'change') flushSaves();
    if (field.dataset.k === 'topic_limit') {
      for (const row of topicVisibleRows) topicDirtyRows.add(row);
      scheduleTopicRefresh();
      ensureTopicMenu();
    }
    syncPanel();
  }

  function handleEngineField(field, event) {
    const value = readFieldValue(field);
    if (field.dataset.k === 'openai_base_url') invalidateKeyOnHostChange(value);
    if (['engine', 'openai_base_url'].includes(field.dataset.k)) {
      forgetTopicBlocks();
      markVisibleTopicDirty();
    }
    scheduleSave(field.dataset.k, value);
    if (field.dataset.k === 'engine') gateAutoOnChromeModel();
    // 手改 Base URL（change）时按主机名反推服务商，顺手把模型名填上；
    // 只在模型为空或仍是预设值时覆盖，用户自己改过的模型不动。
    if (field.dataset.k === 'openai_base_url' && event.type === 'change') {
      const detected = providerFromBase(value);
      const currentModel = String(cfg.openai_model || '').trim();
      const currentPreset = PROVIDERS[cfg.openai_provider]?.model || '';
      providerHint = '';
      if (detected) {
        scheduleSave('openai_provider', detected);
        // 只有"模型为空"或"模型还是上一个预设值"才覆盖；用户自己填的任意模型名都保留
        if (!currentModel || currentModel === currentPreset) {
          scheduleSave('openai_model', PROVIDERS[detected].model);
          providerHint = `已按地址自动填入模型 ${PROVIDERS[detected].model}，可修改`;
        } else {
          providerHint = `已识别为 ${PROVIDERS[detected].label}，模型保持你填的 ${currentModel}`;
        }
      } else {
        scheduleSave('openai_provider', '');
      }
    }
    // 用户手改模型：把"已自动填入"的提示清掉，免得误导
    if (field.dataset.k === 'openai_model') providerHint = '';
    // 从本地引擎切到 AI 模型时，地址认得出但模型空着，顺手补一次
    if (field.dataset.k === 'engine' && value === 'openai' && !String(cfg.openai_model || '').trim()) {
      const guessed = providerFromBase(cfg.openai_base_url);
      if (guessed) {
        scheduleSave('openai_provider', guessed);
        scheduleSave('openai_model', PROVIDERS[guessed].model);
        providerHint = `已按地址自动填入模型 ${PROVIDERS[guessed].model}，可修改`;
      }
    }
    if (event.type === 'change') flushSaves();
    clearPauseState();
    syncNavState();
    syncPanel();
  }

  // 选服务商：把地址和模型一起换成预设。选了就等于明确要用这一家，覆盖旧值。
  function handleProviderField(field, event) {
    const key = String(field.value || '');
    scheduleSave('openai_provider', key);
    const preset = PROVIDERS[key];
    if (preset) {
      scheduleSave('openai_base_url', preset.base);
      scheduleSave('openai_model', preset.model);
      invalidateKeyOnHostChange(preset.base);
      forgetTopicBlocks();
      markVisibleTopicDirty();
      providerHint = `已填入 ${preset.label} 的默认地址和模型`;
    } else {
      providerHint = '自定义：地址和模型都要自己填';
    }
    if (event.type === 'change') flushSaves();
    clearPauseState();
    syncNavState();
    syncPanel();
  }

  function handleAutoField(field, event) {
    const value = readFieldValue(field);
    scheduleSave('auto', value);
    if (event.type === 'change') flushSaves();
    if (!value) handleAutoDisabled();
    else gateAutoOnChromeModel();
    syncPanel();
  }

  function pauseAuto() {
    const field = panelEl ? panelEl.querySelector('[data-k="auto"]') : null;
    if (!field) return;
    field.checked = false;
    handleAutoField(field, { type: 'change' });
  }

  function handleKeepManualField(field, event) {
    const value = readFieldValue(field);
    scheduleSave('keep_manual_on_disable', value);
    if (event.type === 'change') flushSaves();
    // 立即按新档位重判可见标题（关闭频道时尤其要这样）。
    if (!value) topicManualLive.clear();
    for (const row of topicVisibleRows) topicDirtyRows.add(row);
    scheduleTopicRefresh();
    syncPanel();
  }

  function handleKeepMediaField(field, event) {
    const value = readFieldValue(field);
    scheduleSave('keep_media', value);
    if (event.type === 'change') flushSaves();
    rerenderAll();
    syncPanel();
  }

  function handlePromptField(field, event) {
    let value = readFieldValue(field);
    // 清空提示词时回退默认值；失焦（change）才写回输入框，避免打断正在输入
    if (!String(value).trim()) {
      value = DEFAULT_SYSTEM_PROMPT;
      if (event.type === 'change') field.value = value;
    }
    scheduleSave('system_prompt', value);
    if (event.type === 'change') flushSaves();
    syncPanel();
  }

  function handleFieldEvent(event) {
    const field = event.target.closest('[data-k]');
    if (!field) return;
    const key = field.dataset.k;
    if (key === 'openai_key') return handleKeyField(field, event);
    if (field.type === 'number') return handleNumberField(field, event);
    if (['engine', 'openai_base_url', 'openai_model'].includes(key)) return handleEngineField(field, event);
    if (key === 'openai_provider') return handleProviderField(field, event);
    if (key === 'auto') return handleAutoField(field, event);
    if (key === 'keep_manual_on_disable') return handleKeepManualField(field, event);
    if (key === 'keep_media') return handleKeepMediaField(field, event);
    if (key === 'system_prompt') return handlePromptField(field, event);
    scheduleSave(key, field.type === 'checkbox' ? field.checked : field.value);
    if (event.type === 'change') flushSaves();
    syncPanel();
  }

  function resetSystemPrompt() {
    const field = panelEl ? panelEl.querySelector('[data-k="system_prompt"]') : null;
    if (!field) return;
    field.value = DEFAULT_SYSTEM_PROMPT;
    scheduleSave('system_prompt', DEFAULT_SYSTEM_PROMPT);
    flushSaves();
    syncPanel();
  }

  function handleOutsidePointerDown(event) {
    if (!panelEl || panelEl.hidden || panelEl.contains(event.target)) return;
    commitPendingKey();
  }

  function acknowledgePrivacy() {
    flushSaves();
    if (cfg.engine === 'openai') {
      const origin = baseOrigin(cfg.openai_base_url);
      if (!origin) return;
      const origins = normalizeConsentOrigins(cfg.consent_origins);
      if (!origins.includes(origin)) origins.push(origin);
      settings.save({ consent_origins: origins });
    } else {
      settings.save({ privacy_ack: true });
    }
    markVisibleTopicDirty();
    syncPanel();
  }

  function buildPanel() {
    panelEl = document.createElement('div');
    panelEl.className = 'rb-panel';
    panelEl.dataset.rbBuild = '1';
    panelEl.setAttribute('role', 'dialog');
    panelEl.hidden = true;
    panelEl.innerHTML = PANEL_HTML;
    document.body.appendChild(panelEl);
    panelEl.addEventListener('click', event => {
      if (event.target.closest('.rb-reset-prompt')) { event.preventDefault(); event.stopPropagation(); resetSystemPrompt(); }
      if (event.target.closest('.rb-clear-key')) {
        event.preventDefault();
        event.stopPropagation();
        clearStoredKey();
        syncPanel();
      }
      if (event.target.closest('.rb-close')) hidePanel();
      if (event.target.closest('.rb-privacy-ok')) acknowledgePrivacy();
      if (event.target.closest('.rb-pause-auto')) pauseAuto();
      if (event.target.closest('.rb-resume')) resumeQueue();
      if (event.target.closest('.rb-banner') && bannerState && bannerState.kind === 'warn') resumeQueue();
    });
    panelEl.addEventListener('change', handleFieldEvent);
    panelEl.addEventListener('input', handleFieldEvent);
    addEventListener('pagehide', flushSaves);
    addEventListener('pointerdown', handleOutsidePointerDown, true);
    addEventListener('click', event => {
      if (panelEl.hidden || panelEl.contains(event.target) || event.target.closest('.rb-nav-btn')) return;
      hidePanel();
    });
    addEventListener('keydown', event => {
      if (event.key === 'Escape') hidePanel();
    });
  }

  function commitPendingKey() {
    clearKeySaveTimer();
    const field = panelEl ? panelEl.querySelector('[data-k="openai_key"]') : null;
    if (!field) return;
    const value = String(field.value || '').trim();
    if (!value) return;
    saveKeyOnBlur(field, value);
  }

  function hidePanel() {
    if (!panelEl) return;
    commitPendingKey();
    flushSaves();
    panelEl.hidden = true;
    const field = panelEl.querySelector('[data-k="openai_key"]');
    if (field) field.value = '';
  }

  function highlightPrivacy() {
    if (!panelEl) return;
    const box = panelEl.querySelector('.rb-privacy');
    if (!box || consentOk()) return;
    box.classList.add('rb-privacy-attention');
    box.scrollIntoView({ block: 'nearest' });
  }

  function showPanel() {
    if (!panelEl) buildPanel();
    panelEl.hidden = false;
    syncPanel();
    highlightPrivacy();
  }

  function togglePanel() {
    if (panelEl && !panelEl.hidden) {
      hidePanel();
      return;
    }
    showPanel();
  }

  function syncNavState() {
    const btn = document.querySelector('.rb-nav-btn[data-rb-build]');
    if (!btn) return;
    btn.dataset.paused = paused ? '1' : '0';
    if (!paused) {
      btn.title = '逐条翻译设置';
      return;
    }
    if (pauseReason === 'auth') btn.title = '翻译已暂停：认证失败，点开查看';
    else if (pauseReason === 'quota') btn.title = '翻译已暂停：账户余额不足，点开查看';
    else btn.title = '自动翻译已暂停（积压保护），点开继续';
  }

  function ensureNavPlacement() {
    const btn = document.querySelector('.rb-nav-btn[data-rb-build]');
    const nav = document.querySelector('#personal-menu');
    if (!btn || !nav) return;
    if (btn.parentElement === nav || btn.nextElementSibling === nav) return;
    btn.classList.remove('rb-nav-float');
    nav.before(btn);
  }

  function mountNav() {
    if (document.querySelector('.rb-nav-btn[data-rb-build]')) {
      ensureNavPlacement();
      syncNavState();
      return;
    }
    const nav = document.querySelector('#personal-menu') || document.querySelector('.navbar-right');
    ENV.nav = nav;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'rb-nav-btn';
    btn.dataset.rbBuild = '1';
    btn.textContent = '译';
    btn.title = '逐条翻译设置';
    btn.addEventListener('click', event => { event.stopPropagation(); togglePanel(); });
    if (nav?.id === 'personal-menu') nav.before(btn);
    else if (nav) nav.appendChild(btn);
    else {
      btn.classList.add('rb-nav-float');
      document.body.appendChild(btn);
    }
    syncNavState();
    ensureNavPlacement();
  }
  /* ============================================================
 * 启动：document-idle 时消息列表可能还没渲染，找不到容器就等
 * MutationObserver 出现；找到后只做一次首扫，不做自动翻译。
 * ============================================================ */
  cfg = settings.load();
  restoreTopicTranslations();
  restoreTopicManual();
  const style = document.createElement('style');
  style.id = 'rb-style';
  style.textContent = CSS;
  document.head.appendChild(style);
  probe();
  if (ENV.debug) {
    // 只读调试出口：不参与任何判定；debug 关闭时该属性不会被创建
    window.__rbStats = () => ({
      stateSize: STATE.size,
      classSize: CLASS.size,
      queueLength: queue.length,
      paused,
      translated: translated.size,
      translatedRows: topicTranslatedRows.size,
      observeQueue: topicObserveQueue.length,
      topicObservePending: !!topicObserveTimer,
      topicQueue: topicQueue.length,
      topicInFlight: topicInFlight.size,
      topicCacheSize: topicCache.size,
      topicManualCount: topicManualKeys.size,
      topicRefreshRuns,
      topicApplyCalls,
      topicScrollEvents,
      topicRefreshPending: !!topicRefreshTimer,
      topicVisible: topicVisibleRows.size,
      topicObserved: topicObservedCount,
      topicIoReady: !!topicIo,
      inFlight: inFlight.size,
      scanRuns,
      scanPending: dirty,
      scanTimerPending: !!timer,
      lastScanAt,
      pageHidden: document.hidden,
    });
  }
  mountNav();
  startTopicFeatures();
  gateAutoOnChromeModel();
  // 首次使用/切换到未授权服务时先让用户看到隐私提示；三条入口都会拦截
  if (!consentOk()) showPanel();
  if (ENV.container) {
    startObs();
    scan(null); // 首扫不做自动翻译：渲染窗口一次挂 250 条，自动只处理真正新到的行
  } else {
    const waiter = new MutationObserver(() => {
      probe();
      if (!ENV.container) return;
      waiter.disconnect();
      startObs();
      scan(null);
    });
    waiter.observe(document.documentElement, { childList: true, subtree: true });
    // 慢网络/大频道可能超过 15s；最多等 60s，期间每次 mutation 都重新 probe
    setTimeout(() => waiter.disconnect(), 60000);
  }
  addEventListener('hashchange', () => {
    if (ENV.container?.isConnected) return;
    if (observer) observer.disconnect();
    probe();
    if (!ENV.container) return;
    startObs();
    scan(null);
  });
})();
