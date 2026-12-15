# zotero-aiuto 开发指南

本项目是用 TypeScript 开发的 Zotero 文献阅读插件。默认使用简体中文沟通。

## 代码入口

| 位置                                                   | 职责                                     |
| ------------------------------------------------------ | ---------------------------------------- |
| `src/index.ts`、`src/hooks.ts`                         | 插件初始化、菜单与工具栏注册、卸载清理   |
| `src/modules/`                                         | 任务队列、附件解析、笔记生成、精读与综述 |
| `src/modules/ItemPaneSection.ts`、`src/modules/views/` | 条目侧栏、主窗口和设置页                 |
| `src/modules/llmproviders/`、`src/modules/agent/`      | 模型适配、研究助手及其工具               |
| `addon/`、`src/compatibility/`                         | 插件清单、静态资源、本地化与宿主兼容     |
| `test/`、`scripts/`                                    | 回归测试、构建和检查脚本                 |

## 开发约定

- 修改前先读相关调用链和测试。优先复用现有模块与 `src/modules/views/ui/components.ts` 中的组件。新增 Zotero API 调用前核对官方文档及版本支持。
- 插件标识从 `package.json` 的 `config` 读取。偏好设置通过 `src/utils/prefs.ts` 读写，新增设置时同步更新 `addon/prefs.js` 和 `typings/prefs.d.ts`。
- 界面文案使用 `getString()`，同步维护 `addon/locale/zh-CN/` 和 `addon/locale/en-US/`。修改笔记格式时保留旧笔记的读取能力。
- 使用独立的 Zotero 测试配置和文献库。不要提交 `.env`、密钥或 `.scaffold/` 中的构建产物。

## 开发与验证

- 首次开发运行 `npm install`，参照 `.env.example` 配置 `.env`，用 `npm start` 启动调试。
- 功能改动应补充或更新对应测试。按模块运行 `npm run test:sidebar`、`npm run test:task-queue` 或 `npm run test:agent` 等脚本。
- 代码交付前运行 `npm run build` 和 `npm run lint:check`。安装包位于 `.scaffold/build/zotero-aiuto.xpi`。
