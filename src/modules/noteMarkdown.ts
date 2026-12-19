import { marked } from "marked";
import katex from "katex";

type ProtectedFormula = {
  content: string;
  isBlock: boolean;
};

const NOTE_PRE_STYLE =
  "max-width:100%; overflow-x:auto; overflow-y:hidden; white-space:pre-wrap; overflow-wrap:anywhere; word-break:break-word; box-sizing:border-box;";
const NOTE_CODE_STYLE =
  "white-space:pre-wrap; overflow-wrap:anywhere; word-break:break-word;";
const NOTE_TABLE_STYLE =
  "max-width:100%; width:auto; table-layout:auto; overflow-wrap:anywhere; word-break:break-word;";
const NOTE_MATH_BLOCK_STYLE =
  "text-align:center; max-width:100%; overflow-x:auto; overflow-y:hidden; overflow-wrap:anywhere; word-break:break-word; box-sizing:border-box;";

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isInvalidXmlCharCode(code: number): boolean {
  return (
    (code >= 0x00 && code <= 0x08) ||
    code === 0x0b ||
    code === 0x0c ||
    (code >= 0x0e && code <= 0x1f) ||
    (code >= 0x7f && code <= 0x9f)
  );
}

export function stripInvalidXmlChars(text: string): string {
  let sanitized = "";
  for (const char of text) {
    const code = char.codePointAt(0);
    if (code === undefined || isInvalidXmlCharCode(code)) continue;
    sanitized += char;
  }
  return sanitized;
}

function decodeHtmlCodePoint(raw: string, radix: 10 | 16): string {
  const codePoint = parseInt(raw, radix);
  if (!Number.isFinite(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
    return "";
  }
  try {
    return String.fromCodePoint(codePoint);
  } catch {
    return "";
  }
}

export function decodeMathHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) =>
      decodeHtmlCodePoint(hex, 16),
    )
    .replace(/&#(\d+);/g, (_match, dec: string) =>
      decodeHtmlCodePoint(dec, 10),
    );
}

