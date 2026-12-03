import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { auditPluginDir } from './auditor.mjs';
import {
  expandHomePath,
  getPluginConfig,
  isSameFsPath,
  loadConfig,
  normalizeRepoUrl,
  parseGithubRepo,
  readJsoncFile,
} from './config.mjs';

/**
 * 同步执行本地只读 Git 命令；失败时返回 `null` 而不抛异常。
 *
 * @param {string} cwd 目标仓库目录
 * @param {string[]} args git 子命令参数
 * @returns {string | null} 去除首尾空白的标准输出
 */
function runLocalGit(cwd, args) {
  try {
    return execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    }).trim();
  } catch {
    return null;
  }
}

/**
 * 检测目录是否为本地 Git 仓库，并采集纯本地状态（0 网络请求）。
 *
 * @param {string} targetDir 待检测目录（已解析 realpath）
 * @param {{ requireRoot?: boolean }} [options] 若为 true，要求目录自身即仓库根（防止外层 ~ 或 ~/.gemini 的 .git 误污染）
 * @returns {object | null} 本地 Git 元信息
 */
export function inspectLocalGitRepo(targetDir, options = {}) {
  const { requireRoot = false } = options;
  if (!targetDir || !fs.existsSync(targetDir)) return null;

  let resolvedTargetDir = targetDir;
  try {
    resolvedTargetDir = fs.realpathSync(targetDir);
  } catch {
    // 保留原始路径
  }

  if (requireRoot && !fs.existsSync(path.join(resolvedTargetDir, '.git'))) {
    return null;
  }

  const toplevelRaw = runLocalGit(resolvedTargetDir, ['rev-parse', '--show-toplevel']);
  if (!toplevelRaw) return null;

  let toplevel = toplevelRaw;
  try {
    toplevel = fs.realpathSync(toplevelRaw);
  } catch {
    // 保留原始路径
  }

  if (requireRoot && !isSameFsPath(toplevel, resolvedTargetDir)) {
    return null;
  }

  const headSha = runLocalGit(targetDir, ['rev-parse', 'HEAD']);
  const branch = runLocalGit(targetDir, ['symbolic-ref', '--short', '-q', 'HEAD']);
  const isDetached = !branch && Boolean(headSha);

  const remotesRaw = runLocalGit(targetDir, ['remote']);
  const remotes = remotesRaw ? remotesRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
  const remoteName = remotes.includes('origin') ? 'origin' : remotes[0] || null;
  const remoteUrl = remoteName ? runLocalGit(targetDir, ['remote', 'get-url', remoteName]) : null;

  const porcelain = runLocalGit(targetDir, ['status', '--porcelain']);
  const dirtyFiles = porcelain
    ? porcelain
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
    : [];

  return {
    toplevel,
    branch: branch || null,
    isDetached,
    headSha: headSha || null,
    shortSha: headSha ? headSha.slice(0, 8) : null,
    remoteName,
    remoteUrl: remoteUrl || null,
    normalizedRemoteUrl: normalizeRepoUrl(remoteUrl),
    isDirty: dirtyFiles.length > 0,
    dirtyCount: dirtyFiles.length,
  };
}

/**
 * 解析 Antigravity `plugins.json` 中的启用状态映射。
 * 兼容数组、对象映射、enabled/disabled 列表等不同版本结构。
 *
 * @param {string} pluginsJsonPath `plugins.json` 路径
 * @returns {{ exists: boolean, ok: boolean, error: string | null, statusMap: Map<string, { enabled: boolean | null, raw: unknown }> }} 解析结果
 */
