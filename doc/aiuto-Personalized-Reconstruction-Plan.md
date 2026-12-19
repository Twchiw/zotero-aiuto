# `zotero-aiuto` 个性化重构计划

## 1. 说明与重构定位

此文档是原版 **Zotero AI Butler** 向 **Twchiw/zotero-aiuto** 重构的完整可执行蓝图。

- **核心定位**：打造一款精简、纯粹、高可配的 Zotero 插件，专注于**自动化与手动以多种自定义模板处理 Zotero 条目**。
- **平台边界**：仅支持 **Zotero 7+**，彻底移除 Zotero 6 兼容层，大幅降低维护与构建复杂度。
- **核心架构共识**：
  1. **统一多模板架构**：将原“AI 总结”“精读”以及新增的“自动打标签”“自动合集归类”全部纳入统一的自定义模板体系，复用同一套输入源采集、步骤流水线、跳过引擎、任务队列与自动扫描机制。
  2. **有序多模板串联**：支持对同一条目按序运行多份模板，后置模板可直接读取前置模板写入的属性（含 `Extra` 键值）、笔记、标签或合集结果。
  3. **保留高价值底座**：保留 PDF 三模式解析（Base64 直传 / Zotero 文本提取 / MinerU OCR）与缺失附件自动云端下载、逐章步骤的 `zab:slot` 断点续跑机制、旧笔记兼容识别、任务队列持久化及主文献列表状态列。

---

## 2. 功能删减与遗留清理清单

### 2.1 删除多余功能（8 项需求删减 + 2 项架构精简）

- [x] **1. Agent 研究助手**
  - **前置抽离**：删除前先从 `src/modules/agent/tools/libraryTools.ts` 抽离文献条目批量标签读写与合集归类（`item.getTags/setTags`、`item.addToCollection/removeFromCollection`、`saveTx`）的事务操作模式，供新模块复用。
  - **删除文件**：`src/modules/agent/`（12 个文件）、`src/modules/views/agent/`（10 个文件）、`src/modules/llmproviders/agentTypes.ts`、`src/modules/llmproviders/shared/agent{Errors,Stream,Transport}.ts`、`addon/content/agent.css`、`test/agent*.test.ts`、`test/agentUIHost.ts`、`scripts/test-agent*.mjs`。
  - **耦合清理**：`MainWindow.ts`（`agent` Tab 及 `agent.css` 注入）、`hooks.ts`（`AgentService.shutdown()`）、`llmService.ts`（`agentTurn()`）、`package.json`（`test:agent` / `test:agent:live`）。

- [x] **2. 文献表格**
  - **删除文件**：`src/modules/literatureTable.ts`、`src/modules/literatureReviewService.ts`（与文献综述共用）、`test/literatureTable*.test.*`。
  - **耦合清理**：条目右键菜单 `refreshTable`、`noteGenerator.ts` 单篇总结后的自动异步填表、`taskQueue.ts` 的 `tableFill` 任务、`TaskQueueView.ts`、`SettingsView.ts`（`tablePrompt`）、`UiSettingsPage.ts`、`aiNoteClassifier.ts`、`collectionAiNoteCleaner.ts`、`utils/prompts.ts`（`migrateDefaultTableTemplate`）、偏好 `enableTableFeature` / `tableTemplate*` / `tableFill*` / `tableStrategy`。

- [x] **3. 文献综述**
  - **删除文件**：`src/modules/literatureReviewCandidate.ts`、`src/modules/views/LiteratureReviewView.ts`、`test/literatureReviewCandidate.test.ts`。
  - **耦合清理**：合集右键菜单 `literatureReview`、`MainWindow.ts`（`literature-review` 视图）、`taskQueue.ts` 的 `review` / `targetedQuestion` 任务、`llmService.ts` 的 `LLMTask` 枚举、`aiNoteClassifier.ts`（`AI-Review`）、偏好 `tableReviewPrompt`。

