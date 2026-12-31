import { getString } from "../../utils/locale";
import { buildItemContext } from "../templates/templateContext";
import {
  buildMarkdownTargetPath,
  getTemplateWriteMarkdownActions,
  markdownPathKey,
  normalizeMarkdownTarget,
} from "../templates/templateMarkdownWriter";
import { outputContext } from "../templates/templateOutputs";
import { needsRuntimeContext } from "../templates/templateRenderer";
import type { ProcessingTemplate } from "../templates/types";
import { openConfirmSheet } from "./ui/components";

export function findMarkdownCollisions(
  items: Zotero.Item[],
  templates: ProcessingTemplate[],
) {
  const groups = new Map<string, { path: string; sources: string[] }>();
  for (const template of templates) {
    const actions = getTemplateWriteMarkdownActions(template).filter(
      (action) =>
        action.destination === "localFolder" &&
        action.folderPath?.trim() &&
        !needsRuntimeContext(action.fileNameTemplate),
    );
    if (!actions.length) continue;
    for (const item of items) {
      const context = buildItemContext(template, item);
      for (const action of actions) {
        let path = buildMarkdownTargetPath(
          action.folderPath!,
          action.fileNameTemplate,
          outputContext(template, action, context),
        );
        try {
          path = normalizeMarkdownTarget(path);
        } catch {
          // 新目录尚未创建，预检只比较渲染后的路径。
        }
        const key = markdownPathKey(path);
        const group = groups.get(key) || { path, sources: [] };
        group.sources.push(`${context.title || item.id} · ${template.name}`);
        groups.set(key, group);
      }
    }
  }
  return [...groups.values()].filter((group) => group.sources.length > 1);
}

export async function confirmMarkdownBatch(
  doc: Document,
  items: Zotero.Item[],
  templates: ProcessingTemplate[],
): Promise<boolean> {
  const groups = findMarkdownCollisions(items, templates);
  if (!groups.length) return true;
  const details = groups.map(({ path, sources }) =>
    [path, ...sources].join("\n"),
  );
  return openConfirmSheet({
    doc,
    title: getString("batch-markdown-collision-title"),
    message: [getString("batch-markdown-collision-message"), ...details].join(
      "\n\n",
    ),
    confirmLabel: getString("template-run-dialog-confirm"),
  });
}