export function readPluginsRegistry(pluginsJsonPath) {
  const statusMap = new Map();
  const res = readJsoncFile(pluginsJsonPath);
  if (!res.exists) {
    return { exists: false, ok: true, error: null, statusMap };
  }
  if (!res.ok) {
    return { exists: true, ok: false, error: res.error, statusMap };
  }

  const recordEntry = (key, enabled, raw) => {
    if (!key || typeof key !== 'string') return;
    statusMap.set(key, {
      enabled: typeof enabled === 'boolean' ? enabled : null,
      raw,
    });
  };

  const data = res.data;
  if (Array.isArray(data)) {
    for (const item of data) {
      if (item && typeof item === 'object') {
        const enabled =
          typeof item.enabled === 'boolean'
            ? item.enabled
            : typeof item.disabled === 'boolean'
              ? !item.disabled
              : null;
        if (typeof item.dirName === 'string') recordEntry(item.dirName, enabled, item);
        if (typeof item.name === 'string') recordEntry(item.name, enabled, item);
        if (typeof item.id === 'string') recordEntry(item.id, enabled, item);
      }
    }
  } else if (data && typeof data === 'object') {
    if (Array.isArray(data.enabled)) {
      for (const id of data.enabled) {
        if (typeof id === 'string') recordEntry(id, true, { enabled: true });
      }
    }
    if (Array.isArray(data.disabled)) {
      for (const id of data.disabled) {
        if (typeof id === 'string') recordEntry(id, false, { enabled: false });
      }
    }
    if (Array.isArray(data.plugins)) {
      for (const item of data.plugins) {
        if (item && typeof item === 'object') {
          const enabled =
            typeof item.enabled === 'boolean'
              ? item.enabled
              : typeof item.disabled === 'boolean'
                ? !item.disabled
                : null;
          if (typeof item.dirName === 'string') recordEntry(item.dirName, enabled, item);
          if (typeof item.name === 'string') recordEntry(item.name, enabled, item);
          if (typeof item.id === 'string') recordEntry(item.id, enabled, item);
        }
      }
    } else if (data.plugins && typeof data.plugins === 'object') {
      for (const [key, val] of Object.entries(data.plugins)) {
        if (typeof val === 'boolean') {
          recordEntry(key, val, val);
        } else if (val && typeof val === 'object') {
          const enabled =
            typeof val.enabled === 'boolean'
              ? val.enabled
              : typeof val.disabled === 'boolean'
                ? !val.disabled
                : null;
          recordEntry(key, enabled, val);
        }
      }
    } else {
      for (const [key, val] of Object.entries(data)) {
        if (key === 'enabled' || key === 'disabled' || key === 'version') continue;
        if (typeof val === 'boolean') {
          recordEntry(key, val, val);
        } else if (val && typeof val === 'object') {
          const enabled =
            typeof val.enabled === 'boolean'
              ? val.enabled
              : typeof val.disabled === 'boolean'
                ? !val.disabled
                : null;
          recordEntry(key, enabled, val);
        }
      }
    }
  }

  return { exists: true, ok: true, error: null, statusMap };
}

/**
 * 提取作者名称字符串（兼容 `"Google LLC"` 与 `{ "name": "Google LLC" }`）。
 *
 * @param {unknown} authorField `plugin.json` 或 `package.json` 的 `author` 字段
 * @returns {string | null} 作者名称
 */
function extractAuthorName(authorField) {
  if (typeof authorField === 'string') return authorField.trim() || null;
  if (authorField && typeof authorField === 'object' && typeof authorField.name === 'string') {
    return authorField.name.trim() || null;
  }
  return null;
}

/**
 * 离线启发式识别疑似官方 Marketplace 插件的特征信号。
 *
 * @param {string} dirName 插件目录名
 * @param {string} pluginDir 插件目录路径
 * @param {object | null} pluginJson 已解析的 `plugin.json`
 * @returns {string[]} 命中的官方特征列表
 */
export function detectMarketplaceSignals(dirName, pluginDir, pluginJson) {
  const signals = [];

  // 旧版 Marketplace 目录常见有符号 64 位整数哈希命名，例如 -1870732469773246571
  if (/^-?\d{10,}$/.test(dirName)) {
    signals.push('legacy_numeric_catalog_dir');
  }

  if (fs.existsSync(path.join(pluginDir, 'auth.json'))) {
    signals.push('auth_json');
  }

  if (pluginJson && typeof pluginJson === 'object') {
    const logoCandidates = [pluginJson.logo, pluginJson.icon, pluginJson.iconUrl, pluginJson.logoUrl];
    if (
      logoCandidates.some(
        (val) => typeof val === 'string' && val.toLowerCase().includes('gstatic.com'),
      )
    ) {
      signals.push('gstatic_logo');
    }

    const authorName = extractAuthorName(pluginJson.author);
    if (authorName && /^google(\s+llc)?$/i.test(authorName)) {
      signals.push('google_author');
    }

    if (
      pluginJson.extensions &&
      typeof pluginJson.extensions === 'object' &&
      Object.prototype.hasOwnProperty.call(pluginJson.extensions, 'com.google.antigravity')
    ) {
      signals.push('antigravity_extension');
    }
  }

  return signals;
}

