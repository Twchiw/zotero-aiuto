/**
 * 设置视图（单栏内容容器，由 MainWindow 统一左侧 Sidebar 驱动分类切换）
 *
 * 1. modelPlatform: 模型与端点
 * 2. api: 全局与解析
 * 3. templates: 模板管理
 * 4. autoScan: 自动扫描与编排
 * 5. generalData: 通用与数据
 * 6. about: 关于
 *
 * @file SettingsView.ts
 */

import { BaseView } from "./BaseView";
import { ModelPlatformSettingsPage } from "./settings/ModelPlatformSettingsPage";
import { ApiSettingsPage } from "./settings/ApiSettingsPage";
import { TemplatesSettingsPage } from "./settings/TemplatesSettingsPage";
import { AutoScanSettingsPage } from "./settings/AutoScanSettingsPage";
import { GeneralDataSettingsPage } from "./settings/GeneralDataSettingsPage";
import { AboutPage } from "./settings/AboutPage";

export type SettingCategory =
  | "modelServices"
  | "automation"
  | "general"
  | "templates"
  | "about"
  | "modelPlatform"
  | "api"
  | "autoScan"
  | "generalData";

interface SettingsPageLike {
  render?: () => void;
  flushPendingSave?: () => void;
  isDirty?: () => boolean;
  canLeave?: () => Promise<boolean> | boolean;
}

function normalizeCategory(category: SettingCategory): SettingCategory {
  if (category === "modelPlatform") return "modelServices";
  if (category === "autoScan") return "automation";
  if (category === "generalData") return "general";
  return category;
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

  public getCategory(): SettingCategory {
    return this.currentCategory;
  }

  public getSelectedTemplateId(): string | null {
    return this.pendingTemplateId;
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
    const normalized = normalizeCategory(category);
    const changed = normalized !== this.currentCategory;
    if (!changed) {
      if (this.isVisible && (force || this.renderedCategory !== normalized)) {
        this.renderSettings(normalized);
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
          this.applyCategoryChange(normalized, force);
        })
        .finally(() => {
          this.isLeavingCategory = false;
        });
      return;
    }

    this.applyCategoryChange(normalized, force);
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
    const normalized = normalizeCategory(category);
    const changed = normalized !== this.currentCategory;
    if (changed) {
      this.flushAllPendingSaves();
      this.currentCategory = normalized;
    }

    if (
      this.isVisible &&
      (changed || force || this.renderedCategory !== normalized)
    ) {
      this.renderSettings(normalized);
      if (this.settingsContainer) {
        this.settingsContainer.scrollTop = 0;
      }
    }
  }

  private renderSettings(category: SettingCategory): void {
    if (!this.settingsContainer) return;
    const normalized = normalizeCategory(category);
    this.flushAllPendingSaves();
    this.settingsContainer.innerHTML = "";

    let page = this.pages.get(normalized);
    if (!page) {
      switch (normalized) {
        case "modelServices":
          page = new ModelPlatformSettingsPage(this.settingsContainer);
          break;
        case "api":
          page = new ApiSettingsPage(this.settingsContainer);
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
        this.pages.set(normalized, page);
      }
    }

    if (page && typeof page.render === "function") {
      page.render();
      this.renderedCategory = normalized;
      if (normalized === "templates" && this.pendingTemplateId) {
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

  protected onDestroy(): void {
    this.flushAllPendingSaves();
    this.isLeavingCategory = false;
    this.pages.clear();
    this.pendingTemplateId = null;
    this.renderedCategory = null;
    this.settingsContainer = null;
    super.onDestroy();
  }
}
