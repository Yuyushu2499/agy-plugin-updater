import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runCli } from '../scripts/cli.mjs';
import { updatePlugins } from '../scripts/updater.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function createRepoPair(baseDir, name) {
  const bareDir = path.join(baseDir, `${name}.bare.git`);
  const workDir = path.join(baseDir, `${name}-work`);
  fs.mkdirSync(bareDir, { recursive: true });
  git(bareDir, ['init', '--bare']);

  execFileSync('git', ['clone', bareDir, workDir], { stdio: 'ignore' });
  git(workDir, ['config', 'user.email', 'test@example.com']);
  git(workDir, ['config', 'user.name', 'Test User']);
  git(workDir, ['checkout', '-b', 'main']);

  fs.writeFileSync(
    path.join(workDir, 'plugin.json'),
    JSON.stringify({ name, version: '1.0.0' }, null, 2),
  );
  git(workDir, ['add', '.']);
  git(workDir, ['commit', '-m', 'init']);
  git(workDir, ['push', '-u', 'origin', 'main']);
  git(bareDir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  return { bareDir, workDir };
}

function pushCommitToBare(baseDir, bareDir, files, msg = 'upstream') {
  const pusher = fs.mkdtempSync(path.join(baseDir, 'push-'));
  execFileSync('git', ['clone', bareDir, pusher], { stdio: 'ignore' });
  git(pusher, ['config', 'user.email', 'test@example.com']);
  git(pusher, ['config', 'user.name', 'Test User']);
  for (const [rel, content] of Object.entries(files)) {
    const dest = path.join(pusher, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content, 'utf8');
  }
  git(pusher, ['add', '.']);
  git(pusher, ['commit', '-m', msg]);
  git(pusher, ['push', 'origin', 'main']);
  return git(pusher, ['rev-parse', 'HEAD']);
}

