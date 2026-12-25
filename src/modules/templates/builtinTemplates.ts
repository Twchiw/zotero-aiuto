/**
 * 4 套默认内置处理模板定义（可编辑、可一键重置）：
 * 1. 论文单轮总结（迁移原 summaryPrompt 默认提示词）
 * 2. 论文逐章精读（内联双阶段结构，启用 zab:slot 断点续跑）
 * 3. 自动打标签与合集归类（不勾选 attachmentFulltext，仅依赖元数据/摘要/原有标签/全库标签/全库合集树）
 * 4. 元数据与研究方法提取（不勾选 attachmentFulltext，通过 JSON 映射写入 standardField 与 Extra 键）
 */

import { getString } from "../../utils/locale";
import { getDefaultSummaryPrompt } from "../../utils/prompts";
import { getTemplateNoteTag, type ProcessingTemplate } from "./types";

export const BUILTIN_SUMMARY_TEMPLATE_ID = "builtin-summary";
export const BUILTIN_DEEP_READ_TEMPLATE_ID = "builtin-deep-read";
export const BUILTIN_AUTO_TAXONOMY_TEMPLATE_ID = "builtin-auto-taxonomy";
export const BUILTIN_METADATA_EXTRACT_TEMPLATE_ID = "builtin-metadata-extract";

const DEFAULT_METADATA_EXTRACT_PROMPT = [
  "请根据以下论文元数据与摘要，提取简短标题、核心总结与研究方法，并严格只返回 JSON 对象。",
  "",
  "论文标题：{{title}}",
  "作者：{{authors}}",
  "年份：{{year}}",
  "期刊/会议：{{publicationTitle}}",
  "摘要：{{abstract}}",
  "",
  "请严格只返回 JSON 对象，不要包含解释文字或多余说明：",
  "{",
  '  "shortTitle": "不超过 8 个词或 15 个汉字的简称",',
  '  "Summary": "1-2 句话概括核心研究问题、方案与结论",',
  '  "Method": "主要研究方法、实验设计或模型架构"',
  "}",
].join("\n");

const DEFAULT_AUTO_TAXONOMY_PROMPT = [
  "请根据以下论文元数据、摘要、原有标签以及文库现有标签和合集树，为该条目推荐最合适的标签与归属合集。",
  "",
  "论文标题：{{title}}",
  "作者：{{authors}}",
  "年份：{{year}}",
  "期刊/会议：{{publicationTitle}}",
  "摘要：{{abstract}}",
  "条目原有标签：{{itemTags}}",
  "",
  "文库现有标签列表（优先复用）：",
  "{{allTags}}",
  "",
  "文库现有合集路径树（优先匹配）：",
  "{{allCollections}}",
  "",
  "请严格只返回 JSON 对象，不要包含解释文字或多余说明：",
  "{",
  '  "tags": ["标签1", "标签2"],',
  '  "collections": ["一级合集 / 二级合集"]',
  "}",
].join("\n");

export function cloneProcessingTemplate(
  template: ProcessingTemplate,
): ProcessingTemplate {
  return JSON.parse(JSON.stringify(template)) as ProcessingTemplate;
}

/**
 * Canonical factory for a new user-created blank template.
 */
export function createBlankProcessingTemplate(id: string): ProcessingTemplate {
  const defaultName = getString("settings-templates-default-new-name");
  return {
    id,
    name: defaultName,
    description: "",
    enabled: true,
    inputs: {
      metadataAndAbstract: true,
      itemFields: [],
      extraKeys: [],
      itemTags: false,
      libraryAllTags: false,
      libraryAllCollections: false,
      attachmentFulltext: false,
    },
    skipRules: {
      enabled: false,
      logic: "OR",
      conditions: [],
    },
    steps: [
      {
        id: "step-1",
        name: defaultName,
        mode: "single",
        includeInMergedOutput: true,
        promptTemplate: "{{title}}\n\n{{abstract}}",
      },
    ],
    finalActions: [
      {
        type: "writeNote",
        titleTemplate: "[AI] {{title}}",
        writeMode: "overwrite",
        contentSource: "merged",
      },
    ],
    registerStatusColumn: true,
  };
}

