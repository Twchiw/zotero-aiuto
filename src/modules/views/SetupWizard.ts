import LLMService from "../llmService";
import { getString } from "../../utils/locale";
import {
  createButton,
  createNotice,
  createSearchInput,
  openModalSheet,
} from "./ui/components";
import { createIcon } from "./ui/icons";
import { createHtmlElement } from "./ui/theme";
import {
  setupPresets,
  type SetupPreset,
  type SetupPresetValues,
} from "../setupPresets";

interface FetchedModel {
  id: string;
  name?: string;
  contextLength?: number;
}

interface PresetDraft {
  apiKey: string;
  model: string;
  showKey: boolean;
  fetchedModels: FetchedModel[];
  modelSearchQuery: string;
}

type WizardStep = 1 | 2 | 3;

let selectedSetupPresetId: string = setupPresets[0]?.id || "";

export type SetupWizardOptions = {
  onApplied?: () => void;
};

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getSelectedSetupPreset(): SetupPreset {
  return (
    setupPresets.find((preset) => preset.id === selectedSetupPresetId) ||
    setupPresets[0]
  );
}

function getOrCreateDraft(
  drafts: Map<string, PresetDraft>,
  preset: SetupPreset,
): PresetDraft {
  let draft = drafts.get(preset.id);
  if (!draft) {
    draft = {
      apiKey: "",
      model: preset.endpoint.model,
      showKey: false,
      fetchedModels: [],
      modelSearchQuery: "",
    };
    drafts.set(preset.id, draft);
  }
  return draft;
}

export function showSetupWizard(
  ownerDocument?: Document,
  options: SetupWizardOptions = {},
): void {
  const doc = ownerDocument || Zotero.getMainWindow().document;
  const drafts = new Map<string, PresetDraft>();

  const bodyHost = createHtmlElement(doc, "div", {
    className: "ai-wizard-shell",
  });
  const footerHost = createHtmlElement(doc, "div", {
    styles: {
      display: "flex",
      alignItems: "center",
      justifyContent: "flex-end",
      gap: "8px",
      width: "100%",
      flexWrap: "wrap",
    },
  });

  let isClosed = false;
  const sheet = openModalSheet({
    title: getString("setup-wizard-clean-title"),
    body: bodyHost,
    footer: footerHost,
    width: "760px",
    doc,
    onClose: () => {
      isClosed = true;
    },
  });

  const setSheetTitle = (title: string) => {
    const titleEl = sheet.panel.querySelector(
      ".ai-modal__title",
    ) as HTMLElement | null;
    if (titleEl) {
      titleEl.textContent = title;
    }
    sheet.backdrop.setAttribute("aria-label", title);
  };

  const notifyApplied = () => {
    options.onApplied?.();
    dispatchSetupWizardApplied(doc);
  };

  const showStep1 = () => {
    renderPresetSelectionStep(
      doc,
      bodyHost,
      footerHost,
      setSheetTitle,
      drafts,
      sheet.close,
      (preset) => showStep2(preset),
    );
  };

  const showStep2 = (preset: SetupPreset) => {
    renderSetupPresetGuideStep(
      doc,
      bodyHost,
      footerHost,
      setSheetTitle,
      preset,
      getOrCreateDraft(drafts, preset),
      () => isClosed,
      showStep1,
      (values) => showStep3(preset, values),
    );
  };

  const showStep3 = (preset: SetupPreset, values: SetupPresetValues) => {
    renderSetupPresetConfirmStep(
      doc,
      bodyHost,
      footerHost,
      setSheetTitle,
      preset,
      values,
      () => showStep2(preset),
      () => {
        notifyApplied();
        sheet.close();
      },
    );
  };

  showStep1();
}

function dispatchSetupWizardApplied(doc: Document): void {
  const eventName = "zotero-aiuto-setup-wizard-applied";
  const documents = new Set<Document>([doc, Zotero.getMainWindow().document]);
  documents.forEach((targetDoc) => {
    try {
      const event = targetDoc.createEvent("Event");
      event.initEvent(eventName, true, false);
      targetDoc.dispatchEvent(event);
      targetDoc.defaultView?.dispatchEvent(event);
    } catch (error) {
      ztoolkit.log("[zotero-aiuto] 发送初始化配置完成事件失败:", error);
    }
  });
}

