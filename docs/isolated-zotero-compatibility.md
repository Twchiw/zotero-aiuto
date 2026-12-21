# Zotero 宿主支持边界

插件当前面向本机 Zotero 11（11.0-beta.14）和 Gecko 153 构建。安装清单、打包目标和启动入口均按这一宿主版本收敛，不再维护其他 Zotero 主版本的分支、资源树或降级路径。

## 当前运行约束

- `addon/manifest.json` 将最低版本固定为本机版本，最高版本使用 Zotero 11 系列。
- 构建目标为 Firefox/Gecko 153，运行时使用 Zotero 11 原生的脚本加载、EPUB、文件和集合 API。
- PDF、EPUB、模板任务、自动扫描和状态列都直接走当前宿主 API。
- 兼容性验证以当前本机安装和独立测试配置为准，构建前运行 `npm run test:i18n`、模块回归测试、`npm run build` 与 `npm run lint:check`。

## 维护原则

新增宿主 API 调用前先核对 Zotero 11 类型和实际行为。若本机版本发生升级，先更新版本边界与测试，再调整实现。旧宿主的安装清单、polyfill、JSM 回退、旧文件路径 staging 和旧 UI 适配器不属于当前产品范围。
