/** Local Markdown image references outside fenced code blocks. */
export interface MineruImageReference {
  start: number;
  end: number;
  targetStart: number;
  targetEnd: number;
  label: string;
  rawPath: string;
  angle: boolean;
  path: string;
}

export function scanMineruImages(markdown: string): MineruImageReference[] {
  const refs: MineruImageReference[] = [];
  let fence = "";
  let cursor = 0;
  while (cursor <= markdown.length) {
    const nl = markdown.indexOf("\n", cursor);
    const hasEol = nl !== -1;
    const cr = hasEol && nl > cursor && markdown[nl - 1] === "\r";
    const lineEnd = hasEol ? (cr ? nl - 1 : nl) : markdown.length;
    const offset = cursor;
    cursor = hasEol ? nl + 1 : markdown.length + 1;
    const line = markdown.slice(offset, lineEnd);
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (marker) {
      const rest = line.slice(marker[0].length);
      if (fence) {
        if (
          marker[1][0] === fence[0] &&
          marker[1].length >= fence.length &&
          /^\s*$/.test(rest)
        )
          fence = "";
        continue;
      }
      if (marker[1][0] !== "`" || !rest.includes("`")) {
        fence = marker[1];
        continue;
      }
    }
    if (!fence) {
      const pattern =
        /!\[([^\]]*)\]\(\s*(<[^>]*>|[^\s)]+)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;
      for (const match of line.matchAll(pattern)) {
        const raw = match[2];
        const rawPath = raw.startsWith("<") ? raw.slice(1, -1) : raw;
        if (!rawPath.trim() || /^(?:[a-z][a-z0-9+.-]*:|[\\/]|#)/i.test(rawPath))
          continue;
        let path = rawPath.split(/[?#]/)[0];
        try {
          path = decodeURIComponent(path);
        } catch {
          /* Preserve malformed escapes. */
        }
        const parts: string[] = [];
        for (const part of path.replace(/\\/g, "/").split("/")) {
          if (!part || part === ".") continue;
          if (part === ".." && parts.length && parts[parts.length - 1] !== "..")
            parts.pop();
          else parts.push(part);
        }
        path = parts.join("/");
        if (!path) continue;
        const start = offset + (match.index ?? 0);
        const targetStart =
          start + match[0].indexOf(raw, match[0].indexOf("](") + 2);
        refs.push({
          start,
          end: start + match[0].length,
          targetStart,
          targetEnd: targetStart + raw.length,
          label: match[1],
          rawPath,
          angle: raw.startsWith("<"),
          path,
        });
      }
    }
  }
  return refs;
}

export function rewriteMineruImages(
  markdown: string,
  rewrite: (ref: MineruImageReference) => string,
): string {
  const text = markdown.split(/\r?\n/).join("\n");
  const refs = scanMineruImages(text);
  let result = text;
  for (const ref of refs.reverse())
    result =
      result.slice(0, ref.targetStart) +
      rewrite(ref) +
      result.slice(ref.targetEnd);
  return result;
}
