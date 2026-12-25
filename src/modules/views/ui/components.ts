/**
 * 通用 UI 组件库（macOS Sequoia 设计系统）
 *
 * - 统一组件导出函数（createStyledButton、createFormGroup、createInput、
 *   createTextarea、createSelect、createCheckbox、createSlider、createSectionTitle、
 *   createNotice、createCard、ButtonSize、CardType）。
 * - 新增标准现代组件（createButton、createToggleSwitch、createSegmentedControl、
 *   createInsetGroup、createSettingRow、createSearchInput、createSaveIndicator、
 *   createDisclosure、openModalSheet、openConfirmSheet）。
 */

import { getString } from "../../../utils/locale";
import { createIcon, type IconName } from "./icons";
import {
  applyThemeToElement,
  createHtmlElement,
  ensureThemeStyles,
  HTML_NS,
  THEME_DARK_CLASS,
  THEME_ROOT_CLASS,
} from "./theme";

const SELECT_PORTAL_ID = "zotero-aiuto-select-portal";
const SELECT_MENU_MAX_HEIGHT = 240;
const SELECT_MENU_GAP = 5;
const modalStacks = new WeakMap<Document, Array<() => void>>();

function getModalStack(doc: Document): Array<() => void> {
  let stack = modalStacks.get(doc);
  if (!stack) {
    stack = [];
    modalStacks.set(doc, stack);
  }
  return stack;
}

function getOrCreateSelectPortal(
  doc: Document,
  anchorEl: HTMLElement,
): HTMLElement | null {
  const body = doc.body;
  if (!body) return null;

  let portal = doc.getElementById(SELECT_PORTAL_ID) as HTMLElement | null;
  if (!portal) {
    portal = createHtmlElement(doc, "div", {
      id: SELECT_PORTAL_ID,
      className: `ai-select-portal ${THEME_ROOT_CLASS}`,
    });
    body.appendChild(portal);
  } else if (portal.parentNode !== body) {
    body.appendChild(portal);
  }

  const scopedRoot = anchorEl.closest?.(
    `.${THEME_ROOT_CLASS}`,
  ) as HTMLElement | null;
  if (scopedRoot) {
    portal.classList.toggle(
      THEME_DARK_CLASS,
      scopedRoot.classList.contains(THEME_DARK_CLASS),
    );
  } else {
    applyThemeToElement(portal, doc.defaultView || undefined);
  }

  return portal;
}

function getDefaultDoc(doc?: Document): Document {
  return doc || Zotero.getMainWindow().document;
}

/**
 * 按钮尺寸配置
 */
export type ButtonSize = "small" | "medium" | "large";

export type ButtonVariant =
  "primary" | "secondary" | "subtle" | "danger" | "danger-outline";

export interface ButtonOptions {
  label?: string;
  variant?: ButtonVariant;
  size?: "sm" | "md" | "lg";
  icon?: IconName;
  iconOnly?: boolean;
  title?: string;
  disabled?: boolean;
  type?: "button" | "submit" | "reset";
  className?: string;
  id?: string;
  doc?: Document;
  onClick?: (event: MouseEvent) => void;
}

/**
 * 创建现代 macOS 风格按钮
 */
export function createButton(options: ButtonOptions): HTMLButtonElement {
  const doc = getDefaultDoc(options.doc);
  const variant = options.variant || "secondary";
  const size = options.size || "md";

  const classes = ["ai-btn", `ai-btn--${variant}`, `ai-btn--${size}`];
  if (options.iconOnly) {
    classes.push("ai-btn--icon");
  }
  if (options.className) {
    classes.push(options.className);
  }

  const button = createHtmlElement(doc, "button", {
    id: options.id,
    className: classes.join(" "),
    title: options.title || (options.iconOnly ? options.label : undefined),
    attributes: {
      type: options.type || "button",
    },
  });

  if (options.iconOnly && options.label) {
    button.setAttribute("aria-label", options.label);
  }

  if (options.icon) {
    button.appendChild(
      createIcon(options.icon, {
        size: size === "sm" ? 14 : 15,
        doc,
      }),
    );
  }

  if (!options.iconOnly && options.label) {
    const labelEl = createHtmlElement(doc, "span", {
      textContent: options.label,
    });
    button.appendChild(labelEl);
  }

  if (options.disabled) {
    button.disabled = true;
  }

  if (options.onClick) {
    button.addEventListener("click", options.onClick);
  }

  return button;
}

/**
 * 将颜色值映射到语义按钮变体
 */
function inferButtonVariant(color: string): ButtonVariant {
  const normalized = (color || "").trim().toLowerCase();
  if (
    normalized === "#f44336" ||
    normalized === "#e53935" ||
    normalized === "#dc2626" ||
    normalized === "#ef4444" ||
    normalized === "#d32f2f" ||
    normalized === "#ff3b30" ||
    normalized === "#ff453a" ||
    normalized === "#ff5722" ||
    normalized === "#c62828" ||
    normalized === "red"
  ) {
    return "danger";
  }
  if (
    normalized === "#9e9e9e" ||
    normalized === "#757575" ||
    normalized === "#666" ||
    normalized === "#666666" ||
    normalized === "#6b7280" ||
    normalized === "#999" ||
    normalized === "#999999" ||
    normalized === "#607d8b" ||
    normalized === "#4b5563" ||
    normalized === "gray" ||
    normalized === "grey"
  ) {
    return "secondary";
  }
  return "primary";
}

/**
 * 创建带悬停效果的按钮
 */
export function createStyledButton(
  text: string,
  color: string,
  size: ButtonSize = "medium",
  targetDoc?: Document,
): HTMLButtonElement {
  const doc = getDefaultDoc(targetDoc);
  const sizeClass =
    size === "small"
      ? "ai-btn--sm"
      : size === "large"
        ? "ai-btn--lg"
        : "ai-btn--md";
  const variant = inferButtonVariant(color);

  const button = createHtmlElement(doc, "button", {
    className: `ai-btn ai-btn--${variant} ${sizeClass}`,
    attributes: { type: "button" },
  });

  if (/<[a-z][\s\S]*>/i.test(text)) {
    button.innerHTML = text;
  } else {
    button.textContent = text;
  }

  return button;
}

/**
 * 创建表单组
 */
export function createFormGroup(
  label: string,
  input: HTMLElement,
  description?: string,
  targetDoc?: Document,
): HTMLElement {
  const doc = getDefaultDoc(targetDoc || input.ownerDocument || undefined);
  const group = createHtmlElement(doc, "div", {
    className: "ai-form-group",
  });

  if (label.trim()) {
    const labelElement = createHtmlElement(doc, "label", {
      className: "ai-form-group__label",
      textContent: label,
    });
    group.appendChild(labelElement);
  }

  group.appendChild(input);

  if (description) {
    const desc = createHtmlElement(doc, "div", {
      className: "ai-form-group__desc form-description",
      textContent: description,
    });
    group.appendChild(desc);
  }

  return group;
}

/**
 * 创建输入框
 */