- [x] **4. 一图总结**
  - **删除文件**：`src/modules/imageClient.ts`、`src/modules/imageNoteGenerator.ts`、`src/modules/imageSummaryService.ts`、`src/modules/views/settings/ImageSummarySettingsPage.ts`、`addon/content/imageSummaryViewer.html`、`test/imageSummaryQueue.test.mjs`、`test/imageClient.sse-fallback.test.ts`。
  - **耦合清理**：右键菜单 `imageSummary`、`SettingsView.ts`（`imageSummary`）、`taskQueue.ts`（`imageSummary`）、`utils/prompts.ts`（`DEFAULT_IMAGE_*`）、`package.json`（`test:image-summary`）、全部 `imageSummary*` 偏好。

- [x] **5. 思维导图**
  - **删除文件**：`src/modules/mindmapService.ts`、`src/modules/views/settings/MindmapSettingsPage.ts`、`addon/content/mindmap.html`、`addon/content/mindmapViewer.html`、`addon/content/markmap-bundle.js`、`scripts/bundle-markmap.mjs`、`scripts/markmap-entry.ts`。
  - **耦合清理**：右键菜单 `mindmap`、`SettingsView.ts`（`mindmap`）、`taskQueue.ts`（`mindmap`）、偏好 `mindmapPrompt` / `mindmapExportPath`。

- [x] **6. 快速追问（含追问对话与阅读器按钮）**
  - **删除文件**：`src/modules/chatContext.ts`、`src/modules/chatPersist.ts`、`src/modules/quickChatRelatedContext.ts`、`src/modules/quickChatRelatedSelector.ts`、`src/modules/views/SummaryView.ts`、`test/chatPersist.test.ts`、`test/quickChat*.test.*`、`test/followUpChatHistory.test.mjs`。
  - **耦合清理**：条目右键菜单 `chatWithAI`、`hooks.ts` 的 `registerReaderToolbarButton()`、`bootstrap.js` 对 `Zotero.Reader.registerEventListener` 的硬检查、`AiNoteService.ts` / `noteMarkdown.ts` 中追问对读写方法、`collectionAiNoteCleaner.ts` 的 `includeChat`、偏好 `saveChatHistory` / `quickChatSuppressNewConversationWarning`。

- [x] **7. 侧边栏模块**
  - **删除文件**：`src/modules/ItemPaneSection.ts`、`test/sidebar*.test.mjs`、`test/uiRefresh.test.mjs`、`test/aiNoteRefactorUi.test.ts`。
  - **耦合清理**：`hooks.ts` 的 `registerItemPaneSection()`、`uiCustomization.ts` 的 `SIDEBAR_MODULES`、`UiSettingsPage.ts`、`onboardingOverlayTour.ts` 中指向侧栏的引导步骤、`bootstrap.js` 对 `Zotero.ItemPaneManager.registerSection` 的硬检查、`package.json`（`test:sidebar`）、全部 `sidebar*` 偏好。

- [x] **8. 笔记自动导出**
  - **删除文件**：`src/modules/autoNoteExportManager.ts`、`src/modules/noteExport{Config,Service,Naming,Paths,Markdown,Math,DocxConverter,BrowserGlobals}.ts`、`src/modules/views/settings/NoteExportSettingsPage.ts`、`test/noteExportNaming.test.mjs`。
  - **耦合清理**：`hooks.ts` 的启停、合集右键菜单 `exportCollectionNotes` 与 `showCollectionExportDialog()`、`SettingsView.ts`（`noteExport`）、`package.json`（`test:note-export`）、全部 `noteExport*` 偏好。

- [x] **9. 架构精简：移除多模型对比总结**
  - 移除 `multiModelSummaryEnabled` / `multiModelSummaryEndpointIds` 及 `ModelPlatformSettingsPage` 中的多模型对比区块。
  - **保留底层能力**：保留 `LLMService.generateWithEndpoint(endpointId, ...)` 与 `chatWithEndpoint(endpointId, ...)`，用于新架构的**模板级模型端点绑定**。

- [x] **10. 架构精简：移除 Zotero 6 兼容层**
  - 删除 `src/compatibility/`、`addon/install.rdf`、`addon/chrome.manifest`、`addon/content/legacyOptions.xul`、`addon/content/legacyOptions.js`、`test:compat` 相关脚本。
  - 更新 `zotero-plugin.config.ts`（移除 `compatibility.js` 构建入口）、`bootstrap.js`、`hooks.ts`、`libraryStatusColumn.ts` 中 Zotero 6 兼容分支。

