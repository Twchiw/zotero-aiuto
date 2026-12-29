import { extractDoneDeepReadSlotHtml } from "../deepReadEngine";
import { decodeMathHtmlEntities } from "../noteMarkdown";
import { getDeepReadSlotStatus } from "./templateNoteWriter";
import type {
  ProcessingTemplate,
  TemplateStep,
  WriteNoteAction,
} from "./types";

export interface SlotResumeNoteBinding {
  action: WriteNoteAction;
  ownerStepId?: string;
}

export function isStepManagedBySlotResume(
  step: TemplateStep,
  binding: SlotResumeNoteBinding | null,
): boolean {
  if (!binding) return false;
  if (binding.action.contentSource === "step") {
    const targetStepId = (
      binding.action.stepId ||
      binding.ownerStepId ||
      ""
    ).trim();
    return Boolean(targetStepId && step.id === targetStepId);
  }
  return step.includeInMergedOutput === true;
}

export function normalizeSlotId(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_-]+/g, "_");
}

function htmlInlineToMarkdown(html: string): string {
  let text = String(html ?? "");
  text = text.replace(
    /<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi,
    (_m, href: string, label: string) => {
      const cleanLabel = htmlInlineToMarkdown(label).trim();
      const cleanHref = decodeMathHtmlEntities(href).trim();
      return cleanHref
        ? `[${cleanLabel || cleanHref}](${cleanHref})`
        : cleanLabel;
    },
  );
  text = text.replace(
    /<(?:strong|b)\b[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi,
    (_m, inner: string) => {
      const content = htmlInlineToMarkdown(inner).trim();
      return content ? `**${content}**` : "";
    },
  );
  text = text.replace(
    /<(?:em|i)\b[^>]*>([\s\S]*?)<\/(?:em|i)>/gi,
    (_m, inner: string) => {
      const content = htmlInlineToMarkdown(inner).trim();
      return content ? `*${content}*` : "";
    },
  );
  text = text.replace(/<br\s*\/?>/gi, "\n");
  text = text.replace(/<\/(?:p|div)>/gi, "\n\n");
  text = text.replace(/<[^>]+>/g, "");
  return decodeMathHtmlEntities(text);
}

function htmlBlockToMarkdown(html: string): string {
  const placeholders: string[] = [];
  const stash = (value: string): string => {
    const token = `__ZAB_MD_TOKEN_${placeholders.length}__`;
    placeholders.push(value);
    return token;
  };

  let text = String(html ?? "").replace(/\r\n?/g, "\n");
  text = text.replace(/<!--[\s\S]*?-->/g, "");

  // 保护块级/行内数学公式
  text = text.replace(
    /<pre\b[^>]*class="[^"]*\bmath\b[^"]*"[^>]*>([\s\S]*?)<\/pre>/gi,
    (_m, inner: string) => {
      const formula = decodeMathHtmlEntities(inner.replace(/<[^>]+>/g, ""))
        .trim()
        .replace(/^\$\$\s*/, "")
        .replace(/\s*\$\$$/, "");
      return stash(`\n\n$$\n${formula}\n$$\n\n`);
    },
  );
  text = text.replace(
    /<span\b[^>]*class="[^"]*\bmath\b[^"]*"[^>]*>([\s\S]*?)<\/span>/gi,
    (_m, inner: string) => {
      const formula = decodeMathHtmlEntities(inner.replace(/<[^>]+>/g, ""))
        .trim()
        .replace(/^\$+\s*/, "")
        .replace(/\s*\$+$/, "");
      return stash(`$${formula}$`);
    },
  );

  // 保护代码块与行内代码
  text = text.replace(
    /<pre\b[^>]*>\s*<code\b([^>]*)>([\s\S]*?)<\/code>\s*<\/pre>/gi,
    (_m, attrs: string, inner: string) => {
      const langMatch = attrs.match(/language-([A-Za-z0-9_+-]+)/i);
      const lang = langMatch ? langMatch[1] : "";
      const code = decodeMathHtmlEntities(
        inner.replace(/<[^>]+>/g, ""),
      ).replace(/\n$/, "");
      return stash(`\n\n\`\`\`${lang}\n${code}\n\`\`\`\n\n`);
    },
  );
  text = text.replace(
    /<code\b[^>]*>([\s\S]*?)<\/code>/gi,
    (_m, inner: string) => {
      const code = decodeMathHtmlEntities(inner.replace(/<[^>]+>/g, ""));
      const fence = code.includes("`") ? "``" : "`";
      return stash(`${fence}${code}${fence}`);
    },
  );

  // 还原 GFM 表格
  text = text.replace(
    /<table\b[^>]*>([\s\S]*?)<\/table>/gi,
    (_m, tableHtml: string) => {
      const rows: string[][] = [];
      const rowMatches = tableHtml.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) || [];
      for (const rowHtml of rowMatches) {
        const cells: string[] = [];
        const cellMatches =
          rowHtml.match(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi) || [];
        for (const cellHtml of cellMatches) {
          const inner = cellHtml
            .replace(/^<t[hd]\b[^>]*>/i, "")
            .replace(/<\/t[hd]>$/i, "");
          const cellText = htmlInlineToMarkdown(inner)
            .replace(/\n+/g, " ")
            .replace(/\|/g, "\\|")
            .trim();
          cells.push(cellText);
        }
        if (cells.length) rows.push(cells);
      }
      if (!rows.length) return "";
      const colCount = Math.max(...rows.map((r) => r.length));
      const padRow = (r: string[]) =>
        `| ${Array.from({ length: colCount }, (_, i) => r[i] ?? "").join(" | ")} |`;
      const sep = `| ${Array.from({ length: colCount }, () => "---").join(" | ")} |`;
      const lines = [padRow(rows[0]), sep, ...rows.slice(1).map(padRow)];
      return stash(`\n\n${lines.join("\n")}\n\n`);
    },
  );

  // 标题
  text = text.replace(
    /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi,
    (_m, levelStr: string, inner: string) => {
      const level = Math.max(1, Math.min(6, Number(levelStr) || 3));
      const content = htmlInlineToMarkdown(inner).replace(/\s+/g, " ").trim();
      return `\n\n${"#".repeat(level)} ${content}\n\n`;
    },
  );

  // 引用块
  text = text.replace(
    /<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi,
    (_m, inner: string) => {
      const innerMd = htmlBlockToMarkdown(inner);
      const quoted = innerMd
        .split("\n")
        .map((line) => (line.trim() ? `> ${line}` : ">"))
        .join("\n");
      return `\n\n${quoted}\n\n`;
    },
  );

  // 有序与无序列表
  text = text.replace(/<ol\b[^>]*>([\s\S]*?)<\/ol>/gi, (_m, inner: string) => {
    let idx = 0;
    const items = inner.replace(
      /<li\b[^>]*>([\s\S]*?)<\/li>/gi,
      (_liMatch, liInner: string) => {
        idx++;
        const itemText = htmlInlineToMarkdown(liInner)
          .replace(/\n+/g, "\n   ")
          .trim();
        return `${idx}. ${itemText}\n`;
      },
    );
    return `\n\n${items.replace(/<[^>]+>/g, "").trim()}\n\n`;
  });
  text = text.replace(/<ul\b[^>]*>([\s\S]*?)<\/ul>/gi, (_m, inner: string) => {
    const items = inner.replace(
      /<li\b[^>]*>([\s\S]*?)<\/li>/gi,
      (_liMatch, liInner: string) => {
        const itemText = htmlInlineToMarkdown(liInner)
          .replace(/\n+/g, "\n  ")
          .trim();
        return `- ${itemText}\n`;
      },
    );
    return `\n\n${items.replace(/<[^>]+>/g, "").trim()}\n\n`;
  });

  text = text.replace(/<hr\s*\/?>/gi, "\n\n---\n\n");
  text = htmlInlineToMarkdown(text);

  for (let i = placeholders.length - 1; i >= 0; i--) {
    text = text.replace(`__ZAB_MD_TOKEN_${i}__`, () => placeholders[i]);
  }

  return text
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function extractSlotInnerMarkdown(
  noteHtml: string,
  slotId: string,
): string {
  const innerHtml = extractDoneDeepReadSlotHtml(noteHtml, slotId);
  if (!innerHtml) return "";
  const withoutSlotHeading = innerHtml.replace(
    /^\s*<h[23]\b[^>]*>[\s\S]*?<\/h[23]>\s*/i,
    "",
  );
  return htmlBlockToMarkdown(withoutSlotHeading);
}

export const resolveSingleStepSlotId = (
  stepId: string,
  noteHtml: string,
): string => {
  const prefixed = normalizeSlotId(`step_${stepId}`);
  if (noteHtml && getDeepReadSlotStatus(noteHtml, prefixed) !== null) {
    return prefixed;
  }
  const raw = normalizeSlotId(stepId);
  if (noteHtml && getDeepReadSlotStatus(noteHtml, raw) !== null) {
    return raw;
  }
  return prefixed;
};

export function findSlotResumeNoteBinding(
  template: ProcessingTemplate,
): SlotResumeNoteBinding | null {
  const finalAction = template.finalActions.find(
    (action): action is WriteNoteAction =>
      action.type === "writeNote" &&
      action.enableSlotResume === true &&
      action.writeMode !== "append",
  );
  if (finalAction) {
    return { action: finalAction };
  }
  for (const step of template.steps) {
    const stepAction = (step.actions || []).find(
      (action): action is WriteNoteAction =>
        action.type === "writeNote" &&
        action.enableSlotResume === true &&
        action.writeMode !== "append",
    );
    if (stepAction) {
      return { action: stepAction, ownerStepId: step.id };
    }
  }
  return null;
}
