/**
 * 统一 LLM 中间件。
 *
 * 上层功能只描述任务、提示词和内容来源；本层负责：
 * - 读取 Provider 与通用配置
 * - 按 Provider 能力选择 PDF/Base64/Text 输入形态
 * - 执行密钥轮换与重试
 * - 返回统一 LLMResponse
 */
import { getString } from "../utils/locale";
import modelDefaults from "../utils/modelDefaults.json";
import { getPref } from "../utils/prefs";
import {
  OUTPUT_LANGUAGE_TAG,
  applyOutputLanguageToConversation,
  applyOutputLanguageToPrompt,
  mergeSystemPromptWithOutputLanguage,
  resolveOutputLanguageDirective,
  type OutputLanguageContext,
} from "../utils/outputLanguage";
import { getGlobalSystemPrompt } from "../utils/prompts";
import {
  LLMEndpointManager,
  type LLMEndpoint,
  type LLMEndpointProviderType,
} from "./llmEndpointManager";
import { EPUBExtractionError } from "./epubExtractor";
import { PDFExtractor, PDFTextExtractionError } from "./pdfExtractor";
import type { TaskProgressMeta } from "./taskQueue";
import { ProviderRegistry } from "./llmproviders/ProviderRegistry";
import "./llmproviders";
import type { ILlmProvider } from "./llmproviders/ILlmProvider";
import {
  connectionTestTokenLimit,
  type ConnectionTestMode,
} from "./llmproviders/shared/connectionTest";
import {
  normalizeReasoningEffortSetting,
  resolveReasoningEffort,
} from "./llmproviders/shared/reasoning";
import { sanitizeLLMOutputText } from "./llmproviders/shared/outputSanitizer";
import { parseCustomRequestHeaders } from "./llmproviders/shared/requestHeaders";
import { LLMIncompleteError } from "./llmproviders/shared/completion";
import { getApiRetryDelay, waitForApiRetry } from "./llmproviders/shared/retry";
import {
  hasImageParts,
  isStructuredOutputUnsupportedError,
  isVisionUnsupportedError,
  mergeLlmUsage,
  stripMultimodalImagesToText,
} from "./llmproviders/shared/multimodal";
import {
  isAbortError,
  normalizeAbortError,
  throwIfAborted,
} from "./llmproviders/shared/requestAbort";
import type {
  ConversationMessage,
  LLMAbortSignal,
  LLMContentPart,
  LLMContinuationRoundDiagnostic,
  LLMOptions,
  LLMModelInfo,
  LLMProviderCapabilities,
  LLMProviderResult,
  LLMReasoningEffortSetting,
  LLMResponse,
  LLMResponseFormat,
  LLMRequestDiagnostics,
  ProgressCb,
} from "./llmproviders/types";

export type LLMTask = "summary" | "custom";

export type LLMTextContent = {
  kind: "text";
  text: string;
};

type LLMInlineContent = {
  kind: "inline";
  content: string;
  isBase64: boolean;
  preserveFormatting?: boolean;
};

export type LLMMultimodalContent = {
  kind: "multimodal";
  parts: LLMContentPart[];
  fallbackText?: string;
};

export type LLMContentInput =
  LLMTextContent | LLMInlineContent | LLMMultimodalContent;

export type LLMGenerationOptions = {
  systemPrompt?: string;
  temperature?: number;
  topP?: number;
  maxOutputTokens?: number;
  reasoningEffort?: LLMReasoningEffortSetting;
  verbosity?: string;
  responseFormat?: LLMResponseFormat;
  staticPrefixBlocks?: string[];
  postDocumentPrefix?: string;
  promptCacheKey?: string;
  outputLanguagePlacement?: "system" | "postDocument" | "user";
  vendorOptions?: Record<string, unknown>;
};

export type LLMLifecycleEvent = TaskProgressMeta & {
  progress?: number;
  message?: string;
};

export type LLMLifecycleCallback = (event: LLMLifecycleEvent) => void;

export type LLMTransportOptions = {
  stream?: boolean;
  timeoutMs?: number;
  totalTimeoutMs?: number;
  retry?: boolean;
  maxAttempts?: number;
  keyRotation?: boolean;
  excludeEndpointIds?: string[];
  abortSignal?: LLMAbortSignal;
  onStatus?: LLMLifecycleCallback;
};

export type LLMGenerateRequest = {
  task: LLMTask;
  /** 跳过输出语言注入（返回结构化数据等场景） */
  skipOutputLanguage?: boolean;
  outputLanguage?: string;
  prompt?: string;
  content: LLMContentInput;
  output?: {
    format?: "markdown" | "text" | "json";
  };
  generation?: LLMGenerationOptions;
  transport?: LLMTransportOptions;
  metadata?: Record<string, unknown>;
  onProgress?: ProgressCb;
};

export type LLMChatRequest = {
  content: LLMContentInput;
  conversation: ConversationMessage[];
  /** 任务类型，仅用于判断是否需要注入输出语言 */
  task?: LLMTask;
  /** 跳过输出语言注入（如精读的章节规划 JSON） */
  skipOutputLanguage?: boolean;
  outputLanguage?: string;
  generation?: LLMGenerationOptions;
  transport?: LLMTransportOptions;
  metadata?: Record<string, unknown>;
  onProgress?: ProgressCb;
};

type ResolvedContent = {
  content: string;
  isBase64: boolean;
  documentParts?: LLMContentPart[];
  fallbackText?: string;
  warnings: string[];
};

type ResolvedProvider = {
  id: string;
  impl: ILlmProvider;
  endpoint: LLMEndpoint;
};

export class LLMApiCallError extends Error {
  public readonly suppressTaskRetry = true;
  public readonly endpointId: string;
  public readonly endpointName: string;
  public readonly providerId: string;
  public readonly originalError?: Error;
  public readonly requestDiagnostics?: LLMRequestDiagnostics;

  constructor(endpoint: LLMEndpoint, error: Error) {
    super(error.message);
    this.name = "LLMApiCallError";
    this.endpointId = endpoint.id;
    this.endpointName = endpoint.name;
    this.providerId = endpoint.providerType;
    this.originalError = error;
    this.requestDiagnostics = (
      error as Error & {
        requestDiagnostics?: LLMRequestDiagnostics;
      }
    ).requestDiagnostics;
    this.stack = error.stack || this.stack;
  }
}