### 2.2 依赖、品牌与死代码清理

- [x] **移除冗余 npm 依赖**：`docx`、`d3`、`markmap-lib`、`markmap-view`、`simple-mind-map`；核实移除未直接使用的 `turndown`、`turndown-plugin-gfm`、`mathjax`。
- [x] **清理遗留品牌信息**：更新 `package.json` 中 `author`、`description` 及 `AboutPage.ts` 展示信息。
- [x] **清理死代码与偏好对齐**：
  - 删除未引用的 `src/modules/libraryScannerDialog.ts`、`src/modules/legacyAiNoteMigration.ts`。
  - 精简 `src/modules/preferenceScript.ts` 中针对旧版 XHTML 控件的死代码。
  - 全量对齐 `addon/prefs.js`、`typings/prefs.d.ts` 与 `src/utils/prefs.ts`，消除未声明偏好与 `as any` 绕过。

---

## 3. 保留与复用的核心底座

以下现有能力在新架构中**保留并复用**：

1. **内容与附件解析（`contentExtractor.ts`、`pdfExtractor.ts`、`mineruIntegration.ts`、`epubExtractor.ts`、`snapshotExtractor.ts`）**：
   - 保留 PDF 三模式解析：`base64`（多模态直传）、`text`（Zotero 全文提取）、`mineru`（官方 v4 / 自建多协议 OCR 解析与缓存）。
   - 保留 EPUB、网页快照提取以及 `autoDownloadMissingPdf` 缺失附件自动云端下载。
2. **LLM 多 Provider 与统一端点管理（`llmEndpointManager.ts`、`llmService.ts`、`llmproviders/*`）**：
   - 保留 7 类 Provider（`openai`、`openai-compat`、`google`、`anthropic`、`openrouter`、`volcanoark`、`ollama`）、全局优先级/轮询路由、故障转移、Prompt Cache 会话端点固定及自动续写（`autoContinuationRounds`）。
3. **逐章断点续跑槽位机制（`deepReadEngine.ts`）**：
   - 复用并泛化 `zab:slot` / `zab:deep-read-plan` 骨架笔记与增量写入机制，供模板的 `chapter_loop` 步骤在中断或失败后从半成品恢复续跑。
4. **旧笔记兼容识别（`aiNoteClassifier.ts`、`llmNoteMetadata.ts`）**：
   - 保留对历史 `AI-Summary` / `AI-DeepRead` / `AI-Generated` / `AI-Butler` 笔记的识别能力，用于跳过规则匹配和合集笔记清理。
5. **任务队列底座（`taskQueue.ts`）**：
   - 保留队列持久化、重启恢复、优先级排序、批次并发控制（`batchSize` / `batchInterval`）、重试与 `AbortController` 取消能力，并升级支持多模板串联。

---

## 4. 统一多“模板”架构设计

将原有的 AI 总结、精读、以及新增的自动打标签与合集归类，统一抽象为 `ProcessingTemplate`。

### 4.1 核心数据模型（TS 类型草案）

