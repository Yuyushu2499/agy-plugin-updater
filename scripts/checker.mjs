import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { normalizeRepoUrl } from './config.mjs';

const execFileAsync = promisify(execFile);

/**
 * 解析并比较两个 SemVer 字符串（自动剥离前缀 `v` 与 `+build` 元数据）。
 *
 * @param {string | null | undefined} versionA 版本 A
 * @param {string | null | undefined} versionB 版本 B
 * @returns {-1 | 0 | 1 | null} A < B 返回 -1，相等返回 0，A > B 返回 1；无法解析返回 null
 */
export function compareSemver(versionA, versionB) {
  const parse = (input) => {
    if (typeof input !== 'string') return null;
    const cleaned = input.trim().replace(/^v/i, '').split('+')[0];
    const match = cleaned.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
    if (!match) return null;
    return {
      major: Number(match[1]),
      minor: Number(match[2]),
      patch: Number(match[3]),
      pre: match[4] ? match[4].split('.') : [],
    };
  };

  const a = parse(versionA);
  const b = parse(versionB);
  if (!a || !b) return null;

  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }

  if (a.pre.length === 0 && b.pre.length === 0) return 0;
  if (a.pre.length === 0) return 1;
  if (b.pre.length === 0) return -1;

  const len = Math.max(a.pre.length, b.pre.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= a.pre.length) return -1;
    if (i >= b.pre.length) return 1;
    const idA = a.pre[i];
    const idB = b.pre[i];
    if (idA === idB) continue;
    const numA = /^\d+$/.test(idA);
    const numB = /^\d+$/.test(idB);
    if (numA && numB) return Number(idA) < Number(idB) ? -1 : 1;
    if (numA) return -1;
    if (numB) return 1;
    return idA < idB ? -1 : 1;
  }
  return 0;
}

/**
 * 默认异步只读 Git 执行器。
 *
 * @param {string} cwd 仓库目录
 * @param {string[]} args git 参数
 * @param {number} timeoutMs 超时毫秒数
 * @returns {Promise<{ ok: boolean, stdout: string, stderr: string }>} 执行结果
 */
async function defaultGitExec(cwd, args, timeoutMs = 10000) {
  try {
    const { stdout, stderr } = await execFileAsync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      timeout: timeoutMs,
      env: {
        ...process.env,
        // 禁止在只读检查阶段弹出交互式凭据提示，防止 CLI 挂死
        GIT_TERMINAL_PROMPT: '0',
      },
    });
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err) {
    return {
      ok: false,
      stdout: typeof err.stdout === 'string' ? err.stdout.trim() : '',
      stderr: typeof err.stderr === 'string' ? err.stderr.trim() : err.message || String(err),
    };
  }
}

/**
 * 带超时控制的只读 HTTP JSON 请求封装。
 *
 * @param {typeof fetch} fetchFn fetch 实现（便于单测注入离线 mock）
 * @param {string} url 目标 URL
 * @param {Record<string, string>} headers 请求头
 * @param {number} timeoutMs 超时毫秒数
 * @returns {Promise<{ ok: boolean, status: number, data: any, error: string | null }>} 响应结果
 */
async function fetchJson(fetchFn, url, headers = {}, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        data: null,
        error: `HTTP ${res.status}`,
      };
    }
    const data = await res.json();
    return { ok: true, status: res.status, data, error: null };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      data: null,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 纯只读检查单个 Git 仓库（`git ls-remote` + 本地对象图 ahead/behind 计算，不修改 `.git`）。
 *
 * @param {string} repoDir 仓库目录
 * @param {object} gitInfo 扫描阶段采集的本地 Git 状态
 * @param {{ gitExecFn: typeof defaultGitExec, timeoutMs: number }} ctx 执行上下文
 * @returns {Promise<object>} Git 版本比对结果
 */
