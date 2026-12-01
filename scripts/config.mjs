import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 展开路径前缀中的 `~`，兼容 macOS / Linux / Windows。
 *
 * @param {string | null | undefined} inputPath 原始路径
 * @returns {string} 规范化后的绝对或相对路径
 */
export function expandHomePath(inputPath) {
  if (!inputPath || typeof inputPath !== 'string') return '';
  if (inputPath === '~') return os.homedir();
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

/**
 * 比较两个文件系统路径是否指向同一位置。
 * Windows 下 `git rev-parse` 与 `fs.realpathSync` 可能出现斜杠或盘符大小写差异（如 `c:/` 与 `C:\`），
 * 因此在 `win32` 平台统一规范化分隔符并忽略大小写。
 *
 * @param {string | null | undefined} pathA 路径 A
 * @param {string | null | undefined} pathB 路径 B
 * @param {NodeJS.Platform} [platform] 目标平台（默认当前平台，便于单测注入）
 * @returns {boolean} 是否为同一路径
 */
export function isSameFsPath(pathA, pathB, platform = process.platform) {
  if (!pathA || !pathB) return false;
  if (platform === 'win32') {
    const norm = (p) => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
    return norm(pathA) === norm(pathB);
  }
  return path.resolve(pathA) === path.resolve(pathB);
}

/**
 * 解析带注释与尾随逗号的 JSONC 文本。
 * Antigravity 的 `plugin.json` / `plugins.json` 与用户手写配置常见注释及尾逗号，
 * 必须用字符级状态机剔除，避免误伤字符串字面量中的 `https://` 或逗号。
 *
 * @param {string} rawText JSONC 原文
 * @returns {unknown} 解析后的 JavaScript 值
 */
export function parseJsonc(rawText) {
  const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;

  // 第一步：剔除字符串外部的 // 与 /* */ 注释，保留换行符以便定位报错行号
  let withoutComments = '';
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];

    if (inString) {
      withoutComments += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      withoutComments += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') {
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] === '\n') withoutComments += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }

    withoutComments += ch;
    i += 1;
  }

  // 第二步：剔除字符串外部紧邻 `}` 或 `]` 的尾随逗号
  let cleaned = '';
  inString = false;
  escaped = false;

  for (let idx = 0; idx < withoutComments.length; idx += 1) {
    const ch = withoutComments[idx];
    if (inString) {
      cleaned += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }

    if (ch === ',') {
      let lookahead = idx + 1;
      while (lookahead < withoutComments.length && /\s/.test(withoutComments[lookahead])) {
        lookahead += 1;
      }
      const nextToken = withoutComments[lookahead];
      if (nextToken === '}' || nextToken === ']') {
        continue;
      }
    }

    cleaned += ch;
  }

  return JSON.parse(cleaned);
}

/**
 * 容错读取 JSON / JSONC 文件，返回统一结构而非直接抛出异常。
 *
 * @param {string} filePath 文件绝对路径
 * @returns {{ exists: boolean, ok: boolean, data: any, error: string | null }} 读取结果
 */