```ts
export interface ProcessingTemplate {
  id: string;
  name: string;
  description?: string;
  enabled: boolean;
  builtin?: boolean; // 内置模板允许用户编辑并支持一键重置

  // 1. 模型绑定（仅模板级；未指定时沿用全局端点路由）
  endpointId?: string;

  // 2. 上下文输入源声明（按需读取；未勾选 attachmentFulltext 时允许无附件条目直接运行）
  inputs: {
    metadataAndAbstract: boolean; // 条目标题、作者、年份、期刊、DOI、摘要等
    itemFields: string[]; // 指定读取的 Zotero 标准字段名（如 shortTitle、extra、archive）
    extraKeys: string[]; // 指定从 Extra 解析的自定义键（Key: Value）
    existingNotes?: {
      enabled: boolean;
      titlePattern?: string; // 可按标题模板/正则筛选，例如读取前置模板生成的笔记
      maxChars?: number;
    };
    itemTags: boolean; // 条目原有标签
    libraryAllTags: boolean; // 文库现有全部标签
    libraryAllCollections: boolean; // 文库现有全部合集树（含完整路径）
    attachmentFulltext: boolean; // PDF / EPUB / 快照全文（复用三模式解析）
  };

  // 3. 跳过规则（可开关；多条规则默认 OR，可切换 AND）
  skipRules: {
    enabled: boolean;
    logic: "OR" | "AND";
    conditions: SkipCondition[];
  };

  // 4. 步骤流水线（单轮 / 逐章循环 / 多轮串联 / 合并汇总灵活组合）
  steps: TemplateStep[];

  // 5. 模板级最终输出动作（同时支持在单个步骤上绑定输出动作）
  finalActions: TemplateAction[];

  // 6. 状态列配置
  registerStatusColumn?: boolean; // 是否在 Zotero 主文献列表动态注册该模板的独立状态列
}

export type SkipCondition =
  | {
      type: "fieldNotEmpty";
      targetType: "standardField" | "extraKey";
      fieldName: string;
      enabled: boolean;
    }
  | {
      type: "noteTitleMatch";
      pattern: string; // 支持变量模板展开（如 "[总结] {{title}}"）或正则
      matchMode: "template" | "regex";
      includeLegacyAiNotes?: boolean; // 兼容识别旧版 AI-Summary / AI-DeepRead 等笔记
      enabled: boolean;
    }
  | {
      type: "hasNonEmptyTags";
      ignorePrefixes?: string[]; // 例如忽略 "AI-" 开头的系统标签
      enabled: boolean;
    }
  | {
      type: "inTargetCollections";
      collectionIds?: number[]; // 条目已位于任一指定合集时命中
      rootCollectionId?: number; // 或位于指定基准父合集子树下时命中
      enabled: boolean;
    };

export interface TemplateStep {
  id: string;
  name: string;
  mode: "single" | "chapter_loop";
  sectionTitleTemplate?: string; // 自定义该轮在合并结果中的标题名称，如 "## {{stepName}}" / "### {{chapter_index}}. {{title_zh}}"
  includeInMergedOutput: boolean; // 是否纳入模板合并结果
  promptTemplate: string; // 支持变量替换与引用前步输出 {{steps.<id>.output}} / {{previousOutput}}

  // 仅 chapter_loop 使用：延续 LLM 规划章节 JSON + zab:slot 断点续跑
  chapterConfig?: {
    planningPrompt: string;
    maxChapters: number; // 默认 12
    contextPolicy: "none" | "last_round" | "full_history";
    concurrency?: number; // 独立章节可选并发数（1–8）
  };

  // 可选：步骤级即时输出动作
  actions?: TemplateAction[];
}

export type TemplateAction =
  | {
      type: "writeNote";
      titleTemplate: string; // 自定义笔记名称模板，如 "[精读] {{title}} ({{year}})"
      noteTags?: string[]; // 写给生成笔记的标识标签（如 "AI-Template:<id>"）
      writeMode: "overwrite" | "append" | "createNew";
      contentSource: "merged" | "step";
      stepId?: string;
      enableSlotResume?: boolean; // 逐章步骤启用 zab:slot 骨架笔记断点续跑
    }
  | {
      type: "writeField";
      targetType: "standardField" | "extraKey";
      fieldName: string; // Zotero 标准字段名或 Extra 自定义键名
      writeMode: "overwrite" | "append";
      contentSource: "merged" | "step";
      stepId?: string;
    }
  | {
      type: "addTags";
      sourceStepId: string; // 指定产出结构化 JSON 标签数组的步骤
      allowCreateNew: boolean; // 优先复用已有标签；按开关决定是否允许新建标签
      preserveExisting: true; // 默认追加，不删除条目原有标签
      excludeTagPrefixes?: string[]; // 向模型展示全库标签时过滤的系统前缀（如 "AI-"）
    }
  | {
      type: "assignCollections";
      sourceStepId: string; // 指定产出结构化 JSON 合集路径数组的步骤
      allowMultiple: boolean; // 默认 true，允许归入多个合集
      scopeCollectionIds?: number[]; // 可选：限定候选合集范围
      excludedCollectionIds?: number[]; // 可选：排除合集（如待整理、归档）
      allowCreateSubcollection: boolean; // 是否允许在指定位置按需新建子合集
      createUnderParentIds?: number[]; // 允许新建子合集的指定基准父合集（可含根目录）
      maxNewDepth?: number; // 新建子合集最大层级保护（默认 1–2）
      removeFromSourceCollectionIds?: number[]; // 可选：归类成功后从指定来源合集（如“未整理”）移出
    };
```