async function checkGitRepo(repoDir, gitInfo, { gitExecFn, timeoutMs }) {
  if (!gitInfo || !gitInfo.remoteName) {
    return {
      status: 'no_remote',
      localRef: gitInfo?.shortSha || null,
      remoteRef: null,
      ahead: null,
      behind: null,
      canFastForward: false,
      reason: '未配置远端 Git remote',
    };
  }

  const refSpec = gitInfo.branch ? `refs/heads/${gitInfo.branch}` : 'HEAD';
  const lsRes = await gitExecFn(repoDir, ['ls-remote', gitInfo.remoteName, refSpec], timeoutMs);
  if (!lsRes.ok) {
    return {
      status: 'error',
      localRef: gitInfo.shortSha,
      remoteRef: null,
      ahead: null,
      behind: null,
      canFastForward: false,
      reason: `git ls-remote 失败: ${lsRes.stderr || '未知错误'}`,
    };
  }

  const firstLine = lsRes.stdout.split(/\r?\n/).find(Boolean);
  const remoteSha = firstLine ? firstLine.split(/\s+/)[0] : null;
  if (!remoteSha) {
    return {
      status: 'remote_ref_not_found',
      localRef: gitInfo.shortSha,
      remoteRef: null,
      ahead: null,
      behind: null,
      canFastForward: false,
      reason: `远端未找到分支引用 ${refSpec}`,
    };
  }

  const remoteShortSha = remoteSha.slice(0, 8);
  if (remoteSha === gitInfo.headSha) {
    return {
      status: 'up_to_date',
      localRef: gitInfo.shortSha,
      remoteRef: remoteShortSha,
      remoteSha,
      ahead: 0,
      behind: 0,
      canFastForward: false,
      reason: null,
    };
  }

  // 检查远端提交是否已在本地对象库中：若存在即可精确计算 ahead/behind，避免把本地领先误判为有更新
  const hasRemoteObj = await gitExecFn(repoDir, ['cat-file', '-e', `${remoteSha}^{commit}`], timeoutMs);
  let ahead = null;
  let behind = null;
  let status = 'update_available';
  let reason = null;

  if (hasRemoteObj.ok) {
    const revRes = await gitExecFn(
      repoDir,
      ['rev-list', '--left-right', '--count', `${gitInfo.headSha}...${remoteSha}`],
      timeoutMs,
    );
    if (revRes.ok) {
      const parts = revRes.stdout.split(/\s+/).map(Number);
      if (parts.length === 2 && !Number.isNaN(parts[0]) && !Number.isNaN(parts[1])) {
        [ahead, behind] = parts;
        if (ahead > 0 && behind === 0) {
          status = 'ahead';
          reason = `本地领先远端 ${ahead} 个提交`;
        } else if (ahead > 0 && behind > 0) {
          status = 'diverged';
          reason = `本地与远端已分叉（领先 ${ahead} / 落后 ${behind}）`;
        } else if (behind > 0) {
          status = 'update_available';
        }
      }
    }
  } else {
    // 远端提交尚未拉取到本地；额外检查本地相对上游追踪分支是否有未推送提交
    const trackRes = await gitExecFn(
      repoDir,
      ['rev-list', '--left-right', '--count', 'HEAD...@{u}'],
      timeoutMs,
    );
    if (trackRes.ok) {
      const parts = trackRes.stdout.split(/\s+/).map(Number);
      if (parts.length === 2 && !Number.isNaN(parts[0]) && parts[0] > 0) {
        ahead = parts[0];
        status = 'diverged';
        reason = `本地存在 ${ahead} 个未推送提交且远端已有新提交`;
      } else {
        ahead = 0;
      }
    }
  }

  const blockedReasons = [];
  if (gitInfo.isDirty) blockedReasons.push(`工作区有 ${gitInfo.dirtyCount} 处未提交改动`);
  if (gitInfo.isDetached) blockedReasons.push('当前处于 detached HEAD');
  if (status === 'diverged') blockedReasons.push(reason || '分支已分叉');

  return {
    status,
    localRef: gitInfo.shortSha,
    remoteRef: remoteShortSha,
    remoteSha,
    ahead,
    behind,
    canFastForward: status === 'update_available' && !gitInfo.isDirty && !gitInfo.isDetached,
    reason: blockedReasons.length > 0 ? blockedReasons.join('；') : reason,
  };
}

