export function toSafeDOMText(value: unknown, fallback = ""): string {
  const raw = value === undefined || value === null ? fallback : String(value);
  let safe = "";

  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);

    if (code >= 0xd800 && code <= 0xdbff) {
      const next = raw.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        safe += raw[i] + raw[i + 1];
        i++;
      } else {
        safe += " ";
      }
      continue;
    }

    if (code >= 0xdc00 && code <= 0xdfff) {
      safe += " ";
      continue;
    }

    if (
      code === 0x9 ||
      code === 0xa ||
      code === 0xd ||
      (code >= 0x20 && code <= 0xd7ff) ||
      (code >= 0xe000 && code <= 0xfffd)
    ) {
      safe += raw[i];
    } else {
      safe += " ";
    }
  }

  return safe.trim() ? safe : fallback;
}