### 4.2 模板执行引擎细则

1. **单轮 / 多轮 / 逐章 / 合并灵活组合**：
   - 一个模板由有序 `steps` 组成：
     - **单轮模板**：1 个 `single` 步骤直接输出。
     - **多轮顺序模板**：多个 `single` 步骤顺序执行，后步通过 `{{steps.<id>.output}}` 或 `{{previousOutput}}` 引用前步结果；每步配置 `sectionTitleTemplate` 定义其在结果中的标题，开启 `includeInMergedOutput` 的步骤按序自动拼接为 `merged` 结果；也可在末尾再加一个 `single` 汇总步骤对前序所有结果做二次提炼。
     - **逐章循环模板**：通过 `chapter_loop` 步骤，先发 `planningPrompt` 让 LLM 输出标准章节 JSON（沿用现有容错解析，失败显式报错不凭空编造），再逐章套用 `promptTemplate` 与 `sectionTitleTemplate`（支持 `{{chapter_index}}`、`{{title_zh}}`、`{{title_en}}`），配合 `zab:slot` 断点续跑和 Prompt Cache 端点固定。
     - **混合组合**：例如“步骤 1 逐章精读 → 步骤 2 全文总评合并 → 步骤 3 根据前两步结果打标签与合集归类”，在一个模板或串联模板中均能自然表达。
2. **模板变量体系**：
   - 基础元数据：`{{title}}`、`{{shortTitle}}`、`{{authors}}`、`{{firstAuthor}}`、`{{year}}`、`{{publicationTitle}}`、`{{abstract}}`、`{{doi}}`、`{{itemType}}`、`{{templateName}}`、`{{date}}`。
   - 条目字段与 Extra：`{{field.<fieldName>}}`、`{{extra.<keyName>}}`。
   - 笔记与标签合集：`{{existingNotes}}`、`{{itemTags}}`、`{{allTags}}`、`{{allCollections}}`。
   - 流程上下文：`{{previousOutput}}`、`{{steps.<stepId>.output}}`、`{{mergedOutput}}`、`{{chapter_index}}`、`{{title_zh}}`、`{{title_en}}`。
3. **条目属性读写（`ItemFieldService`）**：
   - **标准字段**：通过 Zotero `item.getField(field)` / `item.setField(field, value)` 读写（校验条目类型字段合法性，写前处理 `overwrite` / `append`）。
   - **`Extra` 自定义键值**：按行解析 `Key: Value`（大小写不敏感匹配键名、保留其他无关 `Extra` 行与格式），支持读取、`overwrite`（原地替换该键行，不存在则追加新行）与 `append`（在该键值后追加内容）。
4. **笔记写入与名称模板**：
   - 通过 `titleTemplate` 渲染最终笔记标题（彻底取代旧版硬编码标题与未生效的 `notePrefix`）。
   - 写入模式：
     - `overwrite`：匹配同名（或同模板识别标签）子笔记并覆写，无匹配则新建；
     - `append`：向匹配子笔记末尾追加带时间戳分隔区块，无匹配则新建；
     - `createNew`：始终新建一条独立子笔记。
   - 保留 `AiNoteService.withNoteWriteLock` 并发写锁与 `LLMNoteMetadataService` 模型来源标记。

### 4.3 自动打标签与合集归类细则

作为 `ProcessingTemplate` 的原生输入与动作能力实现：