/**
 * 通过 GitHub Releases / Tags API 执行只读版本比对。
 *
 * @param {{ owner: string, repo: string, normalized: string }} githubRepo GitHub 仓库信息
 * @param {string | null} localVersion 本地版本
 * @param {{ fetchFn: typeof fetch, timeoutMs: number, env: NodeJS.ProcessEnv }} ctx 执行上下文
 * @returns {Promise<object>} GitHub 版本检查结果
 */
async function checkGithubRelease(githubRepo, localVersion, { fetchFn, timeoutMs, env }) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'agy-plugin-updater',
  };
  const token = env.GITHUB_TOKEN || env.GH_TOKEN;
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const releaseUrl = `https://api.github.com/repos/${githubRepo.owner}/${githubRepo.repo}/releases/latest`;
  const releaseRes = await fetchJson(fetchFn, releaseUrl, headers, timeoutMs);

  let latestTag = null;
  let htmlUrl = `https://github.com/${githubRepo.owner}/${githubRepo.repo}`;
  let publishedAt = null;
  let releaseNotes = null;
  let sourceKind = 'github_release';

  if (releaseRes.ok && releaseRes.data && releaseRes.data.tag_name) {
    latestTag = String(releaseRes.data.tag_name).trim();
    htmlUrl = releaseRes.data.html_url || htmlUrl;
    publishedAt = releaseRes.data.published_at || null;
    if (typeof releaseRes.data.body === 'string' && releaseRes.data.body.trim()) {
      releaseNotes = releaseRes.data.body.trim().slice(0, 1200);
    }
  } else if (releaseRes.status === 404) {
    // 仓库未发布正式 Release 时回退读取 Tags
    sourceKind = 'github_tag';
    const tagsUrl = `https://api.github.com/repos/${githubRepo.owner}/${githubRepo.repo}/tags?per_page=10`;
    const tagsRes = await fetchJson(fetchFn, tagsUrl, headers, timeoutMs);
    if (!tagsRes.ok || !Array.isArray(tagsRes.data)) {
      return {
        status: 'error',
        latestVersion: null,
        sourceKind,
        reason: `GitHub Tags 查询失败: ${tagsRes.error || '响应格式异常'}`,
      };
    }
    if (tagsRes.data.length === 0) {
      return {
        status: 'no_releases',
        latestVersion: null,
        sourceKind,
        reason: 'GitHub 仓库尚无 Release 或 Tag',
      };
    }
    const validSemverTags = tagsRes.data
      .map((t) => String(t.name || '').trim())
      .filter((tag) => compareSemver(tag, '0.0.0') !== null)
      .sort((a, b) => compareSemver(b, a));
    latestTag = validSemverTags[0] || String(tagsRes.data[0].name || '').trim();
    htmlUrl = `https://github.com/${githubRepo.owner}/${githubRepo.repo}/releases/tag/${latestTag}`;
  } else {
    return {
      status: 'error',
      latestVersion: null,
      sourceKind,
      reason: `GitHub Release 查询失败: ${releaseRes.error || '未知错误'}`,
    };
  }

  const latestVersion = latestTag.replace(/^v/i, '');
  let status = 'unknown';
  if (localVersion) {
    const cmp = compareSemver(localVersion, latestVersion);
    if (cmp === null) {
      status = localVersion === latestVersion ? 'up_to_date' : 'update_available';
    } else if (cmp < 0) {
      status = 'update_available';
    } else if (cmp === 0) {
      status = 'up_to_date';
    } else {
      status = 'ahead';
    }
  } else {
    status = 'update_available';
  }

  return {
    status,
    latestVersion,
    latestTag,
    sourceKind,
    releaseUrl: htmlUrl,
    publishedAt,
    releaseNotes,
    reason: null,
  };
}