export function createInput(
  id: string,
  type: string,
  value: string,
  placeholder?: string,
  targetDoc?: Document,
): HTMLInputElement {
  const doc = getDefaultDoc(targetDoc);
  const input = createHtmlElement(doc, "input", {
    id: `setting-${id}`,
    className: "ai-input",
    attributes: { type },
  });
  input.value = value || "";
  if (placeholder) {
    input.placeholder = placeholder;
  }
  return input;
}

/**
 * 创建多行文本框
 */
export function createTextarea(
  id: string,
  value: string,
  rows: number = 12,
  placeholder?: string,
  targetDoc?: Document,
): HTMLTextAreaElement {
  const doc = getDefaultDoc(targetDoc);
  const textarea = createHtmlElement(doc, "textarea", {
    id: `setting-${id}`,
    className: "ai-textarea",
  });
  textarea.value = value || "";
  textarea.rows = rows;
  if (placeholder) {
    textarea.placeholder = placeholder;
  }
  return textarea;
}

export interface SelectOption {
  value: string;
  label: string;
}

export type CustomSelectElement = HTMLElement & {
  getValue: () => string;
  setValue: (newValue: string) => void;
};

/** 每个文档当前打开的下拉菜单关闭回调，用于互斥打开与 Modal Escape 协调 */
const activeSelectCloserByDoc = new WeakMap<Document, () => void>();

function closeActiveSelectInDoc(doc: Document | null | undefined): boolean {
  if (!doc) return false;
  const closer = activeSelectCloserByDoc.get(doc);
  if (!closer) return false;
  activeSelectCloserByDoc.delete(doc);
  closer();
  return true;
}

/**
 * 创建自定义下拉选择框（适配 Zotero 环境，支持键盘导航、ARIA 与自动清理外部监听）
 */