function createStepper(doc: Document, currentStep: WizardStep): HTMLElement {
  const steps: Array<{ num: WizardStep; label: string }> = [
    { num: 1, label: getString("setup-wizard-step-platform") },
    { num: 2, label: getString("setup-wizard-step-configure") },
    { num: 3, label: getString("setup-wizard-step-confirm") },
  ];

  const stepper = createHtmlElement(doc, "nav", {
    className: "ai-wizard-stepper",
    attributes: { "aria-label": getString("setup-wizard-clean-title") },
  });

  steps.forEach((step, index) => {
    const isDone = step.num < currentStep;
    const isActive = step.num === currentStep;
    const stepClasses = ["ai-wizard-step"];
    if (isActive) stepClasses.push("is-active");
    if (isDone) stepClasses.push("is-done");

    const indexEl = createHtmlElement(doc, "span", {
      className: "ai-wizard-step__index",
      children: isDone
        ? [createIcon("check", { size: 12, strokeWidth: 2.2, doc })]
        : [doc.createTextNode(String(step.num))],
    });

    const labelEl = createHtmlElement(doc, "span", {
      className: "ai-wizard-step__label",
      textContent: step.label,
    });

    const stepEl = createHtmlElement(doc, "div", {
      className: stepClasses.join(" "),
      attributes: isActive ? { "aria-current": "step" } : undefined,
      children: [indexEl, labelEl],
    });

    stepper.appendChild(stepEl);

    if (index < steps.length - 1) {
      stepper.appendChild(
        createHtmlElement(doc, "span", {
          className: isDone
            ? "ai-wizard-step__connector is-done"
            : "ai-wizard-step__connector",
          attributes: { "aria-hidden": "true" },
        }),
      );
    }
  });

  return stepper;
}

function renderPresetSelectionStep(
  doc: Document,
  bodyHost: HTMLElement,
  footerHost: HTMLElement,
  setTitle: (title: string) => void,
  drafts: Map<string, PresetDraft>,
  close: () => void,
  onNext: (preset: SetupPreset) => void,
): void {
  setTitle(getString("setup-wizard-clean-title"));
  bodyHost.textContent = "";
  footerHost.textContent = "";

  const selectedPreset = getSelectedSetupPreset();
  getOrCreateDraft(drafts, selectedPreset);

  bodyHost.appendChild(createStepper(doc, 1));
  bodyHost.appendChild(
    createHtmlElement(doc, "p", {
      className: "ai-wizard-subtitle",
      textContent: getString("setup-wizard-subtitle"),
    }),
  );

  const grid = createHtmlElement(doc, "div", {
    className: "ai-wizard-preset-grid",
  });
  setupPresets.forEach((preset) => {
    const card = createPresetCard(doc, preset, preset.id === selectedPreset.id);
    card.addEventListener("click", () => {
      selectedSetupPresetId = preset.id;
      renderPresetSelectionStep(
        doc,
        bodyHost,
        footerHost,
        setTitle,
        drafts,
        close,
        onNext,
      );
    });
    grid.appendChild(card);
  });
  bodyHost.appendChild(grid);

  const cancelBtn = createButton({
    label: getString("setup-wizard-cancel"),
    variant: "secondary",
    doc,
    onClick: close,
  });
  const nextBtn = createButton({
    label: getString("setup-wizard-next"),
    variant: "primary",
    doc,
    onClick: () => onNext(getSelectedSetupPreset()),
  });

  footerHost.append(cancelBtn, nextBtn);
}

function createPresetCard(
  doc: Document,
  preset: SetupPreset,
  selected: boolean,
): HTMLButtonElement {
  return createHtmlElement(doc, "button", {
    className: selected
      ? "ai-wizard-preset-card is-selected"
      : "ai-wizard-preset-card",
    attributes: {
      type: "button",
      "aria-pressed": selected ? "true" : "false",
    },
    children: [
      createHtmlElement(doc, "div", {
        className: "ai-wizard-preset-card__head",
        children: [
          createHtmlElement(doc, "span", {
            className: "ai-wizard-preset-card__title",
            textContent: preset.title,
          }),
          createHtmlElement(doc, "span", {
            className: "ai-wizard-preset-card__check",
            attributes: { "aria-hidden": "true" },
            children: selected
              ? [createIcon("check", { size: 12, strokeWidth: 2.4, doc })]
              : [],
          }),
        ],
      }),
      createHtmlElement(doc, "div", {
        className: "ai-wizard-preset-card__desc",
        textContent: preset.description,
      }),
    ],
  });
}