- **上下文注入**：读取条目名称、摘要、指定标准字段与 `Extra` 自定义键值、原有标签、全库现有全部标签（自动过滤系统标签前缀如 `AI-`）以及全库现有合集路径树（形如 `A / B / C`）。
- **自定义提示词**：用户可在模板步骤中完全自定义打标签提示词与合集归类提示词（既可合在一步输出复合 JSON，也可拆成两步分别提示）。
- **自动打标签校验与落盘**：
  - 期望模型返回结构化 JSON（如 `{ "tags": ["tag1", "tag2"] }`），内置 Markdown 代码块剥离与格式容错解析。
  - `allowCreateNew = false`：严格校验，仅保留全库已存在的标签（大小写归一为库内标准写法），过滤掉 AI 臆造标签。
  - `allowCreateNew = true`：提示词明确引导优先复用已有标签，确无合适标签时允许新增。
  - 默认 `preserveExisting = true`：去重后追加到条目现有标签上，不删除原有标签。
- **自动合集归类校验与落盘**：
  - 期望模型返回合集路径数组（如 `{ "collections": ["领域/多模态", "方法/高效推理"] }`），支持多合集（`allowMultiple = true`）。
  - 优先精确匹配 `scopeCollectionIds` 内（且不在 `excludedCollectionIds` 中）的已有合集路径。
  - 当路径不存在且 `allowCreateSubcollection = true` 时：校验其根节点是否落在 `createUnderParentIds` 允许范围内，且新建层级不超过 `maxNewDepth`；通过后逐级安全创建子合集（同父下防重名）并将条目加入。
  - 归类成功后，若配置了 `removeFromSourceCollectionIds`（例如“00-待整理”），自动将条目从这些来源合集移出；未配置时仅追加、不移出任何原有合集。

### 4.4 跳过规则与强制重跑

- 支持 4 类独立可开关条件：属性/Extra 非空、笔记名称模板/正则匹配（可选兼容识别旧版 `AI-Summary`/`AI-DeepRead`/`AI-Butler` 笔记）、已有非空标签、已在目标合集范围。
- 多条已开启条件默认按 `OR`（任一命中即跳过），可在模板内切换为 `AND`（全部命中才跳过）。
- 逐章步骤（`chapter_loop`）若检测到未完成 `zab:slot` 骨架笔记，即使开启跳过规则也优先进入**断点续跑**而非跳过。
- 手动“强制重跑”时直接忽略跳过规则，严格执行动作配置的 `writeMode`。

### 4.5 内置预设模板与导入导出

- 内置 3 套可编辑、可一键恢复默认的预设模板：
  1. **论文单轮总结**（迁移自原默认单轮总结提示词，输出至笔记）
  2. **论文逐章精读**（迁移自原 `src/defaults/prompts/deep-read.json` 双阶段架构，支持断点续跑）
  3. **自动打标签与合集归类**（仅勾选元数据/摘要/属性/全库标签与合集，不依赖 PDF 附件，默认输出打标签 + 合集归类动作）
- 支持单模板与全量模板 JSON 导入/导出，保留对旧版 v2 精读模板 JSON 的导入兼容迁移。

---

## 5. 自动扫描、多模板串联与任务编排

### 5.1 多模板串联调度（Pipeline Run）

- **全局有序自动模板清单**：
  ```ts
  export interface AutoRunTemplateEntry {
    templateId: string;
    enabled: boolean;
    dependsOnTemplateIds?: string[]; // 可选：声明严格前置依赖
  }
  ```
- **串联执行机制**：
  - 对单个条目提交多份模板时，在 `TaskQueueManager` 中归属同一 `pipelineRunId`，按顺序依次执行（不同条目之间仍受 `batchSize` 并发度控制，同一条目内的模板链严格串行以保证读写一致性）。
  - 后置模板在开始执行时**重新实时读取**目标条目，确保能获取到前置模板刚刚写入的字段、`Extra` 键值、笔记、标签与合集。
- **串联异常处理策略**：
  - 前置模板命中跳过规则（状态 `SKIPPED`）→ **不阻断**后续模板，正常继续。
  - 前置模板执行失败（状态 `FAILED`）→ 默认继续执行无依赖的后续模板；若某后续模板在 `dependsOnTemplateIds` 中声明依赖该前置模板，则自动标记为 `BLOCKED` 中止执行。

### 5.2 自动扫描与手动批量扫描

