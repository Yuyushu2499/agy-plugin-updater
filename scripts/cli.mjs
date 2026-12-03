#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkPlugins } from './checker.mjs';
import { generateConfigTemplate, initConfigFile, isSameFsPath } from './config.mjs';
import { scanPlugins } from './scanner.mjs';
import { updatePlugins } from './updater.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * 读取自身 package.json 版本号。
 *
 * @returns {string} 版本字符串
 */
function readSelfVersion() {
  try {
    const pkgPath = path.resolve(__dirname, '..', 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * 计算字符串的终端显示宽度（简单将常见宽字符记为 2 列，保证中英混排表格对齐）。
 *
 * @param {string} str 原始字符串
 * @returns {number} 显示宽度
 */
function displayWidth(str) {
  let width = 0;
  for (const ch of String(str)) {
    const code = ch.codePointAt(0);
    if (
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6)
    ) {
      width += 2;
    } else {
      width += 1;
    }
  }
  return width;
}

/**
 * 按终端显示宽度右补空格。
 *
 * @param {string} str 文本
 * @param {number} targetWidth 目标列宽
 * @returns {string} 对齐后的文本
 */
function padEndWidth(str, targetWidth) {
  const s = String(str);
  const diff = targetWidth - displayWidth(s);
  return diff > 0 ? s + ' '.repeat(diff) : s;
}

/**
 * 渲染简洁的人类可读 ASCII 表格。
 *
 * @param {string[]} headers 表头列表
 * @param {string[][]} rows 数据行
 * @returns {string} 表格文本
 */
function formatTable(headers, rows) {
  const widths = headers.map((h) => displayWidth(h));
  for (const row of rows) {
    row.forEach((cell, idx) => {
      const w = displayWidth(cell ?? '');
      if (w > widths[idx]) widths[idx] = w;
    });
  }

  const headerLine = headers.map((h, i) => padEndWidth(h, widths[i])).join('  ');
  const sepLine = widths.map((w) => '-'.repeat(w)).join('  ');
  const bodyLines = rows.map((row) =>
    row.map((cell, i) => padEndWidth(cell ?? '', widths[i])).join('  '),
  );
  return [headerLine, sepLine, ...bodyLines].join('\n');
}

/**
 * 解析命令行参数（零第三方依赖，支持 `--k v`、`--k=v` 与重复 `--marketplace-dirs`）。
 *
 * @param {string[]} argv 原始参数数组（不含 node 与脚本路径）
 * @returns {{ command: string | null, positionals: string[], flags: Record<string, any> }} 解析结果
 */
export function parseCliArgs(argv) {
  const flags = {
    json: false,
    dryRun: false,
    force: false,
    stdout: false,
    help: false,
    version: false,
    noWorkspace: false,
    marketplaceDirs: [],
    pluginsDir: undefined,
    pluginsJsonPath: undefined,
    workspaceDir: undefined,
    configPath: undefined,
    timeoutMs: undefined,
  };

  const positionals = [];
  const valueFlags = new Set([
    '--plugins-dir',
    '--plugins-json',
    '--workspace',
    '--config',
    '--marketplace-dirs',
    '--timeout',
  ]);

  const addMarketplaceDirs = (raw) => {
    for (const item of String(raw).split(',')) {
      const trimmed = item.trim();
      if (trimmed) flags.marketplaceDirs.push(trimmed);
    }
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }

    if (arg === '--json') {
      flags.json = true;
      continue;
    }
    if (arg === '--dry-run') {
      flags.dryRun = true;
      continue;
    }
    if (arg === '--force') {
      flags.force = true;
      continue;
    }
    if (arg === '--stdout') {
      flags.stdout = true;
      continue;
    }
    if (arg === '--no-workspace') {
      flags.noWorkspace = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      flags.help = true;
      continue;
    }
    if (arg === '--version' || arg === '-v') {
      flags.version = true;
      continue;
    }

    let key = arg;
    let val;
    const eqIdx = arg.indexOf('=');
    if (eqIdx > 0 && arg.startsWith('--')) {
      key = arg.slice(0, eqIdx);
      val = arg.slice(eqIdx + 1);
    }

    if (valueFlags.has(key)) {
      if (val === undefined) {
        val = argv[i + 1];
        i += 1;
      }
      if (key === '--plugins-dir') flags.pluginsDir = val;
      else if (key === '--plugins-json') flags.pluginsJsonPath = val;
      else if (key === '--workspace') flags.workspaceDir = val;
      else if (key === '--config') flags.configPath = val;
      else if (key === '--marketplace-dirs') addMarketplaceDirs(val);
      else if (key === '--timeout') {
        const parsed = Number(val);
        if (!Number.isNaN(parsed) && parsed > 0) flags.timeoutMs = parsed;
      }
      continue;
    }

    positionals.push(arg);
  }

  const command = positionals.length > 0 ? positionals[0] : null;
  const rest = positionals.slice(1);

  return { command, positionals: rest, flags };
}

/**
 * 生成命令行帮助文本。
 *
 * @returns {string} 帮助说明
 */
function buildHelpText() {
  return `agy-plugin-updater v${readSelfVersion()}
检查、体检并安全更新 Google Antigravity 本机第三方/自定义插件（零常驻底座税，0 外部依赖）

用法:
  agy-plugin-updater <command> [targets...] [options]

子命令:
  scan                  纯本地 0 网络扫描已安装插件与来源分类
  audit [dirs...]       纯本地 0 网络体检自定义 Agent (agents/*.md)、Hooks、MCP 与 rules 体积
  check [dirs...]       只读远端版本比对（Git ls-remote / npm / GitHub Releases）
  update <dirs...>      安全更新显式指定的插件（拒绝无参数全量盲更，支持 --dry-run）
  init-config           生成 ~/.gemini/config/plugin-updater.json 初始配置模板

常用选项:
  --json                       以机器可读 JSON 格式输出
  --dry-run                    update 专用：仅打印拟执行命令，不修改任何文件
  --marketplace-dirs <a,b,c>   传入官方/Partner Marketplace 目录名（逗号分隔，可重复）
  --config <path>              覆盖配置文件路径（也支持 AGY_PLUGIN_UPDATER_CONFIG 环境变量）
  --plugins-dir <path>         覆盖全局插件扫描目录（默认 ~/.gemini/config/plugins）
  --plugins-json <path>        覆盖 plugins.json 路径
  --workspace <path>           覆盖工作区路径（扫描 <workspace>/.agents/plugins）
  --no-workspace               仅扫描全局插件目录，跳过工作区目录
  --timeout <ms>               远端检查/更新超时毫秒数（默认 10000）
  --force                      init-config 专用：允许覆盖已有配置文件
  --stdout                     init-config 专用：仅将配置模板打印到标准输出
  -h, --help                   显示帮助信息
  -v, --version                显示版本号
`;
}

/**
 * 渲染 `scan` 人类可读报告。
 *
 * @param {ReturnType<typeof scanPlugins>} scan 扫描结果
 * @returns {string} 格式化文本
 */
function renderScanText(scan) {
  if (scan.plugins.length === 0) {
    return `未在 ${scan.globalPluginsDir} 中发现任何插件。`;
  }
  const rows = scan.plugins.map((p) => {
    const risk = p.audit?.riskLevel ? p.audit.riskLevel.toUpperCase() : '-';
    const ver = p.version || p.git?.shortSha || '-';
    const note = p.git?.isDirty
      ? `dirty(${p.git.dirtyCount})`
      : p.marketplaceSignals.length > 0
        ? p.marketplaceSignals.join(',')
        : p.packageName && p.packageName !== p.pluginName
          ? `npm:${p.packageName}`
          : '';
    return [p.dirName, p.scope, p.sourceType, ver, risk, note];
  });

  const table = formatTable(['DIR', 'SCOPE', 'SOURCE', 'VERSION', 'AUDIT', 'NOTES'], rows);
  const summary = `共发现 ${scan.summary.total} 个插件 | 含自定义 Agent: ${scan.summary.customAgentsCount} | 高风险: ${scan.summary.highRiskCount} | 告警: ${scan.summary.warnCount}`;
  return `${table}\n\n${summary}`;
}

/**
 * 渲染 `audit` 人类可读报告。
 *
 * @param {object[]} plugins 插件列表
 * @returns {string} 格式化文本
 */
function renderAuditText(plugins) {
  if (plugins.length === 0) {
    return '未找到可体检的插件。';
  }
  const rows = plugins.map((p) => {
    const a = p.audit;
    if (!a) {
      return [p.dirName, 'BROKEN', '-', '-', '-', '-', '符号链接失效'];
    }
    return [
      p.dirName,
      a.riskLevel.toUpperCase(),
      a.hasAgents ? `YES(${a.agentFiles.length})` : 'no',
      a.hasHooks ? `YES(${a.hookCount})` : 'no',
      a.hasMcp ? `YES(${a.mcpServers.length || a.mcpFiles.length})` : 'no',
      `${a.rulesTotalBytes} B`,
      a.warnings.join(' | '),
    ];
  });
  return formatTable(['DIR', 'RISK', 'AGENTS', 'HOOKS', 'MCP', 'RULES', 'WARNINGS'], rows);
}

/**
 * 渲染 `check` 人类可读报告。
 *
 * @param {{ results: object[], summary: object }} checkReport 检查报告
 * @returns {string} 格式化文本
 */
function renderCheckText(checkReport) {
  if (checkReport.results.length === 0) {
    return '未找到可检查的插件。';
  }
  const rows = checkReport.results.map((r) => [
    r.dirName,
    r.sourceType,
    r.currentVersion || '-',
    r.latestVersion || '-',
    r.status,
    r.reason || '',
  ]);
  const table = formatTable(['DIR', 'SOURCE', 'CURRENT', 'LATEST', 'STATUS', 'DETAILS'], rows);
  const summary = `总计: ${checkReport.summary.total} | 可更新: ${checkReport.summary.updatesAvailable}`;
  return `${table}\n\n${summary}`;
}

/**
 * 渲染 `update` 人类可读报告。
 *
 * @param {{ dryRun: boolean, error: string | null, results: object[] }} updateReport 更新报告
 * @returns {string} 格式化文本
 */
function renderUpdateText(updateReport) {
  if (updateReport.error) {
    return `错误: ${updateReport.error}`;
  }
  const rows = updateReport.results.map((r) => {
    const detail =
      r.status === 'dry_run'
        ? `拟执行: ${r.plannedCommand}`
        : r.status === 'updated'
          ? `${r.beforeVersion || r.beforeSha || '-'} -> ${r.afterVersion || r.afterSha || '-'}${r.auditDiff?.alerts?.length ? ` | 告警: ${r.auditDiff.alerts.join('; ')}` : ''}`
          : r.reason || '';
    return [r.dirName, r.sourceType || '-', r.status, detail];
  });
  const table = formatTable(['DIR', 'SOURCE', 'STATUS', 'DETAILS'], rows);
  const hints = updateReport.results
    .filter((r) => r.reloadHint)
    .map((r) => `- ${r.dirName}: ${r.reloadHint}`);
  return hints.length > 0 ? `${table}\n\n生效提示:\n${hints.join('\n')}` : table;
}

/**
 * CLI 主执行函数，支持在单测中注入自定义输出流与环境变量。
 *
 * @param {string[]} argv 参数数组
 * @param {{
 *   stdout?: (text: string) => void,
 *   stderr?: (text: string) => void,
 *   env?: NodeJS.ProcessEnv,
 *   fetchFn?: typeof fetch
 * }} [io] I/O 依赖注入
 * @returns {Promise<number>} 进程退出码
 */
export async function runCli(argv, io = {}) {
  const out = io.stdout || ((s) => process.stdout.write(`${s}\n`));
  const errOut = io.stderr || ((s) => process.stderr.write(`${s}\n`));
  const env = io.env || process.env;

  const { command, positionals, flags } = parseCliArgs(argv);

  if (flags.version) {
    out(readSelfVersion());
    return 0;
  }

  if (flags.help || !command) {
    out(buildHelpText());
    return 0;
  }

  const commonOptions = {
    pluginsDir: flags.pluginsDir,
    pluginsJsonPath: flags.pluginsJsonPath,
    workspaceDir: flags.workspaceDir,
    includeWorkspace: !flags.noWorkspace,
    marketplaceDirs: flags.marketplaceDirs,
    configPath: flags.configPath,
    timeoutMs: flags.timeoutMs,
    env,
  };

  if (command === 'init-config') {
    if (flags.stdout) {
      const content = generateConfigTemplate();
      if (flags.json) {
        out(JSON.stringify({ stdoutOnly: true, template: JSON.parse(content) }, null, 2));
      } else {
        out(content.trimEnd());
      }
      return 0;
    }

    const res = initConfigFile({
      configPath: flags.configPath,
      env,
      force: flags.force,
    });
    if (flags.json) {
      out(
        JSON.stringify(
          {
            configPath: res.configPath,
            created: res.created,
            overwritten: res.overwritten,
            skipped: res.skipped,
          },
          null,
          2,
        ),
      );
    } else if (res.skipped) {
      out(`配置文件已存在（未覆盖）: ${res.configPath}\n如需覆盖请添加 --force`);
    } else {
      out(`已${res.overwritten ? '覆盖' : '创建'}配置模板: ${res.configPath}`);
    }
    return 0;
  }

  if (command === 'scan') {
    const scan = scanPlugins(commonOptions);
    if (flags.json) {
      out(JSON.stringify(scan, null, 2));
    } else {
      out(renderScanText(scan));
    }
    return 0;
  }

  if (command === 'audit') {
    const scan = scanPlugins(commonOptions);
    const targetSet = new Set(positionals);
    const selected =
      targetSet.size > 0 ? scan.plugins.filter((p) => targetSet.has(p.dirName)) : scan.plugins;

    const report = {
      auditedAt: new Date().toISOString(),
      total: selected.length,
      customAgentsCount: selected.filter((p) => p.audit?.hasAgents).length,
      highRiskCount: selected.filter((p) => p.audit?.riskLevel === 'high').length,
      warnCount: selected.filter((p) => p.audit?.riskLevel === 'warn').length,
      plugins: selected.map((p) => ({
        dirName: p.dirName,
        pluginName: p.pluginName,
        scope: p.scope,
        sourceType: p.sourceType,
        audit: p.audit,
      })),
    };

    if (flags.json) {
      out(JSON.stringify(report, null, 2));
    } else {
      out(renderAuditText(selected));
    }
    return 0;
  }

  if (command === 'check') {
    const scan = scanPlugins(commonOptions);
    const targetSet = new Set(positionals);
    const selected =
      targetSet.size > 0 ? scan.plugins.filter((p) => targetSet.has(p.dirName)) : scan.plugins;

    const checkReport = await checkPlugins(selected, {
      timeoutMs: flags.timeoutMs,
      env,
      fetchFn: io.fetchFn,
    });

    const output = {
      ...checkReport,
      globalPluginsDir: scan.globalPluginsDir,
      configPath: scan.configPath,
      configWarnings: scan.configWarnings,
    };

    if (flags.json) {
      out(JSON.stringify(output, null, 2));
    } else {
      out(renderCheckText(output));
    }
    return 0;
  }

  if (command === 'update') {
    const report = await updatePlugins(positionals, {
      ...commonOptions,
      dryRun: flags.dryRun,
    });

    if (flags.json) {
      out(JSON.stringify(report, null, 2));
    } else {
      out(renderUpdateText(report));
    }
    return report.ok ? 0 : 1;
  }

  errOut(`未知子命令: ${command}\n运行 "agy-plugin-updater --help" 查看可用子命令。`);
  return 1;
}

// 仅作为主脚本直接执行（兼容 npx / bin 符号链接）时触发 CLI，方便单元测试按模块导入
let isDirectRun = false;
if (process.argv[1]) {
  try {
    isDirectRun = isSameFsPath(fs.realpathSync(process.argv[1]), fs.realpathSync(__filename));
  } catch {
    isDirectRun = isSameFsPath(process.argv[1], __filename);
  }
}

if (isDirectRun) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`运行失败: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
}