function renderSetupPresetGuideStep(
  doc: Document,
  bodyHost: HTMLElement,
  footerHost: HTMLElement,
  setTitle: (title: string) => void,
  preset: SetupPreset,
  draft: PresetDraft,
  isWizardClosed: () => boolean,
  onBack: () => void,
  onNext: (values: SetupPresetValues) => void,
): void {
  setTitle(preset.guideTitle);
  bodyHost.textContent = "";
  footerHost.textContent = "";

  bodyHost.appendChild(createStepper(doc, 2));
  bodyHost.appendChild(
    createHtmlElement(doc, "p", {
      className: "ai-wizard-subtitle",
      textContent: preset.guideSubtitle,
    }),
  );

  bodyHost.appendChild(createGuideList(doc, preset.guideSteps));

  // API Key field with eye / eye-off toggle button
  const keyInput = createHtmlElement(doc, "input", {
    className: "ai-input",
    attributes: {
      type: draft.showKey ? "text" : "password",
      placeholder: preset.apiKeyPlaceholder,
      autocomplete: "off",
    },
  });
  keyInput.value = draft.apiKey;
  keyInput.addEventListener("input", () => {
    draft.apiKey = keyInput.value;
  });

  const toggleKeyBtn = createButton({
    icon: draft.showKey ? "eye-off" : "eye",
    iconOnly: true,
    variant: "secondary",
    label: draft.showKey
      ? getString("setup-wizard-hide-key-label")
      : getString("setup-wizard-show-key-label"),
    doc,
  });
  const syncToggleKeyBtn = () => {
    keyInput.type = draft.showKey ? "text" : "password";
    const label = draft.showKey
      ? getString("setup-wizard-hide-key-label")
      : getString("setup-wizard-show-key-label");
    toggleKeyBtn.title = label;
    toggleKeyBtn.setAttribute("aria-label", label);
    toggleKeyBtn.textContent = "";
    toggleKeyBtn.appendChild(
      createIcon(draft.showKey ? "eye-off" : "eye", { size: 15, doc }),
    );
  };
  toggleKeyBtn.addEventListener("click", () => {
    draft.showKey = !draft.showKey;
    syncToggleKeyBtn();
  });

  const keyField = createHtmlElement(doc, "div", {
    className: "ai-wizard-field",
    children: [
      createHtmlElement(doc, "label", {
        className: "ai-wizard-field__label",
        textContent: getString("endpoint-api-key-required-label"),
      }),
      createHtmlElement(doc, "div", {
        className: "ai-wizard-key-row",
        children: [keyInput, toggleKeyBtn],
      }),
    ],
  });
  bodyHost.appendChild(keyField);

  // Model section (always visible)
  const modelInput = createHtmlElement(doc, "input", {
    className: "ai-input",
    attributes: {
      type: "text",
      placeholder: getString("setup-wizard-model-placeholder"),
    },
  });
  modelInput.value = draft.model || preset.endpoint.model;

  const modelStatus = createHtmlElement(doc, "div", {
    className: "ai-wizard-model-status",
    textContent: getString("setup-wizard-model-help"),
  });

  const pickerContainer = createHtmlElement(doc, "div", {
    className: "ai-wizard-model-picker",
  });
  pickerContainer.hidden = draft.fetchedModels.length === 0;

  const pickerCount = createHtmlElement(doc, "span", {
    className: "ai-wizard-model-picker__count",
  });

  const modelList = createHtmlElement(doc, "div", {
    className: "ai-wizard-model-list",
  });

  const renderFilteredModels = () => {
    const query = draft.modelSearchQuery.trim().toLowerCase();
    const filtered = query
      ? draft.fetchedModels.filter((m) => {
          const idMatch = m.id.toLowerCase().includes(query);
          const nameMatch = (m.name || "").toLowerCase().includes(query);
          return idMatch || nameMatch;
        })
      : draft.fetchedModels;

    pickerCount.textContent = getString("setup-wizard-model-count", {
      args: { count: filtered.length },
    });

    modelList.textContent = "";
    if (filtered.length === 0) {
      modelList.appendChild(
        createHtmlElement(doc, "div", {
          className: "ai-wizard-model-empty",
          textContent: getString("setup-wizard-model-search-empty"),
        }),
      );
      return;
    }

    const activeModelId = modelInput.value.trim();
    filtered.forEach((model) => {
      const isSelected = model.id === activeModelId;
      const metaParts: string[] = [];
      if (model.name && model.name !== model.id) metaParts.push(model.name);
      if (model.contextLength) {
        metaParts.push(`${model.contextLength.toLocaleString()} ctx`);
      }

      const optionBtn = createHtmlElement(doc, "button", {
        className: isSelected
          ? "ai-wizard-model-option is-selected"
          : "ai-wizard-model-option",
        attributes: {
          type: "button",
          "aria-pressed": isSelected ? "true" : "false",
        },
        children: [
          createHtmlElement(doc, "span", {
            className: "ai-wizard-model-option__id",
            textContent: model.id,
          }),
          metaParts.length > 0
            ? createHtmlElement(doc, "span", {
                className: "ai-wizard-model-option__meta",
                textContent: metaParts.join(" · "),
              })
            : null,
        ],
      });
      optionBtn.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        modelInput.value = model.id;
        draft.model = model.id;
        modelStatus.className = "ai-wizard-model-status is-success";
        modelStatus.textContent = getString("setup-wizard-model-selected", {
          args: { model: model.id },
        });
        renderFilteredModels();
      });
      modelList.appendChild(optionBtn);
    });
  };

  const searchHandle = createSearchInput({
    value: draft.modelSearchQuery,
    placeholder: getString("setup-wizard-model-search-placeholder"),
    doc,
    onInput: (val) => {
      draft.modelSearchQuery = val;
      renderFilteredModels();
    },
  });

  pickerContainer.append(
    createHtmlElement(doc, "div", {
      className: "ai-wizard-model-picker__toolbar",
      children: [searchHandle.container, pickerCount],
    }),
    modelList,
  );

  modelInput.addEventListener("input", () => {
    draft.model = modelInput.value;
    if (draft.fetchedModels.length > 0) {
      renderFilteredModels();
    }
  });

  if (draft.fetchedModels.length > 0) {
    modelStatus.className = "ai-wizard-model-status is-success";
    modelStatus.textContent = getString("setup-wizard-models-fetched", {
      args: { count: draft.fetchedModels.length },
    });
    renderFilteredModels();
  }

  const fetchModelsBtn = createButton({
    label: getString("setup-wizard-fetch-models"),
    icon: "refresh",
    variant: "secondary",
    doc,
  });
  fetchModelsBtn.addEventListener("click", async (event) => {
    event.preventDefault();
    event.stopPropagation();
    await fetchSetupPresetModels(
      preset,
      keyInput.value.trim(),
      modelInput,
      modelStatus,
      pickerContainer,
      fetchModelsBtn,
      draft,
      renderFilteredModels,
      isWizardClosed,
    );
  });

  const modelField = createHtmlElement(doc, "div", {
    className: "ai-wizard-field",
    children: [
      createHtmlElement(doc, "label", {
        className: "ai-wizard-field__label",
        textContent: getString("setup-wizard-model-label"),
      }),
      createHtmlElement(doc, "div", {
        className: "ai-wizard-model-row",
        children: [modelInput, fetchModelsBtn],
      }),
      modelStatus,
      pickerContainer,
    ],
  });
  bodyHost.appendChild(modelField);

  const backBtn = createButton({
    label: getString("setup-wizard-back"),
    variant: "secondary",
    doc,
    onClick: () => {
      draft.apiKey = keyInput.value;
      draft.model = modelInput.value;
      onBack();
    },
  });
  const nextBtn = createButton({
    label: getString("setup-wizard-next"),
    variant: "primary",
    doc,
    onClick: () => {
      const apiKey = keyInput.value.trim();
      draft.apiKey = keyInput.value;
      draft.model = modelInput.value.trim() || preset.endpoint.model;
      if (!apiKey) {
        keyInput.focus();
        modelStatus.className = "ai-wizard-model-status is-error";
        modelStatus.textContent = getString("setup-wizard-missing-api-key", {
          args: { provider: preset.name },
        });
        new ztoolkit.ProgressWindow(getString("setup-wizard-progress-title"), {
          closeTime: 2200,
        })
          .createLine({
            text: getString("setup-wizard-missing-api-key", {
              args: { provider: preset.name },
            }),
            type: "fail",
          })
          .show();
        return;
      }
      onNext({
        apiKey,
        model: draft.model,
      });
    },
  });

  footerHost.append(backBtn, nextBtn);
}

