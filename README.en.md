# AGY Plugin Updater (`agy-plugin-updater`)

English | [简体中文](./README.md)

An open-source checker, auditor, and safe updater for **Google Antigravity** third-party and custom locally installed plugins — filling the gap where Antigravity auto-updates official Marketplace plugins but leaves manually installed plugins unmanaged.

- **1× Standard Quota & Zero Resident Base Tax**: This repository strictly contains **no** `agents/*.md`, `rules/`, `hooks.json`, or `mcp_config.json`. Everything runs on the default Agent at 1× quota (avoiding the 4× custom-agent multiplier in Antigravity `>= 1.5.17`) with zero persistent token overhead.
- **Zero Runtime Dependencies**: Pure ESM built for Node.js >= 18 using only built-in Node modules. Verified on **macOS**; Linux and Windows are designed for cross-platform compatibility (untested on real machines yet).
- **Dual-Form Distribution**: Mount natively as an Antigravity Plugin, install as a Skill via `npx skills add`, or run standalone from your terminal at 0 tokens.

---

## Key Features

1. **Two-Layer Official / Partner Marketplace Isolation**
   - **Interactive Skill mode**: Queries `search_marketplace` first to collect installed official/Partner directory names and passes them via `--marketplace-dirs` so they are skipped 100% of the time.
   - **Offline CLI fallback**: Flags legacy numeric catalog directories (e.g. `-1870732469773246571`) and strong official signatures (`gstatic.com` logo, `author: Google LLC`, `extensions.com.google.antigravity`, `auth.json`) as `suspected_marketplace` and skips them by default.
2. **Strict Source Classification Priority**
   `marketplace` → `suspected_marketplace` → `git_symlink` / `git_clone` → `local_repo_copy` (via `repo-meta.json` `sourceRepoDir`) → `npm_copy` (queries npm registry strictly by `package.json.name` and cross-checks `repository` URL to prevent false matches with unrelated packages) → `github_copy` → `local_custom`.
3. **Security & Base-Tax Audit (`audit`)**
   Pure local, zero-network inspection of `agents/*.md` (4× quota risk), `hooks.json`, `mcp_config.json` / `mcpServers`, `rules/AGENTS.md` byte size, and `plugin.json` JSONC validity.
4. **Safe Update Guardrails (`update`)**
   - Refuses blind bulk updates with no arguments — explicit plugin directory names are required.
   - Supports `--dry-run` to preview planned commands without mutating files.
   - Git updates strictly use `git pull --ff-only`; dirty worktrees, detached HEADs, and diverged branches are refused.
   - Automatically validates `plugin.json` (JSONC) and diffs `audit` before/after each update to catch newly introduced 4× agents, Hooks, MCP servers, or rules bloat.

---

## Installation

### 1. Native Antigravity Plugin (Recommended)

**macOS (verified) / Linux (theoretically compatible)** — mount via symlink so repo updates stay in sync:

```bash
git clone https://github.com/Yuyushu2499/agy-plugin-updater.git ~/projects/agy-plugin-updater
ln -s ~/projects/agy-plugin-updater ~/.gemini/config/plugins/agy-plugin-updater
```

**Windows (theoretically compatible, not yet tested on a real Windows machine)** — clone directly into the plugins directory to avoid symlink privilege requirements:

```powershell
git clone https://github.com/Yuyushu2499/agy-plugin-updater.git "$HOME\.gemini\config\plugins\agy-plugin-updater"
```

### 2. Install Skill via `npx skills add`

```bash
npx skills add Yuyushu2499/agy-plugin-updater
```

### 3. Standalone 0-Token CLI

```bash
node ./scripts/cli.mjs scan

# Or link globally
npm link
agy-plugin-updater scan
```

---

## CLI Reference

Every subcommand supports `--json` for machine-readable output alongside human-readable tables.

| Command | Network | Description |
| --- | --- | --- |
| `scan` | Offline (0 network) | Scan `~/.gemini/config/plugins/`, workspace `.agents/plugins/`, and `plugins.json` with source classification |
| `audit [dirs...]` | Offline (0 network) | Inspect 4× risk (`agents/*.md`), Hooks, MCP servers, and `rules/` byte size |
| `check [dirs...]` | Read-only remote | Compare versions via Git `ls-remote`/ahead-behind, npm registry, and GitHub Releases/Tags |
| `update <dirs...>` | Pull / custom cmd | Safely update explicitly named plugins (`--dry-run` supported) with post-update `plugin.json` & `audit` diff verification |
| `init-config` | Offline (0 network) | Generate starter `plugin-updater.json` (`--stdout`, `--force`) |

### Examples

```bash
# Local 0-network scan
agy-plugin-updater scan --json

# Read-only update check skipping known Marketplace dirs
agy-plugin-updater check --marketplace-dirs context7,gdrive,gmail

# Audit 4x quota and base-tax risks
agy-plugin-updater audit

# Preview then apply a safe fast-forward update
agy-plugin-updater update --dry-run my-plugin
agy-plugin-updater update my-plugin
```

---

## Local Override Config (`plugin-updater.json`)

Resolved in priority order (sandbox-friendly):
1. `--config <path>` CLI flag
2. `AGY_PLUGIN_UPDATER_CONFIG` environment variable
3. Default `~/.gemini/config/plugin-updater.json`

Supports JSONC (comments and trailing commas):

```jsonc
{
  "version": 1,
  "marketplaceDirs": ["context7"],
  "ignore": ["experimental-local-tool"],
  "pin": {
    "my-stable-plugin": "1.2.0"
  },
  "customUpdateCmd": {
    "agy-tokless": "npm install -g tokless@latest"
  },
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

## Testing

```bash
node --test tests/*.test.mjs
```

All unit tests run 100% offline using temporary directories, local bare Git repositories, and mocked `fetch`.

## License

[MIT](./LICENSE)