export function createSelect(
  id: string,
  options: SelectOption[],
  value: string,
  onChange?: (newValue: string) => void,
  targetDoc?: Document,
): CustomSelectElement {
  const doc = getDefaultDoc(targetDoc);

  const menuId = `setting-${id}-listbox`;
  const currentOption =
    options.find((opt) => opt.value === value) || options[0];
  const initialValue = currentOption ? currentOption.value : value;

  const container = createHtmlElement(doc, "div", {
    id: `setting-${id}`,
    className: "ai-select",
    attributes: {
      "data-value": initialValue,
    },
  }) as unknown as CustomSelectElement;

  const trigger = createHtmlElement(doc, "button", {
    className: "ai-select__trigger custom-select-display",
    attributes: {
      type: "button",
      role: "combobox",
      "aria-haspopup": "listbox",
      "aria-expanded": "false",
      "aria-controls": menuId,
    },
  });

  const valueLabel = createHtmlElement(doc, "span", {
    className: "ai-select__value",
    textContent: currentOption ? currentOption.label : "",
  });

  const chevron = createHtmlElement(doc, "span", {
    className: "ai-select__chevron",
    attributes: { "aria-hidden": "true" },
    children: [createIcon("chevron-down", { size: 14, doc })],
  });

  trigger.append(valueLabel, chevron);

  const menu = createHtmlElement(doc, "div", {
    id: menuId,
    className: "ai-select__menu custom-select-dropdown",
    attributes: { role: "listbox" },
  });

  let isOpen = false;
  let isFloating = false;
  let highlightedIndex = Math.max(
    0,
    options.findIndex((o) => o.value === initialValue),
  );
  let activeListenDoc: Document | null = null;
  let activeListenWin: Window | null = null;
  const optionElements: HTMLElement[] = [];

  const updateSelectedVisual = (selectedValue: string) => {
    optionElements.forEach((el) => {
      const elValue = el.getAttribute("data-value");
      const selected = elValue === selectedValue;
      el.classList.toggle("is-selected", selected);
      el.setAttribute("aria-selected", selected ? "true" : "false");
    });
  };

  const updateHighlight = (index: number) => {
    if (optionElements.length === 0) return;
    highlightedIndex =
      ((index % optionElements.length) + optionElements.length) %
      optionElements.length;
    optionElements.forEach((el, i) => {
      el.classList.toggle("is-highlighted", i === highlightedIndex);
    });
    const activeEl = optionElements[highlightedIndex];
    if (activeEl && typeof activeEl.scrollIntoView === "function") {
      activeEl.scrollIntoView({ block: "nearest" });
    }
  };

  const positionFloatingMenu = (listenDoc: Document): boolean => {
    const rect =
      typeof trigger.getBoundingClientRect === "function"
        ? trigger.getBoundingClientRect()
        : null;
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      return false;
    }

    const win = listenDoc.defaultView || Zotero.getMainWindow();
    const viewportHeight =
      win?.innerHeight || listenDoc.documentElement?.clientHeight || 0;
    const viewportWidth =
      win?.innerWidth || listenDoc.documentElement?.clientWidth || 0;

    if (viewportHeight > 0 && (rect.bottom < 0 || rect.top > viewportHeight)) {
      return false;
    }

    // 检查触发器是否已滚出任一可滚动父容器的可见区域
    if (win && typeof win.getComputedStyle === "function") {
      let ancestor = container.parentElement;
      while (ancestor && ancestor !== listenDoc.body) {
        const overflowY = win.getComputedStyle(ancestor)?.overflowY || "";
        if (
          overflowY === "auto" ||
          overflowY === "scroll" ||
          overflowY === "hidden" ||
          overflowY === "clip"
        ) {
          const ancRect = ancestor.getBoundingClientRect?.();
          if (
            ancRect &&
            ancRect.height > 0 &&
            (rect.bottom <= ancRect.top || rect.top >= ancRect.bottom)
          ) {
            return false;
          }
        }
        ancestor = ancestor.parentElement;
      }
    }

    const width = Math.max(rect.width, 140);
    let left = rect.left;
    if (viewportWidth > 0 && left + width > viewportWidth - 8) {
      left = Math.max(8, viewportWidth - width - 8);
    }
    if (left < 8) {
      left = 8;
    }

    const spaceBelow =
      viewportHeight > 0
        ? viewportHeight - rect.bottom - SELECT_MENU_GAP - 8
        : SELECT_MENU_MAX_HEIGHT;
    const spaceAbove = rect.top - SELECT_MENU_GAP - 8;
    const shouldFlip =
      spaceBelow < SELECT_MENU_MAX_HEIGHT && spaceAbove > spaceBelow;

    menu.classList.toggle("is-flipped", shouldFlip);
    menu.style.width = `${Math.round(width)}px`;
    menu.style.left = `${Math.round(left)}px`;

    if (shouldFlip) {
      const maxH = Math.max(80, Math.min(SELECT_MENU_MAX_HEIGHT, spaceAbove));
      menu.style.maxHeight = `${Math.round(maxH)}px`;
      menu.style.top = "auto";
      menu.style.bottom = `${Math.round((viewportHeight || rect.top) - rect.top + SELECT_MENU_GAP)}px`;
    } else {
      const maxH =
        viewportHeight > 0
          ? Math.max(80, Math.min(SELECT_MENU_MAX_HEIGHT, spaceBelow))
          : SELECT_MENU_MAX_HEIGHT;
      menu.style.maxHeight = `${Math.round(maxH)}px`;
      menu.style.bottom = "auto";
      menu.style.top = `${Math.round(rect.bottom + SELECT_MENU_GAP)}px`;
    }

    return true;
  };

  const restoreMenuInline = () => {
    if (!isFloating) return;
    isFloating = false;
    menu.classList.remove("is-floating", "is-flipped");
    menu.style.top = "";
    menu.style.bottom = "";
    menu.style.left = "";
    menu.style.width = "";
    menu.style.maxHeight = "";
    if (menu.parentNode !== container) {
      container.appendChild(menu);
    }
  };

  const handleOutsideClick = (e: Event) => {
    if (!container.isConnected) {
      closeMenu();
      return;
    }
    const target = e.target as Node | null;
    if (target && (container.contains(target) || menu.contains(target))) {
      return;
    }
    closeMenu();
  };

  const handleViewportScroll = (e: Event) => {
    if (!isOpen || !isFloating) return;
    if (!container.isConnected) {
      closeMenu();
      return;
    }
    const target = e.target as Node | null;
    if (target && (target === menu || menu.contains(target))) {
      return;
    }
    const listenDoc = activeListenDoc || container.ownerDocument || doc;
    if (!positionFloatingMenu(listenDoc)) {
      closeMenu();
    }
  };

  const handleViewportResize = () => {
    if (!isOpen || !isFloating) return;
    if (!container.isConnected) {
      closeMenu();
      return;
    }
    const listenDoc = activeListenDoc || container.ownerDocument || doc;
    if (!positionFloatingMenu(listenDoc)) {
      closeMenu();
    }
  };

  const detachOutsideListener = () => {
    if (activeListenDoc) {
      activeListenDoc.removeEventListener(
        "mousedown",
        handleOutsideClick,
        true,
      );
      activeListenDoc.removeEventListener("scroll", handleViewportScroll, true);
      activeListenDoc = null;
    }
    if (activeListenWin) {
      activeListenWin.removeEventListener("resize", handleViewportResize);
      activeListenWin = null;
    }
  };

  const openMenu = () => {
    if (
      isOpen ||
      container.classList.contains("is-disabled") ||
      (trigger as HTMLButtonElement).disabled
    ) {
      return;
    }
    const listenDoc = container.ownerDocument || doc;
    const listenWin = listenDoc.defaultView || null;
    closeActiveSelectInDoc(listenDoc);
    closeActivePopoverInDoc(listenDoc);

    isOpen = true;
    container.classList.add("is-open");
    trigger.setAttribute("aria-expanded", "true");
    const curValue = container.getAttribute("data-value") || "";
    const curIdx = options.findIndex((o) => o.value === curValue);
    updateHighlight(curIdx >= 0 ? curIdx : 0);

    const portal = getOrCreateSelectPortal(listenDoc, container);
    if (portal && positionFloatingMenu(listenDoc)) {
      isFloating = true;
      menu.classList.add("is-floating");
      portal.appendChild(menu);
    }

    detachOutsideListener();
    listenDoc.addEventListener("mousedown", handleOutsideClick, true);
    activeListenDoc = listenDoc;
    activeSelectCloserByDoc.set(listenDoc, closeMenu);
    if (isFloating) {
      listenDoc.addEventListener("scroll", handleViewportScroll, true);
      if (listenWin && typeof listenWin.addEventListener === "function") {
        listenWin.addEventListener("resize", handleViewportResize);
        activeListenWin = listenWin;
      }
    }
  };

  const closeMenu = () => {
    const trackedDoc = activeListenDoc || container.ownerDocument || doc;
    if (activeSelectCloserByDoc.get(trackedDoc) === closeMenu) {
      activeSelectCloserByDoc.delete(trackedDoc);
    }
    if (!isOpen) {
      detachOutsideListener();
      restoreMenuInline();
      return;
    }
    isOpen = false;
    container.classList.remove("is-open");
    trigger.setAttribute("aria-expanded", "false");
    optionElements.forEach((el) => el.classList.remove("is-highlighted"));
    detachOutsideListener();
    restoreMenuInline();
  };

  const commitValue = (newValue: string, emit: boolean) => {
    const opt = options.find((o) => o.value === newValue);
    if (!opt) return;

    container.setAttribute("data-value", newValue);
    valueLabel.textContent = opt.label;
    updateSelectedVisual(newValue);

    if (emit) {
      if (onChange) {
        onChange(newValue);
      }
      const event = new CustomEvent("change", {
        detail: { value: newValue },
        bubbles: true,
      });
      container.dispatchEvent(event);
    }
  };

  options.forEach((opt, index) => {
    const isSelected = opt.value === initialValue;
    const item = createHtmlElement(doc, "div", {
      className: `ai-select__option${isSelected ? " is-selected" : ""}`,
      attributes: {
        role: "option",
        "data-value": opt.value,
        "aria-selected": isSelected ? "true" : "false",
      },
    });

    const textSpan = createHtmlElement(doc, "span", {
      textContent: opt.label,
    });
    const checkSpan = createHtmlElement(doc, "span", {
      className: "ai-select__option-check",
      attributes: { "aria-hidden": "true" },
      children: [createIcon("check", { size: 13, strokeWidth: 2, doc })],
    });
    item.append(textSpan, checkSpan);

    item.addEventListener("mouseenter", () => {
      updateHighlight(index);
    });

    item.addEventListener("click", (e) => {
      e.stopPropagation();
      closeMenu();
      commitValue(opt.value, true);
      if (trigger.isConnected) {
        trigger.focus();
      }
    });

    optionElements.push(item);
    menu.appendChild(item);
  });

  trigger.addEventListener("click", (e) => {
    e.stopPropagation();
    if (isOpen) {
      closeMenu();
    } else {
      openMenu();
    }
  });

  trigger.addEventListener("keydown", (e: KeyboardEvent) => {
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        if (!isOpen) {
          openMenu();
        } else {
          updateHighlight(highlightedIndex + 1);
        }
        break;
      case "ArrowUp":
        e.preventDefault();
        if (!isOpen) {
          openMenu();
        } else {
          updateHighlight(highlightedIndex - 1);
        }
        break;
      case "Home":
        if (isOpen) {
          e.preventDefault();
          updateHighlight(0);
        }
        break;
      case "End":
        if (isOpen) {
          e.preventDefault();
          updateHighlight(options.length - 1);
        }
        break;
      case "Enter":
      case " ":
        e.preventDefault();
        if (!isOpen) {
          openMenu();
        } else {
          const picked = options[highlightedIndex];
          closeMenu();
          if (picked) {
            commitValue(picked.value, true);
          }
        }
        break;
      case "Escape":
        if (isOpen) {
          e.preventDefault();
          e.stopPropagation();
          closeMenu();
        }
        break;
      case "Tab":
        if (isOpen) {
          closeMenu();
        }
        break;
    }
  });

  container.append(trigger, menu);

  container.getValue = () => container.getAttribute("data-value") || "";
  container.setValue = (newValue: string) => {
    commitValue(newValue, false);
  };

  return container;
}

export interface ToggleSwitchOptions {
  id?: string;
  checked: boolean;
  label?: string;
  disabled?: boolean;
  doc?: Document;
  onChange?: (checked: boolean) => void;
}

