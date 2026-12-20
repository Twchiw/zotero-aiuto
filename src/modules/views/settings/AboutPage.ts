/**
 * 关于页面（macOS Sequoia 设计系统）
 */

import { author, config, repository, version } from "../../../../package.json";
import { getString } from "../../../utils/locale";
import { createInsetGroup, createSettingRow } from "../ui/components";
import { createIcon, type IconName } from "../ui/icons";
import { createHtmlElement } from "../ui/theme";

function openExternalUrl(url: string, win?: Window | null): void {
  try {
    if (
      typeof Zotero !== "undefined" &&
      typeof Zotero.launchURL === "function"
    ) {
      Zotero.launchURL(url);
      return;
    }
  } catch {
    // Fallback below
  }
  try {
    const targetWin =
      win || (typeof Zotero !== "undefined" ? Zotero.getMainWindow() : null);
    targetWin?.open?.(url, "_blank", "noopener,noreferrer");
  } catch {
    // Ignore if unavailable in headless test
  }
}

export class AboutPage {
  private container: HTMLElement;

  constructor(container: HTMLElement) {
    this.container = container;
  }

  public render(): void {
    const doc = this.container.ownerDocument || Zotero.getMainWindow().document;
    const win = doc.defaultView;
    this.container.textContent = "";

    const appVersion = version || "1.0.0";
    const repoUrl =
      repository?.url?.replace(/^git\+/, "").replace(/\.git$/, "") ||
      "https://github.com/Twchiw/zotero-aiuto";

    const isEmbeddedModal =
      this.container.classList?.contains("ai-about-modal-host") ?? false;

    const header = isEmbeddedModal
      ? null
      : createHtmlElement(doc, "header", {
          className: "ai-page__header",
          children: [
            createHtmlElement(doc, "div", {
              className: "ai-page__header-main",
              children: [
                createHtmlElement(doc, "h2", {
                  className: "ai-page__title",
                  textContent: getString("settings-about-clean-title"),
                }),
                createHtmlElement(doc, "p", {
                  className: "ai-page__subtitle",
                  textContent: getString("settings-about-subtitle"),
                }),
              ],
            }),
          ],
        });

    const body = createHtmlElement(doc, "div", {
      className: "ai-page__body",
    });

    // 1. 顶部 App 身份卡
    const hero = createHtmlElement(doc, "section", {
      className: "ai-about-hero",
      children: [
        createHtmlElement(doc, "img", {
          className: "ai-about-hero__logo",
          attributes: {
            src: `chrome://${config.addonRef}/content/icons/logo.png`,
            alt: config.addonName,
          },
        }),
        createHtmlElement(doc, "div", {
          className: "ai-about-hero__title-row",
          children: [
            createHtmlElement(doc, "h3", {
              className: "ai-about-hero__name",
              textContent: config.addonName,
            }),
            createHtmlElement(doc, "span", {
              className: "ai-pill ai-pill--info",
              textContent: getString("settings-about-version-pill", {
                args: { version: appVersion },
              }),
            }),
          ],
        }),
        createHtmlElement(doc, "p", {
          className: "ai-about-hero__slogan",
          children: [
            createIcon("sparkles", { size: 14, doc }),
            createHtmlElement(doc, "span", {
              textContent: getString("settings-about-slogan"),
            }),
          ],
        }),
      ],
    });
    body.appendChild(hero);

    // 2. 项目简介
    const introGroup = createInsetGroup({
      title: getString("settings-about-intro-title"),
      doc,
    });
    const introContent = createHtmlElement(doc, "div", {
      className: "ai-about-intro",
      children: [
        createHtmlElement(doc, "blockquote", {
          className: "ai-about-intro__quote",
          children: [
            createHtmlElement(doc, "p", {
              textContent: getString("settings-about-quote-line-1"),
            }),
            createHtmlElement(doc, "p", {
              textContent: getString("settings-about-quote-line-2"),
            }),
          ],
        }),
        createHtmlElement(doc, "p", {
          textContent: getString("settings-about-intro-line-1"),
        }),
        createHtmlElement(doc, "p", {
          textContent: getString("settings-about-intro-line-2"),
        }),
        createHtmlElement(doc, "p", {
          children: [
            createHtmlElement(doc, "span", {
              textContent: `${getString("settings-about-intro-line-3-prefix")} `,
            }),
            createHtmlElement(doc, "strong", {
              textContent: config.addonName,
            }),
            createHtmlElement(doc, "span", {
              textContent: ` ${getString("settings-about-intro-line-3-suffix")}`,
            }),
          ],
        }),
        createHtmlElement(doc, "p", {
          textContent: getString("settings-about-intro-line-4"),
        }),
        createHtmlElement(doc, "p", {
          textContent: getString("settings-about-intro-line-5"),
        }),
        createHtmlElement(doc, "p", {
          textContent: getString("settings-about-intro-line-6"),
        }),
      ],
    });
    introGroup.card.appendChild(introContent);
    body.appendChild(introGroup.root);

    // 3. 核心功能 2x2 网格
    const featuresSection = createHtmlElement(doc, "section", {
      className: "ai-group",
      children: [
        createHtmlElement(doc, "div", {
          className: "ai-group__header",
          children: [
            createHtmlElement(doc, "h3", {
              className: "ai-group__title",
              textContent: getString("settings-about-features-title"),
            }),
          ],
        }),
      ],
    });

    const features: Array<{ icon: IconName; title: string; desc: string }> = [
      {
        icon: "autoscan",
        title: getString("settings-about-feature-auto-scan-title"),
        desc: getString("settings-about-feature-auto-scan-desc"),
      },
      {
        icon: "file-text",
        title: getString("settings-about-feature-deep-analysis-title"),
        desc: getString("settings-about-feature-deep-analysis-desc"),
      },
      {
        icon: "layers",
        title: getString("settings-about-feature-context-menu-title"),
        desc: getString("settings-about-feature-context-menu-desc"),
      },
      {
        icon: "sparkles",
        title: getString("settings-about-feature-lossless-reading-title"),
        desc: getString("settings-about-feature-lossless-reading-desc"),
      },
    ];

    const grid = createHtmlElement(doc, "div", {
      className: "ai-about-features-grid",
    });
    for (const feature of features) {
      grid.appendChild(
        createHtmlElement(doc, "article", {
          className: "ai-about-feature-card",
          children: [
            createHtmlElement(doc, "div", {
              className: "ai-about-feature-card__icon",
              children: [createIcon(feature.icon, { size: 17, doc })],
            }),
            createHtmlElement(doc, "h4", {
              className: "ai-about-feature-card__title",
              textContent: feature.title,
            }),
            createHtmlElement(doc, "p", {
              className: "ai-about-feature-card__desc",
              textContent: feature.desc,
            }),
          ],
        }),
      );
    }
    featuresSection.appendChild(grid);
    body.appendChild(featuresSection);

    // 4. 项目信息
    const infoGroup = createInsetGroup({
      title: getString("settings-about-info-title"),
      doc,
    });

    infoGroup.appendRow(
      createSettingRow({
        label: getString("settings-about-info-name"),
        control: createHtmlElement(doc, "span", {
          className: "ai-about-info-value",
          textContent: config.addonName,
        }),
        doc,
      }),
    );
    infoGroup.appendRow(
      createSettingRow({
        label: getString("settings-about-info-version"),
        control: createHtmlElement(doc, "span", {
          className: "ai-about-info-value",
          textContent: appVersion,
        }),
        doc,
      }),
    );
    infoGroup.appendRow(
      createSettingRow({
        label: getString("settings-about-info-author"),
        control: createHtmlElement(doc, "span", {
          className: "ai-about-info-value",
          textContent: author,
        }),
        doc,
      }),
    );

    const makeExternalLinkButton = (url: string) => {
      const btn = createHtmlElement(doc, "button", {
        className: "ai-about-link-btn",
        title: getString("settings-about-open-link-title"),
        attributes: { type: "button" },
        children: [
          createHtmlElement(doc, "span", { textContent: url }),
          createIcon("external-link", { size: 13, doc }),
        ],
      });
      btn.addEventListener("click", () => openExternalUrl(url, win));
      return btn;
    };

    infoGroup.appendRow(
      createSettingRow({
        label: getString("settings-about-github-label"),
        control: makeExternalLinkButton(repoUrl),
        doc,
      }),
    );
    infoGroup.appendRow(
      createSettingRow({
        label: getString("settings-about-info-feedback"),
        control: makeExternalLinkButton(`${repoUrl}/issues`),
        doc,
      }),
    );

    body.appendChild(infoGroup.root);

    const page = createHtmlElement(doc, "div", {
      className: isEmbeddedModal
        ? "ai-page ai-settings-page ai-about-page--modal"
        : "ai-page ai-settings-page",
      children: header ? [header, body] : [body],
    });
    this.container.appendChild(page);
  }
}