export function buildBuiltinSummaryTemplate(): ProcessingTemplate {
  return {
    id: BUILTIN_SUMMARY_TEMPLATE_ID,
    name: getString("template-builtin-summary-name"),
    description: getString("template-builtin-summary-desc"),
    enabled: true,
    builtin: true,
    inputs: {
      metadataAndAbstract: true,
      itemFields: [],
      extraKeys: [],
      itemTags: false,
      libraryAllTags: false,
      libraryAllCollections: false,
      attachmentFulltext: true,
    },
    skipRules: {
      enabled: true,
      logic: "OR",
      conditions: [
        {
          type: "noteTitleMatch",
          pattern: "[总结] {{title}}",
          matchMode: "template",
          enabled: true,
        },
      ],
    },
    steps: [
      {
        id: "summary",
        name: getString("template-builtin-summary-name"),
        mode: "single",
        sectionTitleTemplate: "",
        includeInMergedOutput: true,
        promptTemplate: getDefaultSummaryPrompt(),
      },
    ],
    finalActions: [
      {
        type: "writeNote",
        titleTemplate: "[总结] {{title}}",
        noteTags: [
          getTemplateNoteTag(BUILTIN_SUMMARY_TEMPLATE_ID),
          "AI-Summary",
        ],
        writeMode: "overwrite",
        contentSource: "merged",
      },
    ],
    registerStatusColumn: true,
  };
}

export const DEFAULT_DEEP_READ_CHAPTER_PROMPT = [
  "请精读论文中的“{{chapter_title_zh}}（{{chapter_title_en}}）”这一章。",
  "",
  "请围绕下面问题组织回答：",
  "1. 这一章在全文中的作用是什么？",
  "2. 这一章提出了哪些关键概念、论证或技术细节？",
  "3. 哪些内容是读者理解后续章节必须掌握的？",
  "4. 如果这一章有公式、实验设置或定义，请用通俗中文解释。",
  "",
  "输出要求：",
  "- 使用 Markdown。",
  "- 不要寒暄，不要重复题目。",
  "- 标题层级从三级标题开始，例如“### 本章作用”。",
  "- 尽量让没有该小方向背景的读者也能看懂。",
].join("\n");

const DEFAULT_DEEP_READ_CONTRIBUTION_PROMPT =
  "请基于论文全文，用中文判断本文最核心的贡献是什么，并说明它为什么重要。输出 Markdown，标题层级从三级标题开始。";

const DEFAULT_DEEP_READ_LIMITS_PROMPT =
  "请基于论文全文，用中文列出本文最值得注意的局限、风险或仍未解决的问题。输出 Markdown，标题层级从三级标题开始。";

export function buildBuiltinDeepReadTemplate(): ProcessingTemplate {
  const steps: ProcessingTemplate["steps"] = [
    {
      id: "chapter_reading",
      name: getString("template-builtin-deep-read-step-chapters"),
      mode: "chapter_loop",
      sectionTitleTemplate: "",
      includeInMergedOutput: true,
      promptTemplate: DEFAULT_DEEP_READ_CHAPTER_PROMPT,
      chapterConfig: {
        planningPreference: "",
        chapterTitleTemplate: "## {{chapter_index}}. {{chapter_title_zh}}",
        maxChapters: 12,
        contextPolicy: "last_round",
        concurrency: 1,
        confirmChaptersBeforeRun: false,
      },
    },
    {
      id: "q_core_contribution",
      name: "核心贡献判断",
      mode: "single",
      sectionTitleTemplate: "## 核心贡献判断",
      includeInMergedOutput: true,
      promptTemplate: DEFAULT_DEEP_READ_CONTRIBUTION_PROMPT,
    },
    {
      id: "q_limits_questions",
      name: "局限与疑问",
      mode: "single",
      sectionTitleTemplate: "## 局限与疑问",
      includeInMergedOutput: true,
      promptTemplate: DEFAULT_DEEP_READ_LIMITS_PROMPT,
    },
  ];

  return {
    id: BUILTIN_DEEP_READ_TEMPLATE_ID,
    name: getString("template-builtin-deep-read-name"),
    description: getString("template-builtin-deep-read-desc"),
    enabled: true,
    builtin: true,
    inputs: {
      metadataAndAbstract: true,
      itemFields: [],
      extraKeys: [],
      itemTags: false,
      libraryAllTags: false,
      libraryAllCollections: false,
      attachmentFulltext: true,
    },
    skipRules: {
      enabled: true,
      logic: "OR",
      conditions: [
        {
          type: "noteTitleMatch",
          pattern: "[精读] {{title}}",
          matchMode: "template",
          enabled: true,
        },
      ],
    },
    steps,
    finalActions: [
      {
        type: "writeNote",
        titleTemplate: "[精读] {{title}}",
        noteTags: [
          getTemplateNoteTag(BUILTIN_DEEP_READ_TEMPLATE_ID),
          "AI-DeepRead",
        ],
        writeMode: "overwrite",
        contentSource: "merged",
        enableSlotResume: true,
      },
    ],
    registerStatusColumn: true,
  };
}