/**
 * 读取插件目录中的 `repo-meta.json`（或 `.repo-meta.json`），用于识别 `local_repo_copy` 形态。
 *
 * @param {string} pluginDir 插件目录路径
 * @returns {{ path: string, data: object, sourceRepoDir: string | null } | null} 仓库元信息
 */
function readRepoMeta(pluginDir) {
  for (const fileName of ['repo-meta.json', '.repo-meta.json']) {
    const fullPath = path.join(pluginDir, fileName);
    const res = readJsoncFile(fullPath);
    if (res.exists && res.ok && res.data && typeof res.data === 'object') {
      const candidate =
        res.data.sourceRepoDir ||
        res.data.sourceRepo ||
        res.data.repoDir ||
        res.data.sourceDir ||
        null;
      const sourceRepoDir =
        typeof candidate === 'string' && candidate.trim()
          ? path.resolve(expandHomePath(candidate.trim()))
          : null;
      return {
        path: fullPath,
        data: res.data,
        sourceRepoDir,
      };
    }
  }
  return null;
}

/**
 * 扫描单个插件目录并按严格优先级判定来源分类：
 * `marketplace` -> `suspected_marketplace` -> `git_symlink` / `git_clone` -> `local_repo_copy` -> `npm_copy` -> `github_copy` -> `local_custom`。
 *
 * @param {{
 *   dirName: string,
 *   installPath: string,
 *   scope: 'global' | 'workspace',
 *   marketplaceDirSet: Set<string>,
 *   config: object,
 *   registryStatusMap: Map<string, { enabled: boolean | null, raw: unknown }>
 * }} params 单插件扫描参数
 * @returns {object} 插件结构化描述
 */
