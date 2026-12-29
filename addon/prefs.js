/**
 * @file 插件的默认首选项
 * @description 此文件定义了插件首次启动或重置时的默认配置。
 * 注意：默认提示词在 src/utils/prompts.ts 中进行管理。
 */

// ==================== API 配置 ====================
pref("__prefsPrefix__.maxApiSwitchCount", "3");
pref("__prefsPrefix__.llmEndpoints", "[]");
pref("__prefsPrefix__.llmRoutingStrategy", "priority");
pref("__prefsPrefix__.llmRoundRobinCursor", "");
pref("__prefsPrefix__.temperature", "0.7");
pref("__prefsPrefix__.enableTemperature", false);
pref("__prefsPrefix__.maxTokens", "81920");
pref("__prefsPrefix__.enableMaxTokens", false);
pref("__prefsPrefix__.topP", "1.0");
pref("__prefsPrefix__.enableTopP", false);
pref("__prefsPrefix__.reasoningEffort", "default");
pref("__prefsPrefix__.stream", true);
pref("__prefsPrefix__.enablePromptCacheOptimization", true);
pref("__prefsPrefix__.requestTimeout", "300000");
pref("__prefsPrefix__.autoContinuationRounds", "2");
// MinerU service configuration
pref("__prefsPrefix__.mineruRetryCount", 2);
pref("__prefsPrefix__.mineruFailureFallback", "text");
pref("__prefsPrefix__.newTemplatePdfProcessMode", "mineru");
pref("__prefsPrefix__.mineruServiceMode", "official");
pref("__prefsPrefix__.mineruCustomApiUrl", "");
pref("__prefsPrefix__.mineruCustomApiFormat", "file-parse");
pref("__prefsPrefix__.mineruCustomApiKey", "");
pref("__prefsPrefix__.mineruApiKey", "");
pref("__prefsPrefix__.mineruModelVersion", "vlm");
pref("__prefsPrefix__.mineruSaveMarkdown", false);
pref("__prefsPrefix__.mineruSaveAsAttachment", true);
pref("__prefsPrefix__.mineruFileNameMode", "citationKey-title");
pref("__prefsPrefix__.mineruMaxImages", 20);

// ==================== 提示词配置 ====================
pref("__prefsPrefix__.globalSystemPrompt", "");
pref("__prefsPrefix__.outputLanguage", "");
pref("__prefsPrefix__.maxTextChars", 500000);

// ==================== 任务队列配置 ====================
pref("__prefsPrefix__.taskQueue", "");
pref("__prefsPrefix__.maxRetries", "3");
pref("__prefsPrefix__.batchSize", "1");
pref("__prefsPrefix__.batchInterval", "60");
pref("__prefsPrefix__.autoScan", false);
pref("__prefsPrefix__.autoDownloadMissingPdf", true);
pref("__prefsPrefix__.enablePdfSizeLimit", false);
pref("__prefsPrefix__.maxPdfSizeMB", 50);

// ==================== UI 配置 ====================
pref("__prefsPrefix__.theme", "auto");
pref("__prefsPrefix__.openTaskPanelOnSummon", false);

// ==================== 统一模板与编排配置 ====================
pref("__prefsPrefix__.processingTemplates", "[]");
pref("__prefsPrefix__.taxonomyHistory", "[]");
pref("__prefsPrefix__.deletedBuiltinTemplateIds", "[]");
pref("__prefsPrefix__.autoRunTemplateOrder", "[]");
pref("__prefsPrefix__.autoScanIncludeCollections", "[]");
pref("__prefsPrefix__.autoScanExcludeCollections", "[]");