export function buildBuiltinAutoTaxonomyTemplate(): ProcessingTemplate {
  return {
    id: BUILTIN_AUTO_TAXONOMY_TEMPLATE_ID,
    name: getString("template-builtin-taxonomy-name"),
    description: getString("template-builtin-taxonomy-desc"),
    enabled: true,
    builtin: true,
    inputs: {
      metadataAndAbstract: true,
      itemFields: ["shortTitle", "publicationTitle"],
      extraKeys: [],
      itemTags: true,
      libraryAllTags: true,
      libraryAllCollections: true,
      attachmentFulltext: false,
    },
    skipRules: {
      enabled: false,
      logic: "OR",
      conditions: [
        {
          type: "hasNonEmptyTags",
          ignorePrefixes: ["AI-"],
          enabled: false,
        },
      ],
    },
    steps: [
      {
        id: "classify_taxonomy",
        name: getString("template-builtin-taxonomy-step-name"),
        mode: "single",
        sectionTitleTemplate: "",
        includeInMergedOutput: true,
        promptTemplate: DEFAULT_AUTO_TAXONOMY_PROMPT,
      },
    ],
    finalActions: [
      {
        type: "addTags",
        sourceStepId: "classify_taxonomy",
        allowCreateNew: false,
        preserveExisting: true,
        excludeTagPrefixes: ["AI-"],
      },
      {
        type: "assignCollections",
        sourceStepId: "classify_taxonomy",
        allowMultiple: true,
        allowCreateSubcollection: false,
        maxNewDepth: 1,
      },
    ],
    registerStatusColumn: false,
  };
}

export function buildBuiltinMetadataExtractTemplate(): ProcessingTemplate {
  return {
    id: BUILTIN_METADATA_EXTRACT_TEMPLATE_ID,
    name: getString("template-builtin-metadata-name"),
    description: getString("template-builtin-metadata-desc"),
    enabled: true,
    builtin: true,
    inputs: {
      metadataAndAbstract: true,
      itemFields: ["shortTitle"],
      extraKeys: [],
      itemTags: false,
      libraryAllTags: false,
      libraryAllCollections: false,
      attachmentFulltext: false,
    },
    skipRules: {
      enabled: false,
      logic: "OR",
      conditions: [],
    },
    steps: [
      {
        id: "extract_metadata",
        name: getString("template-builtin-metadata-step-name"),
        mode: "single",
        sectionTitleTemplate: "",
        includeInMergedOutput: true,
        promptTemplate: DEFAULT_METADATA_EXTRACT_PROMPT,
      },
    ],
    finalActions: [
      {
        type: "writeField",
        mode: "json",
        sourceStepId: "extract_metadata",
        targetType: "standardField",
        fieldName: "shortTitle",
        writeMode: "overwrite",
        contentSource: "step",
        stepId: "extract_metadata",
        mappings: [
          {
            jsonKey: "shortTitle",
            targetType: "standardField",
            fieldName: "shortTitle",
            writeMode: "overwrite",
          },
          {
            jsonKey: "Summary",
            targetType: "extraKey",
            fieldName: "Summary",
            writeMode: "overwrite",
          },
          {
            jsonKey: "Method",
            targetType: "extraKey",
            fieldName: "Method",
            writeMode: "overwrite",
          },
        ],
      },
    ],
    registerStatusColumn: false,
  };
}

export function getBuiltinProcessingTemplates(): ProcessingTemplate[] {
  return [
    buildBuiltinSummaryTemplate(),
    buildBuiltinDeepReadTemplate(),
    buildBuiltinAutoTaxonomyTemplate(),
    buildBuiltinMetadataExtractTemplate(),
  ];
}

export function getBuiltinProcessingTemplateById(
  id: string,
): ProcessingTemplate | null {
  switch (id) {
    case BUILTIN_SUMMARY_TEMPLATE_ID:
      return buildBuiltinSummaryTemplate();
    case BUILTIN_DEEP_READ_TEMPLATE_ID:
      return buildBuiltinDeepReadTemplate();
    case BUILTIN_AUTO_TAXONOMY_TEMPLATE_ID:
      return buildBuiltinAutoTaxonomyTemplate();
    case BUILTIN_METADATA_EXTRACT_TEMPLATE_ID:
      return buildBuiltinMetadataExtractTemplate();
    default:
      return null;
  }
}
