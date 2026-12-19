/**
 * 设置视图（6 页重组版）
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
import { getString } from "../../utils/locale";
import { ModelPlatformSettingsPage } from "./settings/ModelPlatformSettingsPage";
import { ApiSettingsPage } from "./settings/ApiSettingsPage";
import { TemplatesSettingsPage } from "./settings/TemplatesSettingsPage";
import { AutoScanSettingsPage } from "./settings/AutoScanSettingsPage";
import { GeneralDataSettingsPage } from "./settings/GeneralDataSettingsPage";
import { AboutPage } from "./settings/AboutPage";
import {
  createSettingsScaffold,
  type SettingsNavDescriptor,
  type SettingsScaffoldRefs,
} from "./layout/windowScaffold";

type SettingCategory =
  "modelPlatform" | "api" | "templates" | "autoScan" | "generalData" | "about";

export class SettingsView extends BaseView {
  private settingsContainer: HTMLElement | null = null;
  private currentCategory: SettingCategory = "modelPlatform";
  private pages: Map<SettingCategory, any> = new Map();
  private scaffold: SettingsScaffoldRefs<SettingCategory> | null = null;

  constructor() {
    super("settings-view");
  }

  protected renderContent(): HTMLElement {
    return this.createElement("div", {
      styles: {
        width: "100%",
        height: "100%",
        minHeight: "0",
        overflow: "hidden",
        position: "relative",
        backgroundColor: "var(--ai-bg)",
      },
    });
  }

  private ensureScaffold(): void {
    if (this.scaffold || !this.container) {
      return;
    }

    const categories: Array<SettingsNavDescriptor<SettingCategory>> = [
      { id: "modelPlatform", label: getString("settings-nav-model-platform") },
      { id: "api", label: getString("settings-nav-api") },
      { id: "templates", label: getString("settings-nav-templates") },
      { id: "autoScan", label: getString("settings-nav-autoscan") },
      { id: "generalData", label: getString("settings-nav-general-data") },
      { id: "about", label: getString("settings-nav-about") },
    ];
    this.scaffold = createSettingsScaffold(
      this.container,
      categories,
      (category) => {
        this.switchCategory(category);
      },
    );
    this.settingsContainer = this.scaffold.settingsContent;
    this.scaffold.setActiveCategory(this.currentCategory);
  }

  private switchCategory(category: SettingCategory): void {
    if (category === this.currentCategory) {
      return;
    }

    this.currentCategory = category;
    this.scaffold?.setActiveCategory(category);
    this.renderSettings(category);
    this.scaffold?.scrollSettingsTop();
  }

  private renderSettings(category: SettingCategory): void {
    if (!this.settingsContainer) return;
    this.pages.get("api")?.flushPendingSave();
    this.settingsContainer.innerHTML = "";

    let page = this.pages.get(category);
    if (!page) {
      switch (category) {
        case "modelPlatform":
          page = new ModelPlatformSettingsPage(this.settingsContainer);
          break;
        case "api":
          page = new ApiSettingsPage(this.settingsContainer);
          break;
        case "templates":
          page = new TemplatesSettingsPage(this.settingsContainer);
          break;
        case "autoScan":
          page = new AutoScanSettingsPage(this.settingsContainer);
          break;
        case "generalData":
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
    }
  }

  protected onMount(): void {
    this.applyTheme();
  }

  protected onShow(): void {
    super.onShow();
    ztoolkit.log(`[SettingsView] 视图显示 - 当前分类: ${this.currentCategory}`);
    this.ensureScaffold();
    this.renderSettings(this.currentCategory);
    this.applyTheme();
  }

  protected onDestroy(): void {
    this.pages.get("api")?.flushPendingSave();
    this.pages.clear();
    this.scaffold = null;
    this.settingsContainer = null;
    super.onDestroy();
  }
}
