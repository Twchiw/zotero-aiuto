/**
 * 章节清单确认弹窗
 *
 * 在逐章精读正式调用模型前，展示识别到的章节列表，
 * 允许用户勾选、编辑中英文标题、向上合并、调整顺序后再开始精读。
 */

import { getString } from "../../utils/locale";
import type { LLMAbortSignal } from "../llmproviders/types";
import {
  createButton,
  createInput,
  createNotice,
  isTopModalSheet,
  openModalSheet,
  type ModalSheetHandle,
} from "./ui/components";
import { createHtmlElement } from "./ui/theme";

export interface ConfirmableChapterItem {
  id: string;
  chapter_title_zh: string;
  chapter_title_en: string;
  sourceHeadingIds?: string[];
  charCount?: number;
  preview?: string;
}

export interface ChapterConfirmRow {
  key: string;
  chapter_title_zh: string;
  chapter_title_en: string;
  sourceHeadingIds?: string[];
  selected: boolean;
  charCount?: number;
  preview?: string;
  suggestedSkip?: boolean;
}

export interface ChapterConfirmDialogOptions {
  itemTitle?: string;
  stepName?: string;
  chapters: ConfirmableChapterItem[];
  maxChapters?: number;
  usedHeadingTree?: boolean;
  abortSignal?: LLMAbortSignal;
  doc?: Document;
}

const NON_BODY_TITLE_ZH_PATTERN =
  /^(?:参考文献|参考资料|引用文献|文献列表|参考文献与注释|致谢|鸣谢|谢辞|致谢与资助|资助与致谢|附录(?:\s*(?:[a-z]|[ivxlcdm]+|\d+|[一二三四五六七八九十]+))?(?:\s*[:：\-—–/·].*)?|补充材料(?:\s*[:：\-—–/·].*)?|附加材料(?:\s*[:：\-—–/·].*)?|资金(?:来源|资助|支持)?|基金(?:资助|项目|支持)?|资助(?:信息|声明)?|利益冲突(?:声明)?|竞争性利益(?:声明)?|作者贡献(?:声明)?|伦理(?:声明|审查|批准)|数据可用性(?:声明)?|代码可用性(?:声明)?|符号说明|缩略语表|术语表)$/;

const NON_BODY_TITLE_EN_PATTERN =
  /^(?:references?(?:\s+and\s+notes)?|bibliography|works?\s+cited|literature\s+cited|acknowledgm?ents?(?:\s+(?:and|&)\s+funding)?|acknowledgements?(?:\s+(?:and|&)\s+funding)?|funding(?:\s+(?:information|statement|sources?|details|acknowledgm?ents?|and\s+acknowledgm?ents?))?|financial\s+(?:support|disclosure)|conflicts?\s+of\s+interest|competing\s+interests?(?:\s+statement)?|declarations?\s+of\s+(?:competing\s+)?interests?|author(?:\s+|'s\s+)contributions?(?:\s+statement)?|credit\s+authorship\s+contribution(?:\s+statement)?|data\s+availability(?:\s+statement)?|availability\s+of\s+data(?:\s+and\s+materials)?|code\s+availability(?:\s+statement)?|ethics\s+(?:statement|declaration|approval)|ethical\s+approval|appendix(?:es)?(?:\s+(?:[a-z]|[ivxlcdm]+|\d+))?(?:\s*[:：\-—–/·].*)?|appendices(?:\s*[:：\-—–/·].*)?|supplementa(?:ry|l)\s+(?:materials?|information|data|files?)(?:\s*[:：\-—–/·].*)?|nomenclature|glossary|list\s+of\s+(?:figures|tables|abbreviations|symbols))$/i;

function normalizeHeadingForNonBodyMatch(title: string): string {
  let normalized = title
    .trim()
    .replace(/^#{1,6}\s+/, "")
    .trim();
  // Strip common numbering prefixes: "7. ", "7.1 ", "A. ", "七、", "(一) ", "Section 8: "
  normalized = normalized
    .replace(/^(?:section|chapter|part)\s+[\dA-Za-z]+[\s.:：\-—–]+/i, "")
    .replace(/^\d+(?:\.\d+)*\s*[.、)\]]?\s+/, "")
    .replace(/^[一二三四五六七八九十百千万]+\s*[、.．]\s*/, "")
    .replace(/^[（(][一二三四五六七八九十\d]+[)）]\s*[、.．]?\s*/, "")
    .replace(/^[A-Z][.、)]\s+/, "")
    .replace(/\s+/g, " ")
    .trim();
  return normalized;
}