export type ToggleSwitchElement = HTMLElement & {
  input: HTMLInputElement;
  getChecked: () => boolean;
  setChecked: (checked: boolean, emit?: boolean) => void;
};

/**
 * 创建 macOS 风格 Toggle Switch（保留原生 input[type="checkbox"] 以支持键盘和表单）
 */
export function createToggleSwitch(
  options: ToggleSwitchOptions,
): ToggleSwitchElement {
  const doc = getDefaultDoc(options.doc);
  const wrapper = createHtmlElement(doc, "label", {
    className: "ai-toggle",
  }) as unknown as ToggleSwitchElement;

  const input = createHtmlElement(doc, "input", {
    id: options.id,
    className: "ai-toggle__input",
    attributes: { type: "checkbox" },
  });
  input.checked = Boolean(options.checked);
  if (options.disabled) {
    input.disabled = true;
  }

  const track = createHtmlElement(doc, "span", {
    className: "ai-toggle__track",
    attributes: { "aria-hidden": "true" },
    children: [
      createHtmlElement(doc, "span", { className: "ai-toggle__thumb" }),
    ],
  });

  wrapper.append(input, track);

  if (typeof options.label === "string") {
    wrapper.appendChild(
      createHtmlElement(doc, "span", {
        className: "ai-toggle__label",
        textContent: options.label,
      }),
    );
  }

  input.addEventListener("change", () => {
    if (options.onChange) {
      options.onChange(input.checked);
    }
  });

  wrapper.input = input;
  wrapper.getChecked = () => input.checked;
  wrapper.setChecked = (nextChecked: boolean, emit: boolean = false) => {
    input.checked = Boolean(nextChecked);
    if (emit) {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }
  };

  return wrapper;
}

/**
 * 创建复选框，保留 #setting-${id} 原生 checkbox 并使用 ToggleSwitch 视觉渲染
 */
export function createCheckbox(
  id: string,
  checked: boolean,
  targetDoc?: Document,
): HTMLElement {
  const doc = getDefaultDoc(targetDoc);
  const labelText = () =>
    toggle.input.checked
      ? getString("endpoint-enabled")
      : getString("endpoint-disabled");

  const toggle = createToggleSwitch({
    id: `setting-${id}`,
    checked,
    label: checked
      ? getString("endpoint-enabled")
      : getString("endpoint-disabled"),
    doc,
  });

  const labelEl = toggle.querySelector(
    ".ai-toggle__label",
  ) as HTMLElement | null;
  toggle.input.addEventListener("change", () => {
    if (labelEl) {
      labelEl.textContent = labelText();
    }
  });

  return toggle;
}

/**
 * 创建滑块和数值显示
 */
export function createSlider(
  id: string,
  min: number,
  max: number,
  step: number,
  value: number,
  targetDoc?: Document,
): HTMLElement {
  const doc = getDefaultDoc(targetDoc);
  const container = createHtmlElement(doc, "div", {
    className: "ai-slider",
  });

  const slider = createHtmlElement(doc, "input", {
    id: `setting-${id}`,
    className: "ai-slider__input",
    attributes: {
      type: "range",
      min: min.toString(),
      max: max.toString(),
      step: step.toString(),
    },
  });
  slider.value = value.toString();

  const valueDisplay = createHtmlElement(doc, "span", {
    className: "ai-slider__value",
    textContent: value.toFixed(2),
  });

  slider.addEventListener("input", () => {
    valueDisplay.textContent = parseFloat(slider.value).toFixed(2);
  });

  container.append(slider, valueDisplay);
  return container;
}

/** 创建分节标题 */
export function createSectionTitle(
  text: string,
  targetDoc?: Document,
): HTMLElement {
  const doc = getDefaultDoc(targetDoc);
  return createHtmlElement(doc, "h3", {
    className: "ai-group__title",
    textContent: text,
    styles: {
      marginTop: "12px",
      marginBottom: "8px",
    },
  });
}

/** 信息条，支持暗黑模式 */
export function createNotice(
  html: string,
  type: "info" | "warn" | "error" | "success" = "info",
  targetDoc?: Document,
): HTMLElement {
  const doc = getDefaultDoc(targetDoc);
  const iconName: IconName =
    type === "error"
      ? "alert-circle"
      : type === "warn"
        ? "alert-triangle"
        : type === "success"
          ? "check-circle"
          : "about";

  const body = createHtmlElement(doc, "div", {
    className: "ai-notice__body",
  });
  body.innerHTML = html;

  const iconWrap = createHtmlElement(doc, "span", {
    className: "ai-notice__icon",
    attributes: { "aria-hidden": "true" },
    children: [createIcon(iconName, { size: 15, doc })],
  });

  return createHtmlElement(doc, "div", {
    className: `ai-notice ai-notice--${type}`,
    attributes: { role: type === "error" ? "alert" : "status" },
    children: [iconWrap, body],
  });
}

/** 卡片类型 */
export type CardType = "stat" | "activity" | "generic";

interface CardOptions {
  accentColor?: string;
  icon?: string;
  value?: string;
  extra?: HTMLElement | string;
  classes?: string[];
}

/**
 * 创建统一卡片组件
 */
export function createCard(
  type: CardType,
  title: string,
  content?: string | HTMLElement,
  opts: CardOptions = {},
  targetDoc?: Document,
): HTMLElement {
  const doc = getDefaultDoc(targetDoc);
  const card = createHtmlElement(doc, "div", {
    className: `ai-card ai-card--${type}`,
  });
  if (opts.classes) {
    card.classList.add(...opts.classes);
  }
  if (opts.accentColor) {
    card.style.setProperty("--ai-card-accent", opts.accentColor);
    card.classList.add("ai-card--accented");
  }

  const header = createHtmlElement(doc, "div", {
    className: "ai-card__header",
  });
  const titleEl = createHtmlElement(doc, "div", {
    className: "ai-card__title",
    textContent: title,
  });
  header.appendChild(titleEl);

  if (opts.extra) {
    if (typeof opts.extra === "string") {
      const wrap = createHtmlElement(doc, "div");
      wrap.innerHTML = opts.extra;
      header.appendChild(wrap);
    } else {
      header.appendChild(opts.extra);
    }
  }

  const body = createHtmlElement(doc, "div", {
    className: "ai-card__body",
  });

  if (type === "stat") {
    const valueEl = createHtmlElement(doc, "div", {
      className: "ai-card__value stat-value",
      textContent: opts.value || "-",
    });
    body.appendChild(valueEl);
  } else if (content) {
    if (typeof content === "string") {
      body.appendChild(createHtmlElement(doc, "div", { textContent: content }));
    } else {
      body.appendChild(content);
    }
  }

  if (opts.icon) {
    body.appendChild(
      createHtmlElement(doc, "div", {
        className: "ai-card__icon",
        textContent: opts.icon,
      }),
    );
  }

  card.append(header, body);

  (card as HTMLElement & { setValue?: (val: string) => void }).setValue = (
    val: string,
  ) => {
    const v = card.querySelector(".ai-card__value");
    if (v) v.textContent = val;
  };

  return card;
}

