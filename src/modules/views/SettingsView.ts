/**
 * 设置视图（单栏内容容器，由 MainWindow 统一左侧 Sidebar 驱动分类切换）
 *
 * 1. modelServices: 模型与服务
 * 2. templates: 模板管理
 * 3. automation: 自动扫描与编排
 * 4. general: 通用与数据
 * 5. about: 关于
 *
 * @file SettingsView.ts
 */

import { BaseView } from "./BaseView";
import { ModelPlatformSettingsPage } from "./settings/ModelPlatformSettingsPage";
import { TemplatesSettingsPage } from "./settings/TemplatesSettingsPage";
import { AutoScanSettingsPage } from "./settings/AutoScanSettingsPage";
import { GeneralDataSettingsPage } from "./settings/GeneralDataSettingsPage";
import { AboutPage } from "./settings/AboutPage";

export type SettingCategory =
  "modelServices" | "automation" | "general" | "templates" | "about";

interface SettingsPageLike {
  render?: () => void;
  flushPendingSave?: () => void;
  isDirty?: () => boolean;
  canLeave?: () => Promise<boolean> | boolean;
  destroy?: () => void;
}

export class SettingsView extends BaseView {
  private settingsContainer: HTMLElement | null = null;
  private currentCategory: SettingCategory = "modelServices";
  private pages: Map<SettingCategory, SettingsPageLike> = new Map();
  private renderedCategory: SettingCategory | null = null;
  private isLeavingCategory = false;
  private pendingTemplateId: string | null = null;

  constructor() {
    super("settings-view");
  }

  protected renderContent(): HTMLElement {
    const content = this.createElement("div", {
      id: "settings-content",
      className: "ai-settings-single-pane",
    });
    this.settingsContainer = content;
    return content;
  }

  public selectTemplate(templateId: string): void {
    const trimmed = templateId?.trim() || null;
    if (this.isVisible && this.renderedCategory === "templates") {
      const page = this.pages.get("templates") as
        | (SettingsPageLike & { selectTemplate?: (id: string) => void })
        | undefined;
      if (page?.selectTemplate && trimmed) {
        this.pendingTemplateId = null;
        page.selectTemplate(trimmed);
        return;
      }
    }
    this.pendingTemplateId = trimmed;
  }

  public reloadTemplatesPage(selectTemplateId?: string): void {
    if (selectTemplateId) {
      this.pendingTemplateId = selectTemplateId;
    }
    const existing = this.pages.get("templates");
    if (existing) {
      this.pages.delete("templates");
    }
    if (this.renderedCategory === "templates") {
      this.renderedCategory = null;
    }
    if (this.isVisible && this.currentCategory === "templates") {
      this.renderSettings("templates");
    }
  }

  public override async canLeave(): Promise<boolean> {
    const page = this.pages.get(this.currentCategory);
    if (page && typeof page.canLeave === "function") {
      return await page.canLeave();
    }
    return true;
  }

  /**
   * 切换设置分类（由 MainWindow 统一 Sidebar 或外部调用，内置未保存离开守卫）
   */
  public setCategory(category: SettingCategory, force: boolean = false): void {
    const changed = category !== this.currentCategory;
    if (!changed) {
      if (this.isVisible && (force || this.renderedCategory !== category)) {
        this.renderSettings(category);
        if (this.settingsContainer) {
          this.settingsContainer.scrollTop = 0;
        }
      }
      return;
    }

    const currentPage = this.pages.get(this.currentCategory);
    const needsGuard =
      !force &&
      Boolean(currentPage) &&
      typeof currentPage?.canLeave === "function" &&
      (typeof currentPage.isDirty !== "function" || currentPage.isDirty());

    if (needsGuard && currentPage?.canLeave) {
      if (this.isLeavingCategory) {
        return;
      }
      this.isLeavingCategory = true;
      void Promise.resolve(currentPage.canLeave())
        .then((allowed) => {
          if (!allowed) return;
          this.applyCategoryChange(category, force);
        })
        .finally(() => {
          this.isLeavingCategory = false;
        });
      return;
    }

    this.applyCategoryChange(category, force);
  }

  private flushAllPendingSaves(): void {
    for (const page of this.pages.values()) {
      page.flushPendingSave?.();
    }
  }

  private applyCategoryChange(
    category: SettingCategory,
    force: boolean = false,
  ): void {
    const changed = category !== this.currentCategory;
    if (changed) {
      this.flushAllPendingSaves();
      this.currentCategory = category;
    }

    if (
      this.isVisible &&
      (changed || force || this.renderedCategory !== category)
    ) {
      this.renderSettings(category);
      if (this.settingsContainer) {
        this.settingsContainer.scrollTop = 0;
      }
    }
  }

  private renderSettings(category: SettingCategory): void {
    if (!this.settingsContainer) return;
    this.flushAllPendingSaves();
    if (this.renderedCategory && this.renderedCategory !== category) {
      this.pages.get(this.renderedCategory)?.destroy?.();
    }
    this.settingsContainer.innerHTML = "";

    let page = this.pages.get(category);
    if (!page) {
      switch (category) {
        case "modelServices":
          page = new ModelPlatformSettingsPage(this.settingsContainer);
          break;
        case "templates":
          page = new TemplatesSettingsPage(this.settingsContainer);
          break;
        case "automation":
          page = new AutoScanSettingsPage(this.settingsContainer);
          break;
        case "general":
          page = new GeneralDataSettingsPage(this.settingsContainer);
          break;
        case "about":
          page = new AboutPage(this.settingsContainer);
          break;
      }
      if (page) {
        this.pages.set(category, page);
      }
    }

    if (page && typeof page.render === "function") {
      page.render();
      this.renderedCategory = category;
      if (category === "templates" && this.pendingTemplateId) {
        const target = this.pendingTemplateId;
        this.pendingTemplateId = null;
        (
          page as SettingsPageLike & { selectTemplate?: (id: string) => void }
        ).selectTemplate?.(target);
      }
    }
  }

  protected onMount(): void {
    this.applyTheme();
  }

  protected onShow(): void {
    super.onShow();
    ztoolkit.log(`[SettingsView] 视图显示 - 当前分类: ${this.currentCategory}`);
    this.renderSettings(this.currentCategory);
    this.applyTheme();
  }

  protected onHide(): void {
    super.onHide();
    this.pages.get("about")?.destroy?.();
  }

  protected onDestroy(): void {
    this.flushAllPendingSaves();
    this.isLeavingCategory = false;
    for (const page of this.pages.values()) page.destroy?.();
    this.pages.clear();
    this.pendingTemplateId = null;
    this.renderedCategory = null;
    this.settingsContainer = null;
    super.onDestroy();
  }
}