export type LLMApiAttemptDiagnostic = {
  attempt: number;
  endpointId: string;
  endpointName: string;
  providerId: string;
  elapsedMs: number;
  error: string;
  request?: LLMRequestDiagnostics;
};

export class LLMApiExhaustedError extends Error {
  public readonly suppressTaskRetry = true;
  public readonly attempts: number;
  public readonly lastError?: Error;
  public readonly endpointId?: string;
  public readonly endpointName?: string;
  public readonly providerId?: string;
  public readonly requestDiagnostics?: LLMRequestDiagnostics;

  constructor(
    attempts: number,
    lastError?: Error,
    public readonly attemptDiagnostics: LLMApiAttemptDiagnostic[] = [],
  ) {
    const contextLimit =
      lastError instanceof LLMApiCallError
        ? lastError.requestDiagnostics?.ollamaContextLimit
        : undefined;
    super(
      contextLimit
        ? getString("llm-error-ollama-context-limit", { args: contextLimit })
        : getString("llm-error-api-exhausted", {
            args: {
              attempts,
              reason:
                lastError?.message ||
                getString("llm-error-all-endpoints-failed"),
            },
          }),
    );
    this.name = "LLMApiExhaustedError";
    this.attempts = attempts;
    this.lastError = lastError;
    const apiError = lastError as
      | {
          endpointId?: string;
          endpointName?: string;
          providerId?: string;
          requestDiagnostics?: LLMRequestDiagnostics;
        }
      | undefined;
    this.endpointId = apiError?.endpointId;
    this.endpointName = apiError?.endpointName;
    this.providerId = apiError?.providerId;
    this.requestDiagnostics = apiError?.requestDiagnostics;
    this.stack = lastError?.stack || this.stack;
  }
}

/**
 * 根据模板显式绑定端点和全局路由默认端点计算统一的缓存共享分组键。
 */
export function resolveEndpointGroupKey(
  explicitEndpointId?: string,
  globalEndpointId?: string,
): string {
  const explicit = explicitEndpointId?.trim();
  if (explicit) return explicit;
  const fallback = globalEndpointId?.trim();
  return fallback || "__global__";
}

export class LLMService {
  private static readonly DEFAULT_AUTO_CONTINUATION_ROUNDS = 2;
  private static readonly MAX_AUTO_CONTINUATION_ROUNDS = 10;
  private static readonly CONTINUATION_DEDUPE_LOOKBACK_CHARS = 4000;
  private static readonly CONTINUATION_MIN_OVERLAP_CHARS = 16;
  private static readonly textOnlyEndpointModels = new Set<string>();

  /** 清理运行期记录的纯文本降级（不支持视觉）端点模型缓存，供测试与诊断使用。 */
  static clearVisionFallbackCache(): void {
    this.textOnlyEndpointModels.clear();
  }

  private static visionCacheKey(endpoint: LLMEndpoint, model?: string): string {
    return `${endpoint.id}::${endpoint.providerType}::${endpoint.apiUrl.trim()}::${(model || endpoint.model || "").trim()}`;
  }

  static getRequestTimeout(): number {
    const raw = (getPref("requestTimeout") as string) || "300000";
    const val = parseInt(raw, 10) || 300000;
    return Math.max(val, 30000);
  }

  static getAutoContinuationRounds(): number {
    const raw =
      getPref("autoContinuationRounds") ||
      String(this.DEFAULT_AUTO_CONTINUATION_ROUNDS);
    const parsed = parseInt(raw, 10);
    if (!Number.isFinite(parsed)) return this.DEFAULT_AUTO_CONTINUATION_ROUNDS;
    return Math.min(Math.max(parsed, 0), this.MAX_AUTO_CONTINUATION_ROUNDS);
  }

  static resolveProvider(): ResolvedProvider {
    const endpoint = LLMEndpointManager.prepareRoute().endpoints[0];
    const providerId = endpoint.providerType;
    const impl =
      ProviderRegistry.get(providerId) || ProviderRegistry.get("openai");
    if (!impl) {
      const list = ProviderRegistry.list().join(", ");
      const msg = getString("llm-error-unknown-provider-with-list", {
        args: { provider: providerId, list },
      });
      this.notifyError(msg);
      throw new Error(msg);
    }
    return { id: providerId, impl, endpoint };
  }

  static getProviderCapabilities(
    provider: ILlmProvider,
  ): LLMProviderCapabilities {
    if (provider.capabilities) return provider.capabilities;

    return {
      supportsText: true,
      supportsStreaming: true,
      supportsPdfBase64: true,
      supportsSystemPrompt: true,
      supportedParams: ["temperature", "topP", "maxTokens", "stream"],
    };
  }