/* =====================================================================
 * 现代 macOS Sequoia 扩展组件
 * ===================================================================== */

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  icon?: IconName;
  title?: string;
}

export interface SegmentedControlOptions<T extends string> {
  options: Array<SegmentedOption<T>>;
  value: T;
  onChange: (value: T) => void;
  ariaLabel?: string;
  doc?: Document;
}

export interface SegmentedControlHandle<T extends string> {
  element: HTMLElement;
  setValue: (value: T) => void;
}

/**
 * 创建分段控件（Segmented Control）
 */
export function createSegmentedControl<T extends string>(
  options: SegmentedControlOptions<T>,
): SegmentedControlHandle<T> {
  const doc = getDefaultDoc(options.doc);
  const root = createHtmlElement(doc, "div", {
    className: "ai-segmented",
    attributes: {
      role: "tablist",
      ...(options.ariaLabel ? { "aria-label": options.ariaLabel } : {}),
    },
  });

  const buttons = new Map<T, HTMLButtonElement>();
  let current = options.value;

  const sync = () => {
    buttons.forEach((btn, val) => {
      const active = val === current;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
  };

  for (const opt of options.options) {
    const btn = createHtmlElement(doc, "button", {
      className: "ai-segmented__item",
      title: opt.title,
      attributes: {
        type: "button",
        role: "tab",
      },
    });
    if (opt.icon) {
      btn.appendChild(createIcon(opt.icon, { size: 13, doc }));
    }
    btn.appendChild(createHtmlElement(doc, "span", { textContent: opt.label }));
    btn.addEventListener("click", () => {
      if (current === opt.value) return;
      current = opt.value;
      sync();
      options.onChange(opt.value);
    });
    buttons.set(opt.value, btn);
    root.appendChild(btn);
  }

  sync();

  return {
    element: root,
    setValue(nextValue: T) {
      current = nextValue;
      sync();
    },
  };
}

export interface InsetGroupOptions {
  title?: string;
  description?: string;
  danger?: boolean;
  headerAction?: HTMLElement;
  doc?: Document;
}

export interface InsetGroupHandle {
  root: HTMLElement;
  card: HTMLElement;
  appendRow: (row: HTMLElement) => void;
}

/**
 * 创建 macOS 系统设置风格的分组卡片（Inset Grouped List）
 */
export function createInsetGroup(
  options: InsetGroupOptions = {},
): InsetGroupHandle {
  const doc = getDefaultDoc(options.doc);
  const root = createHtmlElement(doc, "section", {
    className: options.danger ? "ai-group ai-group--danger" : "ai-group",
  });

  if (options.title || options.headerAction) {
    const header = createHtmlElement(doc, "div", {
      className: "ai-group__header",
    });
    if (options.title) {
      header.appendChild(
        createHtmlElement(doc, "h3", {
          className: "ai-group__title",
          textContent: options.title,
        }),
      );
    }
    if (options.headerAction) {
      header.appendChild(options.headerAction);
    }
    root.appendChild(header);
  }

  const card = createHtmlElement(doc, "div", {
    className: "ai-group__card",
  });
  root.appendChild(card);

  if (options.description) {
    root.appendChild(
      createHtmlElement(doc, "p", {
        className: "ai-group__desc",
        textContent: options.description,
      }),
    );
  }

  return {
    root,
    card,
    appendRow(row: HTMLElement) {
      card.appendChild(row);
    },
  };
}

export interface SettingRowOptions {
  label: string;
  description?: string;
  control: HTMLElement;
  stacked?: boolean;
  doc?: Document;
}

/**
 * 创建单条设置行
 */
export function createSettingRow(options: SettingRowOptions): HTMLElement {
  const doc = getDefaultDoc(options.doc);
  const row = createHtmlElement(doc, "div", {
    className: options.stacked
      ? "ai-setting-row ai-setting-row--stacked"
      : "ai-setting-row",
  });

  const info = createHtmlElement(doc, "div", {
    className: "ai-setting-row__info",
    children: [
      createHtmlElement(doc, "div", {
        className: "ai-setting-row__label",
        textContent: options.label,
      }),
      options.description
        ? createHtmlElement(doc, "div", {
            className: "ai-setting-row__desc",
            textContent: options.description,
          })
        : null,
    ],
  });

  const control = createHtmlElement(doc, "div", {
    className: "ai-setting-row__control",
    children: [options.control],
  });

  row.append(info, control);
  return row;
}

export interface SearchInputOptions {
  value?: string;
  placeholder?: string;
  onInput?: (value: string) => void;
  id?: string;
  doc?: Document;
}

export interface SearchInputHandle {
  container: HTMLElement;
  input: HTMLInputElement;
  setValue: (value: string) => void;
}

/**
 * 创建带搜索图标与一键清除按钮的搜索框
 */
export function createSearchInput(
  options: SearchInputOptions,
): SearchInputHandle {
  const doc = getDefaultDoc(options.doc);
  const container = createHtmlElement(doc, "div", {
    className: "ai-search",
  });

  const iconWrap = createHtmlElement(doc, "span", {
    className: "ai-search__icon",
    attributes: { "aria-hidden": "true" },
    children: [createIcon("search", { size: 14, doc })],
  });

  const input = createHtmlElement(doc, "input", {
    id: options.id,
    className: "ai-search__input",
    attributes: { type: "search" },
  });
  input.value = options.value || "";
  if (options.placeholder) {
    input.placeholder = options.placeholder;
  }

  const clearBtn = createHtmlElement(doc, "button", {
    className: "ai-search__clear",
    title: getString("ui-search-clear"),
    attributes: {
      type: "button",
      "aria-label": getString("ui-search-clear"),
    },
    children: [createIcon("x", { size: 12, strokeWidth: 2, doc })],
  });

  const syncHasValue = () => {
    container.classList.toggle("has-value", input.value.length > 0);
  };

  input.addEventListener("input", () => {
    syncHasValue();
    options.onInput?.(input.value);
  });

  clearBtn.addEventListener("click", () => {
    input.value = "";
    syncHasValue();
    options.onInput?.("");
    input.focus();
  });

  container.append(iconWrap, input, clearBtn);
  syncHasValue();

  return {
    container,
    input,
    setValue(nextValue: string) {
      input.value = nextValue || "";
      syncHasValue();
    },
  };
}

export type SaveIndicatorState = "hidden" | "saved" | "unsaved" | "saving";

export interface SaveIndicatorHandle {
  element: HTMLElement;
  setState: (state: SaveIndicatorState, customText?: string) => void;
  showSaved: (autoHideMs?: number) => void;
}

/**
 * 创建平滑淡入淡出的保存状态微指示器
 */
export function createSaveIndicator(doc?: Document): SaveIndicatorHandle {
  const targetDoc = getDefaultDoc(doc);
  const el = createHtmlElement(targetDoc, "span", {
    className: "ai-save-indicator",
    attributes: { role: "status", "aria-live": "polite" },
  });

  let hideTimer: ReturnType<typeof setTimeout> | null = null;

  const setState = (state: SaveIndicatorState, customText?: string) => {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }

    el.classList.remove(
      "is-visible",
      "ai-save-indicator--saved",
      "ai-save-indicator--unsaved",
      "ai-save-indicator--saving",
    );
    el.textContent = "";

    if (state === "hidden") {
      return;
    }

    const text =
      customText ||
      (state === "saved"
        ? getString("ui-saved-indicator")
        : state === "unsaved"
          ? getString("ui-unsaved-indicator")
          : getString("ui-saving-indicator"));

    const iconName: IconName =
      state === "saved"
        ? "check-circle"
        : state === "unsaved"
          ? "alert-circle"
          : "clock";

    el.append(
      createIcon(iconName, { size: 13, doc: targetDoc }),
      createHtmlElement(targetDoc, "span", { textContent: text }),
    );
    el.classList.add(`ai-save-indicator--${state}`, "is-visible");
  };

  const showSaved = (autoHideMs: number = 2200) => {
    setState("saved");
    if (autoHideMs > 0) {
      hideTimer = setTimeout(() => {
        setState("hidden");
      }, autoHideMs);
    }
  };

  return {
    element: el,
    setState,
    showSaved,
  };
}

export interface DisclosureOptions {
  title: string;
  content: HTMLElement;
  expanded?: boolean;
  onToggle?: (expanded: boolean) => void;
  doc?: Document;
}

export interface DisclosureHandle {
  root: HTMLElement;
  setExpanded: (open: boolean) => void;
}

/**
 * 创建可折叠手风琴（Disclosure）
 */
export function createDisclosure(options: DisclosureOptions): DisclosureHandle {
  const doc = getDefaultDoc(options.doc);
  let expanded = Boolean(options.expanded);

  const root = createHtmlElement(doc, "div", {
    className: expanded ? "ai-disclosure is-expanded" : "ai-disclosure",
  });

  const trigger = createHtmlElement(doc, "button", {
    className: "ai-disclosure__trigger",
    attributes: {
      type: "button",
      "aria-expanded": expanded ? "true" : "false",
    },
    children: [
      createHtmlElement(doc, "span", {
        className: "ai-disclosure__chevron",
        attributes: { "aria-hidden": "true" },
        children: [createIcon("chevron-right", { size: 14, doc })],
      }),
      createHtmlElement(doc, "span", {
        className: "ai-disclosure__title",
        textContent: options.title,
      }),
    ],
  });

  const body = createHtmlElement(doc, "div", {
    className: "ai-disclosure__body",
    children: [options.content],
  });

  const setExpanded = (open: boolean) => {
    expanded = Boolean(open);
    root.classList.toggle("is-expanded", expanded);
    trigger.setAttribute("aria-expanded", expanded ? "true" : "false");
  };

  trigger.addEventListener("click", () => {
    setExpanded(!expanded);
    options.onToggle?.(expanded);
  });

  root.append(trigger, body);

  return { root, setExpanded };
}

export interface ModalSheetOptions {
  title: string;
  body: HTMLElement;
  footer?: HTMLElement | Array<HTMLElement>;
  width?: string;
  doc?: Document;
  closeOnBackdrop?: boolean;
  closeOnEscape?: boolean;
  showCloseButton?: boolean;
  onClose?: () => void;
}

export interface ModalSheetHandle {
  backdrop: HTMLElement;
  panel: HTMLElement;
  close: () => void;
}

/**
 * 判断给定模态 Sheet 当前是否处于该文档模态栈的最顶层
 */
export function isTopModalSheet(
  doc: Document,
  handle: ModalSheetHandle | null | undefined,
): boolean {
  if (!handle) return false;
  const stack = modalStacks.get(doc);
  if (!stack || stack.length === 0) return false;
  return stack[stack.length - 1] === handle.close;
}

/**
 * 打开主题感知的 macOS 模态 Sheet（自动注入样式并应用暗黑类，支持 Esc 与焦点回落）
 */
export function openModalSheet(options: ModalSheetOptions): ModalSheetHandle {
  const doc = getDefaultDoc(options.doc);
  const win = doc.defaultView || Zotero.getMainWindow();
  const previousFocus = (doc.activeElement as HTMLElement | null) || null;

  ensureThemeStyles(doc);

  const backdrop = createHtmlElement(doc, "div", {
    className: "ai-modal-backdrop ai-modal--entering",
    attributes: {
      role: "dialog",
      "aria-modal": "true",
      "aria-label": options.title,
    },
  });
  applyThemeToElement(backdrop, win);

  const panel = createHtmlElement(doc, "div", {
    className: "ai-modal",
    styles: options.width ? { width: options.width } : undefined,
  });

  const header = createHtmlElement(doc, "div", {
    className: "ai-modal__header",
    children: [
      createHtmlElement(doc, "h2", {
        className: "ai-modal__title",
        textContent: options.title,
      }),
    ],
  });

  let closed = false;
  let closeTimer: ReturnType<typeof setTimeout> | null = null;
  const stack = getModalStack(doc);

  const detachModal = () => {
    const idx = stack.lastIndexOf(close);
    if (idx !== -1) {
      stack.splice(idx, 1);
    }
    doc.removeEventListener("keydown", onKeyDown, true);
    win?.removeEventListener?.("unload", forceCloseImmediate);
  };

  const restoreFocus = () => {
    if (previousFocus && previousFocus.isConnected) {
      try {
        previousFocus.focus();
      } catch {
        // Ignore focus restore error
      }
    }
  };

  const forceCloseImmediate = () => {
    if (closed) return;
    closed = true;
    closeActiveSelectInDoc(doc);
    detachModal();
    if (closeTimer !== null) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
    if (backdrop.parentNode) {
      backdrop.parentNode.removeChild(backdrop);
    }
    options.onClose?.();
  };

  const close = () => {
    if (closed) return;
    closed = true;
    closeActiveSelectInDoc(doc);
    detachModal();
    options.onClose?.();
    backdrop.classList.remove("ai-modal--entering");
    backdrop.classList.add("ai-modal--closing");

    const finish = () => {
      closeTimer = null;
      if (backdrop.parentNode) {
        backdrop.parentNode.removeChild(backdrop);
      }
      restoreFocus();
    };

    closeTimer = setTimeout(finish, 180);
  };

  if (options.showCloseButton !== false) {
    const closeBtn = createButton({
      icon: "x",
      iconOnly: true,
      variant: "subtle",
      size: "sm",
      label: getString("ui-modal-close"),
      className: "ai-modal__close",
      doc,
      onClick: close,
    });
    header.appendChild(closeBtn);
  }

  const body = createHtmlElement(doc, "div", {
    className: "ai-modal__body",
    children: [options.body],
  });

  panel.append(header, body);

  if (options.footer) {
    const footerEl = createHtmlElement(doc, "div", {
      className: "ai-modal__footer",
    });
    if (Array.isArray(options.footer)) {
      options.footer.forEach((child) => footerEl.appendChild(child));
    } else {
      footerEl.appendChild(options.footer);
    }
    panel.appendChild(footerEl);
  }

  backdrop.appendChild(panel);

  const onKeyDown = (e: KeyboardEvent) => {
    if (stack[stack.length - 1] !== close) {
      return;
    }
    if (options.closeOnEscape !== false && e.key === "Escape") {
      if (closeActivePopoverInDoc(doc)) {
        e.preventDefault();
        e.stopImmediatePropagation?.();
        e.stopPropagation();
        return;
      }
      // 若弹窗内有展开的自定义下拉菜单，优先关闭下拉菜单而非直接关闭整个弹窗
      if (closeActiveSelectInDoc(doc)) {
        e.preventDefault();
        e.stopImmediatePropagation?.();
        e.stopPropagation();
        return;
      }
      e.preventDefault();
      e.stopImmediatePropagation?.();
      e.stopPropagation();
      close();
    }
  };

  if (options.closeOnBackdrop !== false) {
    backdrop.addEventListener("mousedown", (e) => {
      if (e.target === backdrop) {
        close();
      }
    });
  }

  stack.push(close);
  doc.addEventListener("keydown", onKeyDown, true);
  win?.addEventListener?.("unload", forceCloseImmediate);

  const mountTarget = doc.body || doc.documentElement;
  if (mountTarget) {
    mountTarget.appendChild(backdrop);
  }

  // Trigger transition on next frame
  const raf =
    typeof win?.requestAnimationFrame === "function"
      ? win.requestAnimationFrame.bind(win)
      : (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 16);
  raf(() => {
    if (!closed) {
      backdrop.classList.remove("ai-modal--entering");
    }
  });

  return {
    backdrop,
    panel,
    close,
  };
}

export interface ConfirmSheetOptions {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  countdownSeconds?: number;
  doc?: Document;
}

/**
 * 打开主题感知的确认 Sheet（支持危险操作红色确认与可选倒计时防误触）
 */
export function openConfirmSheet(
  options: ConfirmSheetOptions,
): Promise<boolean> {
  const doc = getDefaultDoc(options.doc);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let countdownTimer: ReturnType<typeof setInterval> | null = null;

    const cleanupTimer = () => {
      if (countdownTimer) {
        clearInterval(countdownTimer);
        countdownTimer = null;
      }
    };

    const settle = (value: boolean) => {
      if (settled) return;
      settled = true;
      cleanupTimer();
      handle.close();
      resolve(value);
    };

    const body = doc.createElementNS(HTML_NS, "p") as HTMLParagraphElement;
    body.style.margin = "0";
    body.style.whiteSpace = "pre-line";
    body.textContent = options.message;

    const cancelBtn = createButton({
      label: options.cancelLabel || getString("ui-confirm-cancel"),
      variant: "secondary",
      doc,
      onClick: () => settle(false),
    });

    const baseConfirmLabel = options.confirmLabel || getString("ui-confirm-ok");
    let remaining = Math.max(0, Math.floor(options.countdownSeconds || 0));

    const confirmBtn = createButton({
      label:
        remaining > 0
          ? getString("ui-confirm-countdown", {
              args: { label: baseConfirmLabel, seconds: remaining },
            })
          : baseConfirmLabel,
      variant: options.danger ? "danger" : "primary",
      disabled: remaining > 0,
      doc,
      onClick: () => settle(true),
    });

    const handle = openModalSheet({
      title: options.title,
      body,
      footer: [cancelBtn, confirmBtn],
      width: "440px",
      doc,
      onClose: () => {
        if (!settled) {
          settled = true;
          cleanupTimer();
          resolve(false);
        }
      },
    });

    if (remaining > 0) {
      const labelSpan = confirmBtn.querySelector("span") || confirmBtn;
      countdownTimer = setInterval(() => {
        remaining -= 1;
        if (remaining <= 0) {
          cleanupTimer();
          confirmBtn.disabled = false;
          labelSpan.textContent = baseConfirmLabel;
        } else {
          labelSpan.textContent = getString("ui-confirm-countdown", {
            args: { label: baseConfirmLabel, seconds: remaining },
          });
        }
      }, 1000);
    } else {
      cancelBtn.focus();
    }
  });
}

