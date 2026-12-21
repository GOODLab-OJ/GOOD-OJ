# GOOD-OJ 插件与考试模块

## 当前部署

本项目在 Hydro 源码中维护考试功能。使用 [start-dev.sh](../../start-dev.sh) 首次创建 good-oj-local 配置时，外部插件列表包含 `@hydrooj/ui-default` 和 `@hydrooj/hydrojudge`。已有配置会沿用原列表。

| 模块 | 加载入口 | 注册方式 |
| --- | --- | --- |
| 智能命题、组卷、发布、交卷任务 | [authoring.ts](../../packages/hydrooj/src/handler/authoring.ts) | 内置处理器的 `apply` 注册路由并启动草稿任务 |
| 成绩发布与查询 | [examResults.ts](../../packages/hydrooj/src/handler/examResults.ts) | 内置处理器的 `apply` |
| AI 阅卷与教师复核 | [handler/aiReview.ts](../../packages/hydrooj/src/handler/aiReview.ts)、[model/aiReview.ts](../../packages/hydrooj/src/model/aiReview.ts) | 内置处理器注册页面，内置模型注册后台任务和事件 |
| 角色分流、考场访问限制、加权成绩和试卷快照 | 用户、服务、考试和题目模型 | 跟随核心代码加载 |
| 教师与考生界面 | [ui-default/templates](../../packages/ui-default/templates) | 由 UI 插件加载 |

以上内置模块无需添加到 `addon.json`。重复注册可能导致路由、定时任务或事件处理器重复。当前改动依赖本仓库的核心权限和计分逻辑，仅安装原版 Hydro 并复制模板无法获得完整功能。

## 插件加载机制

1. [options.ts](../../packages/hydrooj/src/options.ts) 按 `HYDRO_PROFILE` 读取插件列表。本项目通常使用 `~/.hydro/profiles/good-oj-local/addon.json`。
2. [loader.ts](../../packages/hydrooj/src/loader.ts) 从每个包的 `package.json` 解析名称和目录，使用 Cordis 加载插件。
3. [worker.ts](../../packages/hydrooj/src/entry/worker.ts) 与 [common.ts](../../packages/hydrooj/src/entry/common.ts) 负责加载语言、服务、模型、内置处理器、外部插件入口及脚本。外部包可用 `service.ts`、`model.ts`、`index.ts` 或对应的 JS 文件。界面模板由 [UI 模板加载器](../../packages/ui-default/backendlib/template.ts) 读取。
4. 独立模块可从 [plugin-api.ts](../../packages/hydrooj/src/plugin-api.ts) 暴露的 `hydrooj` API 导入类型和服务，在 `apply(ctx)` 中注册路由、事件和任务。访问控制仍须在服务端执行。

## 后续扩展

建议将可独立启停的班级管理、作业、统计或外部模型适配器做成单独的工作区包。复试考生与普通学生的访问边界、评分确认规则、截止交卷和发布快照保留在核心层。若以后需要与原版 Hydro 独立升级，再逐步提取命题、阅卷界面及模型调用，迁移时同步移除原注册入口。

以下命令在仓库根目录执行。只有开发了独立包后才需要执行添加或移除操作。示例目录需要包含可解析的 `package.json` 和插件入口。变更后重启相应的 Hydro 服务。

```sh
export HYDRO_PROFILE=good-oj-local
node packages/hydrooj/bin/hydrooj.js addon list
node packages/hydrooj/bin/hydrooj.js addon add /absolute/path/to/addon
node packages/hydrooj/bin/hydrooj.js addon remove /absolute/path/to/addon
```

[addon create](../../packages/hydrooj/src/commands/addon.ts) 还会运行 `yarn init`、创建目录和用户主目录下的符号链接，并更新当前配置。脚手架创建资源目录，仍需自行编写入口文件。仅安装 Corepack 的环境需先确保 `yarn` 命令可用。