function renderSetupPresetConfirmStep(
  doc: Document,
  bodyHost: HTMLElement,
  footerHost: HTMLElement,
  setTitle: (title: string) => void,
  preset: SetupPreset,
  values: SetupPresetValues,
  onBack: () => void,
  onApplied: () => void,
): void {
  setTitle(getString("setup-wizard-confirm-title"));
  bodyHost.textContent = "";
  footerHost.textContent = "";

  bodyHost.appendChild(createStepper(doc, 3));
  bodyHost.appendChild(
    createHtmlElement(doc, "p", {
      className: "ai-wizard-subtitle",
      textContent: getString("setup-wizard-confirm-subtitle", {
        args: { provider: preset.name },
      }),
    }),
  );

  const changes = preset.getChanges(values);
  const table = createHtmlElement(doc, "div", {
    className: "ai-wizard-diff-table",
    children: [
      createHtmlElement(doc, "div", {
        className: "ai-wizard-diff-row ai-wizard-diff-row--head",
        children: [
          createHtmlElement(doc, "div", {
            className: "ai-wizard-diff-cell",
            textContent: getString("setup-wizard-setting-item"),
          }),
          createHtmlElement(doc, "div", {
            className: "ai-wizard-diff-cell",
            textContent: getString("setup-wizard-current-setting"),
          }),
          createHtmlElement(doc, "div", {
            className: "ai-wizard-diff-cell",
            textContent: getString("setup-wizard-new-setting"),
          }),
        ],
      }),
    ],
  });

  changes.forEach((change) => {
    table.appendChild(
      createHtmlElement(doc, "div", {
        className: "ai-wizard-diff-row",
        children: [
          createHtmlElement(doc, "div", {
            className: "ai-wizard-diff-cell ai-wizard-diff-cell--label",
            textContent: change.label,
          }),
          createHtmlElement(doc, "div", {
            className: "ai-wizard-diff-cell ai-wizard-diff-cell--before",
            textContent: change.before,
          }),
          createHtmlElement(doc, "div", {
            className: "ai-wizard-diff-cell ai-wizard-diff-cell--after",
            textContent: change.after,
          }),
        ],
      }),
    );
  });

  bodyHost.appendChild(table);

  const warningText = getString("setup-wizard-confirm-warning", {
    args: { provider: preset.name },
  });
  const warning = createNotice(escapeHtml(warningText), "warn", doc);
  bodyHost.appendChild(warning);

  const backBtn = createButton({
    label: getString("setup-wizard-back"),
    variant: "secondary",
    doc,
    onClick: onBack,
  });
  const applyBtn = createButton({
    label: getString("setup-wizard-apply"),
    variant: "primary",
    icon: "check",
    doc,
    onClick: () => {
      preset.apply(values);
      new ztoolkit.ProgressWindow(getString("setup-wizard-progress-title"), {
        closeTime: 3000,
      })
        .createLine({ text: preset.successMessage, type: "success" })
        .show();
      onApplied();
    },
  });

  footerHost.append(backBtn, applyBtn);
}