- **自动扫描（`AutoScanManager`）**：
  - 维持事件驱动（`Zotero.Notifier` 监听条目与附件 `add` 事件），移除未生效的 `scanInterval` 死配置。
  - 新增**作用域过滤**：支持配置监听合集白名单与排除合集黑名单。
  - **附件按需等待**：根据条目即将运行的模板链按需判断——若头部模板不勾选 `attachmentFulltext`（如纯元数据打标签/合集归类），条目入库后立即入队执行；若遇到勾选 `attachmentFulltext` 的模板且本地尚无可用附件，沿用延迟 2s + 指数退避重试（2/4/8/16/30s）与云端 PDF 自动下载机制。
- **手动批量扫描（`LibraryScannerView`）**：
  - 支持按合集树勾选历史文献，选择运行“自动模板链”或“自定义勾选的有序模板组合”，配合跳过规则一键补跑全库或指定合集。

---

## 6. 精简界面、交互入口与状态列

### 6.1 精简主窗口（`MainWindow`）

仅保留 3 个核心视图（移除 `AgentView`、`LiteratureReviewView`、`SummaryView`、冗余 `DashboardView`）：

1. **任务队列（`TaskQueueView`）**：展示单模板任务与多模板串联批次（可展开查看同一条目的各模板顺序状态：`PENDING / PROCESSING / COMPLETED / SKIPPED / FAILED / BLOCKED`），支持状态筛选、模板筛选、搜索、中止、重试与清除。
2. **模板与设置（`SettingsView`）**：重组为 6 个子页面：
   - **模型与端点**：`ModelPlatformSettingsPage` + `EndpointSettingsPanel`（移除多模型对比区）
   - **全局与解析**：生成参数、Prompt Cache、自动续写、队列并发与间隔、PDF 三模式与 MinerU 配置
   - **模板管理**：统一模板列表与编辑器（基本信息/模型端点选择、输入源勾选、跳过规则配置、步骤流水线与标题编排、输出动作配置、状态列开关、内置重置、JSON 导入导出）
   - **自动扫描与编排**：总开关、合集白/黑名单、有序自动模板清单拖拽排序与前置依赖配置
   - **通用与数据**：输出语言与学科口径、主题、配置导入导出与维护
   - **关于**
3. **手动扫描（`LibraryScannerView`）**：按合集树筛选文献与选择模板组合批量入队。

> 原生 Zotero 设置面板（`addon/content/preferences.xhtml`）保持精简引导入口，一键打开主窗口的设置页。

### 6.2 右键菜单与组合运行弹窗

- **条目右键子菜单（`zotero-aiuto`）**：
  - `运行自动模板链`（按全局有序清单对选中条目入队）
  - `组合 / 强制运行…`（打开轻量弹窗：多选模板、临时调整串联顺序、勾选“忽略跳过规则强制重跑”）
  - 分隔线下方：列出所有已启用的单个模板，一键直接触发。
- **合集右键子菜单**：
  - `扫描并运行模板…`（打开 `LibraryScannerView` 并自动预选该合集）
  - `清理合集 AI 笔记`（适配模板笔记标签与旧版 AI 笔记兼容清理）
- **工具栏按钮**：保留文献库主工具栏按钮（打开精简 `MainWindow`）；移除 PDF 阅读器工具栏按钮。

### 6.3 主文献列表状态列（`libraryStatusColumn`）

- **总状态列（固定 1 列：`zoteroAiutoOverallStatus`）**：
  - 展示该条目在模板体系下的聚合状态图标（运行中 / 已完成 `n/m` / 存在失败），悬浮提示各模板详细完成情况。
- **按模板动态注册列（0..N 列：`zoteroAiutoTemplate_<id>`）**：
  - 每个模板可开关 `registerStatusColumn`，通过 Zotero 7+ `Zotero.ItemTreeManager.registerColumns` / `unregisterColumns` 动态注册与注销对应列，精准展示该单模板的执行/产物状态。

---

## 7. 分阶段实施路线图与验证标准

### Phase 0：前置抽离与平台瘦身

