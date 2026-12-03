import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { auditPluginDir, diffAudits, RULES_WARN_BYTES } from '../scripts/auditor.mjs';
import {
  getPluginConfig,
  initConfigFile,
  isSameFsPath,
  loadConfig,
  normalizeRepoUrl,
  parseGithubRepo,
  parseJsonc,
  resolveConfigPath,
} from '../scripts/config.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('config.mjs — JSONC 解析、URL 规范化与配置覆盖', () => {
  it('正确解析含单行注释、块注释、URL 字符串与尾随逗号的 JSONC', () => {
    const raw = `\uFEFF{
      // 注释内容
      "name": "agy-plugin-updater",
      /* 多行
         块注释 */
      "repository": "https://github.com/Yuyushu2499/agy-plugin-updater", // 行尾注释
      "keywords": [
        "antigravity",
        "updater",
      ],
    }`;
    const parsed = parseJsonc(raw);
    assert.equal(parsed.name, 'agy-plugin-updater');
    assert.equal(parsed.repository, 'https://github.com/Yuyushu2499/agy-plugin-updater');
    assert.deepEqual(parsed.keywords, ['antigravity', 'updater']);
  });

  it('无效 JSONC 抛出语法错误', () => {
    assert.throws(() => parseJsonc('{ "name": }'));
  });

  it('跨平台路径比较兼容 Windows 盘符大小写与斜杠差异', () => {
    assert.equal(
      isSameFsPath('c:/Users/Demo/.gemini/config/plugins/foo', 'C:\\Users\\Demo\\.gemini\\config\\plugins\\foo\\', 'win32'),
      true,
    );
    assert.equal(isSameFsPath('/tmp/a', '/tmp/A', 'darwin'), false);
    assert.equal(isSameFsPath('/tmp/a', '/tmp/a', 'darwin'), true);
  });

  it('规范化各类 Git 仓库 URL 并提取 GitHub owner/repo', () => {
    assert.equal(
      normalizeRepoUrl('git+https://github.com/Upstash/Context7.git'),
      'github.com/upstash/context7',
    );
    assert.equal(
      normalizeRepoUrl({ type: 'git', url: 'git@github.com:User/Repo.git' }),
      'github.com/user/repo',
    );
    assert.equal(normalizeRepoUrl('github:Foo/Bar'), 'github.com/foo/bar');
    assert.equal(
      normalizeRepoUrl('https://github.com/Owner/Proj/tree/main/packages/a'),
      'github.com/owner/proj',
    );
    assert.deepEqual(parseGithubRepo('https://github.com/Owner/Proj.git'), {
      owner: 'owner',
      repo: 'proj',
      normalized: 'github.com/owner/proj',
    });
    assert.equal(parseGithubRepo('https://gitlab.com/owner/proj'), null);
  });

  it('配置路径优先级：显式 --config > 环境变量 > 默认路径，并支持 initConfigFile 与合并策略', () => {
    const tmp = makeTempDir('agy-cfg-');
    try {
      const envPath = path.join(tmp, 'env-cfg.json');
      const argPath = path.join(tmp, 'arg-cfg.json');

      assert.equal(
        resolveConfigPath({ configPath: argPath, env: { AGY_PLUGIN_UPDATER_CONFIG: envPath } }),
        path.resolve(argPath),
      );
      assert.equal(
        resolveConfigPath({ env: { AGY_PLUGIN_UPDATER_CONFIG: envPath } }),
        path.resolve(envPath),
      );
      assert.ok(resolveConfigPath({ env: {} }).endsWith(path.join('.gemini', 'config', 'plugin-updater.json')));

      // 文件不存在时返回空默认配置
      const missing = loadConfig({ configPath: argPath });
      assert.equal(missing.exists, false);
      assert.equal(missing.ok, true);

      // 初始化模板且默认不覆盖
      const init1 = initConfigFile({ configPath: argPath });
      assert.equal(init1.created, true);
      assert.equal(init1.skipped, false);

      fs.writeFileSync(
        argPath,
        `{
          // JSONC 配置
          "marketplaceDirs": ["context7"],
          "ignore": ["ignored-plug"],
          "pin": { "pinned-plug": "1.2.3" },
          "customUpdateCmd": { "npm-plug": "npm i -g tokless@latest" },
          "plugins": {
            "pinned-plug": { "pin": "2.0.0", "marketplace": false }
          },
        }`,
        'utf8',
      );

      const init2 = initConfigFile({ configPath: argPath });
      assert.equal(init2.skipped, true);

      const loaded = loadConfig({ configPath: argPath });
      assert.equal(loaded.ok, true);
      assert.equal(getPluginConfig(loaded.config, 'context7').marketplaceOverride, true);
      assert.equal(getPluginConfig(loaded.config, 'ignored-plug').ignored, true);
      assert.equal(getPluginConfig(loaded.config, 'pinned-plug').pinnedVersion, '2.0.0');
      assert.equal(getPluginConfig(loaded.config, 'pinned-plug').marketplaceOverride, false);
      assert.equal(getPluginConfig(loaded.config, 'npm-plug').customUpdateCmd, 'npm i -g tokless@latest');

      // --force 允许覆盖
      const init3 = initConfigFile({ configPath: argPath, force: true });
      assert.equal(init3.overwritten, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('auditor.mjs — 自定义 Agent、Hooks、MCP、Rules 体积体检与差异对比', () => {
  it('识别纯净插件、自定义 Agent（仅 info）、Hooks、MCP 与 rules 膨胀', () => {
    const tmp = makeTempDir('agy-audit-');
    try {
      const cleanDir = path.join(tmp, 'clean-plugin');
      fs.mkdirSync(cleanDir, { recursive: true });
      fs.writeFileSync(path.join(cleanDir, 'plugin.json'), '{"name":"clean-plugin"}');

      const cleanAudit = auditPluginDir(cleanDir);
      assert.equal(cleanAudit.riskLevel, 'safe');
      assert.equal(cleanAudit.hasAgents, false);
      assert.equal(cleanAudit.hasHooks, false);
      assert.equal(cleanAudit.hasMcp, false);
      assert.equal(cleanAudit.rulesTotalBytes, 0);

      // 仅注入 agents/*.md：记录自定义 Agent，评级应为 info（不再评为 high 风险）
      fs.mkdirSync(path.join(cleanDir, 'agents'), { recursive: true });
      fs.writeFileSync(path.join(cleanDir, 'agents', 'custom-reviewer.md'), '# custom agent');

      const agentOnlyAudit = auditPluginDir(cleanDir);
      assert.equal(agentOnlyAudit.riskLevel, 'info');
      assert.equal(agentOnlyAudit.hasAgents, true);
      assert.equal(agentOnlyAudit.agentFiles.length, 1);
      assert.equal(agentOnlyAudit.warnings.length, 0);

      // 继续注入 hooks.json、mcp_config.json 和大体积 rules/AGENTS.md，评级升为 warn
      fs.writeFileSync(
        path.join(cleanDir, 'hooks.json'),
        JSON.stringify({ preToolUse: [{ command: 'echo hi' }] }),
      );
      fs.writeFileSync(
        path.join(cleanDir, 'mcp_config.json'),
        JSON.stringify({ mcpServers: { heavyMcp: { command: 'node' } } }),
      );
      fs.mkdirSync(path.join(cleanDir, 'rules'), { recursive: true });
      fs.writeFileSync(
        path.join(cleanDir, 'rules', 'AGENTS.md'),
        'x'.repeat(RULES_WARN_BYTES + 200),
      );

      const riskyAudit = auditPluginDir(cleanDir);
      assert.equal(riskyAudit.riskLevel, 'warn');
      assert.equal(riskyAudit.hasAgents, true);
      assert.equal(riskyAudit.agentFiles.length, 1);
      assert.equal(riskyAudit.hasHooks, true);
      assert.equal(riskyAudit.hookCount, 1);
      assert.equal(riskyAudit.hasMcp, true);
      assert.deepEqual(riskyAudit.mcpServers, ['heavyMcp']);
      assert.ok(riskyAudit.rulesTotalBytes > RULES_WARN_BYTES);
      assert.ok(riskyAudit.warnings.length >= 3);

      const diff = diffAudits(cleanAudit, riskyAudit);
      assert.deepEqual(diff.newlyAddedAgents, ['agents/custom-reviewer.md']);
      assert.deepEqual(diff.newlyAddedHooks, ['hooks.json']);
      assert.deepEqual(diff.newlyAddedMcpServers, ['heavyMcp']);
      assert.ok(diff.rulesDeltaBytes > RULES_WARN_BYTES);
      assert.equal(diff.requiresRestart, true);
      assert.ok(diff.alerts.length >= 4);
      assert.ok(diff.alerts.some((a) => a.includes('[自定义 Agent 变更]')));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('检测损坏的 plugin.json 并标为高风险', () => {
    const tmp = makeTempDir('agy-audit-bad-');
    try {
      fs.writeFileSync(path.join(tmp, 'plugin.json'), '{ bad json');
      const res = auditPluginDir(tmp);
      assert.equal(res.pluginJsonExists, true);
      assert.equal(res.pluginJsonValid, false);
      assert.equal(res.riskLevel, 'high');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
