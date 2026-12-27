/**
 * 类 Apple SF Symbols 风格的 1.5px 描边线性 SVG 图标集
 *
 * 所有节点均通过 SVG 命名空间 createElementNS 创建，避免 innerHTML 在
 * XUL/XML chrome 文档中的解析隐患。
 */

import { SVG_NS } from "./theme";

export type IconName =
  | "tasks"
  | "scanner"
  | "models"
  | "api"
  | "templates"
  | "autoscan"
  | "general"
  | "about"
  | "search"
  | "plus"
  | "trash"
  | "copy"
  | "check"
  | "chevron-right"
  | "chevron-down"
  | "arrow-up"
  | "arrow-down"
  | "x"
  | "refresh"
  | "external-link"
  | "locate"
  | "folder"
  | "folder-open"
  | "file-text"
  | "play"
  | "stop"
  | "rotate-ccw"
  | "alert-triangle"
  | "alert-circle"
  | "check-circle"
  | "clock"
  | "sparkles"
  | "download"
  | "upload"
  | "eye"
  | "eye-off"
  | "filter"
  | "more-horizontal"
  | "wand"
  | "sliders"
  | "layers"
  | "github"
  | "scale";

export interface IconOptions {
  size?: number;
  strokeWidth?: number;
  className?: string;
  doc?: Document;
}

type SvgNodeSpec = {
  tag: "path" | "circle" | "rect" | "line" | "polyline" | "polygon";
  attrs: Record<string, string>;
};