  static buildOptions(
    endpoint: LLMEndpoint,
    generation?: LLMGenerationOptions,
    transport?: LLMTransportOptions,
    extra?: Partial<LLMOptions>,
  ): LLMOptions {
    const enableTemperature = getPref("enableTemperature") ?? false;
    const enableMaxTokens = getPref("enableMaxTokens") ?? false;
    const enableTopP = getPref("enableTopP") ?? false;

    const common: LLMOptions = {
      stream: transport?.stream ?? getPref("stream") ?? true,
      requestTimeoutMs: transport?.timeoutMs ?? this.getRequestTimeout(),
      requestTotalTimeoutMs: transport?.totalTimeoutMs,
      abortSignal: transport?.abortSignal,
      enablePromptCache: getPref("enablePromptCacheOptimization") === true,
      onActivity: transport?.onStatus
        ? ({ kind, diagnostics }) => {
            const content = kind === "content";
            transport.onStatus?.({
              stage: content ? "llm-streaming" : "llm-receiving",
              label: content
                ? getString("progress-llm-streaming")
                : getString("progress-llm-receiving"),
              message: content
                ? getString("progress-llm-streaming-message")
                : getString("progress-llm-receiving"),
              detail: content
                ? getString("progress-llm-first-chunk-detail")
                : getString("progress-llm-receiving-detail"),
              progress: content ? 50 : 47,
              endpointName: endpoint?.name,
              model: diagnostics.model,
            });
          }
        : undefined,
    };

    if (enableTemperature) {
      common.temperature =
        generation?.temperature ??
        (parseFloat((getPref("temperature") as string) || "0.7") || 0.7);
    }
    if (enableTopP) {
      common.topP =
        generation?.topP ??
        (parseFloat((getPref("topP") as string) || "1.0") || 1.0);
    }
    if (enableMaxTokens || generation?.maxOutputTokens !== undefined) {
      common.maxTokens =
        generation?.maxOutputTokens ??
        Number((getPref("maxTokens") as string) || "81920");
    }
    const reasoningEffort = resolveReasoningEffort(
      normalizeReasoningEffortSetting(
        generation?.reasoningEffort ??
          endpoint?.reasoningEffort ??
          getPref("reasoningEffort"),
        "default",
      ),
    );
    if (reasoningEffort) {
      common.reasoningEffort = reasoningEffort;
    }
    common.systemPrompt =
      generation?.systemPrompt?.trim() || getGlobalSystemPrompt();
    if (generation?.responseFormat) {
      common.responseFormat = generation.responseFormat;
    }
    if (
      Array.isArray(generation?.staticPrefixBlocks) &&
      generation.staticPrefixBlocks.length > 0
    ) {
      const blocks = generation.staticPrefixBlocks
        .map((block) => (typeof block === "string" ? block.trim() : ""))
        .filter(Boolean);
      if (blocks.length > 0) common.staticPrefixBlocks = blocks;
    }
    if (generation?.postDocumentPrefix?.trim()) {
      common.postDocumentPrefix = generation.postDocumentPrefix.trim();
    }
    if (generation?.promptCacheKey?.trim()) {
      common.promptCacheKey = generation.promptCacheKey.trim();
    }
    if (generation?.vendorOptions) {
      common.vendorOptions = generation.vendorOptions;
    }

    common.apiUrl = endpoint.apiUrl.trim();
    common.apiKey = endpoint.apiKey.trim();
    common.model = endpoint.model.trim();
    common.customHeaders = parseCustomRequestHeaders(endpoint.customHeaders);

    return { ...common, ...(extra || {}) };
  }

  static async generate(request: LLMGenerateRequest): Promise<LLMResponse> {
    const prompt = request.prompt ?? "";
    return this.runGenerateWithEndpointRouting(request, prompt);
  }

  /**
   * 预览当前全局路由首选端点 ID，不推进轮询游标。
   */
  static previewDefaultEndpointId(): string | undefined {
    try {
      return LLMEndpointManager.prepareRoute().endpoints[0]?.id;
    } catch {
      return undefined;
    }
  }

  private static filterExcludedEndpoints(
    endpoints: LLMEndpoint[],
    excludeEndpointIds?: string[],
  ): LLMEndpoint[] {
    const excluded = new Set(
      (excludeEndpointIds || []).map((id) => id.trim()).filter(Boolean),
    );
    if (excluded.size === 0) return endpoints;
    const filtered = endpoints.filter((endpoint) => !excluded.has(endpoint.id));
    if (filtered.length === 0) {
      throw Object.assign(
        new Error(getString("llm-error-no-enabled-endpoints")),
        { noFallbackEndpoints: true, suppressTaskRetry: true },
      );
    }
    return filtered;
  }

  private static buildPreferredRoute(
    preferredEndpointId: string,
    excludeEndpointIds?: string[],
  ) {
    const route = LLMEndpointManager.prepareRoute();
    const candidates = this.filterExcludedEndpoints(
      route.endpoints,
      excludeEndpointIds,
    );
    const targetId = preferredEndpointId.trim();
    const preferredIndex = candidates.findIndex(
      (endpoint) => endpoint.id === targetId,
    );
    if (preferredIndex > 0) {
      const preferred = candidates[preferredIndex];
      return {
        ...route,
        endpoints: [
          preferred,
          ...candidates.slice(0, preferredIndex),
          ...candidates.slice(preferredIndex + 1),
        ],
      };
    }
    return { ...route, endpoints: candidates };
  }

  static async generateWithEndpoint(
    endpointId: string,
    request: LLMGenerateRequest,
  ): Promise<LLMResponse> {
    const endpoint = this.getRunnableEndpoint(endpointId);
    const prompt = request.prompt ?? "";
    return this.runGenerateWithFixedEndpoint(endpoint, request, prompt);
  }

  static getMaxAttemptCount(): number {
    return LLMEndpointManager.getMaxAttemptCount();
  }

  private static resolveMaxAttempts(
    defaultMax: number,
    transport?: LLMTransportOptions,
  ): number {
    if (transport?.retry === false) return 1;
    if (
      typeof transport?.maxAttempts === "number" &&
      Number.isFinite(transport.maxAttempts) &&
      transport.maxAttempts > 0
    ) {
      return Math.min(defaultMax, Math.floor(transport.maxAttempts));
    }
    return defaultMax;
  }

  /**
   * 优先尝试缓存偏好的全局路由端点，失败时仍按全局路由候选列表执行故障切换。
   */
  static async generateWithPreferredEndpoint(
    preferredEndpointId: string,
    request: LLMGenerateRequest,
  ): Promise<LLMResponse> {
    const route = this.buildPreferredRoute(
      preferredEndpointId,
      request.transport?.excludeEndpointIds,
    );
    const prompt = request.prompt ?? "";
    return this.runEndpointAttempts(
      route.endpoints,
      this.resolveMaxAttempts(route.maxAttempts, request.transport),
      request.transport,
      false,
      (endpoint) => this.generateOnceWithEndpoint(endpoint, request, prompt),
      Boolean(request.generation?.responseFormat),
    );
  }

  static async chat(request: LLMChatRequest): Promise<LLMResponse> {
    const route = LLMEndpointManager.prepareRoute();
    const endpoints = this.filterExcludedEndpoints(
      route.endpoints,
      request.transport?.excludeEndpointIds,
    );
    return this.chatWithEndpointRouting(request, { ...route, endpoints });
  }

