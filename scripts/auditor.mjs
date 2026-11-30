import fs from 'node:fs';
import path from 'node:path';
import { readJsoncFile } from './config.mjs';

/** `rules/` 常驻规则体积告警阈值（字节）：超过 4KB 提示注意底座税 */
export const RULES_WARN_BYTES = 4096;

/**
 * 递归收集目录下匹配扩展名的相对路径与字节大小。
 *
 * @param {string} baseDir 插件根目录
 * @param {string} subDir 待扫描子目录相对路径
 * @param {string} ext 扩展名过滤（如 `.md`），为空时不过滤
 * @returns {Array<{ relativePath: string, bytes: number }>} 匹配文件列表
 */
function collectFilesRecursive(baseDir, subDir, ext = '') {
  const targetDir = path.join(baseDir, subDir);
  if (!fs.existsSync(targetDir)) return [];

  let stat;
  try {
    stat = fs.statSync(targetDir);
  } catch {
    return [];
  }
  if (!stat.isDirectory()) return [];

  const collected = [];
  const stack = [targetDir];

  while (stack.length > 0) {
    const current = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        if (ext && !entry.name.toLowerCase().endsWith(ext.toLowerCase())) {
          continue;
        }
        try {
          const fileStat = fs.statSync(fullPath);
          if (fileStat.isFile()) {
            collected.push({
              relativePath: path.relative(baseDir, fullPath).split(path.sep).join('/'),
              bytes: fileStat.size,
            });
          }
        } catch {
          // 忽略悬空符号链接，避免单文件异常中断整体体检
        }
      }
    }
  }

  collected.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return collected;
}

/**
 * 统计 Hooks 配置文件中的 hook 数量（兼容数组或对象映射两种常见结构）。
 *
 * @param {unknown} data 解析后的 hooks.json 数据
 * @returns {number} 估算 hook 条目数
 */
function countHooksEntries(data) {
  if (!data || typeof data !== 'object') return 0;
  if (Array.isArray(data)) return data.length;
  const hooksRoot = data.hooks && typeof data.hooks === 'object' ? data.hooks : data;
  if (Array.isArray(hooksRoot)) return hooksRoot.length;
  let total = 0;
  for (const value of Object.values(hooksRoot)) {
    if (Array.isArray(value)) {
      total += value.length;
    } else if (value && typeof value === 'object') {
      total += 1;
    }
  }
  return total;
}

/**
 * 统计 MCP 配置文件中的 server 数量。
 *
 * @param {unknown} data 解析后的 mcp 配置文件数据
 * @returns {string[]} MCP server 名称列表
 */
function extractMcpServerNames(data) {
  if (!data || typeof data !== 'object') return [];
  const root =
    data.mcpServers && typeof data.mcpServers === 'object'
      ? data.mcpServers
      : data.servers && typeof data.servers === 'object'
        ? data.servers
        : null;
  if (!root || Array.isArray(root)) return [];
  return Object.keys(root).sort();
}

/**
 * 对单个插件目录执行纯本地 0 网络安全与底座税体检。
 * 重点检查：
 * 1. `agents/*.md`（Antigravity >= 1.5.17 自定义 Agent 触发 4x 配额消耗风险）
 * 2. `hooks.json` / `hooks/hooks.json`（拦截生命周期与重开会话要求）
 * 3. `mcp_config.json` / `mcp.json` / `plugin.json.mcpServers`（MCP 工具底座税）
 * 4. `rules/` 目录及 `rules/AGENTS.md` 等常驻规则字节大小
 * 5. `plugin.json` JSONC 合法性
 *
 * @param {string} pluginDir 插件目录路径（建议传真实目录或安装路径）
 * @returns {{
 *   pluginDir: string,
 *   pluginJsonExists: boolean,
 *   pluginJsonValid: boolean,
 *   pluginJsonError: string | null,
 *   fourXRisk: boolean,
 *   agentFiles: Array<{ relativePath: string, bytes: number }>,
 *   hasHooks: boolean,
 *   hooksFiles: string[],
 *   hookCount: number,
 *   hasMcp: boolean,
 *   mcpFiles: string[],
 *   mcpServers: string[],
 *   rulesFiles: Array<{ relativePath: string, bytes: number }>,
 *   rulesTotalBytes: number,
 *   rulesAgentsMdBytes: number,
 *   riskLevel: 'safe' | 'info' | 'warn' | 'high',
 *   warnings: string[]
 * }} 体检报告
 */