/**
 * 识别常见非正文节（参考文献、致谢、附录、资助、利益冲突、作者贡献等）
 */
export function isLikelyNonBodyChapter(
  titleZh: string,
  titleEn: string,
): boolean {
  const candidates = [titleZh, titleEn];
  for (const raw of candidates) {
    if (!raw) continue;
    const normalized = normalizeHeadingForNonBodyMatch(raw);
    if (!normalized) continue;
    if (
      NON_BODY_TITLE_ZH_PATTERN.test(normalized) ||
      NON_BODY_TITLE_EN_PATTERN.test(normalized)
    ) {
      return true;
    }
  }
  return false;
}

function normalizeSourceHeadingIds(ids?: string[]): string[] | undefined {
  if (!Array.isArray(ids) || ids.length === 0) return undefined;
  const normalized = Array.from(
    new Set(
      ids
        .map((item) => (typeof item === "string" ? item.trim() : ""))
        .filter(Boolean),
    ),
  );
  return normalized.length > 0 ? normalized : undefined;
}

/**
 * 判断确认行是否至少包含一个非空标题（中文或英文）
 */
export function hasValidChapterTitle(
  row: Pick<ChapterConfirmRow, "chapter_title_zh" | "chapter_title_en">,
): boolean {
  return (
    row.chapter_title_zh.trim().length > 0 ||
    row.chapter_title_en.trim().length > 0
  );
}

/**
 * 将输入章节清单转换为可编辑的确认弹窗行状态（默认全部选中）
 */
export function createChapterConfirmRows(
  chapters: ConfirmableChapterItem[],
): ChapterConfirmRow[] {
  const usedKeys = new Set<string>();
  return chapters.map((chapter, index) => {
    const baseKey = chapter.id?.trim() || `ch${index + 1}`;
    let key = baseKey;
    let suffix = 2;
    while (usedKeys.has(key)) {
      key = `${baseKey}-${suffix}`;
      suffix += 1;
    }
    usedKeys.add(key);

    const chapter_title_zh = String(chapter.chapter_title_zh ?? "").trim();
    const chapter_title_en = String(chapter.chapter_title_en ?? "").trim();
    const row: ChapterConfirmRow = {
      key,
      chapter_title_zh,
      chapter_title_en,
      selected: true,
      suggestedSkip: isLikelyNonBodyChapter(chapter_title_zh, chapter_title_en),
    };
    const sourceHeadingIds = normalizeSourceHeadingIds(
      chapter.sourceHeadingIds,
    );
    if (sourceHeadingIds) {
      row.sourceHeadingIds = sourceHeadingIds;
    }
    if (
      typeof chapter.charCount === "number" &&
      Number.isFinite(chapter.charCount)
    ) {
      row.charCount = chapter.charCount;
    }
    if (typeof chapter.preview === "string") {
      row.preview = chapter.preview;
    }
    return row;
  });
}

/**
 * 切换指定行的勾选状态
 */
export function toggleChapterRowSelection(
  rows: ChapterConfirmRow[],
  index: number,
  selected?: boolean,
): ChapterConfirmRow[] {
  if (index < 0 || index >= rows.length) return rows;
  return rows.map((row, idx) =>
    idx === index
      ? {
          ...row,
          selected: selected !== undefined ? Boolean(selected) : !row.selected,
        }
      : row,
  );
}

/**
 * 批量设置所有行的勾选状态
 */
export function setAllChapterRowsSelection(
  rows: ChapterConfirmRow[],
  selected: boolean,
): ChapterConfirmRow[] {
  const nextSelected = Boolean(selected);
  return rows.map((row) => ({ ...row, selected: nextSelected }));
}

/**
 * 取消勾选所有标记为 suggestedSkip 的非正文节；
 * 若所有行均为 suggestedSkip，则保持原状避免误清空全部章节。
 */
export function deselectSuggestedSkipRows(
  rows: ChapterConfirmRow[],
): ChapterConfirmRow[] {
  if (rows.length === 0) return rows;
  const hasSuggestedSkip = rows.some((row) => Boolean(row.suggestedSkip));
  if (!hasSuggestedSkip) return rows.map((row) => ({ ...row }));
  const allSuggestedSkip = rows.every((row) => Boolean(row.suggestedSkip));
  if (allSuggestedSkip) return rows.map((row) => ({ ...row }));
  return rows.map((row) =>
    row.suggestedSkip ? { ...row, selected: false } : { ...row },
  );
}

