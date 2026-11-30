# AGY Plugin Updater (`agy-plugin-updater`)

[English](./README.en.md) | 简体中文

面向 **Google Antigravity** 社区的开源插件巡检、体检与安全更新工具，专门填补 Antigravity **仅自动更新官方 Marketplace 插件、不更新本机手动安装的第三方/自定义插件** 的空白。

- **1× 标准配额 & 0 常驻底座税**：本仓库严格**不包含**任何 `agents/*.md`、`rules/`、`hooks.json` 或 `mcp_config.json`，全部由默认 Agent 执行，绝不触发 Antigravity `>= 1.5.17` 自定义 Agent 4× 扣额，也不增加日常对话 Token 底座税。
- **零第三方运行时依赖**：基于 Node.js >= 18 纯 ESM 与内置标准库构建，兼容 macOS / Linux / Windows。
- **双形态兼容**：同时支持作为 Antigravity 原生 Plugin 挂载、通过 `npx skills add` 安装为 Skill，或在终端以 0-Token CLI 独立运行。

---

## 核心特性

1. **双层官方/Partner Marketplace 隔离（绝不误改官方插件）**
   - **对话态（Skill）**：先通过 `search_marketplace` 获取已安装官方/Partner 插件目录名，经 `--marketplace-dirs` 传入脚本，100% 跳过。
   - **离线 CLI 兜底**：自动识别旧版数字目录名（如 `-1870732469773246571`）以及官方强特征（`gstatic.com` 图标、`author: Google LLC`、`extensions.com.google.antigravity`、`auth.json`），标记为 `suspected_marketplace` 并默认跳过。
2. **精准来源分类（严格优先级）**
   `marketplace` → `suspected_marketplace` → `git_symlink` / `git_clone` → `local_repo_copy`（识别 `repo-meta.json` 的 `sourceRepoDir`） → `npm_copy`（强制以 `package.json.name` 查询 npm registry 并交叉校验 `repository` URL 防同名误判） → `github_copy` → `local_custom`。
3. **4× 风险与底座税体检（`audit`）**
   纯本地 0 网络扫描：`agents/*.md`（4× 配额风险）、`hooks.json`、`mcp_config.json` / `mcpServers`、`rules/AGENTS.md` 字节大小与 `plugin.json` JSONC 合法性。
4. **安全更新红线（`update`）**
   - 拒绝无参数全量盲更，必须显式传入插件目录名；
   - 支持 `--dry-run` 仅打印拟执行命令，不改任何文件；
   - Git 仓库仅允许 `git pull --ff-only`，遇到脏工作区、detached HEAD 或分支分叉一律拒绝；
   - 更新后自动复检 `plugin.json` 合法性并运行 `audit` 差异对比，及时捕获上游新引入的 4× Agent、Hooks、MCP 或规则膨胀。

---

## 安装方式

### 1. 原生 Antigravity Plugin 安装（推荐，软链接入）

```bash
git clone https://github.com/Yuyushu2499/agy-plugin-updater.git ~/projects/agy-plugin-updater
ln -s ~/projects/agy-plugin-updater ~/.gemini/config/plugins/agy-plugin-updater
```

Windows (PowerShell，管理员或开启开发者模式)：

```powershell
git clone https://github.com/Yuyushu2499/agy-plugin-updater.git "$HOME\projects\agy-plugin-updater"
New-Item -ItemType SymbolicLink -Path "$HOME\.gemini\config\plugins\agy-plugin-updater" -Target "$HOME\projects\agy-plugin-updater"
```

### 2. 通过 `npx skills add` 安装 Skill

```bash
npx skills add Yuyushu2499/agy-plugin-updater
```

安装后即可在 Antigravity 对话中直接说：“帮我检查并更新本机第三方插件”或“体检已装插件的 4x 风险”。

### 3. 独立 CLI（0-Token 终端运行）

```bash
# 本地克隆后直接运行
node ./scripts/cli.mjs scan

# 或全局链接 / npx 运行
npm link
agy-plugin-updater scan
```

---

## CLI 用法

所有子命令均支持 `--json`（机器可读 JSON）与默认人类可读表格输出。

| 子命令 | 网络访问 | 说明 |
| --- | --- | --- |
| `scan` | 0 网络（纯本地） | 扫描 `~/.gemini/config/plugins/`、工作区 `.agents/plugins/` 与 `plugins.json`，完成来源分类与基础体检 |
| `audit [dirs...]` | 0 网络（纯本地） | 深度体检 `agents/*.md`（4× 风险）、Hooks、MCP 与 `rules/` 字节大小 |
| `check [dirs...]` | 只读远端比对 | 执行 Git `ls-remote` / ahead-behind、npm registry 与 GitHub Releases/Tags 版本比对 |
| `update <dirs...>` | 按需拉取 | 仅更新显式指定的插件；支持 `--dry-run` 预演，更新后自动复跑 `plugin.json` 与 `audit` 校验 |
| `init-config` | 0 网络（纯本地） | 生成本地覆盖表模板（支持 `--stdout` 预览与 `--force` 覆盖） |

### 常用示例

```bash
# 1. 纯本地摸底扫描
agy-plugin-updater scan
agy-plugin-updater scan --json

# 2. 传入官方 Marketplace 目录名进行只读更新检查
agy-plugin-updater check --marketplace-dirs context7,gdrive,gmail

# 3. 体检全部插件的 4x 与底座税风险
agy-plugin-updater audit

# 4. 先预演更新命令，再安全快进指定插件
agy-plugin-updater update --dry-run my-plugin
agy-plugin-updater update my-plugin

# 5. 生成配置模板（兼容沙箱路径覆盖）
agy-plugin-updater init-config --config ./plugin-updater.json
```

---

## 本地覆盖表配置 (`plugin-updater.json`)

默认读取路径为 `~/.gemini/config/plugin-updater.json`，支持通过以下方式按优先级覆盖（兼容沙箱读写限制）：

1. 命令行参数：`--config <path>`
2. 环境变量：`AGY_PLUGIN_UPDATER_CONFIG=<path>`
3. 默认路径：`~/.gemini/config/plugin-updater.json`

配置格式支持 JSONC（注释与尾随逗号）：

```jsonc
{
  "version": 1,
  // 显式声明为官方/Partner Marketplace 的目录名（100% 跳过）
  "marketplaceDirs": ["context7"],
  // 永久忽略检查与更新的插件目录名
  "ignore": ["experimental-local-tool"],
  // 锁定版本的插件（检测到新版仅提示，拒绝自动更新）
  "pin": {
    "my-stable-plugin": "1.2.0"
  },
  // 非 Git 插件（npm_copy / local_repo_copy / github_copy）的自定义更新命令
  "customUpdateCmd": {
    "agy-tokless": "npm install -g tokless@latest"
  },
  // 精细的单插件覆盖项（优先级高于顶层简写）
  "plugins": {
    "obsidian-prism": {
      "sourceRepoDir": "~/projects/obsidian-prism",
      "customUpdateCmd": "git pull --ff-only && node scripts/install.mjs",
      "marketplace": false
    }
  }
}
```

---

## 开发与离线测试

```bash
node --test tests/*.test.mjs
```

全部单元测试均使用临时目录、本地 bare Git 仓库与离线 mock `fetch`，**不依赖外部网络**即可秒级完成全量验收。

## 许可证

[MIT](./LICENSE)
