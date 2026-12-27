import { config, license } from "../../../../package.json";
import { getString } from "../../../utils/locale";
import {
  checkForPluginUpdate,
  getInstalledAddonVersion,
  getPluginRepoLinks,
} from "../../updateChecker";
import { createButton } from "../ui/components";
import { createIcon } from "../ui/icons";
import { createHtmlElement } from "../ui/theme";

type UpdateResult = Awaited<ReturnType<typeof checkForPluginUpdate>>;
interface AboutDependencies {
  checkUpdate?: (options: {
    currentVersion: string;
    signal: AbortSignal;
  }) => Promise<UpdateResult>;
  openUrl?: (url: string, win?: Window | null) => void;
  getVersion?: () => string;
}

export function openExternalUrl(url: string, win?: Window | null): void {
  try {
    if (
      typeof Zotero !== "undefined" &&
      typeof Zotero.launchURL === "function"
    ) {
      Zotero.launchURL(url);
      return;
    }
  } catch {
    /* use window fallback */
  }
  try {
    const target =
      win || (typeof Zotero !== "undefined" ? Zotero.getMainWindow() : null);
    target?.open?.(url, "_blank", "noopener,noreferrer");
  } catch {
    /* unavailable in headless environments */
  }
}

export class AboutPage {
  private container: HTMLElement;
  private dependencies: Required<AboutDependencies>;
  private controller: AbortController | null = null;
  private generation = 0;
  private destroyed = false;

  constructor(container: HTMLElement, dependencies: AboutDependencies = {}) {
    this.container = container;
    this.dependencies = {
      checkUpdate:
        dependencies.checkUpdate ||
        ((options) => checkForPluginUpdate(options)),
      openUrl: dependencies.openUrl || openExternalUrl,
      getVersion: dependencies.getVersion || getInstalledAddonVersion,
    };
  }

  public render(): void {
    this.controller?.abort();
    this.controller = null;
    this.generation++;
    this.destroyed = false;
    const doc = this.container.ownerDocument || Zotero.getMainWindow().document;
    const win = doc.defaultView;
    this.container.textContent = "";
    const version = this.dependencies.getVersion();
    const page = createHtmlElement(doc, "div", {
      className: "ai-page ai-settings-page ai-about-page",
    });
    const hero = createHtmlElement(doc, "section", {
      className: "ai-about-hero",
    });
    hero.appendChild(
      createHtmlElement(doc, "img", {
        className: "ai-about-hero__logo",
        attributes: {
          src: `chrome://${config.addonRef}/content/icons/logo.png`,
          alt: "Aiuto",
        },
      }),
    );
    hero.appendChild(
      createHtmlElement(doc, "h2", {
        className: "ai-about-hero__name",
        textContent: "Aiuto",
      }),
    );
    const badges = createHtmlElement(doc, "div", {
      className: "ai-about-hero__badges",
    });
    badges.append(
      createHtmlElement(doc, "span", {
        className: "ai-pill ai-pill--info",
        textContent: `v${version}`,
      }),
      createHtmlElement(doc, "span", {
        className: "ai-pill",
        textContent: license,
      }),
    );
    hero.appendChild(badges);
    hero.appendChild(
      createHtmlElement(doc, "p", {
        className: "ai-about-hero__subtitle",
        textContent: getString("settings-about-subtitle"),
      }),
    );

    const updateArea = createHtmlElement(doc, "div", {
      className: "ai-about-update",
    });
    const status = createHtmlElement(doc, "div", {
      className: "ai-about-update__status",
      attributes: { role: "status", "aria-live": "polite" },
    });
    const checkButton = createButton({
      label: getString("settings-about-check-updates"),
      icon: "refresh",
      variant: "secondary",
      className: "ai-about-update__button",
      doc,
    });
    checkButton.addEventListener(
      "click",
      () => void this.checkUpdate(status, checkButton, win),
    );
    updateArea.append(checkButton, status);
    hero.appendChild(updateArea);
    page.appendChild(hero);

    const links = createHtmlElement(doc, "div", {
      className: "ai-about-links",
      attributes: {
        role: "group",
        "aria-label": getString("settings-about-links-label"),
      },
    });
    const repoLinks = getPluginRepoLinks();
    links.append(
      this.makeLinkRow(
        doc,
        "github",
        getString("settings-about-project"),
        repoLinks.displayRepoPath,
        repoLinks.repoUrl,
        win,
      ),
      this.makeLinkRow(
        doc,
        "scale",
        getString("settings-about-license"),
        license,
        repoLinks.licenseUrl,
        win,
      ),
    );
    page.appendChild(links);
    this.container.appendChild(page);
  }