/* =====================================================================
 * v2 通用组件原语（第 1/2/3 阶段共用）
 * ===================================================================== */

export interface ToggleChipOptions {
  label: string;
  checked: boolean;
  onChange?: (checked: boolean) => void;
  disabled?: boolean;
  className?: string;
  doc?: Document;
}

export type ToggleChipElement = HTMLButtonElement & {
  getChecked: () => boolean;
  setChecked: (checked: boolean, emit?: boolean) => void;
};

/**
 * 创建 v2 可点选输入胶囊（Toggle Chip）
 * 对应 design/v2/components/chips-v2.elyx 的 toggleChip / toggleChipOff
 */
export function createToggleChip(
  options: ToggleChipOptions,
): ToggleChipElement {
  const doc = getDefaultDoc(options.doc);
  let checked = Boolean(options.checked);

  const classes = ["ai-toggle-chip"];
  if (checked) {
    classes.push("is-checked");
  }
  if (options.className) {
    classes.push(options.className);
  }

  const button = createHtmlElement(doc, "button", {
    className: classes.join(" "),
    attributes: {
      type: "button",
      "aria-pressed": checked ? "true" : "false",
    },
  }) as unknown as ToggleChipElement;

  const mark = createHtmlElement(doc, "span", {
    className: "ai-toggle-chip__mark",
    attributes: { "aria-hidden": "true" },
    children: [createIcon("check", { size: 12, strokeWidth: 2.2, doc })],
  });

  const labelEl = createHtmlElement(doc, "span", {
    className: "ai-toggle-chip__label",
    textContent: options.label,
  });

  button.append(mark, labelEl);

  if (options.disabled) {
    button.disabled = true;
  }

  const sync = () => {
    button.classList.toggle("is-checked", checked);
    button.setAttribute("aria-pressed", checked ? "true" : "false");
  };

  button.addEventListener("click", () => {
    if (button.disabled) return;
    checked = !checked;
    sync();
    options.onChange?.(checked);
  });

  button.getChecked = () => checked;
  button.setChecked = (nextChecked: boolean, emit: boolean = false) => {
    const normalized = Boolean(nextChecked);
    if (checked === normalized && !emit) return;
    checked = normalized;
    sync();
    if (emit) {
      options.onChange?.(checked);
    }
  };

  return button;
}