export function readJsoncFile(filePath) {
  if (!fs.existsSync(filePath)) {
    return { exists: false, ok: false, data: null, error: null };
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const data = parseJsonc(raw);
    return { exists: true, ok: true, data, error: null };
  } catch (err) {
    return {
      exists: true,
      ok: false,
      data: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * 从字符串或 `{ url }` 对象中提取并规范化 Git 仓库标识，用于跨源比对（如 npm 与本地仓库校验）。
 * 统一输出形如 `github.com/owner/repo` 的小写字符串；无法识别为 URL 时返回 `null`。
 *
 * @param {unknown} repoField `package.json` 或 `plugin.json` 的 `repository` / `homepage` 字段
 * @returns {string | null} 规范化仓库标识
 */
export function normalizeRepoUrl(repoField) {
  let raw = '';
  if (typeof repoField === 'string') {
    raw = repoField.trim();
  } else if (repoField && typeof repoField === 'object' && typeof repoField.url === 'string') {
    raw = repoField.url.trim();
  }
  if (!raw) return null;

  // 兼容 npm 简写格式：github:owner/repo 或 owner/repo
  if (/^github:/i.test(raw)) {
    raw = `https://github.com/${raw.replace(/^github:/i, '')}`;
  } else if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(raw)) {
    raw = `https://github.com/${raw}`;
  }

  // 兼容 git@github.com:owner/repo.git 与 git+ssh://git@github.com/owner/repo.git
  raw = raw.replace(/^git\+/, '');
  const scpMatch = raw.match(/^(?:ssh:\/\/)?[^@/\s]+@([^:/\s]+)[:/](.+)$/);
  if (scpMatch) {
    raw = `https://${scpMatch[1]}/${scpMatch[2]}`;
  }

  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    let pathname = parsed.pathname.replace(/\/+$/, '').replace(/\.git$/i, '');
    // 去掉 GitHub 子路径（/tree/main/... 或 /blob/...）以便仓库级比对
    if (host === 'github.com') {
      const parts = pathname.split('/').filter(Boolean);
      if (parts.length >= 2) {
        pathname = `/${parts[0]}/${parts[1]}`;
      }
    }
    return `${host}${pathname}`.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * 从仓库标识中提取 GitHub 的 `owner` 与 `repo`。
 *
 * @param {unknown} repoField 原始仓库字段或 URL
 * @returns {{ owner: string, repo: string, normalized: string } | null} GitHub 仓库信息
 */
export function parseGithubRepo(repoField) {
  const normalized = normalizeRepoUrl(repoField);
  if (!normalized || !normalized.startsWith('github.com/')) return null;
  const parts = normalized.split('/');
  if (parts.length < 3 || !parts[1] || !parts[2]) return null;
  return {
    owner: parts[1],
    repo: parts[2],
    normalized: `github.com/${parts[1]}/${parts[2]}`,
  };
}

/**
 * 解析本地覆盖表路径，优先级：显式参数 > 环境变量 > 默认 `~/.gemini/config/plugin-updater.json`。
 * 支持覆盖路径是为了兼容默认沙箱读写限制与离线单测隔离。
 *
 * @param {{ configPath?: string, env?: NodeJS.ProcessEnv }} [options] 解析选项
 * @returns {string} 配置文件绝对路径
 */
export function resolveConfigPath(options = {}) {
  const env = options.env || process.env;
  const explicit = options.configPath || env.AGY_PLUGIN_UPDATER_CONFIG;
  if (explicit && typeof explicit === 'string' && explicit.trim()) {
    return path.resolve(expandHomePath(explicit.trim()));
  }
  return path.join(os.homedir(), '.gemini', 'config', 'plugin-updater.json');
}

/**
 * 创建空的默认配置对象。
 *
 * @returns {object} 默认配置
 */
export function createDefaultConfig() {
  return {
    version: 1,
    marketplaceDirs: [],
    ignore: [],
    pin: {},
    customUpdateCmd: {},
    plugins: {},
  };
}

/**
 * 读取并校验本地覆盖表配置。文件不存在时返回安全默认值而非报错。
 *
 * @param {{ configPath?: string, env?: NodeJS.ProcessEnv }} [options] 读取选项
 * @returns {{ configPath: string, exists: boolean, ok: boolean, config: object, warnings: string[], error: string | null }} 配置加载结果
 */
export function loadConfig(options = {}) {
  const configPath = resolveConfigPath(options);
  const defaults = createDefaultConfig();
  const warnings = [];

  const result = readJsoncFile(configPath);
  if (!result.exists) {
    return {
      configPath,
      exists: false,
      ok: true,
      config: defaults,
      warnings,
      error: null,
    };
  }

  if (!result.ok || !result.data || typeof result.data !== 'object' || Array.isArray(result.data)) {
    return {
      configPath,
      exists: true,
      ok: false,
      config: defaults,
      warnings,
      error: result.error || '配置文件根节点必须为 JSON 对象',
    };
  }

  const raw = result.data;
  const config = createDefaultConfig();

  if (raw.version !== undefined) {
    if (typeof raw.version === 'number') {
      config.version = raw.version;
    } else {
      warnings.push('配置字段 version 应为数字，已忽略无效值');
    }
  }

  if (raw.marketplaceDirs !== undefined) {
    if (Array.isArray(raw.marketplaceDirs)) {
      config.marketplaceDirs = raw.marketplaceDirs.filter((x) => typeof x === 'string' && x.trim());
    } else {
      warnings.push('配置字段 marketplaceDirs 应为字符串数组');
    }
  }

  if (raw.ignore !== undefined) {
    if (Array.isArray(raw.ignore)) {
      config.ignore = raw.ignore.filter((x) => typeof x === 'string' && x.trim());
    } else {
      warnings.push('配置字段 ignore 应为字符串数组');
    }
  }

  if (raw.pin !== undefined) {
    if (raw.pin && typeof raw.pin === 'object' && !Array.isArray(raw.pin)) {
      for (const [k, v] of Object.entries(raw.pin)) {
        if (typeof v === 'string' && v.trim()) {
          config.pin[k] = v.trim();
        }
      }
    } else {
      warnings.push('配置字段 pin 应为 { 插件目录名: 版本号 } 对象');
    }
  }

  if (raw.customUpdateCmd !== undefined) {
    if (
      raw.customUpdateCmd &&
      typeof raw.customUpdateCmd === 'object' &&
      !Array.isArray(raw.customUpdateCmd)
    ) {
      for (const [k, v] of Object.entries(raw.customUpdateCmd)) {
        if (typeof v === 'string' && v.trim()) {
          config.customUpdateCmd[k] = v.trim();
        }
      }
    } else {
      warnings.push('配置字段 customUpdateCmd 应为 { 插件目录名: 更新命令 } 对象');
    }
  }

  if (raw.plugins !== undefined) {
    if (raw.plugins && typeof raw.plugins === 'object' && !Array.isArray(raw.plugins)) {
      for (const [dirName, entry] of Object.entries(raw.plugins)) {
        if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
          config.plugins[dirName] = { ...entry };
        }
      }
    } else {
      warnings.push('配置字段 plugins 应为对象映射');
    }
  }

  return {
    configPath,
    exists: true,
    ok: true,
    config,
    warnings,
    error: null,
  };
}

/**
 * 合并顶层简写配置与 `plugins[dirName]` 精细覆盖项，返回单个插件的有效策略。
 *
 * @param {object} config 已加载的配置对象
 * @param {string} dirName 插件目录名
 * @returns {{
 *   ignored: boolean,
 *   pinnedVersion: string | null,
 *   customUpdateCmd: string | null,
 *   marketplaceOverride: boolean | null,
 *   sourceRepoDir: string | null,
 *   cwd: string | null
 * }} 插件有效配置
 */
export function getPluginConfig(config, dirName) {
  const safe = config || createDefaultConfig();
  const perPlugin = (safe.plugins && safe.plugins[dirName]) || {};

  const ignored =
    typeof perPlugin.ignore === 'boolean'
      ? perPlugin.ignore
      : Array.isArray(safe.ignore) && safe.ignore.includes(dirName);

  const pinnedVersion =
    typeof perPlugin.pin === 'string' && perPlugin.pin.trim()
      ? perPlugin.pin.trim()
      : safe.pin && typeof safe.pin[dirName] === 'string'
        ? safe.pin[dirName]
        : null;

  const customUpdateCmd =
    typeof perPlugin.customUpdateCmd === 'string' && perPlugin.customUpdateCmd.trim()
      ? perPlugin.customUpdateCmd.trim()
      : safe.customUpdateCmd && typeof safe.customUpdateCmd[dirName] === 'string'
        ? safe.customUpdateCmd[dirName]
        : null;

  let marketplaceOverride = null;
  if (typeof perPlugin.marketplace === 'boolean') {
    marketplaceOverride = perPlugin.marketplace;
  } else if (Array.isArray(safe.marketplaceDirs) && safe.marketplaceDirs.includes(dirName)) {
    marketplaceOverride = true;
  }

  const sourceRepoDir =
    typeof perPlugin.sourceRepoDir === 'string' && perPlugin.sourceRepoDir.trim()
      ? path.resolve(expandHomePath(perPlugin.sourceRepoDir.trim()))
      : null;

  const cwd =
    typeof perPlugin.cwd === 'string' && perPlugin.cwd.trim()
      ? path.resolve(expandHomePath(perPlugin.cwd.trim()))
      : null;

  return {
    ignored,
    pinnedVersion,
    customUpdateCmd,
    marketplaceOverride,
    sourceRepoDir,
    cwd,
  };
}

/**
 * 生成 `plugin-updater.json` 初始配置模板文本。
 *
 * @returns {string} 格式化 JSON 模板
 */
export function generateConfigTemplate() {
  const template = {
    version: 1,
    marketplaceDirs: [],
    ignore: [],
    pin: {},
    customUpdateCmd: {},
    plugins: {},
  };
  return `${JSON.stringify(template, null, 2)}\n`;
}

/**
 * 在目标路径初始化 `plugin-updater.json` 模板文件。
 * 默认拒绝覆盖已有文件，避免清空用户手工维护的 pin/customUpdateCmd 记录。
 *
 * @param {{ configPath?: string, env?: NodeJS.ProcessEnv, force?: boolean }} [options] 初始化选项
 * @returns {{ configPath: string, created: boolean, overwritten: boolean, skipped: boolean, content: string }} 执行结果
 */
export function initConfigFile(options = {}) {
  const configPath = resolveConfigPath(options);
  const exists = fs.existsSync(configPath);
  const content = generateConfigTemplate();

  if (exists && !options.force) {
    return {
      configPath,
      created: false,
      overwritten: false,
      skipped: true,
      content,
    };
  }

  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, content, 'utf8');

  return {
    configPath,
    created: !exists,
    overwritten: exists,
    skipped: false,
    content,
  };
}