function inspectSinglePlugin({
  dirName,
  installPath,
  scope,
  marketplaceDirSet,
  config,
  registryStatusMap,
}) {
  let lstat;
  try {
    lstat = fs.lstatSync(installPath);
  } catch {
    return null;
  }

  const isSymlink = lstat.isSymbolicLink();
  let realPath = installPath;
  let brokenSymlink = false;

  if (isSymlink) {
    try {
      realPath = fs.realpathSync(installPath);
      if (!fs.statSync(realPath).isDirectory()) {
        return null;
      }
    } catch {
      brokenSymlink = true;
    }
  } else if (!lstat.isDirectory()) {
    return null;
  }

  const pluginConfig = getPluginConfig(config, dirName);

  if (brokenSymlink) {
    return {
      dirName,
      pluginName: dirName,
      displayName: dirName,
      scope,
      installPath,
      realPath: null,
      isSymlink: true,
      brokenSymlink: true,
      enabled: registryStatusMap.get(dirName)?.enabled ?? null,
      sourceType: 'broken_symlink',
      version: null,
      packageName: null,
      packageVersion: null,
      repository: null,
      normalizedRepository: null,
      githubRepo: null,
      git: null,
      localRepo: null,
      marketplaceSignals: [],
      config: pluginConfig,
      audit: null,
    };
  }

  const pluginJsonRes = readJsoncFile(path.join(realPath, 'plugin.json'));
  const pluginJson = pluginJsonRes.ok && pluginJsonRes.data && typeof pluginJsonRes.data === 'object'
    ? pluginJsonRes.data
    : null;

  const packageJsonRes = readJsoncFile(path.join(realPath, 'package.json'));
  const packageJson = packageJsonRes.ok && packageJsonRes.data && typeof packageJsonRes.data === 'object'
    ? packageJsonRes.data
    : null;

  const pluginName =
    (pluginJson && typeof pluginJson.name === 'string' && pluginJson.name.trim()) || dirName;
  const displayName =
    (pluginJson && typeof pluginJson.displayName === 'string' && pluginJson.displayName.trim()) ||
    pluginName;
  const pluginVersion =
    (pluginJson && typeof pluginJson.version === 'string' && pluginJson.version.trim()) || null;

  const packageName =
    (packageJson && typeof packageJson.name === 'string' && packageJson.name.trim()) || null;
  const packageVersion =
    (packageJson && typeof packageJson.version === 'string' && packageJson.version.trim()) || null;
  const packagePrivate = Boolean(packageJson && packageJson.private === true);

  const pluginRepository = pluginJson?.repository || null;
  const packageRepository = packageJson?.repository || null;
  const rawRepository = pluginRepository || packageRepository || pluginJson?.homepage || null;
  const normalizedRepository = normalizeRepoUrl(rawRepository);
  const githubRepo =
    parseGithubRepo(pluginRepository) ||
    parseGithubRepo(packageRepository) ||
    parseGithubRepo(pluginJson?.homepage) ||
    null;

  // 软链允许指向 monorepo 子目录；非软链必须自身即独立 Git 仓库根
  const gitInfo = inspectLocalGitRepo(realPath, { requireRoot: !isSymlink });
  const repoMeta = readRepoMeta(realPath);
  const effectiveSourceRepoDir = pluginConfig.sourceRepoDir || repoMeta?.sourceRepoDir || null;

  let localRepo = null;
  if (effectiveSourceRepoDir) {
    const sourceExists = fs.existsSync(effectiveSourceRepoDir);
    let sourceRealPath = effectiveSourceRepoDir;
    if (sourceExists) {
      try {
        sourceRealPath = fs.realpathSync(effectiveSourceRepoDir);
      } catch {
        // 忽略 realpath 失败
      }
    }
    const sourceGit = sourceExists ? inspectLocalGitRepo(sourceRealPath, { requireRoot: false }) : null;
    const sourcePkg = sourceExists ? readJsoncFile(path.join(sourceRealPath, 'package.json')) : null;
    const sourcePlugin = sourceExists ? readJsoncFile(path.join(sourceRealPath, 'plugin.json')) : null;
    localRepo = {
      sourceRepoDir: effectiveSourceRepoDir,
      exists: sourceExists,
      metaFile: repoMeta?.path || null,
      recordedCommit:
        repoMeta?.data?.commit ||
        repoMeta?.data?.headSha ||
        repoMeta?.data?.sha ||
        repoMeta?.data?.gitCommit ||
        null,
      recordedVersion: repoMeta?.data?.version || null,
      sourceVersion:
        sourcePlugin?.data?.version || sourcePkg?.data?.version || null,
      git: sourceGit,
    };
  }

  const marketplaceSignals = detectMarketplaceSignals(dirName, realPath, pluginJson);

  // 严格按优先级判定来源分类
  const isExplicitMarketplace =
    marketplaceDirSet.has(dirName) ||
    marketplaceDirSet.has(pluginName) ||
    pluginConfig.marketplaceOverride === true;

  let sourceType = 'local_custom';
  if (isExplicitMarketplace) {
    sourceType = 'marketplace';
  } else if (
    pluginConfig.marketplaceOverride !== false &&
    marketplaceSignals.length > 0 &&
    (marketplaceSignals.includes('legacy_numeric_catalog_dir') ||
      marketplaceSignals.includes('auth_json') ||
      marketplaceSignals.includes('antigravity_extension') ||
      (!isSymlink && !gitInfo))
  ) {
    sourceType = 'suspected_marketplace';
  } else if (isSymlink && gitInfo) {
    sourceType = 'git_symlink';
  } else if (!isSymlink && gitInfo) {
    sourceType = 'git_clone';
  } else if (localRepo) {
    sourceType = 'local_repo_copy';
  } else if (packageName && !packagePrivate) {
    sourceType = 'npm_copy';
  } else if (githubRepo) {
    sourceType = 'github_copy';
  } else {
    sourceType = 'local_custom';
  }

  const registryEntry =
    registryStatusMap.get(dirName) || registryStatusMap.get(pluginName) || null;
  const audit = auditPluginDir(realPath);

  return {
    dirName,
    pluginName,
    displayName,
    scope,
    installPath,
    realPath,
    isSymlink,
    brokenSymlink: false,
    enabled: registryEntry ? registryEntry.enabled : null,
    sourceType,
    version: pluginVersion || packageVersion || null,
    pluginVersion,
    packageName,
    packageVersion,
    packagePrivate,
    pluginRepository,
    packageRepository,
    repository: rawRepository,
    normalizedRepository,
    githubRepo,
    git: gitInfo,
    localRepo,
    marketplaceSignals,
    config: pluginConfig,
    audit,
  };
}

