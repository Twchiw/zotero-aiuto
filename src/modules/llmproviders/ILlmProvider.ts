import {
  ConversationMessage,
  LLMModelInfo,
  LLMOptions,
  LLMProviderCapabilities,
  LLMProviderResult,
  ProgressCb,
} from "./types";

export interface ILlmProvider {
  readonly id: string;
  readonly capabilities: LLMProviderCapabilities;

  generateSummary(
    content: string,
    isBase64: boolean,
    prompt: string | undefined,
    options: LLMOptions,
    onProgress?: ProgressCb,
  ): Promise<LLMProviderResult>;

  chat(
    pdfContent: string,
    isBase64: boolean,
    conversation: ConversationMessage[],
    options: LLMOptions,
    onProgress?: ProgressCb,
  ): Promise<LLMProviderResult>;

  testConnection(options: LLMOptions): Promise<string>;

  /**
   * 获取当前供应商可用的模型列表（可选方法）
   */
  listModels?(options: LLMOptions): Promise<LLMModelInfo[]>;
}