export function auditPluginDir(pluginDir) {
  const warnings = [];

  const pluginJsonPath = path.join(pluginDir, 'plugin.json');
  const pluginJsonRes = readJsoncFile(pluginJsonPath);
  const pluginJsonExists = pluginJsonRes.exists;
  const pluginJsonValid = pluginJsonRes.exists ? pluginJsonRes.ok : false;
  const pluginJsonError = pluginJsonRes.error;

  if (pluginJsonExists && !pluginJsonValid) {
    warnings.push(`plugin.json 解析失败: ${pluginJsonError}`);
  }

  // 1. 4x 配额风险：扫描 agents/*.md
  const agentFiles = collectFilesRecursive(pluginDir, 'agents', '.md');
  const fourXRisk = agentFiles.length > 0;
  if (fourXRisk) {
    warnings.push(
      `检测到 ${agentFiles.length} 个自定义 Agent (${agentFiles.map((f) => f.relativePath).join(', ')})，存在 4x 配额消耗风险`,
    );
  }

  // 2. Hooks 检测
  const candidateHookPaths = ['hooks.json', 'hooks/hooks.json'];
  const hooksFiles = [];
  let hookCount = 0;
  for (const rel of candidateHookPaths) {
    const full = path.join(pluginDir, rel);
    if (fs.existsSync(full)) {
      hooksFiles.push(rel);
      const parsed = readJsoncFile(full);
      if (parsed.ok) {
        hookCount += countHooksEntries(parsed.data);
      }
    }
  }
  const hasHooks = hooksFiles.length > 0;
  if (hasHooks) {
    warnings.push(`包含 Hooks 配置 (${hooksFiles.join(', ')})，变更后需重开会话或重启生效`);
  }

  // 3. MCP 底座税检测
  const candidateMcpPaths = ['mcp_config.json', 'mcp.json', '.mcp.json'];
  const mcpFiles = [];
  const mcpServerSet = new Set();
  for (const rel of candidateMcpPaths) {
    const full = path.join(pluginDir, rel);
    if (fs.existsSync(full)) {
      mcpFiles.push(rel);
      const parsed = readJsoncFile(full);
      if (parsed.ok) {
        for (const name of extractMcpServerNames(parsed.data)) {
          mcpServerSet.add(name);
        }
      }
    }
  }
  if (pluginJsonRes.ok && pluginJsonRes.data && typeof pluginJsonRes.data === 'object') {
    for (const name of extractMcpServerNames(pluginJsonRes.data)) {
      mcpServerSet.add(name);
    }
  }
  const mcpServers = [...mcpServerSet].sort();
  const hasMcp = mcpFiles.length > 0 || mcpServers.length > 0;
  if (hasMcp) {
    const detail = mcpServers.length > 0 ? mcpServers.join(', ') : mcpFiles.join(', ');
    warnings.push(`包含 MCP 配置 (${detail})，会增加每轮常驻底座税，变更需重开会话`);
  }

  // 4. rules/ 常驻规则字节大小检测
  const rulesFiles = collectFilesRecursive(pluginDir, 'rules', '.md');
  let rulesTotalBytes = 0;
  let rulesAgentsMdBytes = 0;
  for (const file of rulesFiles) {
    rulesTotalBytes += file.bytes;
    const base = path.basename(file.relativePath).toUpperCase();
    if (base === 'AGENTS.MD' || base === 'GEMINI.MD') {
      rulesAgentsMdBytes += file.bytes;
    }
  }
  if (rulesTotalBytes > RULES_WARN_BYTES) {
    warnings.push(
      `rules/ 常驻规则体积偏大 (${rulesTotalBytes} B > ${RULES_WARN_BYTES} B)，每轮对话都会注入上下文`,
    );
  }

  // 综合风险评级
  let riskLevel = 'safe';
  if (fourXRisk || (pluginJsonExists && !pluginJsonValid)) {
    riskLevel = 'high';
  } else if (hasHooks || hasMcp || rulesTotalBytes > RULES_WARN_BYTES) {
    riskLevel = 'warn';
  } else if (rulesTotalBytes > 0) {
    riskLevel = 'info';
  }

  return {
    pluginDir,
    pluginJsonExists,
    pluginJsonValid,
    pluginJsonError,
    fourXRisk,
    agentFiles,
    hasHooks,
    hooksFiles,
    hookCount,
    hasMcp,
    mcpFiles,
    mcpServers,
    rulesFiles,
    rulesTotalBytes,
    rulesAgentsMdBytes,
    riskLevel,
    warnings,
  };
}