function createGuideList(
  doc: Document,
  items: Array<{ title: string; detail: string; url?: string }>,
): HTMLElement {
  const list = createHtmlElement(doc, "div", {
    className: "ai-wizard-guide-list",
  });

  items.forEach((item, index) => {
    const content = createHtmlElement(doc, "div", {
      className: "ai-wizard-guide-item__content",
      children: [
        createHtmlElement(doc, "div", {
          className: "ai-wizard-guide-item__title",
          textContent: item.title,
        }),
        createHtmlElement(doc, "div", {
          className: "ai-wizard-guide-item__detail",
          textContent: item.detail,
        }),
      ],
    });

    const row = createHtmlElement(doc, "div", {
      className: "ai-wizard-guide-item",
      children: [
        createHtmlElement(doc, "div", {
          className: "ai-wizard-guide-item__num",
          textContent: String(index + 1),
        }),
        content,
      ],
    });

    if (item.url) {
      const linkBtn = createButton({
        label: getString("setup-wizard-open-link"),
        icon: "external-link",
        variant: "subtle",
        size: "sm",
        doc,
        onClick: (event) => {
          event.preventDefault();
          event.stopPropagation();
          openExternalUrl(item.url!);
        },
      });
      row.appendChild(linkBtn);
    } else {
      row.appendChild(createHtmlElement(doc, "span"));
    }

    list.appendChild(row);
  });

  return list;
}

