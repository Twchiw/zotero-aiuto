# Zotero 插件：**zotero-aiuto**

基于 [Steven Jianhao Li 的 Zotero AI Butler](https://github.com/steven-jianhao-li/zotero-AI-Butler) 深度重构的独立分支，面向 **Zotero 11**，专注**统一多模板 AI 文献处理与自动化编排**。下方 DOI 与引用信息属于原上游项目。

<!-- Badges -->
<p>
    <a href="https://github.com/Twchiw/zotero-aiuto/releases/latest"><img src="https://img.shields.io/github/v/release/Twchiw/zotero-aiuto" alt="Latest Release"></a>
    <a href="https://github.com/Twchiw/zotero-aiuto/releases"><img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2FTwchiw%2Fzotero-aiuto%2Fdownload-stats%2Fdownloads.json" alt="Downloads"></a>
    <a href="https://img.shields.io/badge/Zotero-11%2B-cc2936?style=flat-square"><img src="https://img.shields.io/badge/Zotero-11%2B-cc2936?style=flat-square" alt="Zotero 11+"></a>
    <a href="https://github.com/Twchiw/zotero-aiuto/stargazers"><img src="https://img.shields.io/github/stars/Twchiw/zotero-aiuto?style=social" alt="Stars"></a>
    <a href="https://github.com/Twchiw/zotero-aiuto/network/members"><img src="https://img.shields.io/github/forks/Twchiw/zotero-aiuto?style=social" alt="Forks"></a>
    <a href="https://doi.org/10.5281/zenodo.20457937"><img src="https://img.shields.io/badge/DOI-10.5281%2Fzenodo.20457937-blue" alt="DOI"></a>
</p>

**语言 / Language**：简体中文 | [English](./README-EN.md)

> 隐私声明：本项目为本地运行的第三方开源 Zotero 插件，不提供任何大模型代理服务。用户需自行配置模型 API Key，本插件不收集、存储或上传您的个人数据、文献或密钥，所有请求均由本地设备直接发往您配置的服务商。

## 📖 [查看完整使用文档（Wiki）](./docs/README.md)

- [🚀 快速开始](./docs/quick-start.md)
- [🧩 模板与自动编排](./docs/templates.md)
- [🔑 API 与解析配置](./docs/api-configuration.md)
- [🌐 输出语言](./docs/output-language.md)
- [❓ 常见问题 FAQ](./docs/faq.md) · [🔧 故障排除](./docs/troubleshooting.md)

---

## 核心特性

### 1. 统一多模板处理流水线

将单轮总结、逐章精读、字段提取、自动打标签与合集归类统一为可自由定制的 **处理模板**：

- **4 套可编辑内置模板**（支持一键恢复默认）：
  - **论文单轮总结**：生成结构化 Markdown 笔记。
  - **论文逐章精读**：自动规划章节结构并逐章深入分析，支持中断后 `zab:slot` 断点续跑。
  - **自动打标签与合集归类**：仅读取元数据、摘要与全库标签/合集树，不依赖 PDF 附件即可自动分类归档。
  - **元数据与研究方法提取**：仅读取元数据与摘要，通过 JSON 映射回写标准字段与 `Extra` 键。
- **灵活输入源与变量体系**：按需组合基础元数据、标准字段、`Extra` 自定义键值、已有子笔记（读取前置模板结果）、条目标签、全库标签、全库合集路径树与附件全文。
- **多种输出动作**：支持写入笔记（自定义标题模板、覆写 / 追加 / 新建）、写入标准字段或 `Extra` 键值、自动打标签（复用优先 / 可控新建）与自动合集归类（多合集、受控新建子合集、归类后自动移出来源合集）。
- **4 类跳过规则与强制重跑**：支持按字段/`Extra` 非空、笔记标题模板/正则、非空标签、目标合集范围配置 `OR / AND` 跳过条件；未完成的逐章精读骨架优先断点续跑；支持右键 **组合 / 强制运行…** 临时忽略跳过规则。
- **JSON 导入导出**：支持单模板与全量模板 JSON 分享和备份。

### 2. 多模板有序串联与自动调度

- **自动扫描与编排**：监听新条目入库事件，支持配置合集白/黑名单以及全局有序自动模板链；同一条目内严格串行执行，后置模板自动读取前置模板刚写入的笔记、字段、标签与合集。
- **前置依赖控制**：前置模板被跳过（`SKIPPED`）不阻断后续执行；前置模板失败（`FAILED`）时仅阻断显式声明依赖它的后置模板（`BLOCKED`）。
- **智能附件等待**：纯元数据模板入库即跑；依赖全文的模板自动等待附件就绪并支持云端缺失 PDF 自动下载。
- **三种触发入口**：右键菜单（运行自动模板链 / 组合与强制运行 / 单模板直达）、**批量运行** 视图（按合集树回溯补跑历史文献）与后台自动扫描。
- **动态主列表状态列**：固定 1 个聚合总状态列，同时每个模板可按需在 Zotero 文献列表中动态注册独立状态列。

### 3. 多模态解析与多平台端点管理

- **7 类模型接口**：原生支持 **Google Gemini**、**OpenAI Responses**、**Anthropic Claude**、**OpenAI 兼容**、**OpenRouter**、**火山方舟（豆包）** 与本地 **Ollama**，支持多端点 **按优先级 / 轮询** 路由、自定义请求头、Prompt Cache 优化与截断自动续写。
- **分层覆盖体系**：支持全局默认参数与模板级覆盖（端点绑定、PDF 处理方式、输出语言、思维链长度与生成参数），并支持在端点级覆盖思维链长度与自定义请求头。
- **PDF 三模式 + 原生 EPUB / 网页快照**：支持 **PDF Base64 直传**、**Zotero 11 文本提取** 与 **MinerU OCR**（官方 v4 与自建 `file-parse` / `v1` / `v4` 服务，支持将解析结果缓存为 Zotero 附件），并原生支持 Zotero 11 EPUB 与网页快照。

![Zotero 中由 zotero-aiuto 生成的笔记](./assets/images/Zotero中由AI管家生成的笔记.png)

---

## 🚀 安装与快速上手

### 环境要求

- **Zotero 11**（`11.0-beta.14` 及以上 `11.*` 版本）

### 安装步骤

1. 前往 [Releases 页面](https://github.com/Twchiw/zotero-aiuto/releases) 下载最新 `.xpi` 安装包。
2. 打开 Zotero → **「工具」→「插件」**。
3. 将 `.xpi` 文件拖入插件窗口完成安装。

### 快速配置

1. 点击工具栏中的 **zotero-aiuto** 按钮（或进入 **「编辑」→「设置」→「zotero-aiuto」**）打开主窗口。
2. 在 **「设置」→「模型与服务」** 添加模型端点并点击 **「测试连接」**。
3. 在条目列表右键选择 **zotero-aiuto** 运行单个模板或 **组合 / 强制运行…**；如需全自动运行，前往 **「设置」→「自动运行与调度」** 开启自动扫描并勾选自动模板链。

---

## 🛠️ 本地开发与构建

```bash
npm install
npm run build        # 自动执行 i18n、架构守卫与 TypeScript 校验，产物位于 .scaffold/build/zotero-aiuto.xpi
npm run test:guards  # 架构与配置一致性守卫测试
npm run test:templates && npm run test:task-queue && npm run test:notes && npm run test:ui
```

---

## 贡献者与致谢

感谢原上游项目 [Zotero AI Butler](https://github.com/steven-jianhao-li/zotero-AI-Butler) 及其贡献者，以及 [Zotero Plugin Template](https://github.com/zotero/zotero-plugin-template) 与 [zotero-ainote](https://github.com/BlueBlueKitty/zotero-ainote)。

<a href="https://contrib.rocks/image?repo=steven-jianhao-li/zotero-AI-Butler">
  <img src="https://contrib.rocks/image?repo=steven-jianhao-li/zotero-AI-Butler" />
</a>

## 如何引用（上游项目）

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