  /**
   * 为一次多轮对话会话挑选并固定一个端点。
   *
   * `chat()` 每次调用都会重新执行端点路由。轮询策略下，游标随每个真实请求推进，
   * 会让同一篇论文的多轮精读被分发到不同端点，导致服务端上下文缓存按账号失效。
   * 本方法在会话开始时按当前路由策略选出端点，并仅推进一次游标；会话内后续轮次
   * 通过 `chatWithPreferredEndpoint()` 复用该端点并在故障时切换备选端点。
   */
  static acquireChatSessionEndpoint(): LLMEndpoint {
    const route = LLMEndpointManager.prepareRoute();
    const endpoint = route.endpoints[0];
    LLMEndpointManager.markEndpointAttempted(endpoint.id);
    return endpoint;
  }

  static async chatWithEndpoint(
    endpointId: string,
    request: LLMChatRequest,
  ): Promise<LLMResponse> {
    const endpoint = this.getRunnableEndpoint(endpointId);
    return this.runChatWithFixedEndpoint(endpoint, request);
  }

  /**
   * 优先尝试缓存偏好的全局路由端点，失败时仍按全局路由候选列表执行故障切换。
   */
  static async chatWithPreferredEndpoint(
    preferredEndpointId: string,
    request: LLMChatRequest,
  ): Promise<LLMResponse> {
    const route = this.buildPreferredRoute(
      preferredEndpointId,
      request.transport?.excludeEndpointIds,
    );
    return this.runEndpointAttempts(
      route.endpoints,
      this.resolveMaxAttempts(route.maxAttempts, request.transport),
      request.transport,
      false,
      (endpoint) => this.chatOnceWithEndpoint(endpoint, request),
      Boolean(request.generation?.responseFormat),
    );
  }

  static async testConnection(): Promise<string> {
    const { impl, endpoint } = this.resolveProvider();
    const options = this.buildConnectionTestOptions(impl, endpoint);
    return impl.testConnection(options);
  }

  static async listModels(
    providerId?: string,
    optionsOverride?: Partial<LLMOptions>,
  ): Promise<LLMModelInfo[]> {
    const id = (providerId || "openai").trim().toLowerCase();
    const endpointType = LLMEndpointManager.providerTypes().includes(
      id as LLMEndpointProviderType,
    )
      ? (id as LLMEndpointProviderType)
      : "openai";
    const impl = ProviderRegistry.get(id) || ProviderRegistry.get("openai");
    if (!impl) {
      throw new Error(
        getString("llm-error-unknown-provider", { args: { provider: id } }),
      );
    }
    if (typeof impl.listModels !== "function") {
      throw new Error(
        getString("llm-error-model-list-unsupported", {
          args: { provider: id },
        }),
      );
    }

    const endpoint = LLMEndpointManager.createEndpoint(endpointType);
    const options = this.buildOptions(
      endpoint,
      undefined,
      { stream: false },
      optionsOverride,
    );
    return impl.listModels(options);
  }

  static async testEndpointConnection(endpoint: LLMEndpoint): Promise<string> {
    const provider = this.getProviderForEndpoint(endpoint);
    const options = this.buildConnectionTestOptions(provider, endpoint);
    return provider.testConnection(options);
  }

  private static getRunnableEndpoint(endpointId: string): LLMEndpoint {
    const endpoint = LLMEndpointManager.getEndpoint(endpointId);
    if (!endpoint) {
      throw new Error(
        getString("llm-error-endpoint-not-found", { args: { endpointId } }),
      );
    }
    if (!endpoint.enabled) {
      throw new Error(
        getString("llm-error-endpoint-disabled", {
          args: { endpoint: endpoint.name },
        }),
      );
    }
    return endpoint;
  }

  private static getProviderForEndpoint(endpoint: LLMEndpoint): ILlmProvider {
    const provider = ProviderRegistry.get(endpoint.providerType);
    if (!provider) {
      const list = ProviderRegistry.list().join(", ");
      throw new Error(
        getString("llm-error-unknown-provider-type", {
          args: {
            endpoint: endpoint.name,
            provider: endpoint.providerType,
            available: list,
          },
        }),
      );
    }
    return provider;
  }

