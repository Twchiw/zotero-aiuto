# **Zotero Aiuto**

面向 **Zotero 11** 的 TypeScript AI 文献处理插件，基于 [Zotero AI Butler](https://github.com/steven-jianhao-li/zotero-AI-Butler) 深度重构的独立分支，围绕**统一多模板处理流水线与自动化编排**构建。

<p>
  <a href="https://github.com/Twchiw/zotero-aiuto/releases/latest"><img src="https://img.shields.io/github/v/release/Twchiw/zotero-aiuto" alt="Latest Release"></a>
  <a href="https://github.com/Twchiw/zotero-aiuto/releases"><img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2FTwchiw%2Fzotero-aiuto%2Fdownload-stats%2Fdownloads.json" alt="Downloads"></a>
  <a href="https://img.shields.io/badge/Zotero-11%2B-cc2936?style=flat-square"><img src="https://img.shields.io/badge/Zotero-11%2B-cc2936?style=flat-square" alt="Zotero 11+"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0--or--later-blue?style=flat-square" alt="License"></a>
  <a href="https://github.com/Twchiw/zotero-aiuto/stargazers"><img src="https://img.shields.io/github/stars/Twchiw/zotero-aiuto?style=social" alt="Stars"></a>
  <a href="https://github.com/Twchiw/zotero-aiuto/network/members"><img src="https://img.shields.io/github/forks/Twchiw/zotero-aiuto?style=social" alt="Forks"></a>
</p>

**语言 / Language**：简体中文 | [English](./README-EN.md)

![zotero-aiuto 主窗口与多模板编辑器](./assets/images/zotero-aiuto-main-window.png)

> **隐私说明**：本插件在本地运行，不提供模型代理服务，也不收集、存储或上传您的文献、笔记或密钥。所有 API 请求均由本地设备直接发往您配置的模型与解析服务商。

---

## 核心特性

### 1. 统一多模板处理引擎

单轮总结、逐章精读、元数据提取、自动打标签与合集归类均由同一套 `ProcessingTemplate` 引擎驱动，并内置 4 套可编辑、可一键恢复默认的模板：

| 内置模板                 | 读取内容                                 | 默认输出                                                  | 特点                                                                                               |
| ------------------------ | ---------------------------------------- | --------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| **论文单轮总结**         | 元数据、摘要、附件全文                   | `[总结] {{title}}` Markdown 笔记                          | 默认启用 MinerU 图片发送，已有完整笔记时跳过                                                       |
| **论文逐章精读**         | 元数据、摘要、附件全文                   | `[精读] {{title}}` Markdown 笔记                          | 先规划并逐章精读，再执行「核心贡献判断」「局限与疑问」追问；支持章单确认弹窗与 `zab:slot` 断点续跑 |
| **自动打标签与合集归类** | 元数据、摘要、原有标签、全库标签与合集树 | 复用优先的标签与合集归属                                  | 不依赖 PDF 附件，返回 JSON 后写回条目标签与合集                                                    |
| **元数据与研究方法提取** | 元数据、摘要、`shortTitle`               | `shortTitle` 标准字段及 `Summary`、`Method` 等 `Extra` 键 | 不依赖 PDF 附件，通过 JSON 映射回写字段                                                            |

每份模板均按三段式流水线配置：

- **读什么**：自由组合元数据与摘要、指定标准字段、`Extra` 键、按标题/正则筛选的已有子笔记（用于承接前置模板产物）、条目标签、全库标签、全库合集树与附件全文。
- **怎么分析**：支持**单次分析**与**逐章循环**多步骤串联。逐章循环可配置规划偏好、章节标题模板、最大章节数（1–24）、上下文策略（携带完整历史 / 各章独立并发）与规划后弹窗确认（勾选、编辑、合并、排序）。提示词支持变量替换（如 `{{title}}`、`{{abstract}}`、`{{previousOutput}}`、`{{steps.<id>.output}}`、`{{chapter_title_zh}}`）及模板级系统提示词策略（继承全局 / 追加 / 覆盖）。
- **写到哪**：支持写入笔记（覆盖 / 追加 / 新建，可选 `zab:slot` 断点续跑）、写入标准字段或 `Extra` 键（纯文本直写 / JSON 映射，支持覆盖、追加或仅填空）、自动打标签（复用优先 / 可控新建）与自动归入合集（多合集、受控新建子合集、移出来源合集）。
- **标签与合集的写入方式**：两个动作可分别选择**追加**（默认）或**覆盖**。覆盖标签会替换手动和自动标签，保留符合排除前缀的标签。覆盖合集只调整条目在指定范围内的归属，保留范围外及排除的合集（含子合集）。未限定范围时覆盖全部未排除的归属。「归类成功后从来源合集移出」仅在追加模式下生效。使用覆盖时，请让模型返回最终要保留的完整列表。某个动作没有有效目标时，该动作跳过写入。
- **运行策略**：新模板默认在步骤和最终输出全部齐全时跳过。笔记优先按模板标识识别，也支持旧笔记标题匹配。Markdown 文件和附件须存在且非空。标准字段、Extra 键和 JSON 映射逐项检查。分类动作须有本模板的成功记录，且条目仍保留对应标签或合集归属。缺少任一输出时运行整个模板。选择「仅填空」可保留已有字段值。
- **自定义跳过**：可选始终运行，或将全部输出、任一输出、指定输出、字段、笔记、标签和合集条件按任一或全部组合。选中一篇文献后点击「检查当前条目」即可查看各项结果和运行原因。状态列与批量列表按实际输出统计完成情况，单独显示跳过状态。
- **重跑与续跑**：强制重跑优先从头执行。其他情况下，允许续跑的未完成精读笔记优先继续剩余章节，之后才按运行策略判断。
- **导入与导出**：支持单模板与全量模板 JSON 导入导出。

### 2. 自动扫描、流水线编排与任务队列

- **自动扫描与范围控制**：后台监听新入库条目，支持监听整个文献库或仅指定合集，并可设置排除合集。
- **有序自动运行流程**：同一条目内严格串行执行启用的自动模板链，后置模板自动读取前置模板刚写入的笔记、字段、标签与合集。开启**严格前置依赖**后，前置模板 `SKIPPED` 不阻断后续步骤，`FAILED` 仅阻断显式依赖它的后置步骤（标记为 `BLOCKED`）。
- **智能调度与队列管理**：可配置每批数量、批次间隔与失败自动重试次数。纯元数据模板入库即跑；依赖全文的模板自动等待附件就绪，并支持自动下载云端缺失 PDF。任务队列面板支持筛选、搜索、中止执行、复制错误详情、双击定位文献及 **Prompt Cache 命中统计**。
- **多触发入口与分类清理**：
  - **文献右键菜单**：**运行自动模板链**、**组合 / 强制运行…** 及各启用模板直达。
  - **合集右键菜单**：**扫描并运行模板…** 与 **清空该分类 zotero-aiuto 笔记**（支持清空全部或按指定模板清空，并可选同步重新入队）。
  - **批量运行视图**：按合集树筛选、搜索历史文献，切换自动运行链或自定义模板组合，实时查看完成进度并支持强制重跑。
  - **文献列表状态列**：固定 1 个聚合总状态列，同时每个模板可按需在 Zotero 主列表中动态注册独立状态列。

### 3. 多模型路由与三模式文档解析

- **7 类模型接口**：原生支持 **OpenAI 兼容 (Chat Completions)**、**OpenAI (Responses)**、**Google Gemini**、**Anthropic Claude**、**OpenRouter**、**火山方舟 (Volcano Ark)** 与本地 **Ollama**。
- **端点路由与容错**：支持多端点 **按优先级 / 轮询** 路由、故障切换重试、自定义 JSON 请求头、流式输出、上下文缓存优化、截断自动续写、模型列表拉取、连接测试以及端点级思考强度（`reasoningEffort`）。
- **分层覆盖**：在 **「模型与服务」** 配置全局默认值，并按需在单个模板覆盖端点绑定、输出语言、PDF 解析方式、MinerU 图片发送开关、系统提示词、采样参数与思考强度。
- **文档解析（PDF 三模式 + 原生 EPUB / 网页快照）**：
  - **MinerU 解析**（新模板默认）：支持官方云端 v4 与自建服务（`file-parse` / `v1` / `v4` / `v4.1.7`）。解析结果保存为名为 `MinerU Markdown` 的 Zotero 附件并按来源校验复用；支持随正文发送提取图片（默认单篇上限 20 张）、失败重试与回退（回退至文本提取或停止任务）。
  - **直接发送 PDF (Base64)**：将原始 PDF 直接发往多模态模型。
  - **提取纯文本**：使用 Zotero 11 原生提取器读取正文。无 PDF 时自动按 **EPUB → 网页快照** 回退提取文本。

### 4. 主窗口与日常维护

- 单层左侧导航主窗口，集中管理 **任务队列**、**批量运行**、**模板**、**模型与服务**、**自动运行与调度**、**通用** 与 **关于**。
- 提供外观主题（自动 / 浅色 / 深色）、中英文界面（`zh-CN` / `en-US`）、入队后自动打开主面板开关、清理空 AI 笔记、配置文件导出/导入与恢复默认设置。

---

## 安装与快速上手

### 环境要求

- **Zotero 11**（`11.0-beta.14` 及以上 `11.*` 版本）

### 安装步骤

1. 前往 [Releases 页面](https://github.com/Twchiw/zotero-aiuto/releases) 下载最新的 `.xpi` 安装包。
2. 打开 Zotero → **「工具」→「插件」**。
3. 将 `.xpi` 文件拖入插件管理器窗口完成安装。

### 初始配置

1. 点击工具栏中的 **zotero-aiuto** 按钮（或进入 **「编辑」→「设置」→「zotero-aiuto」→「打开 zotero-aiuto 主窗口」**）打开主窗口。
2. 进入 **「模型与服务」**，点击 **「添加服务」** 填写模型端点信息，点击 **「测试连接」** 确认可用。
3. 如需使用 MinerU 解析 PDF，在 **「模型与服务」→「文档解析」** 中填写官方 API Key 或配置自建服务地址。
4. 在文献列表右键选择 **zotero-aiuto** 直接运行单个模板或 **组合 / 强制运行…**；如需自动处理新入库文献，前往 **「自动运行与调度」** 开启自动扫描并编辑自动运行流程。

---

## 本地开发与构建

```bash
npm ci                   # 使用 Node.js 22，按锁文件安装依赖
npm start                # 启动本地热重载调试
npm run build            # 运行 i18n、架构守卫、esbuild 打包与 tsc --noEmit，产物位于 .scaffold/build/zotero-aiuto.xpi
npm run lint:check       # Prettier 与 ESLint 检查
npm run test:node        # 测试类型检查、i18n 和全部 Node 测试
npm test                 # 在独立测试配置和文献库中运行 Zotero 11 宿主测试
```

本地运行宿主测试前，在 `.env` 中设置 `ZOTERO_PLUGIN_ZOTERO_BIN_PATH` 指向 Zotero 11 可执行文件。单独检查模块时可使用 `npm run test:templates`、`npm run test:task-queue`、`npm run test:notes` 等命令。

### 目录概览

- `src/`：插件源码（统一模板引擎 `src/modules/templates/`、模型提供商 `src/modules/llmproviders/`、内容解析与 MinerU、任务队列与自动扫描、主窗口与设置视图 `src/modules/views/`）。
- `addon/`：Zotero 插件清单（`manifest.json`）、默认首选项（`prefs.js`）、Fluent 多语言文案（`locale/`）与样式资源。
- `scripts/`：i18n 校验、架构守卫与独立 Node 测试脚本。
- `test/`：单元测试、守卫测试与 Zotero 宿主测试。

---

## 贡献者与致谢

感谢上游项目 [Zotero AI Butler](https://github.com/steven-jianhao-li/zotero-AI-Butler) 及其贡献者，以及 [Zotero Plugin Template](https://github.com/zotero/zotero-plugin-template) 与 [zotero-ainote](https://github.com/BlueBlueKitty/zotero-ainote)。

<a href="https://contrib.rocks/image?repo=steven-jianhao-li/zotero-AI-Butler">
  <img src="https://contrib.rocks/image?repo=steven-jianhao-li/zotero-AI-Butler" alt="Upstream Contributors" />
</a>

## 引用上游项目

下方引用信息属于原上游项目 **Zotero AI Butler**：

```bibtex
@software{li_zotero_ai_butler,
  author    = {Li, Jianhao},
  title     = {{Zotero-AI-Butler: An AI-Powered Zotero Plugin for Automated Paper Reading and Summarization}},
  year      = {2026},
  publisher = {Zenodo},
  doi       = {10.5281/zenodo.20457937},
  url       = {https://doi.org/10.5281/zenodo.20457937}
}
```

## 开源协议

本项目基于 [AGPL-3.0-or-later](./LICENSE) 协议开源。

[![Star History Chart](https://api.star-history.com/svg?repos=Twchiw/zotero-aiuto&type=Date)](https://star-history.com/#Twchiw/zotero-aiuto&Date)