export interface CollapsedAdvancedBarOptions {
  title: string;
  summary: string;
  expanded?: boolean;
  content: HTMLElement;
  onToggle?: (expanded: boolean) => void;
  doc?: Document;
}

export interface CollapsedAdvancedBarHandle {
  root: HTMLElement;
  setSummary: (text: string) => void;
  setExpanded: (expanded: boolean) => void;
  isExpanded: () => boolean;
}

/**
 * 创建 v2 折叠高级区摘要栏（Collapsed Advanced Bar）
 * 对应 design/v2/components/chips-v2.elyx 的 collapsedAdvancedBar
 */
export function createCollapsedAdvancedBar(
  options: CollapsedAdvancedBarOptions,
): CollapsedAdvancedBarHandle {
  const doc = getDefaultDoc(options.doc);
  let expanded = Boolean(options.expanded);

  const root = createHtmlElement(doc, "div", {
    className: expanded ? "ai-advanced-bar is-expanded" : "ai-advanced-bar",
  });

  const trigger = createHtmlElement(doc, "button", {
    className: "ai-advanced-bar__trigger",
    attributes: {
      type: "button",
      "aria-expanded": expanded ? "true" : "false",
    },
  });

  const leftPart = createHtmlElement(doc, "span", {
    className: "ai-advanced-bar__left",
    children: [
      createHtmlElement(doc, "span", {
        className: "ai-advanced-bar__chevron",
        attributes: { "aria-hidden": "true" },
        children: [createIcon("chevron-right", { size: 13, doc })],
      }),
      createHtmlElement(doc, "span", {
        className: "ai-advanced-bar__title",
        textContent: options.title,
      }),
    ],
  });

  const summaryEl = createHtmlElement(doc, "span", {
    className: "ai-advanced-bar__summary",
    textContent: options.summary,
  });

  trigger.append(leftPart, summaryEl);

  const body = createHtmlElement(doc, "div", {
    className: "ai-advanced-bar__body",
    children: [options.content],
  });

  const setExpanded = (open: boolean) => {
    expanded = Boolean(open);
    root.classList.toggle("is-expanded", expanded);
    trigger.setAttribute("aria-expanded", expanded ? "true" : "false");
  };

  trigger.addEventListener("click", () => {
    setExpanded(!expanded);
    options.onToggle?.(expanded);
  });

  root.append(trigger, body);

  return {
    root,
    setSummary(text: string) {
      summaryEl.textContent = text;
    },
    setExpanded,
    isExpanded: () => expanded,
  };
}