/**
 * 通过 npm registry 检查 `npm_copy` 类型插件。
 * 强制以 `package.json.name` 为查询键，并与本地 `repository` URL 做一致性交叉校验，防止同名无关包误判。
 *
 * @param {object} plugin 已扫描插件对象
 * @param {{ fetchFn: typeof fetch, timeoutMs: number, env: NodeJS.ProcessEnv }} ctx 执行上下文
 * @returns {Promise<object>} npm 版本检查结果
 */
async function checkNpmPackage(plugin, ctx) {
  const pkgName = plugin.packageName;
  const localVersion = plugin.packageVersion || plugin.version;
  const url = `https://registry.npmjs.org/${encodeURIComponent(pkgName)}`;
  const res = await fetchJson(
    ctx.fetchFn,
    url,
    { Accept: 'application/json', 'User-Agent': 'agy-plugin-updater' },
    ctx.timeoutMs,
  );

  if (!res.ok) {
    // npm 上未找到该包时，若本地有 GitHub 仓库则自动降级查 GitHub Releases/Tags
    if (res.status === 404 && plugin.githubRepo) {
      const gh = await checkGithubRelease(plugin.githubRepo, localVersion, ctx);
      return {
        ...gh,
        checkedPackageName: pkgName,
        fallbackFrom: 'npm_404',
      };
    }
    return {
      status: 'error',
      checkedPackageName: pkgName,
      latestVersion: null,
      reason: `npm registry 查询 ${pkgName} 失败: ${res.error}`,
    };
  }

  const data = res.data || {};
  const latestVersion = data['dist-tags']?.latest || null;
  if (!latestVersion) {
    return {
      status: 'error',
      checkedPackageName: pkgName,
      latestVersion: null,
      reason: `npm 包 ${pkgName} 缺少 dist-tags.latest`,
    };
  }

  const latestMeta = data.versions?.[latestVersion] || data;
  const localRepo = normalizeRepoUrl(plugin.packageRepository || plugin.pluginRepository);
  const remoteRepo = normalizeRepoUrl(latestMeta.repository || data.repository);

  if (localRepo && remoteRepo && localRepo !== remoteRepo) {
    return {
      status: 'npm_repo_mismatch',
      checkedPackageName: pkgName,
      latestVersion,
      localRepo,
      remoteRepo,
      repoMismatch: true,
      reason: `npm 包 ${pkgName} 的仓库 (${remoteRepo}) 与本地 (${localRepo}) 不一致，已拦截防误判`,
    };
  }

  let status = 'unknown';
  if (localVersion) {
    const cmp = compareSemver(localVersion, latestVersion);
    if (cmp === null) {
      status = localVersion === latestVersion ? 'up_to_date' : 'update_available';
    } else if (cmp < 0) {
      status = 'update_available';
    } else if (cmp === 0) {
      status = 'up_to_date';
    } else {
      status = 'ahead';
    }
  } else {
    status = 'update_available';
  }

  return {
    status,
    checkedPackageName: pkgName,
    latestVersion,
    localRepo,
    remoteRepo,
    repoMismatch: false,
    releaseUrl: `https://www.npmjs.com/package/${pkgName}`,
    reason: null,
  };
}

/**
 * 检查单个插件的更新状态（严格只读，不修改任何工作区文件）。
 *
 * @param {object} plugin `scanPlugins()` 返回的单个插件条目
 * @param {{ fetchFn?: typeof fetch, gitExecFn?: typeof defaultGitExec, timeoutMs?: number, env?: NodeJS.ProcessEnv }} [options] 检查选项
 * @returns {Promise<object>} 单个插件的检查结果
 */
