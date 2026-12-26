# 需求文档

## 待办

（暂无）

## 已完成

### 批量运行：文库缓存与后台刷新

- [x] 同一窗口再次进入「批量运行」时，立即显示上次扫描结果并在后台刷新。手动重新扫描时也保留列表、搜索、展开、勾选和滚动位置。
- [x] 刷新失败时保留上次结果并提示重试。刷新期间可继续浏览和勾选，扫描成功后可加入队列。

### 模板：跳过条件与写入笔记提示

- [x] 将跳过条件改为「指定字段或 Extra 已有内容」「条目已有标签」「条目已加入指定合集」，说明标签前缀和子合集如何影响判断。
- [x] 在「写到哪 → 写入笔记」中常驻显示「笔记标题」和「笔记标签」，空白时展示示例，并提示用逗号分隔多个标签。

### 模板：逐章精读笔记标题异常

- [x] **修复逐章精读笔记收尾时 `AI 来源` 顶掉 `<h1>` 标题**
  - [x] 原因：`buildTemplateChapterSkeletonHtml` / `upsertTemplatePlanMetadataComment` 会在 `<h1>` 前写入 `<!-- zab:template-plan:... -->` 注释；收尾调用 `LLMNoteMetadataService.wrapHtml` 时，`insertVisibleMetadataAfterTitle`（`src/modules/llmNoteMetadata.ts`）的正则 `/^(\s*<(h[1-6])\b[^>]*>[\s\S]*?<\/\2>\s*)/i` 仅允许标题前出现空白、未跳过前置 HTML 注释，导致可见的 `AI 来源：...` 段落被兜底插入到 `<h1>` 上方，Zotero 遂将其作为列表标题展示
  - [x] 修复：让 `insertVisibleMetadataAfterTitle` 允许首个 `<h1>-<h6>` 前存在任意数量的空白或 HTML 注释（`^((?:\s|<!--[\s\S]*?-->)*<(h[1-6])\b[^>]*>[\s\S]*?<\/\2>\s*)`），保留 `<!-- zab:template-plan:... -->` 在最前并把 `AI 来源：...` 段落插到 `<h1>` 紧下方
  - [x] 测试：在 `test/llmNoteMetadata.test.ts` 与 `test/templates/templateEngine.test.ts` 补齐顺序断言，确保带前置 `zab:template-plan` 注释的笔记经过 `wrapHtml` / `finalizeTemplateSlotNote` 后，`<h1>` 仍位于 `data-zotero-aiuto-llm-source="v1"` 之前

### 模板：逐章精读重构

- [x] **章节变量重命名，消除与 `{{title}}` 的混淆**
  - [x] 将 `{{title_zh}}` 重命名为 `{{chapter_title_zh}}`，将 `{{title_en}}` 重命名为 `{{chapter_title_en}}`，与现有 `{{chapter_index}}` 命名保持一致
  - [x] 同步更新渲染器（`templateRenderer.ts`）、内置模板（`builtinTemplates.ts` / `deep-read.json`）、规划提示词与输出 JSON 字段说明、UI 变量按钮、文档及对应测试（再开发阶段不保留旧变量兼容别名）
- [x] **拆分系统协议与用户提示词，简化配置界面**
  - [x] 将章节识别的 JSON Schema、防幻觉规则与空数组语义收进执行引擎的系统提示词（支持结构化输出的端点优先使用结构化输出），不再把 `planningPrompt` 原文与内部字段名暴露给用户编辑
  - [x] 主界面以「单章精读提示词」为主输入框并补齐明确标签；可选的「章节规划偏好」折叠收纳（仅填自然语言偏好，如跳过致谢/参考文献、合并短小节），由引擎拼接到系统规划提示词中
  - [x] 修正变量按钮行：移除未在 `templateRenderer.ts` 中生效的 `{{output_language}}` 按钮；在 `chapter_loop` 模式下将 `{{chapter_index}}`、`{{chapter_title_zh}}`、`{{chapter_title_en}}` 置顶到第一排，并为标题模板输入框提供变量按钮
  - [x] 修复切换步骤模式到 `chapter_loop` 时默认写入无效 `planningPrompt`（`"{{title}}\n\n{{abstract}}"`）的问题，并修正内置提示词中的「全文全文」错字
  - [x] 修正 `last_round` 上下文策略文案以如实反映当前「携带上一章全文」的行为，并在非独立模式下隐藏且内联说明不可用的并发章数
- [x] **修复章节解析与上限契约不一致**
  - [x] 让 `parseChapterStructureResult` 接收调用方传入的 `maxChapters`（1–24），消除解析层硬截断 12 章与 UI/配置层允许 24 章的冲突
  - [x] 明确区分解析结果状态：`chapters`（正常章列表）、`empty`（模型确认无可读全文，返回可操作提示而非格式错误）、`invalid`（输出格式损坏）
- [x] **接入 MinerU Markdown 标题树辅助切章**
  - [x] 当全文来源为 MinerU Markdown 时，先在本地解析 Markdown 标题树作为候选章节（记录层级、原文标题与内容范围）
  - [x] 优先将轻量的标题树交给 LLM 做章节筛选、中文译名补全与合理合并（无有效标题树时回退到基于全文的章节规划），降低 token 消耗与章节幻觉