export function requiresDisplayMath(content: string): boolean {
  return /(^|[^\\])\\tag\s*\{/.test(content);
}

export function stripMathDelimiters(content: string): string {
  let trimmed = content.trim();
  while (
    trimmed.startsWith("$") &&
    trimmed.endsWith("$") &&
    trimmed.length >= 2
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function normalizeLatexForKatex(content: string): string {
  return decodeMathHtmlEntities(stripMathDelimiters(content))
    .replace(/</g, "\\langle ")
    .replace(/>/g, " \\rangle");
}

export function zoteroNoteMathHtml(content: string, isBlock: boolean): string {
  const normalizedContent = stripMathDelimiters(content);
  const escapedContent = escapeHtml(normalizedContent);
  if (isBlock || requiresDisplayMath(normalizedContent)) {
    return `<pre class="math">$$${escapedContent}$$</pre>`;
  }
  return `<span class="math">$${escapedContent}$</span>`;
}

/**
 * Convert Markdown into the HTML dialect Zotero notes can render, including
 * Zotero-native math spans.
 */
export function replaceInlineMath(
  text: string,
  render: (formula: string) => string,
): string {
  const expression = /(\$(?!\$)|\\\()([^$\n]+?)(\$(?!\$)|\\\))/g;
  let renderedText = "";
  let copiedUntil = 0;
  let match: RegExpExecArray | null;
  while ((match = expression.exec(text))) {
    if (match[1] === "$" && text[match.index - 1] === "$") {
      expression.lastIndex = match.index + 1;
      continue;
    }
    renderedText += text.slice(copiedUntil, match.index) + render(match[2]);
    copiedUntil = expression.lastIndex;
  }
  return renderedText + text.slice(copiedUntil);
}

export function markdownToZoteroNoteHtml(markdown: string): string {
  const formulas: ProtectedFormula[] = [];
  let processedMarkdown = stripInvalidXmlChars(markdown);

  processedMarkdown = processedMarkdown.replace(
    /(\$\$|\\\[)([\s\S]*?)(\$\$|\\\])/g,
    (_match, _start, formula) => {
      const placeholder = `FORMULA_BLOCK_${formulas.length}_END`;
      formulas.push({ content: formula.trim(), isBlock: true });
      return `\n\n${placeholder}\n\n`;
    },
  );

  processedMarkdown = normalizeMarkdownBlockBoundaries(processedMarkdown);

  processedMarkdown = replaceInlineMath(processedMarkdown, (formula) => {
    const placeholder = `FORMULA_INLINE_${formulas.length}_END`;
    formulas.push({ content: formula.trim(), isBlock: false });
    return placeholder;
  });

  processedMarkdown = processedMarkdown.replace(
    // eslint-disable-next-line no-useless-escape
    /\*\*([^\*\n]+?)\*\*/g,
    "<strong>$1</strong>",
  );

  marked.setOptions({
    breaks: true,
    gfm: true,
  });

  let html = marked.parse(processedMarkdown) as string;
  html = html.replace(/\s+style="[^"]*"/g, "");

  html = html.replace(
    /<p>\s*FORMULA_BLOCK_(\d+)_END\s*<\/p>|<p>\s*FORMULA_INLINE_(\d+)_END\s*<\/p>|FORMULA_(BLOCK|INLINE)_(\d+)_END/g,
    (_match, blockIndex, paragraphInlineIndex, _type, inlineIndex) => {
      const formulaData =
        formulas[parseInt(blockIndex ?? paragraphInlineIndex ?? inlineIndex)];
      if (!formulaData) return _match;

      return zoteroNoteMathHtml(formulaData.content, formulaData.isBlock);
    },
  );

  return addZoteroNoteOverflowGuards(html);
}

function mergeStyleAttribute(tag: string, style: string): string {
  if (tag.includes(style)) return tag;
  const styleMatch = tag.match(/\sstyle="([^"]*)"/i);
  if (styleMatch) {
    return tag.replace(
      styleMatch[0],
      ` style="${styleMatch[1].trim().replace(/;?\s*$/, "; ")}${style}"`,
    );
  }
  return tag.replace(/>$/, ` style="${style}">`);
}

export function addZoteroNoteOverflowGuards(html: string): string {
  return html
    .replace(/<pre\b([^>]*)>/gi, (tag) =>
      mergeStyleAttribute(tag, NOTE_PRE_STYLE),
    )
    .replace(/<code\b([^>]*)>/gi, (tag) =>
      mergeStyleAttribute(tag, NOTE_CODE_STYLE),
    )
    .replace(/<table\b([^>]*)>/gi, (tag) =>
      mergeStyleAttribute(tag, NOTE_TABLE_STYLE),
    )
    .replace(
      /(<p\b[^>]*>)(\s*<span class="math"(?:\s[^>]*)?>[\s\S]*?<\/span>\s*)<\/p>/gi,
      (_match, openingTag, inner) =>
        `${mergeStyleAttribute(openingTag, NOTE_MATH_BLOCK_STYLE)}${inner}</p>`,
    );
}

function normalizeMarkdownBlockBoundaries(markdown: string): string {
  return markdown
    .replace(/^(#{1,6}\s+[^\n]+)\n(?=\S)/gm, "$1\n\n")
    .replace(/\n{3,}/g, "\n\n");
}

const DISPLAY_MATH_ENVIRONMENTS =
  "equation\\*?|align\\*?|gather\\*?|multline\\*?|eqnarray\\*?";

function protectDisplayCode(markdown: string): {
  text: string;
  codeBlocks: string[];
} {
  const codeBlocks: string[] = [];
  const protect = (match: string): string => {
    const placeholder = `ZOTEROAIUTOCODEBLOCK${codeBlocks.length}END`;
    codeBlocks.push(match);
    return placeholder;
  };
  const text = markdown
    .replace(/```[\s\S]*?```/g, protect)
    .replace(/`[^`\n]+`/g, protect);
  return { text, codeBlocks };
}

function prepareDisplayMathContent(raw: string): string {
  const withBreaks = String(raw ?? "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?p>/gi, "\n");
  return normalizeLatexForKatex(withBreaks).replace(
    /^\s*\\displaystyle\s+/,
    "",
  );
}

function renderKatexHtml(content: string, isBlock: boolean): string {
  const options = {
    throwOnError: false,
    displayMode: isBlock,
    output: "html" as const,
    trust: true,
    strict: false as const,
  };
  let rendered = katex.renderToString(content, options);
  // Models sometimes double-escape commands (\\frac). Retry once unescaped.
  if (rendered.includes("katex-error") && /\\\\[a-zA-Z]+/.test(content)) {
    const retry = katex.renderToString(content.replace(/\\\\/g, "\\"), options);
    if (!retry.includes("katex-error")) rendered = retry;
  }
  return rendered;
}

/**
 * Convert Markdown into display HTML for plugin UI surfaces, including KaTeX
 * rendering for LaTeX formulas.
 */
export function markdownToDisplayHtml(markdown: string): string {
  const formulas: ProtectedFormula[] = [];
  const protectedCode = protectDisplayCode(
    stripInvalidXmlChars(String(markdown ?? "")).replace(/\r\n?/g, "\n"),
  );
  let html = protectedCode.text;

  html = html.replace(/\$\$\$([\s\S]*?)\$\$\$/g, (_match, formula: string) => {
    return `$$${formula.trim()}$$`;
  });
  html = html.replace(/\\\\([()[\]])/g, "\\$1");

  const pushFormula = (content: string, isBlock: boolean): string => {
    const placeholder = `ZOTERO_AIUTO_FORMULA_${isBlock ? "BLOCK" : "INLINE"}_${formulas.length}_END`;
    formulas.push({ content: String(content || "").trim(), isBlock });
    return placeholder;
  };

  html = html.replace(/\\\[([\s\S]*?)\\\]/g, (_match, formula: string) =>
    pushFormula(formula, true),
  );
  html = html.replace(/\$\$([\s\S]*?)\$\$/g, (_match, formula: string) =>
    pushFormula(formula, true),
  );
  html = html.replace(
    new RegExp(
      `\\\\begin\\{(${DISPLAY_MATH_ENVIRONMENTS})\\}([\\s\\S]*?)\\\\end\\{\\1\\}`,
      "g",
    ),
    (match) => pushFormula(match, true),
  );
  html = html.replace(/\\\(([\s\S]*?)\\\)/g, (_match, formula: string) =>
    pushFormula(formula, false),
  );
  html = html.replace(
    /(^|[^$])\$(?!\$)((?:\\\$|[^$\n])+?)\$(?!\$)/g,
    (_match, prefix: string, formula: string) =>
      `${prefix}${pushFormula(formula, false)}`,
  );

  html = html.replace(
    /ZOTEROAIUTOCODEBLOCK(\d+)END/g,
    (_match, index: string) =>
      protectedCode.codeBlocks[parseInt(index, 10)] ?? _match,
  );

  marked.setOptions({
    breaks: true,
    gfm: true,
  });

  try {
    html = marked.parse(html) as string;
  } catch {
    html = `<p>${escapeHtml(html)}</p>`;
  }

  const renderFormula = (_match: string, _type: string, index: string) => {
    const formulaData = formulas[parseInt(index, 10)];
    if (!formulaData) return _match;

    const content = prepareDisplayMathContent(formulaData.content);
    if (!content) return "";
    const isBlock = formulaData.isBlock || requiresDisplayMath(content);
    try {
      const rendered = renderKatexHtml(content, isBlock);
      if (isBlock) {
        return `<div class="katex-scroll-container">${rendered}</div>`;
      }
      return `<span class="katex-inline">${rendered}</span>`;
    } catch {
      const escapedContent = escapeHtml(content);
      if (isBlock) {
        return `<pre class="math-fallback">$$${escapedContent}$$</pre>`;
      }
      return `<code class="math-fallback">$${escapedContent}$</code>`;
    }
  };

  html = html.replace(
    /<p>\s*ZOTERO_AIUTO_FORMULA_BLOCK_(\d+)_END\s*<\/p>/g,
    (match, index) => renderFormula(match, "BLOCK", index),
  );

  return html.replace(
    /ZOTERO_AIUTO_FORMULA_(BLOCK|INLINE)_(\d+)_END/g,
    renderFormula,
  );
}