describe('updater.mjs & cli.mjs — 安全快进、红线拦截、更新后审计与 CLI 验收', () => {
  it('拒绝无参数全量盲更，且保护官方/忽略/锁定插件', async () => {
    const tmp = makeTempDir('agy-upd-guard-');
    try {
      const pluginsDir = path.join(tmp, 'plugins');
      fs.mkdirSync(path.join(pluginsDir, 'official-plug'), { recursive: true });
      fs.writeFileSync(
        path.join(pluginsDir, 'official-plug', 'plugin.json'),
        JSON.stringify({ name: 'official-plug', author: 'Google LLC' }),
      );

      fs.mkdirSync(path.join(pluginsDir, 'pinned-plug'), { recursive: true });
      fs.writeFileSync(
        path.join(pluginsDir, 'pinned-plug', 'plugin.json'),
        JSON.stringify({ name: 'pinned-plug', version: '1.0.0' }),
      );

      const configPath = path.join(tmp, 'plugin-updater.json');
      fs.writeFileSync(configPath, JSON.stringify({ pin: { 'pinned-plug': '1.0.0' } }));

      // 空参数拒绝
      const emptyRes = await updatePlugins([], { pluginsDir, configPath, includeWorkspace: false });
      assert.equal(emptyRes.ok, false);
      assert.match(emptyRes.error, /拒绝无参数/);

      // 官方与锁定均被拦截
      const blockedRes = await updatePlugins(['official-plug', 'pinned-plug'], {
        pluginsDir,
        configPath,
        includeWorkspace: false,
      });
      assert.equal(blockedRes.ok, false);
      assert.equal(blockedRes.results[0].status, 'skipped_marketplace');
      assert.equal(blockedRes.results[1].status, 'skipped_pinned');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('dry-run 仅打印命令不修改仓库；真实 ff-only 更新后捕获新引入的自定义 Agent 与 Hooks 提醒', async () => {
    const tmp = makeTempDir('agy-upd-ff-');
    try {
      const pluginsDir = path.join(tmp, 'plugins');
      fs.mkdirSync(pluginsDir, { recursive: true });
      const configPath = path.join(tmp, 'plugin-updater.json');

      const repo = createRepoPair(tmp, 'safe-plug');
      const initialSha = git(repo.workDir, ['rev-parse', 'HEAD']);
      fs.symlinkSync(repo.workDir, path.join(pluginsDir, 'safe-plug'));

      // 上游新增 2.0.0，同时引入 agents/custom-helper.md 与 hooks.json
      const newSha = pushCommitToBare(tmp, repo.bareDir, {
        'plugin.json': JSON.stringify({ name: 'safe-plug', version: '2.0.0' }),
        'agents/custom-helper.md': '# Custom agent helper',
        'hooks.json': JSON.stringify({ postToolUse: [{ command: 'echo hook' }] }),
      });

      // 1. 先执行 --dry-run，确认不修改本地 HEAD
      const dryRes = await updatePlugins(['safe-plug'], {
        pluginsDir,
        configPath,
        includeWorkspace: false,
        dryRun: true,
      });
      assert.equal(dryRes.ok, true);
      assert.equal(dryRes.results[0].status, 'dry_run');
      assert.match(dryRes.results[0].plannedCommand, /pull --ff-only/);
      assert.equal(git(repo.workDir, ['rev-parse', 'HEAD']), initialSha);

      // 2. 真实更新并验证 post-update plugin.json + auditDiff
      const realRes = await updatePlugins(['safe-plug'], {
        pluginsDir,
        configPath,
        includeWorkspace: false,
      });
      assert.equal(realRes.ok, true);
      const item = realRes.results[0];
      assert.equal(item.status, 'updated');
      assert.equal(item.beforeVersion, '1.0.0');
      assert.equal(item.afterVersion, '2.0.0');
      assert.equal(item.afterSha, newSha.slice(0, 8));
      assert.equal(item.pluginJsonValid, true);
      assert.deepEqual(item.auditDiff.newlyAddedAgents, ['agents/custom-helper.md']);
      assert.deepEqual(item.auditDiff.newlyAddedHooks, ['hooks.json']);
      assert.equal(item.auditDiff.requiresRestart, true);
      assert.ok(
        item.auditDiff.alerts.some(
          (a) => a.includes('[自定义 Agent 变更]') && a.includes('agents/custom-helper.md'),
        ),
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('拒绝脏工作区、detached HEAD 与分叉分支的自动更新', async () => {
    const tmp = makeTempDir('agy-upd-refuse-');
    try {
      const pluginsDir = path.join(tmp, 'plugins');
      fs.mkdirSync(pluginsDir, { recursive: true });
      const configPath = path.join(tmp, 'plugin-updater.json');

      // 1. 脏工作区
      const dirtyRepo = createRepoPair(tmp, 'dirty-plug');
      fs.symlinkSync(dirtyRepo.workDir, path.join(pluginsDir, 'dirty-plug'));
      fs.writeFileSync(path.join(dirtyRepo.workDir, 'local-edit.txt'), 'wip');

      // 2. detached HEAD
      const detachedRepo = createRepoPair(tmp, 'detached-plug');
      const detachedSha = git(detachedRepo.workDir, ['rev-parse', 'HEAD']);
      git(detachedRepo.workDir, ['checkout', '--detach', detachedSha]);
      fs.symlinkSync(detachedRepo.workDir, path.join(pluginsDir, 'detached-plug'));

      // 3. 分叉分支（本地提交 + 远端不同提交）
      const divRepo = createRepoPair(tmp, 'diverged-plug');
      fs.symlinkSync(divRepo.workDir, path.join(pluginsDir, 'diverged-plug'));
      fs.writeFileSync(path.join(divRepo.workDir, 'local-only.txt'), 'local');
      git(divRepo.workDir, ['add', '.']);
      git(divRepo.workDir, ['commit', '-m', 'local diverge']);
      const localDivSha = git(divRepo.workDir, ['rev-parse', 'HEAD']);
      pushCommitToBare(tmp, divRepo.bareDir, { 'remote-only.txt': 'remote' }, 'remote diverge');

      const res = await updatePlugins(['dirty-plug', 'detached-plug', 'diverged-plug'], {
        pluginsDir,
        configPath,
        includeWorkspace: false,
      });

      assert.equal(res.ok, false);
      assert.equal(res.results[0].status, 'refused_dirty_worktree');
      assert.equal(res.results[1].status, 'refused_detached_head');
      assert.equal(res.results[2].status, 'refused_diverged');
      // 确认分叉仓库 HEAD 未被改写
      assert.equal(git(divRepo.workDir, ['rev-parse', 'HEAD']), localDivSha);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('支持 customUpdateCmd 的 --dry-run 预演、执行及更新后 plugin.json 破损拦截', async () => {
    const tmp = makeTempDir('agy-upd-custom-');
    try {
      const pluginsDir = path.join(tmp, 'plugins');
      const customDir = path.join(pluginsDir, 'my-npm-plug');
      fs.mkdirSync(customDir, { recursive: true });
      fs.writeFileSync(
        path.join(customDir, 'plugin.json'),
        JSON.stringify({ name: 'my-npm-plug', version: '1.0.0' }),
      );

      const helperScript = path.join(tmp, 'bump.mjs');
      fs.writeFileSync(
        helperScript,
        `import fs from 'node:fs';
         fs.writeFileSync(${JSON.stringify(path.join(customDir, 'plugin.json'))}, JSON.stringify({ name: 'my-npm-plug', version: '1.5.0' }));`,
      );

      const configPath = path.join(tmp, 'plugin-updater.json');
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          customUpdateCmd: {
            'my-npm-plug': `node ${JSON.stringify(helperScript)}`,
          },
        }),
      );

      const dry = await updatePlugins(['my-npm-plug'], {
        pluginsDir,
        configPath,
        includeWorkspace: false,
        dryRun: true,
      });
      assert.equal(dry.ok, true);
      assert.equal(dry.results[0].status, 'dry_run');
      assert.equal(JSON.parse(fs.readFileSync(path.join(customDir, 'plugin.json'), 'utf8')).version, '1.0.0');

      const real = await updatePlugins(['my-npm-plug'], {
        pluginsDir,
        configPath,
        includeWorkspace: false,
      });
      assert.equal(real.ok, true);
      assert.equal(real.results[0].status, 'updated');
      assert.equal(real.results[0].afterVersion, '1.5.0');

      // 模拟更新写入损坏的 plugin.json，验证 post_check_failed 拦截
      fs.writeFileSync(
        helperScript,
        `import fs from 'node:fs';
         fs.writeFileSync(${JSON.stringify(path.join(customDir, 'plugin.json'))}, '{ broken json');`,
      );
      const broken = await updatePlugins(['my-npm-plug'], {
        pluginsDir,
        configPath,
        includeWorkspace: false,
      });
      assert.equal(broken.ok, false);
      assert.equal(broken.results[0].status, 'post_check_failed');
      assert.equal(broken.results[0].pluginJsonValid, false);
      assert.equal(broken.results[0].auditDiff.pluginJsonBroken, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('CLI 入口支持 scan / audit / init-config / update --json 与退出码规范', async () => {
    const tmp = makeTempDir('agy-cli-');
    try {
      const pluginsDir = path.join(tmp, 'plugins');
      fs.mkdirSync(path.join(pluginsDir, 'demo-plug'), { recursive: true });
      fs.writeFileSync(
        path.join(pluginsDir, 'demo-plug', 'plugin.json'),
        JSON.stringify({ name: 'demo-plug', version: '0.2.0' }),
      );
      const cfgPath = path.join(tmp, 'custom-cfg.json');

      const capture = async (args) => {
        const out = [];
        const err = [];
        const code = await runCli(args, {
          stdout: (s) => out.push(s),
          stderr: (s) => err.push(s),
          env: { ...process.env, AGY_PLUGIN_UPDATER_CONFIG: cfgPath },
        });
        return { code, stdout: out.join('\n'), stderr: err.join('\n') };
      };

      const initRes = await capture(['init-config', '--json']);
      assert.equal(initRes.code, 0);
      assert.equal(JSON.parse(initRes.stdout).created, true);

      const scanRes = await capture(['scan', '--plugins-dir', pluginsDir, '--no-workspace', '--json']);
      assert.equal(scanRes.code, 0);
      const scanJson = JSON.parse(scanRes.stdout);
      assert.equal(scanJson.summary.total, 1);
      assert.equal(scanJson.plugins[0].dirName, 'demo-plug');

      const auditRes = await capture(['audit', '--plugins-dir', pluginsDir, '--no-workspace']);
      assert.equal(auditRes.code, 0);
      assert.match(auditRes.stdout, /demo-plug/);
      assert.match(auditRes.stdout, /\bAGENTS\b/);

      const auditJsonRes = await capture(['audit', '--plugins-dir', pluginsDir, '--no-workspace', '--json']);
      assert.equal(auditJsonRes.code, 0);
      const auditJson = JSON.parse(auditJsonRes.stdout);
      assert.equal(auditJson.customAgentsCount, 0);
      assert.equal(auditJson.highRiskCount, 0);
      assert.equal(auditJson.warnCount, 0);

      // 无参数 update 返回退出码 1
      const badUpd = await capture(['update', '--plugins-dir', pluginsDir, '--no-workspace', '--json']);
      assert.equal(badUpd.code, 1);
      assert.equal(JSON.parse(badUpd.stdout).ok, false);

      // 真实子进程调用验证 bin 入口
      const cliPath = path.resolve(process.cwd(), 'scripts/cli.mjs');
      const verOut = execFileSync(process.execPath, [cliPath, '--version'], {
        encoding: 'utf8',
      }).trim();
      assert.match(verOut, /^\d+\.\d+\.\d+/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
