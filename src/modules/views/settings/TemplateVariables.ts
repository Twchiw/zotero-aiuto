import { editorMenu } from "./TemplateEditorControls";
import { getString } from "../../../utils/locale";
import {
  listStandardFieldOptions,
  STANDARD_FIELD_SHORT_VARIABLE_MAP,
  type StandardFieldOption,
} from "../../templates/itemFieldService";
import {
  type ProcessingTemplate,
  type TemplateStep,
} from "../../templates/types";
import { createHtmlElement } from "../ui/theme";

export function getShortVariableForField(
  fieldName: string,
): string | undefined {
  return Object.prototype.hasOwnProperty.call(
    STANDARD_FIELD_SHORT_VARIABLE_MAP,
    fieldName,
  )
    ? STANDARD_FIELD_SHORT_VARIABLE_MAP[fieldName]
    : undefined;
}

export function buildStandardFieldLabelMap(
  options: StandardFieldOption[] = listStandardFieldOptions(),
): Map<string, string> {
  const map = new Map<string, string>();
  for (const opt of options) {
    const name = opt.name.trim();
    const label = (opt.label || "").trim();
    if (name && label) {
      map.set(name, label);
    }
  }
  return map;
}

function getLocalizedStandardFieldLabel(
  fieldName: string,
  fieldLabelMap?: Map<string, string>,
): string {
  const fromMap = fieldLabelMap?.get(fieldName)?.trim();
  if (fromMap) return fromMap;
  try {
    const zoteroRef = (
      globalThis as {
        Zotero?: {
          ItemFields?: { getLocalizedString?: (name: string) => string };
        };
      }
    ).Zotero;
    const localized = zoteroRef?.ItemFields?.getLocalizedString?.(fieldName);
    if (typeof localized === "string" && localized.trim()) {
      return localized.trim();
    }
  } catch {
    // Ignore localization lookup failures
  }
  return "";
}

export function resolveVariableTooltip(
  token: string,
  context: {
    steps?: TemplateStep[];
    fieldLabelMap?: Map<string, string>;
  } = {},
): string {
  const inner = token
    .trim()
    .replace(/^\{\{\s*/, "")
    .replace(/\s*\}\}$/, "")
    .trim();

  switch (inner) {
    case "title":
      return getString("settings-templates-v2-var-tip-title");
    case "shortTitle":
      return getString("settings-templates-v2-var-tip-short-title");
    case "citationKey":
      return getString("settings-templates-v2-var-tip-citation-key");
    case "authors":
      return getString("settings-templates-v2-var-tip-authors");
    case "firstAuthor":
      return getString("settings-templates-v2-var-tip-first-author");
    case "year":
      return getString("settings-templates-v2-var-tip-year");
    case "publicationTitle":
      return getString("settings-templates-v2-var-tip-publication-title");
    case "abstract":
      return getString("settings-templates-v2-var-tip-abstract");
    case "doi":
      return getString("settings-templates-v2-var-tip-doi");
    case "itemType":
      return getString("settings-templates-v2-var-tip-item-type");
    case "templateName":
      return getString("settings-templates-v2-var-tip-template-name");
    case "date":
      return getString("settings-templates-v2-var-tip-date");
    case "existingNotes":
      return getString("settings-templates-v2-var-tip-existing-notes");
    case "itemTags":
      return getString("settings-templates-v2-var-tip-item-tags");
    case "allTags":
      return getString("settings-templates-v2-var-tip-all-tags");
    case "allCollections":
      return getString("settings-templates-v2-var-tip-all-collections");
    case "previousOutput":
      return getString("settings-templates-v2-var-tip-previous-output");
    case "mergedOutput":
      return getString("settings-templates-v2-var-tip-merged-output");
    case "stepName":
      return getString("settings-templates-v2-var-tip-step-name");
    case "chapter_index":
      return getString("settings-templates-v2-var-tip-chapter-index");
    case "chapter_title_zh":
      return getString("settings-templates-v2-var-tip-chapter-title-zh");
    case "chapter_title_en":
      return getString("settings-templates-v2-var-tip-chapter-title-en");
    default:
      break;
  }

  if (inner.startsWith("field.")) {
    const fieldName = inner.slice("field.".length).trim();
    if (fieldName) {
      const label = getLocalizedStandardFieldLabel(
        fieldName,
        context.fieldLabelMap,
      );
      if (label && label !== fieldName) {
        return getString("settings-templates-v2-var-tip-field-localized", {
          args: { label, field: fieldName },
        });
      }
      return getString("settings-templates-v2-var-tip-field", {
        args: { field: fieldName },
      });
    }
  }

  if (inner.startsWith("extra.")) {
    const key = inner.slice("extra.".length).trim();
    if (key) {
      return getString("settings-templates-v2-var-tip-extra", {
        args: { key },
      });
    }
  }

  if (inner.startsWith("steps.") && inner.endsWith(".output")) {
    const stepId = inner
      .slice("steps.".length, inner.length - ".output".length)
      .trim();
    if (stepId) {
      const step = context.steps?.find((s) => s.id.trim() === stepId);
      const stepName = step?.name?.trim() || "";
      if (stepName) {
        return getString("settings-templates-v2-var-tip-step-output-named", {
          args: { name: stepName, id: stepId },
        });
      }
      return getString("settings-templates-v2-var-tip-step-output", {
        args: { id: stepId },
      });
    }
  }

  return token;
}

export function insertTextAtCursor(
  control: HTMLTextAreaElement | HTMLInputElement,
  snippet: string,
  onAfterInsert: (nextValue: string) => void,
): void {
  const prevScrollTop = control.scrollTop;
  const start =
    typeof control.selectionStart === "number"
      ? control.selectionStart
      : control.value.length;
  const end =
    typeof control.selectionEnd === "number"
      ? control.selectionEnd
      : control.value.length;
  const before = control.value.slice(0, start);
  const after = control.value.slice(end);
  control.value = `${before}${snippet}${after}`;
  const nextCursor = start + snippet.length;
  try {
    control.focus();
    control.setSelectionRange(nextCursor, nextCursor);
  } catch {
    // Ignore selection errors in headless/unfocused environments
  }
  control.scrollTop = prevScrollTop;
  onAfterInsert(control.value);
}

export function renderTitleTemplateVariableRow(
  doc: Document,
  draft: ProcessingTemplate,
  input: HTMLInputElement,
  tokens: string[],
  onInserted: (nextValue: string) => void,
): HTMLElement {
  const fieldLabelMap = buildStandardFieldLabelMap();
  const row = createHtmlElement(doc, "div", {
    className: "ai-tpl-v2-vars-row ai-tpl-v2-title-vars-row",
  });
  row.appendChild(
    createHtmlElement(doc, "span", {
      className: "ai-tpl-v2-vars-label",
      textContent: getString("settings-templates-v2-title-vars-label"),
    }),
  );
  for (const token of tokens) {
    const btn = createHtmlElement(doc, "button", {
      className: "ai-tpl-var-chip",
      textContent: token,
      title: resolveVariableTooltip(token, {
        steps: draft.steps,
        fieldLabelMap,
      }),
      attributes: { type: "button" },
    });
    btn.addEventListener("click", () => {
      insertTextAtCursor(input, token, (nextVal) => {
        onInserted(nextVal);
      });
    });
    row.appendChild(btn);
  }
  return editorMenu(
    doc,
    getString("settings-templates-v2-title-vars-label"),
    row,
    true,
  );
}
