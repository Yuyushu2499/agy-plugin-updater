---
name: plugin-updater
description: Check, audit, and safely update third-party or custom Google Antigravity plugins installed locally (git symlinks, git clones, local repo copies, npm copies, GitHub copies). Use when the user asks to check plugin updates, audit custom agents / hooks / MCP / rules bloat and plugin.json validity, or update manually installed Antigravity plugins. Never modifies official Marketplace plugins.
---

# AGY Plugin Updater (`plugin-updater`)

本 Skill **零常驻规则/Hooks/MCP 底座税**，专门用于巡检、体检与安全更新用户本机手动安装的第三方或自定义 Antigravity 插件，并在更新后自动审计自定义 Agent、Hooks、MCP、规则体积膨胀与 `plugin.json` 合法性。

> 脚本入口定位优先级：
> 1. 若全局已安装 CLI：`agy-plugin-updater`
> 2. 否则直接通过 Node 调用本插件脚本：`node "<本插件根目录>/scripts/cli.mjs"`（例如 `~/.gemini/config/plugins/agy-plugin-updater/scripts/cli.mjs`）

## 核心红线（绝不可违背）

1. **绝不修改官方/Partner Marketplace 插件**：必须先经由 `search_marketplace` 获取已安装官方目录列表并传入 `--marketplace-dirs`，与离线特征识别形成双层隔离。
2. **严禁无参数全量盲更**：执行 `update` 必须显式传入经用户确认的插件目录名。
3. **定时巡检严格只读**：若本次调用来自 `/schedule` 或用户明确要求“仅巡检/仅检查”，完成第一步与第二步后即输出精简只读报告并结束，**绝不修改任何文件，也不调用 `update`**。
4. **先预演再落盘**：每次执行真实 `update` 前，必须先运行 `update --dry-run <dirs...>` 向用户展示完整拟执行命令。
5. **不静默绕过安全保护**：脏 Git 工作区、detached HEAD、分支分叉、已 `ignore`/`pin`、疑似官方插件均默认排除在更新勾选列表之外。

---

## 标准四步工作流

### 第一步：双层官方隔离 + 只读版本检查

1. 调用 `search_marketplace`（`kind: "plugin"`，配合宽泛关键词或结合 `scan --json` 产出的目录名/插件名做定向核对），收集当前已安装的官方与 Partner Marketplace 插件目录名。
2. 将收集到的目录名通过 `--marketplace-dirs dir1,dir2,...` 传给脚本，执行只读远端比对：
   ```bash
   node "<plugin-root>/scripts/cli.mjs" check --marketplace-dirs "<csv>" --json
   ```
   - 如仅需本地 0 网络摸底或安全体检，可先运行 `scan --json` 或 `audit --json`。
   - 注意：`npm_copy` 插件会严格使用 `package.json.name` 查询 npm registry 并交叉校验 `repository` URL，若返回 `npm_repo_mismatch`，须如实向用户预警，不可强行更新。
3. **定时巡检（`/schedule`）短路出口**：
   - 若为定时巡检或只读检查请求：整理状态摘要（可更新项、底座税/配置告警项、异常项），直接输出精简 Markdown 报告并**立即结束**，禁止进入第三、四步。

### 第二步：变更日志与风险摘要

针对 `status === "update_available"` 的第三方插件：
1. 读取其远端变更信息：
   - 优先使用 `check --json` 返回的 `releaseNotes` / `releaseUrl`；
   - 若为 Git 仓库（`git_symlink` / `git_clone`），可执行只读 `git fetch --dry-run` 或借助远端 GitHub `CHANGELOG.md` / 最近提交日志了解变更；
   - 如信息不足，可用 `search_web` 检索对应仓库最新 Release 说明。
2. 重点提炼三类高价值信息（每个插件 1~3 条要点）：
   - **破坏性变更（Breaking Changes）**与配置迁移要求；
   - **扩展组件与底座税变更**：是否新增 `agents/*.md`（自定义 Agent）、`hooks.json`、`mcp_config.json` 或大幅扩充 `rules/`；
   - **安全与兼容性变更**（Node 版本、权限要求、CLI 参数变动等）。

### 第三步：展示对比表并由用户多选确认

1. 向用户输出清晰的 Markdown 对比表，至少包含列：
   `插件目录` | `来源形态` | `当前版本/提交` | `最新版本/提交` | `状态` | `风险与变更摘要`
2. 明确列出被自动跳过/不可直接勾选的插件及原因（官方/Partner 插件、`suspected_marketplace`、脏工作区、detached HEAD、分叉、已 `ignore` 或 `pin`、缺少 `customUpdateCmd` 的拷贝型插件）。
3. 若存在可更新且安全的插件，使用 `ask_question`（`is_multi_select: true`）让用户勾选本次要更新的插件目录名；若无可更新项，直接汇报“全部已是最新”并结束。

### 第四步：`--dry-run` 预演 → 执行更新 → 更新后验收与生效提示

1. 针对用户勾选的插件目录名列表 `<selected...>`，**必须先执行预演**：
   ```bash
   node "<plugin-root>/scripts/cli.mjs" update --dry-run --marketplace-dirs "<csv>" --json <selected...>
   ```
   向用户展示每个插件的 `plannedCommand` 与工作目录（`cwd`），待用户确认后再真正落盘。
2. 用户确认后执行正式更新：
   ```bash
   node "<plugin-root>/scripts/cli.mjs" update --marketplace-dirs "<csv>" --json <selected...>
   ```
   - `git_symlink` / `git_clone` 仅执行 `git pull --ff-only`，绝不自动 merge/rebase；
   - 更新完成后脚本会自动校验 `plugin.json`（JSONC 合法性）并复跑 `audit`，输出 `auditDiff`。
3. 汇报最终结果：
   - 展示每个插件的升级前后版本/SHA、`pluginJsonValid` 状态；
   - 若 `auditDiff.alerts` 非空（例如新引入 `agents/*.md` 自定义 Agent、新增 Hooks/MCP、`rules/` 膨胀或 `plugin.json` 损坏），**必须醒目提醒用户**；
   - 给出明确的**生效提示**：
     - 新增或修改的 **Skill / 脚本** 将在**下一轮对话**生效；
     - 涉及 **Hooks 或 MCP 配置** 的变更，需要**重新开启会话或重启 Antigravity** 才会生效。

---

## 本地覆盖表配置指引

用户可通过 `~/.gemini/config/plugin-updater.json`（或 `--config <path>` / `AGY_PLUGIN_UPDATER_CONFIG` 环境变量）声明 `ignore`、`pin`、`marketplaceDirs` 与 `customUpdateCmd`。
需要初始化模板时可运行：
```bash
node "<plugin-root>/scripts/cli.mjs" init-config
```
（默认沙箱无法写入 `~/.gemini/config/` 时，可加 `--stdout` 预览模板或传 `--config <可写路径>`）。
