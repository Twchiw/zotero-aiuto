/**
 * Pure Markdown heading tree parser for MinerU / structured Markdown inputs.
 * Has no Zotero runtime dependencies so it can be unit tested directly.
 */

export interface MarkdownHeadingNode {
  id: string; // "h1", "h2", ...
  level: number; // 1..6
  title: string; // 清理首尾 # 与多余空白后的原文标题
  lineStart: number; // 0-based 标题所在行号
  lineEnd: number; // 0-based 该节结束行号（含，下一标题之前）
  charStart: number; // 原文起始字符偏移
  charEnd: number; // 原文结束字符偏移（到下一标题之前）
  charCount: number; // 该节正文字符数（去除标题行与空行/HTML注释）
  preview: string; // 该节正文前 120 字符纯文本预览（供 LLM 区分同名/模糊小节）
}

export interface MarkdownHeadingTree {
  nodes: MarkdownHeadingNode[];
  usable: boolean; // 是否具备有效章节结构（非空、排除唯一总标题后仍含 >= 2 个有意义章节标题）
  totalChars: number;
}

export interface FormatHeadingTreeOptions {
  maxNodes?: number;
  maxChars?: number;
}

const PREVIEW_MAX_CHARS = 120;
const PLANNING_PREVIEW_MAX_CHARS = 80;
const DEFAULT_PLANNING_MAX_NODES = 120;
const DEFAULT_PLANNING_MAX_CHARS = 12000;
const MIN_USABLE_SECTIONS = 2;
const MIN_USABLE_BODY_CHARS = 20;

interface LineEntry {
  text: string;
  start: number;
  end: number; // end offset including line terminator
}

interface RawHeading {
  level: number;
  title: string;
  lineStart: number;
}

function splitLinesWithOffsets(markdown: string): LineEntry[] {
  const lines: LineEntry[] = [];
  let cursor = 0;
  const len = markdown.length;

  while (cursor < len) {
    const lf = markdown.indexOf("\n", cursor);
    const cr = markdown.indexOf("\r", cursor);

    if (lf === -1 && cr === -1) {
      lines.push({ text: markdown.slice(cursor), start: cursor, end: len });
      break;
    }

    if (cr !== -1 && (lf === -1 || cr < lf)) {
      const nextEnd =
        cr + 1 < len && markdown[cr + 1] === "\n" ? cr + 2 : cr + 1;
      lines.push({
        text: markdown.slice(cursor, cr),
        start: cursor,
        end: nextEnd,
      });
      cursor = nextEnd;
    } else {
      lines.push({
        text: markdown.slice(cursor, lf),
        start: cursor,
        end: lf + 1,
      });
      cursor = lf + 1;
    }
  }

  return lines;
}

function stripHtmlCommentsWithState(
  line: string,
  inComment: boolean,
): { text: string; inComment: boolean } {
  let out = "";
  let i = 0;
  let inside = inComment;

  while (i < line.length) {
    if (inside) {
      const closeIdx = line.indexOf("-->", i);
      if (closeIdx === -1) {
        return { text: out, inComment: true };
      }
      inside = false;
      i = closeIdx + 3;
    } else {
      const openIdx = line.indexOf("<!--", i);
      if (openIdx === -1) {
        out += line.slice(i);
        break;
      }
      out += line.slice(i, openIdx);
      inside = true;
      i = openIdx + 4;
    }
  }

  return { text: out, inComment: inside };
}

function stripHtmlComments(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, "");
}