  private static buildContinuationPrompt(originalPrompt: string): string {
    const trimmed = (originalPrompt || "").trim();
    return [
      "The previous assistant response was cut off because it reached the output token limit.",
      "Continue exactly from where the previous response stopped.",
      "Do not repeat any content that has already been written. Do not add greetings, explanations, or a new title.",
      trimmed
        ? `Original task for context only; keep following it while continuing: ${trimmed}`
        : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  private static appendAutoContinuationWarning(
    warnings: string[],
    rounds: number,
    result: LLMProviderResult,
  ): void {
    if (rounds > 0)
      warnings.push(
        getString("llm-warning-auto-continuation-used", {
          args: { count: rounds },
        }),
      );
    if (result.completion !== "complete")
      warnings.push(
        getString("llm-error-incomplete-output", {
          args: { reason: result.finishReason },
        }),
      );
  }

  private static removeContinuationOverlap(
    previousText: string,
    continuation: string,
  ): string {
    if (!previousText || !continuation) return continuation;
    const previousTail = previousText.slice(
      -this.CONTINUATION_DEDUPE_LOOKBACK_CHARS,
    );
    const maxOverlap = Math.min(previousTail.length, continuation.length);
    for (
      let length = maxOverlap;
      length >= this.CONTINUATION_MIN_OVERLAP_CHARS;
      length--
    ) {
      if (previousTail.slice(-length) === continuation.slice(0, length)) {
        return continuation.slice(length);
      }
    }
    return continuation;
  }

  private static async continueResult(
    initial: LLMProviderResult,
    options: LLMOptions,
    call: (text: string) => Promise<LLMProviderResult>,
    onProgress?: ProgressCb,
  ): Promise<{
    result: LLMProviderResult;
    rounds: number;
  }> {
    let result = initial;
    let rounds = 0;
    const diagnostics: LLMContinuationRoundDiagnostic[] = [];
    while (
      rounds < this.getAutoContinuationRounds() &&
      result.recovery === "continue"
    ) {
      throwIfAborted(options.abortSignal);
      rounds++;
      let next: LLMProviderResult;
      try {
        next = await call(result.text);
      } catch (error) {
        if (isAbortError(error, options.abortSignal))
          throw normalizeAbortError(error, options.abortSignal);
        diagnostics.push({
          round: rounds,
          finishReason: "continuation_failed",
          receivedChars: 0,
          addedChars: 0,
        });
        result = {
          ...result,
          completion: "partial",
          recovery: "retry",
          finishReason: "continuation_failed",
          error: error instanceof Error ? error.message : String(error),
        };
        break;
      }
      const added = this.removeContinuationOverlap(result.text, next.text);
      const usage = mergeLlmUsage(result.usage, next.usage);
      // A duplicate/empty continuation is not evidence that the missing answer was completed.
      const noProgress =
        !added.trim() || result.text.includes(next.text.trim());
      diagnostics.push({
        round: rounds,
        finishReason: next.providerFinishReason ?? next.finishReason,
        receivedChars: next.text.length,
        addedChars: noProgress ? 0 : added.length,
      });
      if (noProgress) {
        result = {
          ...next,
          text: result.text,
          usage,
          completion: "partial",
          recovery: "none",
          finishReason:
            next.completion === "partial" && next.recovery !== "continue"
              ? next.finishReason
              : "continuation_no_progress",
        };
        break;
      }
      result = { ...next, usage, text: result.text + added };
      // Deliver only the reconciled addition, so the preview matches the saved result.
      try {
        await onProgress?.(added);
      } catch (error) {
        ztoolkit.log("[zotero-aiuto] Continuation callback failed:", error);
      }
    }
    result.continuationRounds = rounds;
    if (rounds > 0) {
      result.continuationDiagnostics = [
        {
          round: 0,
          finishReason: initial.providerFinishReason ?? initial.finishReason,
          receivedChars: initial.text.length,
          addedChars: initial.text.length,
        },
        ...diagnostics,
      ];
    }
    return { result, rounds };
  }

  private static async autoContinueSummaryText(
    provider: ILlmProvider,
    pdfContent: string,
    isBase64: boolean,
    prompt: string,
    initial: LLMProviderResult,
    options: LLMOptions,
    onProgress?: ProgressCb,
  ) {
    return this.autoContinueChatText(
      provider,
      pdfContent,
      isBase64,
      [{ role: "user", content: prompt }],
      initial,
      options,
      onProgress,
    );
  }

  private static async autoContinueChatText(
    provider: ILlmProvider,
    pdfContent: string,
    isBase64: boolean,
    conversation: ConversationMessage[],
    initial: LLMProviderResult,
    options: LLMOptions,
    onProgress?: ProgressCb,
  ) {
    const task =
      [...conversation].reverse().find((message) => message.role === "user")
        ?.content || "";
    return this.continueResult(
      initial,
      options,
      (text) =>
        provider.chat(
          pdfContent,
          isBase64,
          [
            ...conversation,
            { role: "assistant", content: text },
            { role: "user", content: this.buildContinuationPrompt(task) },
          ],
          options,
        ),
      onProgress,
    );
  }

  private static async waitBeforeRetry(
    error: Error,
    attempt: number,
    maxAttempts: number,
    transport?: LLMTransportOptions,
  ): Promise<void> {
    if (attempt + 1 >= maxAttempts) return;
    const delayMs = getApiRetryDelay(error, attempt);
    if (delayMs > 0) {
      const label = getString("progress-llm-retrying", {
        args: {
          attempt: attempt + 2,
          maxAttempts,
          seconds: Math.ceil(delayMs / 1000),
        },
      });
      transport?.onStatus?.({
        stage: "llm-retrying",
        label,
        message: label,
        progress: 45,
        attempt: attempt + 2,
        maxAttempts,
      });
    }
    await waitForApiRetry(delayMs, transport?.abortSignal);
  }

  private static async runEndpointAttempts<T>(
    endpoints: LLMEndpoint[],
    maxAttempts: number,
    transport: LLMTransportOptions | undefined,
    markAttempted: boolean,
    call: (endpoint: LLMEndpoint) => Promise<T>,
    hasStructuredOutput = false,
  ): Promise<T> {
    let lastError: LLMApiCallError | undefined;
    const attempts: LLMApiAttemptDiagnostic[] = [];
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      throwIfAborted(transport?.abortSignal);
      const endpoint = endpoints[attempt % endpoints.length];
      const started = Date.now();
      try {
        const response = await call(endpoint);
        if (markAttempted)
          LLMEndpointManager.markEndpointAttempted(endpoint.id);
        return response;
      } catch (error: unknown) {
        if (error instanceof LLMIncompleteError) throw error;
        if (isAbortError(error, transport?.abortSignal)) {
          throw normalizeAbortError(error, transport?.abortSignal);
        }
        const extractionError = PDFTextExtractionError.find(error);
        if (extractionError) throw extractionError;
        if (error instanceof EPUBExtractionError) throw error;
        if (hasStructuredOutput && isStructuredOutputUnsupportedError(error)) {
          throw error;
        }
        if (markAttempted)
          LLMEndpointManager.markEndpointAttempted(endpoint.id);
        lastError = this.toApiCallError(endpoint, error);
        attempts.push({
          attempt: attempt + 1,
          endpointId: endpoint.id,
          endpointName: endpoint.name,
          providerId: endpoint.providerType,
          elapsedMs: Date.now() - started,
          error: lastError.message,
          request: lastError.requestDiagnostics,
        });
        ztoolkit.log(
          `[LLMService] API failed via ${endpoint.name} (${attempt + 1}/${maxAttempts}): ${lastError.message}`,
        );
        await this.waitBeforeRetry(lastError, attempt, maxAttempts, transport);
      }
    }
    throw new LLMApiExhaustedError(attempts.length, lastError, attempts);
  }

  private static async runGenerateWithEndpointRouting(
    request: LLMGenerateRequest,
    prompt: string,
  ): Promise<LLMResponse> {
    const route = LLMEndpointManager.prepareRoute();
    const endpoints = this.filterExcludedEndpoints(
      route.endpoints,
      request.transport?.excludeEndpointIds,
    );
    return this.runEndpointAttempts(
      endpoints,
      this.resolveMaxAttempts(route.maxAttempts, request.transport),
      request.transport,
      true,
      (endpoint) => this.generateOnceWithEndpoint(endpoint, request, prompt),
      Boolean(request.generation?.responseFormat),
    );
  }

  private static applyOutputLanguagePlacement(args: {
    resolved: ResolvedContent;
    options: LLMOptions;
    generation?: LLMGenerationOptions;
    context: OutputLanguageContext;
  }): "system" | "postDocument" | "user" {
    const hasDocument =
      args.resolved.isBase64 ||
      Boolean(args.resolved.documentParts?.length) ||
      Boolean(args.resolved.content?.trim());
    const placement =
      args.generation?.outputLanguagePlacement ??
      (hasDocument ? "postDocument" : "system");

    if (placement === "system") {
      args.options.systemPrompt = mergeSystemPromptWithOutputLanguage(
        args.options.systemPrompt ?? getGlobalSystemPrompt(),
        args.context,
      );
    } else if (placement === "postDocument") {
      const directive = resolveOutputLanguageDirective(args.context);
      if (directive) {
        const existing = args.options.postDocumentPrefix?.trim() || "";
        if (!existing.includes(`<${OUTPUT_LANGUAGE_TAG}>`)) {
          args.options.postDocumentPrefix = existing
            ? `${existing}\n\n${directive}`
            : directive;
        }
      }
    }
    return placement;
  }

  private static async executeWithVisionFallback(args: {
    endpoint: LLMEndpoint;
    resolved: ResolvedContent;
    options: LLMOptions;
    warnings: string[];
    runInitial: (
      content: string,
      isBase64: boolean,
      options: LLMOptions,
    ) => Promise<LLMProviderResult>;
    runContinue: (
      content: string,
      isBase64: boolean,
      initial: LLMProviderResult,
      options: LLMOptions,
    ) => Promise<{ result: LLMProviderResult; rounds: number }>;
  }): Promise<{ result: LLMProviderResult; rounds: number }> {
    const { endpoint, resolved, options, warnings } = args;
    const requestHasImages =
      !resolved.isBase64 && hasImageParts(resolved.documentParts);
    const cacheKey = this.visionCacheKey(endpoint, options.model);

    const buildFallback = (remembered: boolean) => {
      const stripped = resolved.documentParts
        ? stripMultimodalImagesToText(resolved.documentParts)
        : "";
      const fallbackContent =
        stripped.trim() || resolved.fallbackText || resolved.content;
      const modelLabel = options.model || endpoint.model || endpoint.name;
      const warning = remembered
        ? getString("llm-warning-vision-fallback-remembered", {
            args: { model: modelLabel },
          })
        : getString("llm-warning-vision-fallback", {
            args: { model: modelLabel },
          });
      if (!warnings.includes(warning)) warnings.push(warning);
      ztoolkit.log(
        `[LLMService] Vision fallback for ${endpoint.id}::${endpoint.providerType}::${modelLabel}: ${warning}`,
      );
      const fallbackOptions: LLMOptions = {
        ...options,
        documentParts: undefined,
      };
      return { content: fallbackContent, options: fallbackOptions };
    };

    if (requestHasImages && this.textOnlyEndpointModels.has(cacheKey)) {
      const fallback = buildFallback(true);
      const initial = await args.runInitial(
        fallback.content,
        false,
        fallback.options,
      );
      return args.runContinue(
        fallback.content,
        false,
        initial,
        fallback.options,
      );
    }

    let activeContent = resolved.content;
    let activeIsBase64 = resolved.isBase64;
    let activeOptions = options;
    let initial: LLMProviderResult;

    try {
      initial = await args.runInitial(
        activeContent,
        activeIsBase64,
        activeOptions,
      );
    } catch (error: unknown) {
      if (
        requestHasImages &&
        !isAbortError(error, options.abortSignal) &&
        isVisionUnsupportedError(error)
      ) {
        const fallback = buildFallback(false);
        activeContent = fallback.content;
        activeIsBase64 = false;
        activeOptions = fallback.options;
        initial = await args.runInitial(
          activeContent,
          activeIsBase64,
          activeOptions,
        );
        // 仅在纯文本降级重试成功后才写入运行期记忆，避免失败重试污染缓存。
        this.textOnlyEndpointModels.add(cacheKey);
      } else {
        throw error;
      }
    }

    return args.runContinue(
      activeContent,
      activeIsBase64,
      initial,
      activeOptions,
    );
  }

  private static async generateOnceWithEndpoint(
    endpoint: LLMEndpoint,
    request: LLMGenerateRequest,
    prompt: string,
  ): Promise<LLMResponse> {
    const provider = this.getProviderForEndpoint(endpoint);
    const warnings: string[] = [];
    request.transport?.onStatus?.({
      stage: "llm-preparing",
      label: getString("progress-llm-preparing"),
      message: getString("progress-llm-preparing-message"),
      progress: 40,
      endpointName: endpoint.name,
      model: endpoint.model,
      detail: getString("progress-llm-endpoint-detail", {
        args: { provider: endpoint.providerType, endpoint: endpoint.name },
      }),
    });
    throwIfAborted(request.transport?.abortSignal);
    const resolved = await this.resolveContent(
      request.content,
      warnings,
      request.transport?.abortSignal,
    );
    throwIfAborted(request.transport?.abortSignal);
    const options = this.buildOptions(
      endpoint,
      request.generation,
      request.transport,
      resolved.documentParts
        ? { documentParts: resolved.documentParts }
        : undefined,
    );
    const langContext: OutputLanguageContext = {
      task: request.task,
      skipOutputLanguage: request.skipOutputLanguage,
      language: request.outputLanguage,
    };
    const placement = this.applyOutputLanguagePlacement({
      resolved,
      options,
      generation: request.generation,
      context: langContext,
    });
    if (placement === "user") {
      prompt = applyOutputLanguageToPrompt(prompt, langContext);
    }
    request.transport?.onStatus?.({
      stage: "llm-uploading",
      label: getString("progress-llm-uploading"),
      message: getString("progress-llm-uploading-message"),
      progress: 42,
      endpointName: endpoint.name,
      model: options.model || endpoint.model,
      detail: getString("progress-llm-endpoint-model-detail", {
        args: {
          provider: endpoint.providerType,
          endpoint: endpoint.name,
          model: options.model || endpoint.model || "unknown",
        },
      }),
    });
    const progressProxy = request.onProgress;
    request.transport?.onStatus?.({
      stage: "llm-waiting",
      label: getString("progress-llm-waiting"),
      message: getString("progress-llm-waiting-message"),
      progress: 45,
      endpointName: endpoint.name,
      model: options.model || endpoint.model,
      detail: getString("progress-llm-waiting-detail"),
    });
    let result: LLMProviderResult;
    try {
      const executed = await this.executeWithVisionFallback({
        endpoint,
        resolved,
        options,
        warnings,
        runInitial: (content, isBase64, activeOptions) =>
          provider.generateSummary(
            content,
            isBase64,
            prompt,
            activeOptions,
            progressProxy,
          ),
        runContinue: (content, isBase64, initial, activeOptions) =>
          this.autoContinueSummaryText(
            provider,
            content,
            isBase64,
            prompt,
            initial,
            activeOptions,
            progressProxy,
          ),
      });
      result = executed.result;
      this.appendAutoContinuationWarning(
        warnings,
        executed.rounds,
        executed.result,
      );
    } catch (error: unknown) {
      if (error instanceof LLMIncompleteError) throw error;
      if (isAbortError(error, options.abortSignal)) {
        throw normalizeAbortError(error, options.abortSignal);
      }
      throw this.toApiCallError(endpoint, error);
    }
    this.assertCompleteResult(result, endpoint, options, warnings);
    request.transport?.onStatus?.({
      stage: "llm-streaming",
      label: getString("progress-llm-complete"),
      message: getString("progress-llm-complete-message"),
      progress: 78,
      endpointName: endpoint.name,
      model: options.model || endpoint.model,
      detail: getString("progress-llm-complete-detail", {
        args: { count: result.text.length },
      }),
    });
    return this.toResponse(
      result,
      endpoint.providerType,
      endpoint,
      options,
      warnings,
    );
  }

  private static async runGenerateWithFixedEndpoint(
    endpoint: LLMEndpoint,
    request: LLMGenerateRequest,
    prompt: string,
  ): Promise<LLMResponse> {
    return this.runEndpointAttempts(
      [endpoint],
      this.resolveMaxAttempts(
        LLMEndpointManager.getMaxAttemptCount(),
        request.transport,
      ),
      request.transport,
      false,
      () => this.generateOnceWithEndpoint(endpoint, request, prompt),
      Boolean(request.generation?.responseFormat),
    );
  }

  private static async chatWithEndpointRouting(
    request: LLMChatRequest,
    route: ReturnType<typeof LLMEndpointManager.prepareRoute>,
  ): Promise<LLMResponse> {
    return this.runEndpointAttempts(
      route.endpoints,
      this.resolveMaxAttempts(route.maxAttempts, request.transport),
      request.transport,
      true,
      (endpoint) => this.chatOnceWithEndpoint(endpoint, request),
      Boolean(request.generation?.responseFormat),
    );
  }

  private static async chatOnceWithEndpoint(
    endpoint: LLMEndpoint,
    request: LLMChatRequest,
  ): Promise<LLMResponse> {
    let conversation = request.conversation;
    const provider = this.getProviderForEndpoint(endpoint);
    const warnings: string[] = [];
    request.transport?.onStatus?.({
      stage: "llm-preparing",
      label: getString("progress-llm-preparing"),
      message: getString("progress-llm-preparing-message"),
      progress: 40,
      endpointName: endpoint.name,
      model: endpoint.model,
      detail: getString("progress-llm-endpoint-detail", {
        args: { provider: endpoint.providerType, endpoint: endpoint.name },
      }),
    });
    throwIfAborted(request.transport?.abortSignal);
    const resolved = await this.resolveContent(
      request.content,
      warnings,
      request.transport?.abortSignal,
    );
    throwIfAborted(request.transport?.abortSignal);
    const options = this.buildOptions(
      endpoint,
      request.generation,
      request.transport,
      resolved.documentParts
        ? { documentParts: resolved.documentParts }
        : undefined,
    );
    const langContext: OutputLanguageContext = {
      task: request.task,
      skipOutputLanguage: request.skipOutputLanguage,
      language: request.outputLanguage,
    };
    const placement = this.applyOutputLanguagePlacement({
      resolved,
      options,
      generation: request.generation,
      context: langContext,
    });
    if (placement === "user") {
      conversation = applyOutputLanguageToConversation(
        conversation,
        langContext,
      );
    }
    request.transport?.onStatus?.({
      stage: "llm-uploading",
      label: getString("progress-llm-uploading"),
      message: getString("progress-llm-uploading-message"),
      progress: 42,
      endpointName: endpoint.name,
      model: options.model || endpoint.model,
      detail: getString("progress-llm-endpoint-model-detail", {
        args: {
          provider: endpoint.providerType,
          endpoint: endpoint.name,
          model: options.model || endpoint.model || "unknown",
        },
      }),
    });
    const progressProxy = request.onProgress;
    request.transport?.onStatus?.({
      stage: "llm-waiting",
      label: getString("progress-llm-waiting"),
      message: getString("progress-llm-waiting-message"),
      progress: 45,
      endpointName: endpoint.name,
      model: options.model || endpoint.model,
      detail: getString("progress-llm-waiting-detail"),
    });
    let result: LLMProviderResult;
    try {
      const executed = await this.executeWithVisionFallback({
        endpoint,
        resolved,
        options,
        warnings,
        runInitial: (content, isBase64, activeOptions) =>
          provider.chat(
            content,
            isBase64,
            conversation,
            activeOptions,
            progressProxy,
          ),
        runContinue: (content, isBase64, initial, activeOptions) =>
          this.autoContinueChatText(
            provider,
            content,
            isBase64,
            conversation,
            initial,
            activeOptions,
            progressProxy,
          ),
      });
      result = executed.result;
      this.appendAutoContinuationWarning(
        warnings,
        executed.rounds,
        executed.result,
      );
    } catch (error: unknown) {
      if (error instanceof LLMIncompleteError) throw error;
      if (isAbortError(error, options.abortSignal)) {
        throw normalizeAbortError(error, options.abortSignal);
      }
      throw this.toApiCallError(endpoint, error);
    }
    this.assertCompleteResult(result, endpoint, options, warnings);
    request.transport?.onStatus?.({
      stage: "llm-streaming",
      label: getString("progress-llm-complete"),
      message: getString("progress-llm-complete-message"),
      progress: 78,
      endpointName: endpoint.name,
      model: options.model || endpoint.model,
      detail: getString("progress-llm-complete-detail", {
        args: { count: result.text.length },
      }),
    });
    return this.toResponse(
      result,
      endpoint.providerType,
      endpoint,
      options,
      warnings,
    );
  }

  private static async runChatWithFixedEndpoint(
    endpoint: LLMEndpoint,
    request: LLMChatRequest,
  ): Promise<LLMResponse> {
    return this.runEndpointAttempts(
      [endpoint],
      this.resolveMaxAttempts(
        LLMEndpointManager.getMaxAttemptCount(),
        request.transport,
      ),
      request.transport,
      false,
      () => this.chatOnceWithEndpoint(endpoint, request),
      Boolean(request.generation?.responseFormat),
    );
  }

  private static toApiCallError(
    endpoint: LLMEndpoint,
    error: unknown,
  ): LLMApiCallError {
    return new LLMApiCallError(
      endpoint,
      error instanceof Error ? error : new Error(String(error)),
    );
  }

  private static assertCompleteResult(
    result: LLMProviderResult,
    endpoint: LLMEndpoint,
    options: LLMOptions,
    warnings: string[],
  ): void {
    if (
      result.completion === "complete" &&
      !sanitizeLLMOutputText(result.text).trim()
    ) {
      result.completion = "partial";
      result.recovery = "none";
      result.finishReason = "empty_output";
    }
    if (result.completion !== "complete") {
      throw new LLMIncompleteError(
        this.toResponse(
          result,
          endpoint.providerType,
          endpoint,
          options,
          warnings,
        ),
        result.continuationDiagnostics
          ? [
              {
                endpointId: endpoint.id,
                rounds: result.continuationDiagnostics,
              },
            ]
          : [],
      );
    }
  }

  private static toResponse(
    result: LLMProviderResult,
    providerId: string,
    endpointOrOptions: LLMEndpoint | LLMOptions,
    optionsOrWarnings: LLMOptions | string[],
    maybeWarnings?: string[],
  ): LLMResponse {
    const endpoint =
      "providerType" in endpointOrOptions ? endpointOrOptions : undefined;
    const options = endpoint
      ? (optionsOrWarnings as LLMOptions)
      : (endpointOrOptions as LLMOptions);
    const warnings = endpoint
      ? maybeWarnings || []
      : (optionsOrWarnings as string[]);
    const text = result.text;
    const sanitizedText = sanitizeLLMOutputText(text);
    if (sanitizedText !== text) {
      ztoolkit.log(
        "[zotero-aiuto] Removed hidden reasoning block(s) from LLM output.",
      );
    }
    return {
      text: sanitizedText,
      completion: result.completion,
      recovery: result.recovery,
      finishReason: result.finishReason,
      usage: result.usage,
      requestId: result.requestId,
      maxOutputTokens: result.maxOutputTokens,
      continuationRounds: result.continuationRounds,
      requestDiagnostics: result.requestDiagnostics,
      providerId,
      endpointId: endpoint?.id,
      providerName:
        endpoint?.name || LLMEndpointManager.providerLabel(providerId),
      model: options.model,
      generatedAt: new Date().toISOString(),
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  }

  private static async resolveContent(
    input: LLMContentInput,
    warnings: string[],
    abortSignal?: LLMAbortSignal,
  ): Promise<ResolvedContent> {
    throwIfAborted(abortSignal);
    if (input.kind === "text") {
      return { content: input.text, isBase64: false, warnings };
    }
    if (input.kind === "multimodal") {
      return {
        content: input.fallbackText ?? "",
        isBase64: false,
        documentParts: input.parts,
        fallbackText: input.fallbackText,
        warnings,
      };
    }

    if (input.isBase64) {
      return {
        content: input.content,
        isBase64: true,
        warnings,
      };
    }

    const cleaned = input.preserveFormatting
      ? PDFExtractor.cleanMarkdownText(input.content)
      : PDFExtractor.cleanText(input.content);
    const truncated = PDFExtractor.truncateTextWithMeta(cleaned);
    if (truncated.truncated) {
      warnings.push(
        getString("llm-warning-text-truncated", {
          args: {
            original: truncated.originalLength,
            truncated: truncated.truncatedLength,
          },
        }),
      );
    }
    return {
      content: truncated.text,
      isBase64: false,
      warnings,
    };
  }

  private static normalizeText(text: string): string {
    return PDFExtractor.truncateText(PDFExtractor.cleanText(text));
  }

  private static buildConnectionTestOptions(
    provider: ILlmProvider,
    endpoint: LLMEndpoint,
  ): LLMOptions {
    const options = this.buildOptions(
      endpoint,
      undefined,
      { stream: false },
      {
        vendorOptions: {
          connectionTestMode: this.getConnectionTestMode(provider),
        },
      },
    );
    options.maxTokens = connectionTestTokenLimit(options.model);
    if (options.model !== modelDefaults.deepseekModel)
      options.reasoningEffort = undefined;
    return options;
  }

  private static getConnectionTestMode(
    provider: ILlmProvider,
  ): ConnectionTestMode {
    return getPref("newTemplatePdfProcessMode") === "base64" &&
      this.getProviderCapabilities(provider).supportsPdfBase64
      ? "pdf-base64"
      : "text";
  }

  private static notifyError(message: string): void {
    try {
      new ztoolkit.ProgressWindow("zotero-aiuto", {
        closeOtherProgressWindows: false,
      })
        .createLine({ text: message, type: "default" })
        .show();
    } catch {
      try {
        Zotero.log(message);
      } catch {
        // 忽略通知失败
      }
    }
  }
}

export default LLMService;