/**
 * 扫描全局 `~/.gemini/config/plugins/` 与工作区 `.agents/plugins/` 下的全部已安装插件（纯本地 0 网络）。
 *
 * @param {{
 *   pluginsDir?: string,
 *   pluginsJsonPath?: string,
 *   workspaceDir?: string,
 *   includeWorkspace?: boolean,
 *   marketplaceDirs?: string[],
 *   configPath?: string,
 *   config?: object,
 *   env?: NodeJS.ProcessEnv
 * }} [options] 扫描选项
 * @returns {{
 *   scannedAt: string,
 *   globalPluginsDir: string,
 *   pluginsJsonPath: string,
 *   pluginsJsonValid: boolean,
 *   workspacePluginsDir: string | null,
 *   configPath: string,
 *   configWarnings: string[],
 *   plugins: object[],
 *   summary: object
 * }} 扫描报告
 */
export function scanPlugins(options = {}) {
  const env = options.env || process.env;
  const loadedConfig = options.config
    ? {
        configPath: options.configPath || '',
        config: options.config,
        warnings: [],
      }
    : loadConfig({ configPath: options.configPath, env });

  const globalPluginsDir = path.resolve(
    expandHomePath(
      options.pluginsDir ||
        env.AGY_PLUGINS_DIR ||
        path.join(os.homedir(), '.gemini', 'config', 'plugins'),
    ),
  );

  const pluginsJsonPath = path.resolve(
    expandHomePath(
      options.pluginsJsonPath || path.join(path.dirname(globalPluginsDir), 'plugins.json'),
    ),
  );

  const registry = readPluginsRegistry(pluginsJsonPath);

  const marketplaceDirSet = new Set([
    ...(loadedConfig.config.marketplaceDirs || []),
    ...(options.marketplaceDirs || []),
  ]);

  const scanRoots = [{ scope: 'global', dir: globalPluginsDir }];

  let workspacePluginsDir = null;
  if (options.includeWorkspace !== false) {
    const wsRoot = path.resolve(expandHomePath(options.workspaceDir || process.cwd()));
    const candidate = path.join(wsRoot, '.agents', 'plugins');
    if (fs.existsSync(candidate)) {
      let sameAsGlobal = false;
      try {
        sameAsGlobal =
          fs.existsSync(globalPluginsDir) &&
          isSameFsPath(fs.realpathSync(candidate), fs.realpathSync(globalPluginsDir));
      } catch {
        sameAsGlobal = isSameFsPath(candidate, globalPluginsDir);
      }
      if (!sameAsGlobal) {
        workspacePluginsDir = candidate;
        scanRoots.push({ scope: 'workspace', dir: candidate });
      }
    }
  }

  const plugins = [];
  for (const root of scanRoots) {
    if (!fs.existsSync(root.dir)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(root.dir);
    } catch {
      continue;
    }
    entries.sort((a, b) => a.localeCompare(b));

    for (const dirName of entries) {
      // 跳过隐藏目录或系统元数据（如 .DS_Store）
      if (dirName.startsWith('.')) continue;
      const installPath = path.join(root.dir, dirName);
      const inspected = inspectSinglePlugin({
        dirName,
        installPath,
        scope: root.scope,
        marketplaceDirSet,
        config: loadedConfig.config,
        registryStatusMap: registry.statusMap,
      });
      if (inspected) {
        plugins.push(inspected);
      }
    }
  }

  const bySourceType = {};
  let customAgentsCount = 0;
  let highRiskCount = 0;
  let warnCount = 0;
  for (const p of plugins) {
    bySourceType[p.sourceType] = (bySourceType[p.sourceType] || 0) + 1;
    if (p.audit?.hasAgents) customAgentsCount += 1;
    if (p.audit?.riskLevel === 'high') highRiskCount += 1;
    else if (p.audit?.riskLevel === 'warn') warnCount += 1;
  }

  return {
    scannedAt: new Date().toISOString(),
    globalPluginsDir,
    pluginsJsonPath,
    pluginsJsonValid: registry.ok,
    workspacePluginsDir,
    configPath: loadedConfig.configPath,
    configWarnings: loadedConfig.warnings || [],
    plugins,
    summary: {
      total: plugins.length,
      bySourceType,
      customAgentsCount,
      highRiskCount,
      warnCount,
    },
  };
}