export interface PopoverMenuItem {
  label?: string;
  icon?: IconName;
  danger?: boolean;
  disabled?: boolean;
  separator?: boolean;
  onClick?: () => void;
}

export interface PopoverMenuHandle {
  element: HTMLElement;
  close: () => void;
}

const activePopoverCloserByDoc = new WeakMap<Document, () => void>();

function closeActivePopoverInDoc(doc: Document | null | undefined): boolean {
  if (!doc) return false;
  const closer = activePopoverCloserByDoc.get(doc);
  if (!closer) return false;
  activePopoverCloserByDoc.delete(doc);
  closer();
  return true;
}

/**
 * 创建轻量 macOS 风格下拉弹出菜单（Popover Menu）
 * 自动挂载到带主题类的 portal，支持暗色模式、点击外部/Escape 关闭与边界翻转。
 */
export function createPopoverMenu(
  anchor: HTMLElement,
  items: PopoverMenuItem[],
  targetDoc?: Document,
): PopoverMenuHandle {
  const doc = getDefaultDoc(targetDoc || anchor.ownerDocument || undefined);
  const win = doc.defaultView || Zotero.getMainWindow();
  ensureThemeStyles(doc);

  closeActiveSelectInDoc(doc);
  closeActivePopoverInDoc(doc);

  const menu = createHtmlElement(doc, "div", {
    className: "ai-popover-menu",
    attributes: { role: "menu" },
  });

  let closed = false;

  const detachListeners = () => {
    doc.removeEventListener("mousedown", handleOutsideClick, true);
    doc.removeEventListener("keydown", handleKeyDown, true);
    doc.removeEventListener("scroll", handleViewportChange, true);
    win?.removeEventListener?.("resize", handleViewportChange);
  };

  const close = () => {
    if (closed) return;
    closed = true;
    if (activePopoverCloserByDoc.get(doc) === close) {
      activePopoverCloserByDoc.delete(doc);
    }
    detachListeners();
    anchor.setAttribute("aria-expanded", "false");
    if (menu.parentNode) {
      menu.parentNode.removeChild(menu);
    }
  };

  const handleOutsideClick = (e: Event) => {
    const target = e.target as Node | null;
    if (target && (menu.contains(target) || anchor.contains(target))) {
      return;
    }
    close();
  };

  const handleViewportChange = (e: Event) => {
    const target = e.target as Node | null;
    if (target && menu.contains(target)) return;
    close();
  };

  const actionButtons: HTMLButtonElement[] = [];
  let focusIndex = -1;

  const handleKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
      anchor.focus?.();
      return;
    }
    if (actionButtons.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      focusIndex = (focusIndex + 1) % actionButtons.length;
      actionButtons[focusIndex]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      focusIndex = focusIndex <= 0 ? actionButtons.length - 1 : focusIndex - 1;
      actionButtons[focusIndex]?.focus();
    }
  };

  for (const item of items) {
    if (item.separator) {
      menu.appendChild(
        createHtmlElement(doc, "div", {
          className: "ai-popover-menu__separator",
          attributes: { role: "separator" },
        }),
      );
      continue;
    }

    const btnClasses = ["ai-popover-menu__item"];
    if (item.danger) {
      btnClasses.push("is-danger");
    }

    const btn = createHtmlElement(doc, "button", {
      className: btnClasses.join(" "),
      attributes: {
        type: "button",
        role: "menuitem",
      },
    });

    if (item.icon) {
      btn.appendChild(
        createIcon(item.icon, { size: 14, strokeWidth: 1.6, doc }),
      );
    }

    btn.appendChild(
      createHtmlElement(doc, "span", {
        className: "ai-popover-menu__label",
        textContent: item.label || "",
      }),
    );

    if (item.disabled) {
      btn.disabled = true;
    } else {
      actionButtons.push(btn);
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        close();
        item.onClick?.();
      });
    }

    menu.appendChild(btn);
  }

  const portal = getOrCreateSelectPortal(doc, anchor);
  if (portal) {
    portal.appendChild(menu);
  } else {
    (doc.body || doc.documentElement)?.appendChild(menu);
  }

  // Position relative to anchor with viewport clamping & flip
  const rect = anchor.getBoundingClientRect?.();
  if (rect) {
    const viewportW =
      win?.innerWidth || doc.documentElement?.clientWidth || 1024;
    const viewportH =
      win?.innerHeight || doc.documentElement?.clientHeight || 768;
    const menuRect = menu.getBoundingClientRect?.();
    const menuW = Math.max(menuRect?.width || 0, 176);
    const menuH = menuRect?.height || 0;

    let left = rect.right - menuW;
    if (left < 8) {
      left = Math.min(rect.left, Math.max(8, viewportW - menuW - 8));
    }
    if (left + menuW > viewportW - 8) {
      left = Math.max(8, viewportW - menuW - 8);
    }

    const gap = 5;
    let top = rect.bottom + gap;
    if (menuH > 0 && top + menuH > viewportH - 8) {
      const aboveTop = rect.top - gap - menuH;
      if (aboveTop >= 8) {
        top = aboveTop;
        menu.classList.add("is-flipped");
      } else {
        top = Math.max(8, viewportH - menuH - 8);
      }
    }

    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
  }

  anchor.setAttribute("aria-expanded", "true");
  activePopoverCloserByDoc.set(doc, close);
  doc.addEventListener("mousedown", handleOutsideClick, true);
  doc.addEventListener("keydown", handleKeyDown, true);
  doc.addEventListener("scroll", handleViewportChange, true);
  win?.addEventListener?.("resize", handleViewportChange);

  return {
    element: menu,
    close,
  };
}