const ICON_PATHS: Record<IconName, SvgNodeSpec[]> = {
  github: [
    {
      tag: "path",
      attrs: {
        d: "M9 19c-4.2 1.3-4.2-2.1-5.9-2.5M15 21v-3.4a3 3 0 0 0-.8-2.3c2.7-.3 5.5-1.3 5.5-6A4.7 4.7 0 0 0 18.4 6a4.4 4.4 0 0 0-.1-3.3S17.2 2.4 15 4a12.8 12.8 0 0 0-6 0C6.8 2.4 5.7 2.7 5.7 2.7A4.4 4.4 0 0 0 5.6 6a4.7 4.7 0 0 0-1.3 3.3c0 4.7 2.8 5.7 5.5 6A3 3 0 0 0 9 17.6V21",
      },
    },
  ],
  scale: [
    {
      tag: "path",
      attrs: { d: "M12 3v18M5 6h14M7 6l-4 7h8L7 6zM17 6l-4 7h8l-4-7zM8 21h8" },
    },
  ],
  tasks: [
    {
      tag: "rect",
      attrs: { x: "3", y: "5", width: "6", height: "6", rx: "1.5" },
    },
    { tag: "path", attrs: { d: "M4.8 8l1 1 2-2" } },
    { tag: "path", attrs: { d: "M12 7h9M12 10h6" } },
    {
      tag: "rect",
      attrs: { x: "3", y: "14", width: "6", height: "6", rx: "1.5" },
    },
    { tag: "path", attrs: { d: "M12 16h9M12 19h5" } },
  ],
  scanner: [
    { tag: "circle", attrs: { cx: "11", cy: "11", r: "6.5" } },
    { tag: "path", attrs: { d: "M16 16l4.5 4.5" } },
    { tag: "path", attrs: { d: "M8.5 11h5M11 8.5v5" } },
  ],
  models: [
    {
      tag: "rect",
      attrs: { x: "4", y: "4", width: "16", height: "16", rx: "3" },
    },
    {
      tag: "rect",
      attrs: { x: "9", y: "9", width: "6", height: "6", rx: "1" },
    },
    {
      tag: "path",
      attrs: { d: "M9 2v2M15 2v2M9 20v2M15 20v2M2 9h2M2 15h2M20 9h2M20 15h2" },
    },
  ],
  api: [
    { tag: "path", attrs: { d: "M9 3v5M15 3v5" } },
    { tag: "path", attrs: { d: "M6 8h12v3a6 6 0 0 1-12 0V8z" } },
    { tag: "path", attrs: { d: "M12 17v4" } },
  ],
  templates: [
    {
      tag: "rect",
      attrs: { x: "4", y: "3", width: "16", height: "18", rx: "2.5" },
    },
    { tag: "path", attrs: { d: "M8 8h8M8 12h8M8 16h5" } },
  ],
  autoscan: [
    { tag: "path", attrs: { d: "M4 12a8 8 0 0 1 13.7-5.6L20 8.5" } },
    { tag: "path", attrs: { d: "M20 4v4.5h-4.5" } },
    { tag: "path", attrs: { d: "M20 12a8 8 0 0 1-13.7 5.6L4 15.5" } },
    { tag: "path", attrs: { d: "M4 20v-4.5h4.5" } },
  ],
  general: [
    { tag: "path", attrs: { d: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z" } },
    {
      tag: "path",
      attrs: {
        d: "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 .99-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51.99H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z",
      },
    },
  ],
  about: [
    { tag: "circle", attrs: { cx: "12", cy: "12", r: "9" } },
    { tag: "path", attrs: { d: "M12 11v5" } },
    {
      tag: "circle",
      attrs: {
        cx: "12",
        cy: "8",
        r: "0.75",
        fill: "currentColor",
        stroke: "none",
      },
    },
  ],
  search: [
    { tag: "circle", attrs: { cx: "11", cy: "11", r: "7" } },
    { tag: "path", attrs: { d: "M16.2 16.2L20.5 20.5" } },
  ],
  plus: [{ tag: "path", attrs: { d: "M12 5v14M5 12h14" } }],
  trash: [
    { tag: "path", attrs: { d: "M4 7h16" } },
    {
      tag: "path",
      attrs: { d: "M9 7V5a1.5 1.5 0 0 1 1.5-1.5h3A1.5 1.5 0 0 1 15 5v2" },
    },
    {
      tag: "path",
      attrs: { d: "M6.5 7l1 12.2A2 2 0 0 0 9.5 21h5a2 2 0 0 0 2-1.8L17.5 7" },
    },
    { tag: "path", attrs: { d: "M10.5 11.5v5.5M13.5 11.5v5.5" } },
  ],
  copy: [
    {
      tag: "rect",
      attrs: { x: "9", y: "9", width: "11", height: "11", rx: "2" },
    },
    {
      tag: "path",
      attrs: { d: "M5 15H4a1 1 0 0 1-1-1V5a2 2 0 0 1 2-2h9a1 1 0 0 1 1 1v1" },
    },
  ],
  check: [{ tag: "path", attrs: { d: "M5 12.5l4.5 4.5L19 7.5" } }],
  "chevron-right": [{ tag: "path", attrs: { d: "M9 6l6 6-6 6" } }],
  "chevron-down": [{ tag: "path", attrs: { d: "M6 9l6 6 6-6" } }],
  "arrow-up": [
    { tag: "path", attrs: { d: "M12 19V5" } },
    { tag: "path", attrs: { d: "M6.5 10.5L12 5l5.5 5.5" } },
  ],
  "arrow-down": [
    { tag: "path", attrs: { d: "M12 5v14" } },
    { tag: "path", attrs: { d: "M6.5 13.5L12 19l5.5-5.5" } },
  ],
  x: [{ tag: "path", attrs: { d: "M6 6l12 12M18 6L6 18" } }],
  refresh: [
    { tag: "path", attrs: { d: "M19.42 15a8 8 0 1 1 0-6" } },
    { tag: "path", attrs: { d: "M19.42 4.5V9h-4.5" } },
  ],
  "external-link": [
    { tag: "path", attrs: { d: "M14 4h6v6" } },
    { tag: "path", attrs: { d: "M10 14L20 4" } },
    {
      tag: "path",
      attrs: { d: "M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4" },
    },
  ],
  locate: [
    { tag: "circle", attrs: { cx: "12", cy: "12", r: "6.5" } },
    { tag: "circle", attrs: { cx: "12", cy: "12", r: "2" } },
    { tag: "path", attrs: { d: "M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3" } },
  ],
  folder: [
    {
      tag: "path",
      attrs: {
        d: "M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2 2.5h7.5A2.5 2.5 0 0 1 21 10v7.5a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5v-10z",
      },
    },
  ],
  "folder-open": [
    {
      tag: "path",
      attrs: {
        d: "M3 17.5V7.5A2.5 2.5 0 0 1 5.5 5H9l2 2.5h7.5A2.5 2.5 0 0 1 21 10v1",
      },
    },
    {
      tag: "path",
      attrs: {
        d: "M3.2 18.5L5.2 12a1.5 1.5 0 0 1 1.43-1h13.5a1 1 0 0 1 .96 1.28l-1.5 5.2A2 2 0 0 1 17.67 19H4.8a1.6 1.6 0 0 1-1.6-0.5z",
      },
    },
  ],
  "file-text": [
    {
      tag: "path",
      attrs: {
        d: "M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5z",
      },
    },
    { tag: "path", attrs: { d: "M14 3v5h5M9 13h6M9 17h4" } },
  ],
  play: [{ tag: "polygon", attrs: { points: "7,5 19,12 7,19" } }],
  stop: [
    {
      tag: "rect",
      attrs: { x: "6", y: "6", width: "12", height: "12", rx: "2.5" },
    },
  ],
  "rotate-ccw": [
    { tag: "path", attrs: { d: "M4 12a8 8 0 1 0 2.3-5.6L4 8.7" } },
    { tag: "path", attrs: { d: "M4 4v4.7h4.7" } },
  ],
  "alert-triangle": [
    {
      tag: "path",
      attrs: {
        d: "M10.3 4.2L2.8 17.5A2 2 0 0 0 4.5 20.5h15a2 2 0 0 0 1.7-3L13.7 4.2a2 2 0 0 0-3.4 0z",
      },
    },
    { tag: "path", attrs: { d: "M12 9.5v4.5" } },
    {
      tag: "circle",
      attrs: {
        cx: "12",
        cy: "17",
        r: "0.75",
        fill: "currentColor",
        stroke: "none",
      },
    },
  ],
  "alert-circle": [
    { tag: "circle", attrs: { cx: "12", cy: "12", r: "9" } },
    { tag: "path", attrs: { d: "M12 8v4.5" } },
    {
      tag: "circle",
      attrs: {
        cx: "12",
        cy: "15.8",
        r: "0.75",
        fill: "currentColor",
        stroke: "none",
      },
    },
  ],
  "check-circle": [
    { tag: "circle", attrs: { cx: "12", cy: "12", r: "9" } },
    { tag: "path", attrs: { d: "M8.3 12.2l2.6 2.6 4.8-5.1" } },
  ],
  clock: [
    { tag: "circle", attrs: { cx: "12", cy: "12", r: "9" } },
    { tag: "path", attrs: { d: "M12 7v5l3.2 2" } },
  ],
  sparkles: [
    {
      tag: "path",
      attrs: {
        d: "M12 3l1.7 5.3L19 10l-5.3 1.7L12 17l-1.7-5.3L5 10l5.3-1.7L12 3z",
      },
    },
    {
      tag: "path",
      attrs: {
        d: "M19 15l.7 2.3L22 18l-2.3.7L19 21l-.7-2.3L16 18l2.3-.7L19 15z",
      },
    },
  ],
  download: [
    { tag: "path", attrs: { d: "M12 4v11" } },
    { tag: "path", attrs: { d: "M7.5 10.5L12 15l4.5-4.5" } },
    {
      tag: "path",
      attrs: {
        d: "M4 17.5v1A2.5 2.5 0 0 0 6.5 21h11a2.5 2.5 0 0 0 2.5-2.5v-1",
      },
    },
  ],
  upload: [
    { tag: "path", attrs: { d: "M12 15V4" } },
    { tag: "path", attrs: { d: "M7.5 8.5L12 4l4.5 4.5" } },
    {
      tag: "path",
      attrs: {
        d: "M4 17.5v1A2.5 2.5 0 0 0 6.5 21h11a2.5 2.5 0 0 0 2.5-2.5v-1",
      },
    },
  ],
  eye: [
    {
      tag: "path",
      attrs: {
        d: "M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12s-3.5 6.5-9.5 6.5S2.5 12 2.5 12z",
      },
    },
    { tag: "circle", attrs: { cx: "12", cy: "12", r: "2.8" } },
  ],
  "eye-off": [
    { tag: "path", attrs: { d: "M3 3l18 18" } },
    {
      tag: "path",
      attrs: {
        d: "M10.6 6.1A9.8 9.8 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a17 17 0 0 1-3 3.8",
      },
    },
    {
      tag: "path",
      attrs: {
        d: "M6.2 7.2A17 17 0 0 0 2.5 12s3.5 6.5 9.5 6.5a9.4 9.4 0 0 0 3.7-.7",
      },
    },
    { tag: "path", attrs: { d: "M9.9 9.9a3 3 0 0 0 4.2 4.2" } },
  ],
  filter: [
    { tag: "polygon", attrs: { points: "3,5 21,5 14,13 14,19 10,21 10,13" } },
  ],
  "more-horizontal": [
    {
      tag: "circle",
      attrs: {
        cx: "5.5",
        cy: "12",
        r: "1.2",
        fill: "currentColor",
        stroke: "none",
      },
    },
    {
      tag: "circle",
      attrs: {
        cx: "12",
        cy: "12",
        r: "1.2",
        fill: "currentColor",
        stroke: "none",
      },
    },
    {
      tag: "circle",
      attrs: {
        cx: "18.5",
        cy: "12",
        r: "1.2",
        fill: "currentColor",
        stroke: "none",
      },
    },
  ],
  wand: [
    { tag: "path", attrs: { d: "M4 20L15 9" } },
    {
      tag: "path",
      attrs: { d: "M15 4l.8 2.2L18 7l-2.2.8L15 10l-.8-2.2L12 7l2.2-.8L15 4z" },
    },
    {
      tag: "path",
      attrs: {
        d: "M19 12l.6 1.4L21 14l-1.4.6L19 16l-.6-1.4L17 14l1.4-.6L19 12z",
      },
    },
  ],
  sliders: [
    { tag: "path", attrs: { d: "M4 7h9M17 7h3" } },
    { tag: "circle", attrs: { cx: "15", cy: "7", r: "2" } },
    { tag: "path", attrs: { d: "M4 17h3M11 17h9" } },
    { tag: "circle", attrs: { cx: "9", cy: "17", r: "2" } },
  ],
  layers: [
    { tag: "polygon", attrs: { points: "12,3 21,8 12,13 3,8" } },
    { tag: "path", attrs: { d: "M3 12.5l9 5 9-5" } },
    { tag: "path", attrs: { d: "M3 16.5l9 5 9-5" } },
  ],
};

/**
 * 创建线性 SVG 图标元素
 */
export function createIcon(
  name: IconName,
  options: IconOptions = {},
): SVGSVGElement {
  const doc = options.doc || Zotero.getMainWindow().document;
  const size = options.size ?? 16;
  const strokeWidth = options.strokeWidth ?? 1.5;

  const svg = doc.createElementNS(SVG_NS, "svg") as unknown as SVGSVGElement;
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", String(strokeWidth));
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.classList.add("ai-icon");
  if (options.className) {
    for (const cls of options.className.split(/\s+/).filter(Boolean)) {
      svg.classList.add(cls);
    }
  }

  const specs = ICON_PATHS[name] || ICON_PATHS.about;
  for (const spec of specs) {
    const node = doc.createElementNS(SVG_NS, spec.tag);
    for (const [attr, val] of Object.entries(spec.attrs)) {
      node.setAttribute(attr, val);
    }
    svg.appendChild(node);
  }

  return svg;
}