/**
 * 更新指定行的中/英文标题并重新计算 suggestedSkip 标记
 */
export function updateChapterRowTitle(
  rows: ChapterConfirmRow[],
  index: number,
  patch: { chapter_title_zh?: string; chapter_title_en?: string },
): ChapterConfirmRow[] {
  if (index < 0 || index >= rows.length) return rows;
  return rows.map((row, idx) => {
    if (idx !== index) return row;
    const chapter_title_zh =
      patch.chapter_title_zh !== undefined
        ? patch.chapter_title_zh
        : row.chapter_title_zh;
    const chapter_title_en =
      patch.chapter_title_en !== undefined
        ? patch.chapter_title_en
        : row.chapter_title_en;
    return {
      ...row,
      chapter_title_zh,
      chapter_title_en,
      suggestedSkip: isLikelyNonBodyChapter(chapter_title_zh, chapter_title_en),
    };
  });
}

/**
 * 上移 (-1) 或下移 (+1) 指定章节行
 */
export function moveChapterRow(
  rows: ChapterConfirmRow[],
  index: number,
  direction: -1 | 1,
): ChapterConfirmRow[] {
  const target = index + direction;
  if (
    index < 0 ||
    index >= rows.length ||
    target < 0 ||
    target >= rows.length
  ) {
    return rows;
  }
  const next = [...rows];
  [next[index], next[target]] = [next[target], next[index]];
  return next;
}

function mergeTitlePair(prevTitle: string, currentTitle: string): string {
  const prev = prevTitle.trim();
  const curr = currentTitle.trim();
  if (!prev) return curr;
  if (!curr) return prev;
  if (prev.toLowerCase() === curr.toLowerCase()) return prev;
  return `${prev} / ${curr}`;
}

/**
 * 将第 index 行合并入第 index - 1 行
 */
export function mergeChapterRowWithPrevious(
  rows: ChapterConfirmRow[],
  index: number,
): ChapterConfirmRow[] {
  if (index <= 0 || index >= rows.length) return rows;
  const prev = rows[index - 1];
  const curr = rows[index];
  const chapter_title_zh = mergeTitlePair(
    prev.chapter_title_zh,
    curr.chapter_title_zh,
  );
  const chapter_title_en = mergeTitlePair(
    prev.chapter_title_en,
    curr.chapter_title_en,
  );
  const merged: ChapterConfirmRow = {
    key: prev.key,
    chapter_title_zh,
    chapter_title_en,
    selected: prev.selected || curr.selected,
    suggestedSkip: isLikelyNonBodyChapter(chapter_title_zh, chapter_title_en),
  };
  const mergedHeadingIds = normalizeSourceHeadingIds([
    ...(prev.sourceHeadingIds || []),
    ...(curr.sourceHeadingIds || []),
  ]);
  if (mergedHeadingIds) {
    merged.sourceHeadingIds = mergedHeadingIds;
  }
  if (
    typeof prev.charCount === "number" &&
    Number.isFinite(prev.charCount) &&
    typeof curr.charCount === "number" &&
    Number.isFinite(curr.charCount)
  ) {
    merged.charCount = prev.charCount + curr.charCount;
  } else if (
    typeof prev.charCount === "number" &&
    Number.isFinite(prev.charCount)
  ) {
    merged.charCount = prev.charCount;
  } else if (
    typeof curr.charCount === "number" &&
    Number.isFinite(curr.charCount)
  ) {
    merged.charCount = curr.charCount;
  }
  if (prev.preview || curr.preview) {
    merged.preview = prev.preview || curr.preview;
  }
  return [...rows.slice(0, index - 1), merged, ...rows.slice(index + 1)];
}

/**
 * 规范化最终确认的章节清单：
 * - 仅保留选中且至少有一个非空标题的行
 * - 中文标题为空时回退英文标题
 * - 可选按 maxChapters 截断
 * - 按最终顺序重新分配 id: ch1, ch2, ...
 */
