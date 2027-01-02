import { getPref, setPref } from "../../utils/prefs";
import { getString } from "../../utils/locale";
import {
  LLMRequestAbortError,
  throwIfAborted,
} from "../llmproviders/shared/requestAbort";
import type { LLMAbortSignal } from "../llmproviders/types";
import { createButton, openModalSheet } from "../views/ui/components";
import { createHtmlElement } from "../views/ui/theme";

export interface ArtifactWriteOptions {
  automatic?: boolean;
  abortSignal?: LLMAbortSignal;
  /** 用户已在恢复差异弹窗中明确确认重新写入目标时跳过重复冲突提示 */
  bypassConflictCheck?: boolean;
}

export function conflict(): never {
  throw new LLMRequestAbortError(getString("artifact-conflict"));
}

export async function resolveConflict(
  content: string,
  canAssociate: boolean,
  options: ArtifactWriteOptions,
): Promise<"copy" | "associate"> {
  if (options.automatic || !Zotero.getMainWindow) conflict();
  throwIfAborted(options.abortSignal);
  const doc = Zotero.getMainWindow().document;
  const choice = await new Promise<"copy" | "associate" | null>((resolve) => {
    const preview = createHtmlElement(doc, "pre", {
      textContent: content,
      styles: {
        whiteSpace: "pre-wrap",
        maxHeight: "45vh",
        overflow: "auto",
        overflowWrap: "anywhere",
      },
    });
    const body = createHtmlElement(doc, "div");
    body.append(getString("artifact-warning"), preview);
    const finish = (value: "copy" | "associate" | null) => {
      resolve(value);
      sheet.close();
    };
    const footer = [
      createButton({
        doc,
        label: getString("dialog-button-cancel"),
        onClick: () => finish(null),
      }),
      createButton({
        doc,
        label: getString("artifact-copy"),
        onClick: () => finish("copy"),
      }),
    ];
    if (canAssociate)
      footer.push(
        createButton({
          doc,
          label: getString("artifact-associate"),
          onClick: () => finish("associate"),
        }),
      );
    const abort = () => finish(null);
    const sheet = openModalSheet({
      doc,
      title: getString("artifact-conflict"),
      body,
      footer,
      onClose: () => {
        options.abortSignal?.removeEventListener?.("abort", abort);
        resolve(null);
      },
    });
    options.abortSignal?.addEventListener?.("abort", abort, { once: true });
  });
  throwIfAborted(options.abortSignal);
  if (!choice) conflict();
  return choice;
}

async function digest(text: string): Promise<string> {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(new Uint8Array(hash), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

// 每个产物只保存摘要，避免把用户正文写入配置或额外添加可见标签。
async function revisionKey(
  item: Zotero.Item,
  path?: string,
): Promise<`artifactRevision.${string}`> {
  const identity = path
    ? "path:" + path
    : "item:" + item.libraryID + ":" + (item.key || item.id);
  return `artifactRevision.${await digest(identity)}`;
}

export async function unchanged(
  item: Zotero.Item,
  content: string,
  path?: string,
  owner = "",
): Promise<boolean> {
  const key = await revisionKey(item, path);
  return getPref(key) === (await digest(owner + "\0" + content));
}

export async function recordRevision(
  item: Zotero.Item,
  content: string,
  path?: string,
  owner = "",
): Promise<void> {
  const key = await revisionKey(item, path);
  setPref(key, await digest(owner + "\0" + content));
}