export async function checkPlugin(plugin, options = {}) {
  const ctx = {
    fetchFn: options.fetchFn || globalThis.fetch,
    gitExecFn: options.gitExecFn || defaultGitExec,
    timeoutMs: options.timeoutMs || 10000,
    env: options.env || process.env,
  };

  const base = {
    dirName: plugin.dirName,
    pluginName: plugin.pluginName,
    displayName: plugin.displayName,
    scope: plugin.scope,
    sourceType: plugin.sourceType,
    currentVersion: plugin.version,
    packageName: plugin.packageName,
    installPath: plugin.installPath,
    realPath: plugin.realPath,
    ignored: Boolean(plugin.config?.ignored),
    pinnedVersion: plugin.config?.pinnedVersion || null,
    customUpdateCmd: plugin.config?.customUpdateCmd || null,
    audit: plugin.audit,
  };

  if (plugin.config?.ignored) {
    return { ...base, status: 'ignored', latestVersion: null, reason: '已在本地配置中忽略' };
  }

  if (plugin.sourceType === 'marketplace') {
    return {
      ...base,
      status: 'marketplace_skipped',
      latestVersion: null,
      reason: '官方/Partner Marketplace 插件，由 Antigravity 自动维护',
    };
  }

  if (plugin.sourceType === 'suspected_marketplace') {
    return {
      ...base,
      status: 'suspected_marketplace',
      latestVersion: null,
      marketplaceSignals: plugin.marketplaceSignals,
      reason: `命中疑似官方特征 (${plugin.marketplaceSignals.join(', ')})，默认跳过`,
    };
  }

  if (plugin.sourceType === 'broken_symlink') {
    return {
      ...base,
      status: 'broken_symlink',
      latestVersion: null,
      reason: '符号链接目标不存在',
    };
  }

  if (plugin.sourceType === 'local_custom') {
    return {
      ...base,
      status: 'local_only',
      latestVersion: null,
      reason: '纯本地自定义插件（无 Git / npm / GitHub 上游）',
    };
  }

  if (plugin.sourceType === 'git_symlink' || plugin.sourceType === 'git_clone') {
    const gitCheck = await checkGitRepo(plugin.realPath, plugin.git, ctx);
    let finalStatus = gitCheck.status;
    if (base.pinnedVersion && finalStatus === 'update_available') {
      finalStatus = 'pinned';
    }
    return {
      ...base,
      status: finalStatus,
      currentVersion: plugin.version || plugin.git?.shortSha || null,
      latestVersion: gitCheck.remoteRef || null,
      gitCheck,
      canAutoUpdate: Boolean(gitCheck.canFastForward && !base.pinnedVersion),
      reason: base.pinnedVersion && gitCheck.status === 'update_available'
        ? `已锁定版本 ${base.pinnedVersion}`
        : gitCheck.reason,
    };
  }

  if (plugin.sourceType === 'local_repo_copy') {
    const lr = plugin.localRepo;
    if (!lr || !lr.exists) {
      return {
        ...base,
        status: 'source_missing',
        latestVersion: null,
        sourceRepoDir: lr?.sourceRepoDir || null,
        reason: `源本地仓库路径不存在: ${lr?.sourceRepoDir || '未提供'}`,
      };
    }

    let remoteCheck = null;
    if (lr.git && lr.git.remoteName) {
      remoteCheck = await checkGitRepo(lr.sourceRepoDir, lr.git, ctx);
    }

    const installedCommit = lr.recordedCommit ? String(lr.recordedCommit) : null;
    const sourceHead = lr.git?.headSha || null;
    const commitBehindLocalRepo =
      Boolean(installedCommit && sourceHead && !sourceHead.startsWith(installedCommit));
    const versionBehindLocalRepo =
      Boolean(
        plugin.version &&
          lr.sourceVersion &&
          compareSemver(plugin.version, lr.sourceVersion) === -1,
      );
    const remoteHasUpdate = remoteCheck?.status === 'update_available';

    let status = 'up_to_date';
    const reasons = [];
    if (commitBehindLocalRepo || versionBehindLocalRepo) {
      status = 'update_available';
      reasons.push(`本地源仓库已有更新 (${lr.sourceVersion || lr.git?.shortSha || 'new'})`);
    }
    if (remoteHasUpdate) {
      status = 'update_available';
      reasons.push(`本地源仓库远端有新提交 (${remoteCheck.remoteRef})`);
    }
    if (base.pinnedVersion && status === 'update_available') {
      status = 'pinned';
      reasons.push(`已锁定版本 ${base.pinnedVersion}`);
    }

    return {
      ...base,
      status,
      latestVersion: remoteCheck?.remoteRef || lr.sourceVersion || lr.git?.shortSha || null,
      localRepoCheck: {
        sourceRepoDir: lr.sourceRepoDir,
        installedCommit,
        sourceHeadSha: sourceHead,
        sourceVersion: lr.sourceVersion,
        remoteCheck,
      },
      canAutoUpdate: Boolean(base.customUpdateCmd && status === 'update_available'),
      reason: reasons.length > 0 ? reasons.join('；') : null,
    };
  }

  if (plugin.sourceType === 'npm_copy') {
    const npmRes = await checkNpmPackage(plugin, ctx);
    let finalStatus = npmRes.status;
    let reason = npmRes.reason;
    if (base.pinnedVersion && finalStatus === 'update_available') {
      finalStatus = 'pinned';
      reason = `已锁定版本 ${base.pinnedVersion}（最新 ${npmRes.latestVersion}）`;
    }
    return {
      ...base,
      status: finalStatus,
      currentVersion: plugin.packageVersion || plugin.version,
      latestVersion: npmRes.latestVersion || null,
      npmCheck: npmRes,
      releaseUrl: npmRes.releaseUrl || null,
      releaseNotes: npmRes.releaseNotes || null,
      canAutoUpdate: Boolean(base.customUpdateCmd && finalStatus === 'update_available'),
      reason,
    };
  }

  if (plugin.sourceType === 'github_copy') {
    const ghRes = await checkGithubRelease(plugin.githubRepo, plugin.version, ctx);
    let finalStatus = ghRes.status;
    let reason = ghRes.reason;
    if (base.pinnedVersion && finalStatus === 'update_available') {
      finalStatus = 'pinned';
      reason = `已锁定版本 ${base.pinnedVersion}（最新 ${ghRes.latestVersion}）`;
    }
    return {
      ...base,
      status: finalStatus,
      latestVersion: ghRes.latestVersion || null,
      githubCheck: ghRes,
      releaseUrl: ghRes.releaseUrl || null,
      releaseNotes: ghRes.releaseNotes || null,
      canAutoUpdate: Boolean(base.customUpdateCmd && finalStatus === 'update_available'),
      reason,
    };
  }

  return {
    ...base,
    status: 'unknown',
    latestVersion: null,
    reason: '未识别的来源类型',
  };
}

/**
 * 批量并发检查多个插件的更新状态（带并发上限，避免触发上游限流）。
 *
 * @param {object[]} plugins 插件列表
 * @param {{ concurrency?: number, fetchFn?: typeof fetch, gitExecFn?: typeof defaultGitExec, timeoutMs?: number, env?: NodeJS.ProcessEnv }} [options] 选项
 * @returns {Promise<{ checkedAt: string, results: object[], summary: object }>} 汇总结果
 */
export async function checkPlugins(plugins, options = {}) {
  const concurrency = Math.max(1, options.concurrency || 5);
  const results = new Array(plugins.length);
  let cursor = 0;

  async function worker() {
    while (cursor < plugins.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await checkPlugin(plugins[idx], options);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, plugins.length) }, () => worker());
  await Promise.all(workers);

  const byStatus = {};
  for (const item of results) {
    byStatus[item.status] = (byStatus[item.status] || 0) + 1;
  }

  return {
    checkedAt: new Date().toISOString(),
    results,
    summary: {
      total: results.length,
      updatesAvailable: byStatus.update_available || 0,
      byStatus,
    },
  };
}