export function finalizeConfirmedChapters(
  rows: ChapterConfirmRow[],
  maxChapters?: number,
): ConfirmableChapterItem[] {
  const valid = rows
    .filter((row) => row.selected)
    .map((row) => {
      const zh = row.chapter_title_zh.trim();
      const en = row.chapter_title_en.trim();
      return { row, zh, en };
    })
    .filter(({ zh, en }) => zh.length > 0 || en.length > 0);

  const limited =
    typeof maxChapters === "number" && Number.isFinite(maxChapters)
      ? valid.slice(0, Math.max(0, Math.floor(maxChapters)))
      : valid;

  return limited.map(({ row, zh, en }, index) => {
    const item: ConfirmableChapterItem = {
      id: `ch${index + 1}`,
      chapter_title_zh: zh || en,
      chapter_title_en: en,
    };
    const sourceHeadingIds = normalizeSourceHeadingIds(row.sourceHeadingIds);
    if (sourceHeadingIds) {
      item.sourceHeadingIds = sourceHeadingIds;
    }
    if (typeof row.charCount === "number" && Number.isFinite(row.charCount)) {
      item.charCount = row.charCount;
    }
    if (typeof row.preview === "string") {
      item.preview = row.preview;
    }
    return item;
  });
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function formatCharCount(charCount: number): string {
  if (charCount >= 10000) {
    return `${(charCount / 10000).toFixed(1)}w`;
  }
  if (charCount >= 1000) {
    return `${(charCount / 1000).toFixed(1)}k`;
  }
  return String(Math.round(charCount));
}

function buildNoticeText(options: ChapterConfirmDialogOptions): string {
  const title = options.itemTitle?.trim();
  const stepName = options.stepName?.trim();
  const parts: string[] = [];

  if (title && stepName) {
    parts.push(
      getString("chapter-confirm-desc-with-context", {
        args: { title, step: stepName },
      }),
    );
  } else if (title) {
    parts.push(
      getString("chapter-confirm-desc-with-title", {
        args: { title },
      }),
    );
  } else if (stepName) {
    parts.push(
      getString("chapter-confirm-desc-with-step", {
        args: { step: stepName },
      }),
    );
  } else {
    parts.push(getString("chapter-confirm-desc"));
  }

  if (options.usedHeadingTree) {
    parts.push(getString("chapter-confirm-heading-tree-hint"));
  }
  if (
    typeof options.maxChapters === "number" &&
    Number.isFinite(options.maxChapters) &&
    options.maxChapters > 0
  ) {
    parts.push(
      getString("chapter-confirm-max-chapters-hint", {
        args: { max: Math.floor(options.maxChapters) },
      }),
    );
  }
  return parts.join(" ");
}

/**
 * 打开章节清单确认弹窗；取消、关闭、Esc 或 abortSignal 中止时 resolve null
 */
export function openChapterConfirmDialog(
  options: ChapterConfirmDialogOptions,
): Promise<ConfirmableChapterItem[] | null> {
  const { abortSignal, maxChapters } = options;
  if (abortSignal?.aborted) {
    return Promise.resolve(null);
  }

  const doc =
    options.doc ||
    Zotero.getActiveZoteroPane()?.ownerDocument ||
    Zotero.getMainWindow().document;

  return new Promise<ConfirmableChapterItem[] | null>((resolve) => {
    let rows = createChapterConfirmRows(options.chapters || []);
    let settled = false;
    let isClosed = false;
    let sheet: ModalSheetHandle | null = null;

    const cleanupAbortListener = () => {
      if (
        abortSignal &&
        typeof abortSignal.removeEventListener === "function"
      ) {
        abortSignal.removeEventListener("abort", onAbort);
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanupAbortListener();
      sheet?.close();
      resolve(null);
    };

    const settle = (result: ConfirmableChapterItem[] | null) => {
      if (settled) return;
      settled = true;
      cleanupAbortListener();
      sheet?.close();
      resolve(result);
    };

    const body = createHtmlElement(doc, "div", {
      className: "ai-chapter-confirm",
    });

    const notice = createNotice(
      escapeHtml(buildNoticeText(options)),
      "info",
      doc,
    );
    body.appendChild(notice);

    const selectedBadge = createHtmlElement(doc, "span", {
      className: "ai-chapter-confirm__badge",
    });
    const maxWarnBadge = createHtmlElement(doc, "span", {
      className: "ai-chapter-confirm__badge ai-chapter-confirm__badge--warn",
    });
    maxWarnBadge.style.display = "none";

    const toolbarLeft = createHtmlElement(doc, "div", {
      className: "ai-chapter-confirm__toolbar-stats",
      children: [selectedBadge, maxWarnBadge],
    });

    const selectAllBtn = createButton({
      label: getString("chapter-confirm-select-all"),
      variant: "subtle",
      size: "sm",
      doc,
      onClick: () => {
        rows = setAllChapterRowsSelection(rows, true);
        syncAllRowStates();
      },
    });
    const deselectAllBtn = createButton({
      label: getString("chapter-confirm-deselect-all"),
      variant: "subtle",
      size: "sm",
      doc,
      onClick: () => {
        rows = setAllChapterRowsSelection(rows, false);
        syncAllRowStates();
      },
    });
    const skipNonBodyBtn = createButton({
      label: getString("chapter-confirm-skip-non-body"),
      variant: "subtle",
      size: "sm",
      icon: "filter",
      doc,
      onClick: () => {
        rows = deselectSuggestedSkipRows(rows);
        syncAllRowStates();
      },
    });

    const toolbar = createHtmlElement(doc, "div", {
      className: "ai-chapter-confirm__toolbar",
      children: [
        toolbarLeft,
        createHtmlElement(doc, "div", {
          className: "ai-chapter-confirm__toolbar-actions",
          children: [skipNonBodyBtn, selectAllBtn, deselectAllBtn],
        }),
      ],
    });
    body.appendChild(toolbar);

    const listWrap = createHtmlElement(doc, "div", {
      className: "ai-chapter-confirm__list",
    });
    body.appendChild(listWrap);

    const cancelBtn = createButton({
      label: getString("dialog-button-cancel"),
      variant: "secondary",
      size: "md",
      doc,
      onClick: () => settle(null),
    });
    const confirmBtn = createButton({
      label: getString("chapter-confirm-confirm"),
      variant: "primary",
      size: "md",
      icon: "play",
      doc,
      onClick: () => submit(),
    });

    const rowRefs = new Map<
      string,
      {
        el: HTMLElement;
        orderBadge: HTMLElement;
        checkbox: HTMLInputElement;
        skipBadge: HTMLElement;
        missingTitleBadge: HTMLElement;
        metaRow: HTMLElement;
        mergeBtn: HTMLButtonElement;
        upBtn: HTMLButtonElement;
        downBtn: HTMLButtonElement;
      }
    >();

    const normalizedMax =
      typeof maxChapters === "number" &&
      Number.isFinite(maxChapters) &&
      maxChapters > 0
        ? Math.floor(maxChapters)
        : undefined;

    const updateToolbarAndConfirm = () => {
      const total = rows.length;
      const checkedCount = rows.filter((row) => row.selected).length;
      const validSelectedCount = finalizeConfirmedChapters(rows).length;
      const hasSkip = rows.some((row) => Boolean(row.suggestedSkip));
      const hasNonSkip = rows.some((row) => !row.suggestedSkip);
      const hasSelectedSkip = rows.some(
        (row) => Boolean(row.suggestedSkip) && row.selected,
      );

      selectedBadge.textContent = getString("chapter-confirm-selected-count", {
        args: { count: validSelectedCount, total },
      });

      if (normalizedMax !== undefined && validSelectedCount > normalizedMax) {
        maxWarnBadge.style.display = "";
        maxWarnBadge.textContent = getString("chapter-confirm-max-warning", {
          args: { max: normalizedMax },
        });
      } else {
        maxWarnBadge.style.display = "none";
      }

      skipNonBodyBtn.style.display = hasSkip ? "" : "none";
      skipNonBodyBtn.disabled = !hasSelectedSkip || !hasNonSkip;
      selectAllBtn.disabled = total === 0 || checkedCount === total;
      deselectAllBtn.disabled = total === 0 || checkedCount === 0;
      confirmBtn.disabled = validSelectedCount === 0;
    };

    const syncRowBadgeVisibility = (
      row: ChapterConfirmRow,
      ref: {
        el: HTMLElement;
        skipBadge: HTMLElement;
        missingTitleBadge: HTMLElement;
        metaRow: HTMLElement;
      },
    ) => {
      const isSkip = Boolean(row.suggestedSkip);
      const isMissingTitle = row.selected && !hasValidChapterTitle(row);
      ref.el.classList.toggle("is-suggested-skip", isSkip);
      ref.el.classList.toggle("is-missing-title", isMissingTitle);
      ref.skipBadge.style.display = isSkip ? "" : "none";
      ref.missingTitleBadge.style.display = isMissingTitle ? "" : "none";
      const hasMeta =
        isSkip ||
        isMissingTitle ||
        (typeof row.charCount === "number" && Number.isFinite(row.charCount)) ||
        Boolean(row.preview?.trim());
      ref.metaRow.style.display = hasMeta ? "" : "none";
    };

    const syncAllRowStates = () => {
      const scrollTop = listWrap.scrollTop;
      rows.forEach((row, index) => {
        const ref = rowRefs.get(row.key);
        if (!ref) return;
        ref.el.classList.toggle("is-selected", row.selected);
        ref.orderBadge.textContent = `#${index + 1}`;
        ref.checkbox.checked = row.selected;
        ref.mergeBtn.disabled = index === 0;
        ref.upBtn.disabled = index === 0;
        ref.downBtn.disabled = index === rows.length - 1;
        syncRowBadgeVisibility(row, ref);
        listWrap.appendChild(ref.el);
      });
      listWrap.scrollTop = scrollTop;
      updateToolbarAndConfirm();
    };

    const buildRows = (preserveScroll: boolean = false) => {
      const prevScrollTop = preserveScroll ? listWrap.scrollTop : 0;
      listWrap.textContent = "";
      rowRefs.clear();

      if (rows.length === 0) {
        listWrap.appendChild(
          createHtmlElement(doc, "div", {
            className: "ai-chapter-confirm__empty",
            textContent: getString("chapter-confirm-empty"),
          }),
        );
        updateToolbarAndConfirm();
        return;
      }

      rows.forEach((row) => {
        const key = row.key;
        const orderBadge = createHtmlElement(doc, "span", {
          className: "ai-chapter-confirm__order",
        });

        const checkbox = createHtmlElement(doc, "input", {
          className: "ai-chapter-confirm__checkbox",
          attributes: { type: "checkbox" },
        });
        checkbox.checked = row.selected;
        checkbox.addEventListener("change", () => {
          const idx = rows.findIndex((item) => item.key === key);
          if (idx === -1) return;
          rows = toggleChapterRowSelection(rows, idx, checkbox.checked);
          const ref = rowRefs.get(key);
          if (ref) {
            ref.el.classList.toggle("is-selected", checkbox.checked);
            syncRowBadgeVisibility(rows[idx], ref);
          }
          updateToolbarAndConfirm();
        });

        const zhInput = createInput(
          `chapter-zh-${key}`,
          "text",
          row.chapter_title_zh,
          getString("chapter-confirm-title-zh-placeholder"),
          doc,
        );
        zhInput.classList.add("ai-chapter-confirm__input");
        zhInput.addEventListener("input", () => {
          const idx = rows.findIndex((item) => item.key === key);
          if (idx === -1) return;
          rows = updateChapterRowTitle(rows, idx, {
            chapter_title_zh: zhInput.value,
          });
          const ref = rowRefs.get(key);
          if (ref) syncRowBadgeVisibility(rows[idx], ref);
          updateToolbarAndConfirm();
        });

        const enInput = createInput(
          `chapter-en-${key}`,
          "text",
          row.chapter_title_en,
          getString("chapter-confirm-title-en-placeholder"),
          doc,
        );
        enInput.classList.add(
          "ai-chapter-confirm__input",
          "ai-chapter-confirm__input--en",
        );
        enInput.addEventListener("input", () => {
          const idx = rows.findIndex((item) => item.key === key);
          if (idx === -1) return;
          rows = updateChapterRowTitle(rows, idx, {
            chapter_title_en: enInput.value,
          });
          const ref = rowRefs.get(key);
          if (ref) syncRowBadgeVisibility(rows[idx], ref);
          updateToolbarAndConfirm();
        });

        const skipBadge = createHtmlElement(doc, "span", {
          className: "ai-chapter-confirm__chip ai-chapter-confirm__chip--warn",
          textContent: getString("chapter-confirm-suggested-skip-badge"),
        });

        const missingTitleBadge = createHtmlElement(doc, "span", {
          className: "ai-chapter-confirm__chip ai-chapter-confirm__chip--warn",
          textContent: getString("chapter-confirm-missing-title-badge"),
        });

        const metaChildren: Array<Node> = [skipBadge, missingTitleBadge];
        if (
          typeof row.charCount === "number" &&
          Number.isFinite(row.charCount)
        ) {
          metaChildren.push(
            createHtmlElement(doc, "span", {
              className: "ai-chapter-confirm__chip",
              textContent: getString("chapter-confirm-char-count", {
                args: { count: formatCharCount(row.charCount) },
              }),
            }),
          );
        }
        const trimmedPreview = row.preview?.trim();
        if (trimmedPreview) {
          metaChildren.push(
            createHtmlElement(doc, "span", {
              className: "ai-chapter-confirm__preview",
              textContent: trimmedPreview,
              title: trimmedPreview,
            }),
          );
        }

        const metaRow = createHtmlElement(doc, "div", {
          className: "ai-chapter-confirm__meta",
          children: metaChildren,
        });

        const fields = createHtmlElement(doc, "div", {
          className: "ai-chapter-confirm__fields",
          children: [
            createHtmlElement(doc, "div", {
              className: "ai-chapter-confirm__inputs",
              children: [zhInput, enInput],
            }),
            metaRow,
          ],
        });

        const mergeBtn = createButton({
          icon: "layers",
          iconOnly: true,
          variant: "secondary",
          size: "sm",
          label: getString("chapter-confirm-merge-prev"),
          doc,
          onClick: (ev) => {
            ev.stopPropagation();
            const idx = rows.findIndex((item) => item.key === key);
            if (idx <= 0) return;
            rows = mergeChapterRowWithPrevious(rows, idx);
            buildRows(true);
          },
        });
        const upBtn = createButton({
          icon: "arrow-up",
          iconOnly: true,
          variant: "secondary",
          size: "sm",
          label: getString("chapter-confirm-move-up"),
          doc,
          onClick: (ev) => {
            ev.stopPropagation();
            const idx = rows.findIndex((item) => item.key === key);
            if (idx <= 0) return;
            rows = moveChapterRow(rows, idx, -1);
            syncAllRowStates();
          },
        });
        const downBtn = createButton({
          icon: "arrow-down",
          iconOnly: true,
          variant: "secondary",
          size: "sm",
          label: getString("chapter-confirm-move-down"),
          doc,
          onClick: (ev) => {
            ev.stopPropagation();
            const idx = rows.findIndex((item) => item.key === key);
            if (idx < 0 || idx >= rows.length - 1) return;
            rows = moveChapterRow(rows, idx, 1);
            syncAllRowStates();
          },
        });

        const controls = createHtmlElement(doc, "div", {
          className: "ai-chapter-confirm__controls",
          children: [mergeBtn, upBtn, downBtn],
        });

        const rowEl = createHtmlElement(doc, "div", {
          className: "ai-chapter-confirm__row",
          children: [orderBadge, checkbox, fields, controls],
        });

        rowRefs.set(key, {
          el: rowEl,
          orderBadge,
          checkbox,
          skipBadge,
          missingTitleBadge,
          metaRow,
          mergeBtn,
          upBtn,
          downBtn,
        });
      });

      syncAllRowStates();
      if (preserveScroll) {
        listWrap.scrollTop = prevScrollTop;
      }
    };

    const submit = () => {
      if (settled || isClosed) return;
      const finalized = finalizeConfirmedChapters(rows, maxChapters);
      if (finalized.length === 0) return;
      settle(finalized);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (isClosed || settled) return;
      if (!isTopModalSheet(doc, sheet)) return;
      if (event.key !== "Enter" || event.isComposing) return;
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) {
        return;
      }
      const target = event.target as HTMLElement | null;
      const tagName = (
        target?.localName ||
        target?.tagName ||
        ""
      ).toLowerCase();
      if (
        tagName === "button" ||
        tagName === "input" ||
        tagName === "textarea"
      ) {
        return;
      }
      if (!confirmBtn.disabled) {
        event.preventDefault();
        submit();
      }
    };

    buildRows(false);

    if (abortSignal && typeof abortSignal.addEventListener === "function") {
      abortSignal.addEventListener("abort", onAbort, { once: true });
    }
    if (abortSignal?.aborted) {
      onAbort();
      return;
    }

    sheet = openModalSheet({
      title: getString("chapter-confirm-title"),
      body,
      footer: [cancelBtn, confirmBtn],
      width: "700px",
      doc,
      onClose: () => {
        isClosed = true;
        doc.removeEventListener("keydown", onKeyDown, true);
        cleanupAbortListener();
        if (!settled) {
          settled = true;
          resolve(null);
        }
      },
    });

    doc.addEventListener("keydown", onKeyDown, true);
  });
}