- [x] 从 `src/modules/agent/tools/libraryTools.ts` 抽离 Zotero 条目标签/合集读写工具至 `src/modules/zoteroItemTaxonomy.ts`（新建）。
- [x] 移除 Zotero 6 兼容层（`src/compatibility/`、`install.rdf`、`chrome.manifest`、`legacyOptions.*`）及 `zotero-plugin.config.ts` 中 `compatibility.js` 入口。
- [x] 清理未引用死代码（`libraryScannerDialog.ts`、`legacyAiNoteMigration.ts`、`preferenceScript.ts` 旧代码）及 `package.json` 遗留元数据。
- **验收**：`npm run build` 与 `tsc --noEmit` 通过。

### Phase 1：删除 8+1 项多余功能与界面精简

- [x] 按第 2 节清单彻底移除 Agent、文献表格、文献综述、一图总结、思维导图、快速追问、侧边栏模块、笔记自动导出与多模型对比总结。
- [x] 精简 `MainWindow.ts`、`hooks.ts`、`SettingsView.ts`、`taskQueue.ts`、`aiNoteClassifier.ts`、`collectionAiNoteCleaner.ts`、`bootstrap.js`。
- [x] 清理冗余 npm 依赖与对应已废弃测试脚本，对齐 `addon/prefs.js` / `typings/prefs.d.ts`。
- **验收**：`npm run build`、`npm run lint:check` 通过，插件可在 Zotero 7+ 干净加载无控制台报错。

### Phase 2：统一模板引擎、属性/笔记落盘与跳过规则

- [x] 定义并持久化 `ProcessingTemplate` 数据模型与存储服务（含模板级 `endpointId` 绑定与 JSON 导入导出）。
- [x] 实现统一模板执行引擎：上下文输入源采集、变量渲染、步骤流水线（`single` / `chapter_loop` 复用 `zab:slot` 断点续跑 / 标题自定义与结果合并）。
- [x] 实现 `ItemFieldService`（标准字段 + `Extra` 自定义 `Key: Value` 读写与覆写/追加）。
- [x] 实现 `writeNote` 动作（自定义名称模板、覆写/追加/新建）与 4 类跳过规则引擎（`OR / AND` 组合、兼容旧 AI 笔记识别）。
- **验收**：新增模板引擎、Extra 键值读写、跳过规则单元测试并通过。

### Phase 3：自动打标签与合集归类动作

- [x] 实现全库现有标签列表（支持前缀过滤）与全库合集层级树（支持白/黑名单）采集器。
- [x] 实现 `addTags` 动作（结构化 JSON 解析、复用优先、`allowCreateNew` 开关、保留原标签去重追加）。
- [x] 实现 `assignCollections` 动作（多合集归类、指定基准父合集下按深度上限新建子合集、可选来源合集移出）。
- **验收**：新增标签/合集解析校验、新建子合集边界与移出策略单元测试并通过。

### Phase 4：多模板串联队列、自动扫描、交互 UI 与状态列

- [x] 升级 `TaskQueueManager` 支持 `pipelineRunId` 有序串联执行与 `SKIPPED / FAILED / BLOCKED` 依赖策略。
- [x] 重构 `AutoScanManager`（合集白/黑名单、按模板是否需附件智能调度）与 `LibraryScannerView`。
- [x] 实现“模板管理”和“自动扫描与编排”设置页（复用 `src/modules/views/ui/components.ts` 现有组件）。
- [x] 重构条目/合集右键菜单与“组合/强制运行”弹窗。
- [x] 升级 `libraryStatusColumn.ts` 实现“1 个总状态列 + 按模板动态注册列”。
- **验收**：运行 `npm run test:task-queue` 及新增串联调度与状态列回归测试。

### Phase 5：内置模板迁移、本地化与最终交付验证

- [x] 预置 3 套内置默认模板（单轮总结、逐章精读、自动打标签与合集归类）及旧 v2 精读模板导入兼容。
- [x] 同步更新 `addon/locale/zh-CN/` 与 `addon/locale/en-US/` 全部 FTL 文案并通过 `check-i18n` 校验。
- [x] 执行全量构建、格式与静态检查：`npx prettier --write .`、`npm run lint:check`、`npm run build`。
- [ ] 在独立 Zotero 7+ 测试配置与测试文献库中端到端验证：单模板手动运行、多模板组合/强制运行、自动扫描串联运行、跳过规则、逐章断点续跑、自动打标签与新建子合集归类、状态列动态切换。