- [x] **支持章节清单确认 / 勾选后再开跑（可选开关）**
  - [x] 章节规划完成后，在启用确认开关时展示识别出的章节清单弹窗，支持勾选/取消章节（如跳过参考文献、致谢、附录）、编辑章节标题、合并相邻章或调整顺序
  - [x] 用户确认后按最终清单执行逐章精读，取消时中止任务且不提前写入精读正文
- [x] **统一笔记标题层级与 `zab:slot` 断点续跑生命周期**
  - [x] 分离步骤级标题模板（`step.sectionTitleTemplate`）与章节级标题模板（`chapterConfig.chapterTitleTemplate`），确保最终笔记标题层级严格递增（`H1` 笔记标题 → `H2` 步骤/章节 → `H3+` 正文），避免 `H1` 直跳 `H3` 或与正文 `###` 撞级
  - [x] 后续 `single` 步骤（如重点追问）也纳入同一份 `zab:slot` 骨架笔记管理，避免失败时丢失已完成步骤结果，且全部完成后不再用 `mergedOutput` 覆盖销毁 `zab:slot` 与规划元数据
  - [x] 清理历史双轨遗留：内置逐章精读模板直接定义在 `builtinTemplates.ts`，不再绕道旧 v2 `deep-read.json` schema 转译；下线 `deepReadEngine.ts` 中已无调用的旧规划函数，同时保留对既有用户 `zab:slot` 笔记的读取识别

### 模板：输入源与变量提示

- [x] **第 2 步引用未勾选输入源变量时轻量提醒 + 一键补勾**
  - [x] 将现有「`{{field.*}}` / `{{extra.*}}` 未在第 1 步勾选时的轻量提示与一键补回」扩展到其余输入源变量：
    - [x] **元数据与摘要**（`{{authors}}`、`{{firstAuthor}}`、`{{publicationTitle}}`、`{{abstract}}`、`{{doi}}`、`{{itemType}}`）
    - [x] **条目标签**（`{{itemTags}}`）
    - [x] **已有笔记**（`{{existingNotes}}`）
    - [x] **全库标签与合集**（`{{allTags}}`、`{{allCollections}}`）
  - [x] 不自动删改用户提示词，点击一键补勾后同步勾选第 1 步对应开关并保存
- [x] **插入变量按钮悬停显示可读中文说明（Tooltip）**
  - [x] 替换当前仅复读占位符本身（如悬停 `{{title}}` 只显示 `{{title}}`）的 `title` 提示，改为显示清晰的变量名称与用途说明（同步双语 i18n）
  - [x] 覆盖所有变量按钮类型：基础元数据与上下文变量、章节循环变量（`{{stepName}}` / `{{chapter_index}}` / `{{chapter_title_zh}}` / `{{chapter_title_en}}`）、动态标准字段（显示对应 Zotero 本地化字段名）、动态 Extra 键与前置步骤引用（`{{steps.<id>.output}}`）

### 模板：字段 / Extra 与变量选择

- [x] **字段与 Extra 键改为「可直接选 + 可自定义」**
  - [x] **第 1 步（读取信息）**：标准字段支持按中英文名搜索选择；Extra 键支持从文库已有键里懒加载按频次选，也支持手动输入新键名
  - [x] **第 2 步（插入变量）**：移除写死的 `{{field.name}}` / `{{extra.key}}` 假占位符，根据已配置项动态生成真实变量按钮，并提供标准字段中文名与 Extra 键搜索选择入口（已有顶层短变量优先用短写法，支持中文 Extra 键名）
  - [x] **第 3 步（写入字段 / Extra）**：选「标准字段」时可搜索选择合法字段（显示中文名 + 内部名）；选「Extra 键值」时列出已有键（第 1 步已读键置顶）并允许直接输入新键名
- [x] **写入字段 / Extra 支持 JSON 多字段写入，并新增内置示例模板**
  - [x] **显式模式切换与单卡多行映射**：支持在「纯文本直写」与「JSON 映射」间切换；JSON 模式单张卡片内配多行 `JSON 键 → 目标字段 / Extra 键`，不做多余多值分隔符/去重开关（偶发数组以 `, ` 轻量兜底）
  - [x] **JSON 解析与空值保护**：格式错误时显式报错不覆盖原字段；缺键/空值跳过保留原值；纯 JSON 字段提取步骤自动跳过全局输出语言指令
  - [x] **不适用字段处理**：批量写入遇到当前条目类型不支持的标准字段时跳过并记录原因，其余有效字段合并单次 `saveTx()` 落盘
  - [x] **内置示例模板**：新增第 4 套内置模板「元数据与研究方法提取」（`builtin-metadata-extract`），仅读元数据与摘要，示范 JSON 覆盖写入 `shortTitle`、`Summary`、`Method`
- [x] **变量选择联动**
  - [x] 第 2 步插入了第 1 步尚未勾选的扩展字段或 Extra 键时，自动加入第 1 步读取列表；第 1 步移除读取项时仅在第 2 步轻量提示、不删用户提示词