/**
 * 对比插件更新前后的体检结果，识别新引入的 4x 风险、Hooks、MCP 或规则体积膨胀。
 *
 * @param {ReturnType<typeof auditPluginDir>} before 更新前体检报告
 * @param {ReturnType<typeof auditPluginDir>} after 更新后体检报告
 * @returns {{
 *   newlyAddedAgents: string[],
 *   newlyAddedHooks: string[],
 *   newlyAddedMcpFiles: string[],
 *   newlyAddedMcpServers: string[],
 *   rulesDeltaBytes: number,
 *   pluginJsonBroken: boolean,
 *   requiresRestart: boolean,
 *   alerts: string[]
 * }} 差异告警报告
 */
export function diffAudits(before, after) {
  const beforeAgents = new Set((before?.agentFiles || []).map((f) => f.relativePath));
  const newlyAddedAgents = (after?.agentFiles || [])
    .map((f) => f.relativePath)
    .filter((p) => !beforeAgents.has(p));

  const beforeHooks = new Set(before?.hooksFiles || []);
  const newlyAddedHooks = (after?.hooksFiles || []).filter((p) => !beforeHooks.has(p));

  const beforeMcpFiles = new Set(before?.mcpFiles || []);
  const newlyAddedMcpFiles = (after?.mcpFiles || []).filter((p) => !beforeMcpFiles.has(p));

  const beforeMcpServers = new Set(before?.mcpServers || []);
  const newlyAddedMcpServers = (after?.mcpServers || []).filter((s) => !beforeMcpServers.has(s));

  const rulesDeltaBytes = (after?.rulesTotalBytes || 0) - (before?.rulesTotalBytes || 0);
  const pluginJsonBroken = Boolean(after?.pluginJsonExists && !after?.pluginJsonValid);

  const alerts = [];
  if (pluginJsonBroken) {
    alerts.push(`[严重] 更新后 plugin.json 无效: ${after.pluginJsonError}`);
  }
  if (newlyAddedAgents.length > 0) {
    alerts.push(
      `[高危 4x 风险] 更新新引入自定义 Agent: ${newlyAddedAgents.join(', ')}`,
    );
  }
  if (newlyAddedHooks.length > 0) {
    alerts.push(`[Hooks 变更] 更新新引入 Hooks 配置: ${newlyAddedHooks.join(', ')}`);
  }
  if (newlyAddedMcpFiles.length > 0 || newlyAddedMcpServers.length > 0) {
    const added = [...newlyAddedMcpFiles, ...newlyAddedMcpServers];
    alerts.push(`[MCP 变更] 更新新引入 MCP 配置: ${added.join(', ')}`);
  }
  if (rulesDeltaBytes > 512) {
    alerts.push(
      `[规则膨胀] rules/ 体积增加 +${rulesDeltaBytes} B (当前 ${after.rulesTotalBytes} B)`,
    );
  }

  const requiresRestart =
    newlyAddedHooks.length > 0 ||
    newlyAddedMcpFiles.length > 0 ||
    newlyAddedMcpServers.length > 0 ||
    Boolean(after?.hasHooks) ||
    Boolean(after?.hasMcp);

  return {
    newlyAddedAgents,
    newlyAddedHooks,
    newlyAddedMcpFiles,
    newlyAddedMcpServers,
    rulesDeltaBytes,
    pluginJsonBroken,
    requiresRestart,
    alerts,
  };
}