export function openExternalUrl(url: string): void {
  try {
    if ((Zotero as any).launchURL) {
      (Zotero as any).launchURL(url);
      return;
    }
    const win = Zotero.getMainWindow() as any;
    if (win?.ZoteroPane?.loadURI) {
      win.ZoteroPane.loadURI(url);
      return;
    }
    if (win?.openTrustedLinkIn) {
      win.openTrustedLinkIn(url, "tab");
      return;
    }
    win?.open?.(url, "_blank");
  } catch (error) {
    ztoolkit.log("[zotero-aiuto] 打开外部链接失败:", error);
    new ztoolkit.ProgressWindow("zotero-aiuto", { closeTime: 3000 })
      .createLine({
        text: getString("setup-wizard-open-link-failed", { args: { url } }),
        type: "fail",
      })
      .show();
  }
}

async function fetchSetupPresetModels(
  preset: SetupPreset,
  apiKey: string,
  modelInput: HTMLInputElement,
  status: HTMLElement,
  pickerContainer: HTMLElement,
  button: HTMLButtonElement,
  draft: PresetDraft,
  renderFilteredModels: () => void,
  isWizardClosed: () => boolean,
): Promise<void> {
  if (!apiKey) {
    status.className = "ai-wizard-model-status is-error";
    status.textContent = getString("setup-wizard-missing-api-key", {
      args: { provider: preset.name },
    });
    return;
  }

  const labelSpan = button.querySelector("span") || button;
  const previousText =
    labelSpan.textContent || getString("setup-wizard-fetch-models");
  button.disabled = true;
  labelSpan.textContent = getString("setup-wizard-fetching-models");
  status.className = "ai-wizard-model-status";
  status.textContent = getString("setup-wizard-fetching-models-status");

  try {
    const models = await LLMService.listModels(preset.endpoint.providerType, {
      apiUrl: preset.endpoint.apiUrl,
      apiKey,
      model: modelInput.value.trim() || preset.endpoint.model,
      requestTimeoutMs: 30000,
    });
    if (isWizardClosed() || !modelInput.isConnected) {
      return;
    }
    if (models.length === 0) {
      throw new Error(getString("setup-wizard-no-models"));
    }

    draft.fetchedModels = models;
    pickerContainer.hidden = false;
    renderFilteredModels();
    status.className = "ai-wizard-model-status is-success";
    status.textContent = getString("setup-wizard-models-fetched", {
      args: { count: models.length },
    });
  } catch (error: any) {
    if (isWizardClosed() || !modelInput.isConnected) {
      return;
    }
    const message = error?.message || String(error);
    status.className = "ai-wizard-model-status is-error";
    status.textContent = getString("setup-wizard-fetch-models-failed", {
      args: { message },
    });
    new ztoolkit.ProgressWindow(getString("setup-wizard-model-list-title"), {
      closeTime: 3500,
    })
      .createLine({ text: message, type: "fail" })
      .show();
  } finally {
    if (!isWizardClosed() && button.isConnected) {
      button.disabled = false;
      labelSpan.textContent = previousText;
    }
  }
}
