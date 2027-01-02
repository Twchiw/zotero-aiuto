import { getString } from "../../utils/locale";
import {
  LLMRequestAbortError,
  throwIfAborted,
} from "../llmproviders/shared/requestAbort";
import type { LLMAbortSignal } from "../llmproviders/types";
import type { CommittedActionRecord } from "../taskQueueTypes";
import { createButton, openModalSheet } from "../views/ui/components";
import { createHtmlElement } from "../views/ui/theme";

export type RecoveryDriftChoice = "skip" | "copy" | "rewrite" | "cancel";

export interface RecoveryDriftRequest {
  targetLabel: string;
  actionType: CommittedActionRecord["actionType"];
  writeMode?: string;
  status: "modified" | "deleted";
  writtenPreview: string;
  currentContent: string;
  canCreateCopy: boolean;
  automatic?: boolean;
  abortSignal?: LLMAbortSignal;
}

export type RecoveryDriftResolver = (
  request: RecoveryDriftRequest,
) => Promise<RecoveryDriftChoice>;

function buildPreviewPanel(
  doc: Document,
  label: string,
  content: string,
): HTMLElement {
  const section = createHtmlElement(doc, "div", {
    styles: {
      display: "flex",
      flexDirection: "column",
      gap: "4px",
      minWidth: "0",
    },
  });
  const heading = createHtmlElement(doc, "div", {
    textContent: label,
    styles: {
      fontWeight: "600",
      fontSize: "12px",
    },
  });
  const pre = createHtmlElement(doc, "pre", {
    textContent: content,
    styles: {
      margin: "0",
      padding: "8px 10px",
      borderRadius: "6px",
      border: "1px solid var(--ai-border, rgba(128,128,128,0.25))",
      backgroundColor: "var(--ai-surface-subtle, rgba(128,128,128,0.08))",
      whiteSpace: "pre-wrap",
      maxHeight: "26vh",
      overflow: "auto",
      overflowWrap: "anywhere",
      fontSize: "12px",
    },
  });
  section.append(heading, pre);
  return section;
}

/**
 * 当恢复已提交动作前检测到目标内容被人工修改或删除时，弹出差异对比 Sheet 供用户选择处理策略。
 */
export async function resolveRecoveryTargetDrift(
  request: RecoveryDriftRequest,
): Promise<RecoveryDriftChoice> {
  if (
    request.automatic ||
    typeof Zotero === "undefined" ||
    typeof Zotero.getMainWindow !== "function"
  ) {
    throw new LLMRequestAbortError(getString("recovery-drift-cancelled"));
  }
  throwIfAborted(request.abortSignal);
  const win = Zotero.getMainWindow();
  const doc = win?.document;
  if (!doc) {
    throw new LLMRequestAbortError(getString("recovery-drift-cancelled"));
  }

  const choice = await new Promise<RecoveryDriftChoice>((resolve) => {
    let settled = false;
    const finish = (value: RecoveryDriftChoice) => {
      if (settled) return;
      settled = true;
      request.abortSignal?.removeEventListener?.("abort", onAbort);
      sheet.close();
      resolve(value);
    };

    const body = createHtmlElement(doc, "div", {
      styles: {
        display: "flex",
        flexDirection: "column",
        gap: "10px",
      },
    });
    const isModifiedAppend =
      request.status === "modified" && request.writeMode === "append";
    const intro = createHtmlElement(doc, "p", {
      textContent: getString(
        request.status === "deleted"
          ? "recovery-drift-message-deleted"
          : isModifiedAppend
            ? "recovery-drift-message-modified-append"
            : "recovery-drift-message-modified",
        { args: { target: request.targetLabel } },
      ),
      styles: {
        margin: "0",
        whiteSpace: "pre-line",
        overflowWrap: "anywhere",
      },
    });
    const writtenText =
      request.writtenPreview || getString("common-none-value");
    const currentText =
      request.status === "deleted"
        ? getString("recovery-drift-deleted-placeholder")
        : request.currentContent || getString("common-none-value");

    body.append(
      intro,
      buildPreviewPanel(
        doc,
        getString("recovery-drift-written-label"),
        writtenText,
      ),
      buildPreviewPanel(
        doc,
        getString("recovery-drift-current-label"),
        currentText,
      ),
    );

    const footer: HTMLElement[] = [
      createButton({
        doc,
        label: getString("dialog-button-cancel"),
        variant: "subtle",
        onClick: () => finish("cancel"),
      }),
      createButton({
        doc,
        label: getString(
          isModifiedAppend
            ? "recovery-drift-action-append-again"
            : "recovery-drift-action-rewrite",
        ),
        variant: "danger-outline",
        onClick: () => finish("rewrite"),
      }),
    ];
    if (request.canCreateCopy) {
      footer.push(
        createButton({
          doc,
          label: getString("recovery-drift-action-copy"),
          variant: "secondary",
          onClick: () => finish("copy"),
        }),
      );
    }
    footer.push(
      createButton({
        doc,
        label: getString("recovery-drift-action-skip"),
        variant: "primary",
        onClick: () => finish("skip"),
      }),
    );

    const onAbort = () => finish("cancel");
    const sheet = openModalSheet({
      doc,
      title: getString("recovery-drift-title"),
      body,
      footer,
      width: "560px",
      onClose: () => {
        if (!settled) {
          settled = true;
          request.abortSignal?.removeEventListener?.("abort", onAbort);
          resolve("cancel");
        }
      },
    });
    request.abortSignal?.addEventListener?.("abort", onAbort, { once: true });
  });

  throwIfAborted(request.abortSignal);
  return choice;
}
