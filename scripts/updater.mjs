import { exec, execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { auditPluginDir, diffAudits } from './auditor.mjs';
import { readJsoncFile } from './config.mjs';
import { inspectLocalGitRepo, scanPlugins } from './scanner.mjs';

const execFileAsync = promisify(execFile);
const execAsync = promisify(exec);

/**
 * 为命令行展示安全引用含空格的路径或参数。
 *
 * @param {string} arg 原始参数
 * @returns {string} 适合展示的引用后字符串
 */
function quoteForDisplay(arg) {
  if (/^[A-Za-z0-9_./:@=-]+$/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

/**
 * 执行 Git 命令（支持自定义超时，禁用交互式凭据弹窗）。
 *
 * @param {string} cwd 目标仓库目录
 * @param {string[]} args git 参数
 * @param {number} timeoutMs 超时时间
 * @returns {Promise<{ ok: boolean, stdout: string, stderr: string, exitCode: number }>} 执行结果
 */
async function runGit(cwd, args, timeoutMs = 30000) {
  try {
    const { stdout, stderr } = await execFileAsync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      timeout: timeoutMs,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim(), exitCode: 0 };
  } catch (err) {
    return {
      ok: false,
      stdout: typeof err.stdout === 'string' ? err.stdout.trim() : '',
      stderr: typeof err.stderr === 'string' ? err.stderr.trim() : err.message || String(err),
      exitCode: typeof err.code === 'number' ? err.code : 1,
    };
  }
}

/**
 * 为未配置 `customUpdateCmd` 的非 Git 插件生成建议更新指令（仅提示，不擅自执行）。
 *
 * @param {object} plugin 插件对象
 * @returns {string} 人类可读的建议操作
 */
function buildManualSuggestion(plugin) {
  if (plugin.sourceType === 'npm_copy' && plugin.packageName) {
    return `可在 plugin-updater.json 为 "${plugin.dirName}" 配置 customUpdateCmd（例如升级 ${plugin.packageName} 并同步插件文件）`;
  }
  if (plugin.sourceType === 'local_repo_copy' && plugin.localRepo?.sourceRepoDir) {
    const src = quoteForDisplay(plugin.localRepo.sourceRepoDir);
    return `请先在源仓库执行 git -C ${src} pull --ff-only，再运行其安装/同步脚本，或将该流程写入 customUpdateCmd`;
  }
  if (plugin.sourceType === 'github_copy' && plugin.githubRepo) {
    return `请从 https://github.com/${plugin.githubRepo.owner}/${plugin.githubRepo.repo}/releases 获取新版，或配置 customUpdateCmd`;
  }
  return `纯本地自定义插件，若需自动化更新请在 plugin-updater.json 中为其配置 customUpdateCmd`;
}

/**
 * 读取插件更新后的版本号与 `plugin.json` 状态。
 *
 * @param {string} pluginDir 插件真实路径
 * @returns {{ version: string | null, pluginJsonValid: boolean, pluginJsonError: string | null }} 版本快照
 */
function readCurrentPluginVersion(pluginDir) {
  const pluginJsonRes = readJsoncFile(path.join(pluginDir, 'plugin.json'));
  const pkgJsonRes = readJsoncFile(path.join(pluginDir, 'package.json'));
  const version =
    (pluginJsonRes.ok && typeof pluginJsonRes.data?.version === 'string' && pluginJsonRes.data.version) ||
    (pkgJsonRes.ok && typeof pkgJsonRes.data?.version === 'string' && pkgJsonRes.data.version) ||
    null;
  return {
    version,
    pluginJsonValid: pluginJsonRes.exists ? pluginJsonRes.ok : true,
    pluginJsonError: pluginJsonRes.error,
  };
}

/**
 * 生成更新后生效范围提示：新 Skill 下轮对话生效，Hooks/MCP 需重开会话或重启生效。
 *
 * @param {ReturnType<typeof diffAudits>} auditDiff 体检差异报告
 * @returns {string} 生效提示
 */
function buildReloadHint(auditDiff) {
  if (auditDiff.requiresRestart) {
    return '检测到 Hooks 或 MCP 配置，需重开会话或重启 Antigravity 后生效；新 Skill 将在下轮对话生效。';
  }
  return '新 Skill 与脚本更新将在下轮对话生效。';
}

/**
 * 安全更新单个插件（遵循 --dry-run 预演、仅 --ff-only 快进、更新后 plugin.json 与 audit 双校验）。
 *
 * @param {object} plugin 已扫描插件对象
 * @param {{ dryRun?: boolean, timeoutMs?: number }} [options] 更新选项
 * @returns {Promise<object>} 单插件更新结果
 */
export async function updateSinglePlugin(plugin, options = {}) {
  const dryRun = Boolean(options.dryRun);
  const timeoutMs = options.timeoutMs || 60000;

  if (plugin.sourceType === 'marketplace' || plugin.sourceType === 'suspected_marketplace') {
    return {
      dirName: plugin.dirName,
      sourceType: plugin.sourceType,
      ok: false,
      status: 'skipped_marketplace',
      reason: '拒绝修改官方/疑似官方 Marketplace 插件（应由 Antigravity 自动更新）',
    };
  }

  if (plugin.config?.ignored) {
    return {
      dirName: plugin.dirName,
      sourceType: plugin.sourceType,
      ok: false,
      status: 'skipped_ignored',
      reason: '该插件已在本地配置中标记为 ignore',
    };
  }

  if (plugin.config?.pinnedVersion) {
    return {
      dirName: plugin.dirName,
      sourceType: plugin.sourceType,
      ok: false,
      status: 'skipped_pinned',
      reason: `该插件已锁定版本 ${plugin.config.pinnedVersion}，请先移除 pin 配置后再更新`,
    };
  }

  if (plugin.brokenSymlink || !plugin.realPath) {
    return {
      dirName: plugin.dirName,
      sourceType: plugin.sourceType,
      ok: false,
      status: 'refused_broken_symlink',
      reason: '符号链接目标不存在，无法更新',
    };
  }

  // 路径 A：用户显式配置了 customUpdateCmd（适用于 npm_copy / local_repo_copy / github_copy 等外部重装命令）
  if (plugin.config?.customUpdateCmd) {
    const cmd = plugin.config.customUpdateCmd;
    const cwd = plugin.config.cwd || plugin.localRepo?.sourceRepoDir || plugin.realPath;

    if (dryRun) {
      return {
        dirName: plugin.dirName,
        sourceType: plugin.sourceType,
        ok: true,
        status: 'dry_run',
        mode: 'custom_command',
        plannedCommand: cmd,
        cwd,
      };
    }

    const beforeAudit = auditPluginDir(plugin.realPath);
    const beforeVer = readCurrentPluginVersion(plugin.realPath).version;

    try {
      const { stdout, stderr } = await execAsync(cmd, {
        cwd,
        timeout: timeoutMs,
        env: { ...process.env },
      });
      const afterAudit = auditPluginDir(plugin.realPath);
      const afterVerInfo = readCurrentPluginVersion(plugin.realPath);
      const auditDiff = diffAudits(beforeAudit, afterAudit);
      const postCheckPassed = !auditDiff.pluginJsonBroken;

      return {
        dirName: plugin.dirName,
        sourceType: plugin.sourceType,
        ok: postCheckPassed,
        status: postCheckPassed ? 'updated' : 'post_check_failed',
        mode: 'custom_command',
        executedCommand: cmd,
        cwd,
        beforeVersion: beforeVer,
        afterVersion: afterVerInfo.version,
        pluginJsonValid: afterAudit.pluginJsonExists ? afterAudit.pluginJsonValid : true,
        postCheckPassed,
        auditBefore: beforeAudit,
        auditAfter: afterAudit,
        auditDiff,
        reloadHint: buildReloadHint(auditDiff),
        stdout: stdout.trim().slice(0, 2000),
        stderr: stderr.trim().slice(0, 2000),
      };
    } catch (err) {
      return {
        dirName: plugin.dirName,
        sourceType: plugin.sourceType,
        ok: false,
        status: 'failed',
        mode: 'custom_command',
        executedCommand: cmd,
        cwd,
        reason: err instanceof Error ? err.message : String(err),
        stdout: typeof err.stdout === 'string' ? err.stdout.trim().slice(0, 2000) : '',
        stderr: typeof err.stderr === 'string' ? err.stderr.trim().slice(0, 2000) : '',
      };
    }
  }

  // 路径 B：Git 软链或 Git 克隆插件，严格仅允许 git pull --ff-only
  if (plugin.sourceType === 'git_symlink' || plugin.sourceType === 'git_clone') {
    const git = inspectLocalGitRepo(plugin.realPath, { requireRoot: !plugin.isSymlink });
    if (!git) {
      return {
        dirName: plugin.dirName,
        sourceType: plugin.sourceType,
        ok: false,
        status: 'refused_not_git',
        reason: '未能检测到有效本地 Git 仓库',
      };
    }
    if (git.isDirty) {
      return {
        dirName: plugin.dirName,
        sourceType: plugin.sourceType,
        ok: false,
        status: 'refused_dirty_worktree',
        reason: `工作区存在 ${git.dirtyCount} 处未提交改动，拒绝自动更新以防覆盖本地修改`,
      };
    }
    if (git.isDetached || !git.branch) {
      return {
        dirName: plugin.dirName,
        sourceType: plugin.sourceType,
        ok: false,
        status: 'refused_detached_head',
        reason: '仓库当前处于 detached HEAD 状态，拒绝自动更新',
      };
    }
    if (!git.remoteName) {
      return {
        dirName: plugin.dirName,
        sourceType: plugin.sourceType,
        ok: false,
        status: 'refused_no_remote',
        reason: '仓库未配置远端 remote，无法拉取更新',
      };
    }

    const plannedArgs = ['pull', '--ff-only', git.remoteName, git.branch];
    const plannedCommand = `git -C ${quoteForDisplay(plugin.realPath)} ${plannedArgs.join(' ')}`;

    if (dryRun) {
      return {
        dirName: plugin.dirName,
        sourceType: plugin.sourceType,
        ok: true,
        status: 'dry_run',
        mode: 'git_ff_only',
        plannedCommand,
        cwd: plugin.realPath,
        branch: git.branch,
        remoteName: git.remoteName,
        beforeSha: git.shortSha,
      };
    }

    const beforeAudit = auditPluginDir(plugin.realPath);
    const beforeVer = readCurrentPluginVersion(plugin.realPath).version;

    // 先 fetch 并检查 ahead/behind，存在分叉时在 pull 之前即精准拒绝
    const fetchRes = await runGit(
      plugin.realPath,
      ['fetch', '--quiet', git.remoteName, git.branch],
      timeoutMs,
    );
    if (!fetchRes.ok) {
      return {
        dirName: plugin.dirName,
        sourceType: plugin.sourceType,
        ok: false,
        status: 'failed',
        mode: 'git_ff_only',
        executedCommand: plannedCommand,
        reason: `git fetch 失败: ${fetchRes.stderr || '未知错误'}`,
      };
    }

    const countRes = await runGit(
      plugin.realPath,
      ['rev-list', '--left-right', '--count', 'HEAD...FETCH_HEAD'],
      timeoutMs,
    );
    if (countRes.ok) {
      const parts = countRes.stdout.split(/\s+/).map(Number);
      if (parts.length === 2 && !Number.isNaN(parts[0]) && !Number.isNaN(parts[1])) {
        const [ahead, behind] = parts;
        if (ahead > 0 && behind > 0) {
          return {
            dirName: plugin.dirName,
            sourceType: plugin.sourceType,
            ok: false,
            status: 'refused_diverged',
            mode: 'git_ff_only',
            ahead,
            behind,
            reason: `本地与远端已分叉（领先 ${ahead} / 落后 ${behind}），拒绝自动合并，请手动 rebase/merge`,
          };
        }
        if (behind === 0) {
          return {
            dirName: plugin.dirName,
            sourceType: plugin.sourceType,
            ok: true,
            status: 'already_up_to_date',
            mode: 'git_ff_only',
            beforeSha: git.shortSha,
            afterSha: git.shortSha,
            beforeVersion: beforeVer,
            afterVersion: beforeVer,
            ahead,
            behind: 0,
          };
        }
      }
    }

    const pullRes = await runGit(plugin.realPath, plannedArgs, timeoutMs);
    if (!pullRes.ok) {
      const isDiverged = /not possible to fast-forward/i.test(pullRes.stderr);
      return {
        dirName: plugin.dirName,
        sourceType: plugin.sourceType,
        ok: false,
        status: isDiverged ? 'refused_diverged' : 'failed',
        mode: 'git_ff_only',
        executedCommand: plannedCommand,
        reason: isDiverged
          ? '无法执行 fast-forward（分支已分叉），已安全中止'
          : `git pull --ff-only 失败: ${pullRes.stderr || '未知错误'}`,
      };
    }

    const afterGit = inspectLocalGitRepo(plugin.realPath, { requireRoot: !plugin.isSymlink });
    const afterAudit = auditPluginDir(plugin.realPath);
    const afterVerInfo = readCurrentPluginVersion(plugin.realPath);
    const auditDiff = diffAudits(beforeAudit, afterAudit);
    const postCheckPassed = !auditDiff.pluginJsonBroken;

    return {
      dirName: plugin.dirName,
      sourceType: plugin.sourceType,
      ok: postCheckPassed,
      status: postCheckPassed ? 'updated' : 'post_check_failed',
      mode: 'git_ff_only',
      executedCommand: plannedCommand,
      cwd: plugin.realPath,
      beforeSha: git.shortSha,
      afterSha: afterGit?.shortSha || null,
      beforeVersion: beforeVer,
      afterVersion: afterVerInfo.version,
      pluginJsonValid: afterAudit.pluginJsonExists ? afterAudit.pluginJsonValid : true,
      postCheckPassed,
      auditBefore: beforeAudit,
      auditAfter: afterAudit,
      auditDiff,
      reloadHint: buildReloadHint(auditDiff),
    };
  }

  // 路径 C：无 customUpdateCmd 的拷贝型插件，绝不擅自猜测安装命令
  return {
    dirName: plugin.dirName,
    sourceType: plugin.sourceType,
    ok: false,
    status: 'manual_action_required',
    reason: buildManualSuggestion(plugin),
  };
}

/**
 * 批量更新显式指定的插件目录名列表。
 * 强制拒绝空参数调用，防止意外全量盲更。
 *
 * @param {string[]} targetDirNames 显式指定的插件目录名数组
 * @param {{
 *   dryRun?: boolean,
 *   timeoutMs?: number,
 *   pluginsDir?: string,
 *   pluginsJsonPath?: string,
 *   workspaceDir?: string,
 *   includeWorkspace?: boolean,
 *   marketplaceDirs?: string[],
 *   configPath?: string,
 *   config?: object,
 *   env?: NodeJS.ProcessEnv
 * }} [options] 更新与扫描选项
 * @returns {Promise<{ ok: boolean, dryRun: boolean, error: string | null, results: object[] }>} 汇总结果
 */
export async function updatePlugins(targetDirNames, options = {}) {
  const targets = Array.isArray(targetDirNames)
    ? targetDirNames.map((s) => String(s).trim()).filter(Boolean)
    : [];

  if (targets.length === 0) {
    return {
      ok: false,
      dryRun: Boolean(options.dryRun),
      error: '拒绝无参数全量盲更：请显式指定要更新的插件目录名（例如 update <plugin-dir>）',
      results: [],
    };
  }

  const scan = scanPlugins(options);
  const byDir = new Map();
  for (const p of scan.plugins) {
    if (!byDir.has(p.dirName)) {
      byDir.set(p.dirName, p);
    }
  }

  const results = [];
  for (const target of targets) {
    const plugin = byDir.get(target);
    if (!plugin) {
      results.push({
        dirName: target,
        ok: false,
        status: 'not_found',
        reason: `未找到名为 "${target}" 的已安装插件`,
      });
      continue;
    }
    const res = await updateSinglePlugin(plugin, {
      dryRun: Boolean(options.dryRun),
      timeoutMs: options.timeoutMs,
    });
    results.push(res);
  }

  const allOk = results.every((r) => r.ok);
  return {
    ok: allOk,
    dryRun: Boolean(options.dryRun),
    error: null,
    results,
  };
}