function cleanInlineMarkdown(raw: string): string {
  let cleaned = raw;
  // Images: ![alt](url) -> alt
  cleaned = cleaned.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  // Links: [label](url) -> label
  cleaned = cleaned.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  // Inline code: `code` -> code
  cleaned = cleaned.replace(/`([^`]+)`/g, "$1");
  // Bold / italic wrappers (repeated once for nested ***bold italic***)
  cleaned = cleaned.replace(/\*\*([^*]+)\*\*/g, "$1");
  cleaned = cleaned.replace(/__([^_]+)__/g, "$1");
  cleaned = cleaned.replace(/(^|[^\w*])\*([^*]+)\*(?=[^\w*]|$)/g, "$1$2");
  cleaned = cleaned.replace(/(^|[^\w_])_([^_]+)_(?=[^\w_]|$)/g, "$1$2");
  // Remove simple HTML tags (e.g., <sup>, <sub>, <b>)
  cleaned = cleaned.replace(/<\/?[A-Za-z][^>]*>/g, "");
  return cleaned.replace(/\s+/g, " ").trim();
}

function toPlainPreview(rawBody: string, maxChars = PREVIEW_MAX_CHARS): string {
  let text = stripHtmlComments(rawBody);
  // Strip fenced code delimiter lines while preserving code content concisely
  text = text.replace(/^[ ]{0,3}(?:`{3,}|~{3,})[^\r\n]*$/gm, "");
  // Remove image references so URLs do not eat preview budget
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  // Convert markdown links to visible labels
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  // Remove inline code backticks and emphasis markers
  text = text.replace(/`([^`]*)`/g, "$1");
  text = text.replace(/\*\*|__/g, "");
  text = text.replace(/(^|[^\w*])\*([^*]+)\*(?=[^\w*]|$)/g, "$1$2");
  text = text.replace(/(^|[^\w_])_([^_]+)_(?=[^\w_]|$)/g, "$1$2");
  // Strip common block prefixes per line
  text = text.replace(/^[ \t]*(?:>+|\d+\.|[-*+])[ \t]+/gm, "");
  text = text.replace(/[|]/g, " ");
  // Remove remaining simple HTML tags
  text = text.replace(/<\/?[A-Za-z][^>]*>/g, "");
  text = text.replace(/\s+/g, " ").trim();

  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, Math.max(0, maxChars));
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

function countBodyChars(rawBody: string): number {
  const withoutComments = stripHtmlComments(rawBody);
  const nonEmptyLines = withoutComments
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (nonEmptyLines.length === 0) return 0;
  return nonEmptyLines.join("\n").length;
}

function matchFenceOpen(
  line: string,
): { char: "`" | "~"; length: number } | null {
  const match = line.match(/^[ ]{0,3}(`{3,}|~{3,})/);
  if (!match) return null;
  const marker = match[1];
  const char = marker[0] as "`" | "~";
  // Per CommonMark, backtick fence info strings must not contain backticks.
  if (char === "`" && line.slice(match[0].length).includes("`")) return null;
  return { char, length: marker.length };
}

function isFenceClose(
  line: string,
  fence: { char: "`" | "~"; length: number },
): boolean {
  const pattern = new RegExp(
    `^[ ]{0,3}${fence.char}{${fence.length},}[ \\t]*$`,
  );
  return pattern.test(line);
}

function matchAtxHeading(
  line: string,
): { level: number; rawTitle: string } | null {
  const match = line.match(/^[ ]{0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/);
  if (!match) return null;
  return { level: match[1].length, rawTitle: match[2] };
}

function hasSingleRootTitle(nodes: MarkdownHeadingNode[]): boolean {
  if (nodes.length < 2) return false;
  const firstLevel = nodes[0].level;
  return nodes.slice(1).every((node) => node.level > firstLevel);
}

export function parseMarkdownHeadingTree(
  markdown: string,
): MarkdownHeadingTree {
  if (!markdown || !markdown.trim()) {
    return { nodes: [], usable: false, totalChars: 0 };
  }

  const lines = splitLinesWithOffsets(markdown);
  const rawHeadings: RawHeading[] = [];
  let fence: { char: "`" | "~"; length: number } | null = null;
  let inHtmlComment = false;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const rawLine = lines[lineIdx].text;

    if (fence) {
      if (isFenceClose(rawLine, fence)) {
        fence = null;
      }
      continue;
    }

    const hadOpenComment = inHtmlComment;
    const stripped = stripHtmlCommentsWithState(rawLine, inHtmlComment);
    inHtmlComment = stripped.inComment;

    if (hadOpenComment && !stripped.text.trim()) {
      continue;
    }

    const fenceOpen = matchFenceOpen(stripped.text);
    if (fenceOpen) {
      fence = fenceOpen;
      continue;
    }

    // Only parse headings when the line is not starting inside an HTML comment.
    if (hadOpenComment) continue;

    const headingMatch = matchAtxHeading(stripped.text);
    if (!headingMatch) continue;

    const title = cleanInlineMarkdown(headingMatch.rawTitle);
    if (!title) continue;

    rawHeadings.push({
      level: headingMatch.level,
      title,
      lineStart: lineIdx,
    });
  }

  if (rawHeadings.length === 0) {
    return { nodes: [], usable: false, totalChars: markdown.length };
  }

  const nodes: MarkdownHeadingNode[] = rawHeadings.map((heading, idx) => {
    const next = rawHeadings[idx + 1];
    const lineEnd = next ? next.lineStart - 1 : lines.length - 1;
    const charStart = lines[heading.lineStart].start;
    const charEnd = next ? lines[next.lineStart].start : markdown.length;
    const bodyStart = lines[heading.lineStart].end;
    const rawBody =
      bodyStart < charEnd ? markdown.slice(bodyStart, charEnd) : "";

    return {
      id: `h${idx + 1}`,
      level: heading.level,
      title: heading.title,
      lineStart: heading.lineStart,
      lineEnd,
      charStart,
      charEnd,
      charCount: countBodyChars(rawBody),
      preview: toPlainPreview(rawBody, PREVIEW_MAX_CHARS),
    };
  });

  const contentCandidates = hasSingleRootTitle(nodes) ? nodes.slice(1) : nodes;
  const totalBodyChars = nodes.reduce((sum, node) => sum + node.charCount, 0);
  const usable =
    contentCandidates.length >= MIN_USABLE_SECTIONS &&
    totalBodyChars >= MIN_USABLE_BODY_CHARS;

  return {
    nodes,
    usable,
    totalChars: markdown.length,
  };
}

function truncatePreviewForPlanning(preview: string): string {
  if (!preview) return "";
  if (preview.length <= PLANNING_PREVIEW_MAX_CHARS) return preview;
  return `${preview.slice(0, PLANNING_PREVIEW_MAX_CHARS - 1).trimEnd()}…`;
}

export function formatHeadingTreeForPlanning(
  tree: MarkdownHeadingTree,
  options: FormatHeadingTreeOptions = {},
): string {
  const {
    maxNodes = DEFAULT_PLANNING_MAX_NODES,
    maxChars = DEFAULT_PLANNING_MAX_CHARS,
  } = options;

  if (!tree.nodes.length || maxNodes <= 0 || maxChars <= 0) {
    return "";
  }

  const total = tree.nodes.length;
  const outputLines: string[] = [];
  let usedChars = 0;
  let emittedCount = 0;

  for (let i = 0; i < total; i++) {
    if (emittedCount >= maxNodes) {
      break;
    }

    const node = tree.nodes[i];
    const indent = "  ".repeat(Math.max(0, node.level - 1));
    const preview = truncatePreviewForPlanning(node.preview);
    const previewSuffix = preview ? ` | ${preview}` : "";
    const line = `${indent}[${node.id}] H${node.level} (${node.charCount} chars) ${node.title}${previewSuffix}`;

    const remainingAfterThis = total - (i + 1);
    const reserveForNotice =
      remainingAfterThis > 0
        ? `\n... (${remainingAfterThis} headings omitted)`.length
        : 0;
    const separator = outputLines.length > 0 ? 1 : 0;

    if (usedChars + separator + line.length + reserveForNotice > maxChars) {
      // Allow emitting a single compact line without preview if nothing emitted yet.
      if (outputLines.length === 0) {
        const notice = total > 1 ? `\n... (${total - 1} headings omitted)` : "";
        const budget = Math.max(0, maxChars - notice.length);
        const minimal = `${indent}[${node.id}] H${node.level} (${node.charCount} chars) ${node.title}`;
        const clipped =
          minimal.length <= budget
            ? minimal
            : `${minimal.slice(0, Math.max(0, budget - 1)).trimEnd()}…`;
        outputLines.push(clipped);
        emittedCount = 1;
      }
      break;
    }

    outputLines.push(line);
    usedChars += separator + line.length;
    emittedCount++;
  }

  const omitted = total - emittedCount;
  if (omitted > 0) {
    outputLines.push(`... (${omitted} headings omitted)`);
  }

  return outputLines.join("\n");
}
