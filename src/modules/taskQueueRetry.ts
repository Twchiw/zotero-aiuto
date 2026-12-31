import { getString } from "../utils/locale";
import { PDFTextExtractionError } from "./pdfExtractor";
import { TaskStatus, type TaskItem } from "./taskQueueTypes";

export function getTaskErrorMessage(error: unknown): string {
  const withDetails = error as
    | {
        details?: { errorMessage?: string };
        message?: string;
      }
    | undefined;
  return (
    withDetails?.details?.errorMessage ||
    withDetails?.message ||
    String(error || getString("common-unknown-error"))
  );
}

export function shouldSuppressTaskRetry(
  error: unknown,
  task?: TaskItem,
): boolean {
  if (PDFTextExtractionError.find(error)) return true;
  const value = error as
    | {
        name?: string;
        suppressTaskRetry?: boolean;
      }
    | undefined;
  return (
    value?.suppressTaskRetry === true ||
    value?.name === "LLMApiCallError" ||
    value?.name === "LLMApiExhaustedError" ||
    isLikelyApiFailure(error, task)
  );
}

export function isLikelyApiFailure(error: unknown, task?: TaskItem): boolean {
  if (PDFTextExtractionError.find(error)) return false;
  const message = getTaskErrorMessage(error).toLowerCase();
  const stack =
    typeof (error as { stack?: unknown })?.stack === "string"
      ? String((error as { stack?: string }).stack)
      : "";
  const text = `${message}\n${stack.toLowerCase()}`;

  // 调用栈中的行号和 Gecko 的 setTimeout handler 不是 HTTP 状态或超时。
  if (
    /\bhttp\s*(4\d\d|5\d\d)\b/.test(message) ||
    /\b(400|401|403|404|408|409|429|500|502|503|504)\b/.test(message)
  ) {
    return true;
  }

  if (
    text.includes("api") ||
    text.includes("responses") ||
    text.includes("chat/completions") ||
    text.includes("openai") ||
    text.includes("gemini") ||
    text.includes("anthropic") ||
    text.includes("openrouter") ||
    text.includes("volcano") ||
    text.includes("networkerror") ||
    message.includes("timeout") ||
    text.includes("xhr") ||
    text.includes("fetch") ||
    text.includes("request failed") ||
    text.includes(getString("task-api-failure-keyword-request-failed")) ||
    text.includes(getString("task-api-failure-keyword-connection-failed")) ||
    text.includes(getString("task-api-failure-keyword-timeout"))
  ) {
    return true;
  }

  return (task?.progress || 0) >= 40;
}

export function parseMaxRetries(value: unknown): number {
  const raw = String(value ?? "").trim();
  const count = Number(raw);
  return raw && Number.isSafeInteger(count) && count >= 0 ? count : 3;
}

export function applyRetryPolicy(
  task: TaskItem,
  suppress: boolean,
): "suppressed" | "retry" | "failed" {
  if (suppress) {
    task.status = TaskStatus.FAILED;
    task.completedAt = new Date();
    return "suppressed";
  }
  if (task.retryCount < task.maxRetries) {
    task.retryPending = true;
    task.status = TaskStatus.PENDING;
    task.progress = 0;
    return "retry";
  }
  task.status = TaskStatus.FAILED;
  task.completedAt = new Date();
  return "failed";
}