  private makeLinkRow(
    doc: Document,
    icon: "github" | "scale",
    label: string,
    value: string,
    url: string,
    win?: Window | null,
  ): HTMLButtonElement {
    const button = createHtmlElement(doc, "button", {
      className: "ai-about-link",
      attributes: { type: "button", "aria-label": `${label}: ${value}` },
      children: [
        createHtmlElement(doc, "span", {
          className: "ai-about-link__icon",
          children: [createIcon(icon, { size: 19, doc })],
        }),
        createHtmlElement(doc, "span", {
          className: "ai-about-link__copy",
          children: [
            createHtmlElement(doc, "span", {
              className: "ai-about-link__label",
              textContent: label,
            }),
            createHtmlElement(doc, "span", {
              className: "ai-about-link__value",
              textContent: value,
            }),
          ],
        }),
        createIcon("external-link", {
          size: 15,
          className: "ai-about-link__external",
          doc,
        }),
      ],
    });
    button.addEventListener("click", () => this.dependencies.openUrl(url, win));
    return button;
  }

  private async checkUpdate(
    status: HTMLElement,
    button: HTMLButtonElement,
    win?: Window | null,
  ): Promise<void> {
    if (this.controller || this.destroyed) return;
    const controller = new AbortController();
    this.controller = controller;
    const generation = ++this.generation;
    const doc =
      status.ownerDocument ||
      this.container.ownerDocument ||
      Zotero.getMainWindow().document;
    button.disabled = true;
    button.classList.add("is-checking");
    button.querySelector(".ai-icon")?.classList.add("ai-about-spin");
    status.textContent = getString("settings-about-checking");
    status.className = "ai-about-update__status is-checking";
    const valid = () =>
      !this.destroyed &&
      generation === this.generation &&
      this.container.isConnected;
    try {
      const result = await this.dependencies.checkUpdate({
        currentVersion: this.dependencies.getVersion(),
        signal: controller.signal,
      });
      if (!valid()) return;
      status.textContent = "";
      if (result.status === "up-to-date") {
        status.classList.add("is-success");
        status.append(
          createIcon("check-circle", { size: 15, doc: doc }),
          doc.createTextNode(
            getString("settings-about-up-to-date", {
              args: { version: result.currentVersion },
            }),
          ),
        );
      } else {
        status.classList.add("is-update");
        status.append(
          doc.createTextNode(
            getString("settings-about-update-available", {
              args: { version: result.latestVersion },
            }),
          ),
        );
        const release = createButton({
          label: getString("settings-about-open-release"),
          icon: "external-link",
          size: "sm",
          doc: doc,
          onClick: () => this.dependencies.openUrl(result.releaseUrl, win),
        });
        status.appendChild(release);
      }
    } catch (error) {
      if (!valid() || controller.signal.aborted) return;
      status.textContent = getString("settings-about-update-failed");
      status.className = "ai-about-update__status is-error";
    } finally {
      if (valid()) {
        button.disabled = false;
        button.classList.remove("is-checking");
        button.querySelector(".ai-icon")?.classList.remove("ai-about-spin");
        this.controller = null;
      }
    }
  }

  public destroy(): void {
    this.destroyed = true;
    this.generation++;
    this.controller?.abort();
    this.controller = null;
  }
}
