# GOOD-OJ 插件与考试模块

## AI 命题插件

| 工作区包 | 职责 |
| --- | --- |
| [goodoj-ai-core](../../packages/goodoj-ai-core/index.ts) | 提供内部服务 `goodojAI`，处理模型配置、代理、Responses 请求和结构化输出校验。仅公开配置是否可用及调用方法 |
| [goodoj-ai-authoring](../../packages/goodoj-ai-authoring/index.ts) | 依赖 `goodojAI`，注册题面建议、用例核验、题包转换路由，提供 `goodojAuthoring` 服务处理描述填表、智能选题和换题 |

这两个包随 GOOD-OJ 的源码工作区使用，依赖 [GOOD-OJ 组卷扩展接口](../../packages/hydrooj/authoring.ts)。尚未在原版 Hydro 上验证。命题服务与 AI 判题共用同一套 `ai.env`、`DEEPSEEK_API_KEY` 配置（未配置时兼容 `OPENAI_API_KEY`），密钥仅放在服务端。AI 辅助判题由原有模块负责，两个命题插件均不管理阅卷。

[启动脚本](../../start-dev.sh) 在首次创建 good-oj-local 配置时会注册 UI、判题和上述两个插件。已有的插件列表会保留。在项目根目录执行下列命令可以给已有部署添加命题功能。更新代码后先运行依赖安装，使工作区包能被解析。

```sh
corepack yarn@4.18.1 install
export HYDRO_PROFILE=good-oj-local
node packages/hydrooj/bin/hydrooj.js addon add goodoj-ai-core
node packages/hydrooj/bin/hydrooj.js addon add goodoj-ai-authoring
node packages/hydrooj/bin/hydrooj.js addon list
```

停用时按相反顺序移除注册，随后重启服务。只停用命题功能时可保留模型服务。

```sh
export HYDRO_PROFILE=good-oj-local
node packages/hydrooj/bin/hydrooj.js addon remove goodoj-ai-authoring
node packages/hydrooj/bin/hydrooj.js addon remove goodoj-ai-core
```

每次改变注册后重启 Hydro。本机使用 `systemctl --user restart good-oj-dev`。启用时可从教师端进入题目编辑、`/problem/convert` 和 `/paper`。停用后题目完善与转换入口隐藏，原有题目、试卷、参考程序数据保留。组卷页仍支持手动、随机、历史版本、保存和发布。自动交卷保持原来的启动路径。

## 插件加载机制

1. [options.ts](../../packages/hydrooj/src/options.ts) 按 `HYDRO_PROFILE` 读取插件列表。本项目通常使用 `~/.hydro/profiles/good-oj-local/addon.json`。
2. [loader.ts](../../packages/hydrooj/src/loader.ts) 从每个包的 `package.json` 解析名称和目录，使用 Cordis 加载插件。
3. [worker.ts](../../packages/hydrooj/src/entry/worker.ts) 与 [common.ts](../../packages/hydrooj/src/entry/common.ts) 负责加载语言、服务、模型、内置处理器、外部插件入口及脚本。外部包可用 `service.ts`、`model.ts`、`index.ts` 或对应的 JS 文件。界面模板由 [UI 模板加载器](../../packages/ui-default/backendlib/template.ts) 读取。
4. 独立模块可从 [plugin-api.ts](../../packages/hydrooj/src/plugin-api.ts) 暴露的 `hydrooj` API 导入类型和服务，在 `apply(ctx)` 中注册路由、事件和任务。访问控制仍须在服务端执行。
