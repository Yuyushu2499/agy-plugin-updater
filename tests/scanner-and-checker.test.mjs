import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { checkPlugins, compareSemver } from '../scripts/checker.mjs';
import { scanPlugins } from '../scripts/scanner.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/**
 * 在临时目录下创建一对本地 bare 仓库与工作克隆，用于 100% 离线测试 Git 检出、ls-remote 与同步。
 */
function createBareAndClone(baseDir, name) {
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

function pushUpstreamCommit(baseDir, bareDir, fileChanges, msg = 'upstream update') {
  const pusher = fs.mkdtempSync(path.join(baseDir, 'pusher-'));
  execFileSync('git', ['clone', bareDir, pusher], { stdio: 'ignore' });
  git(pusher, ['config', 'user.email', 'test@example.com']);
  git(pusher, ['config', 'user.name', 'Test User']);
  for (const [relPath, content] of Object.entries(fileChanges)) {
    const target = path.join(pusher, relPath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
  }
  git(pusher, ['add', '.']);
  git(pusher, ['commit', '-m', msg]);
  git(pusher, ['push', 'origin', 'main']);
  return git(pusher, ['rev-parse', 'HEAD']);
}

describe('scanner.mjs & checker.mjs — 全 5+1 插件形态离线扫描与版本比对', () => {
  it('SemVer 比较准确处理 v 前缀与预发布版本', () => {
    assert.equal(compareSemver('1.0.0', '1.0.1'), -1);
    assert.equal(compareSemver('v2.1.0', '2.1.0'), 0);
    assert.equal(compareSemver('1.0.0-beta.1', '1.0.0'), -1);
    assert.equal(compareSemver('1.0.0-beta.2', '1.0.0-beta.1'), 1);
    assert.equal(compareSemver('not-a-ver', '1.0.0'), null);
  });

  it('精准分类所有插件形态并完成全离线 check（含双层 Marketplace、npm 跨源校验、local_repo_copy）', async () => {
    const tmp = makeTempDir('agy-scan-all-');
    try {
      const geminiCfgDir = path.join(tmp, '.gemini', 'config');
      const pluginsDir = path.join(geminiCfgDir, 'plugins');
      const workspaceDir = path.join(tmp, 'workspace');
      const wsPluginsDir = path.join(workspaceDir, '.agents', 'plugins');
      fs.mkdirSync(pluginsDir, { recursive: true });
      fs.mkdirSync(wsPluginsDir, { recursive: true });

      // 含注释与尾随逗号的 JSONC plugins.json
      fs.writeFileSync(
        path.join(geminiCfgDir, 'plugins.json'),
        `{
          // 已启用插件映射
          "plugins": {
            "context7": { "enabled": true },
            "my-symlink-plugin": { "enabled": true },
            "my-local-custom": { "enabled": false },
          },
        }`,
      );

      // 1a. Partner Marketplace 插件（自带 GitHub repository，靠 --marketplace-dirs 100% 识别）
      const partnerDir = path.join(pluginsDir, 'context7');
      fs.mkdirSync(partnerDir, { recursive: true });
      fs.writeFileSync(
        path.join(partnerDir, 'plugin.json'),
        JSON.stringify({
          name: 'context7',
          version: '1.0.0',
          repository: 'https://github.com/upstash/context7',
        }),
      );

      // 1b. 旧版数字目录名 -> suspected_marketplace
      const legacyNumDir = path.join(pluginsDir, '-1870732469773246571');
      fs.mkdirSync(legacyNumDir, { recursive: true });
      fs.writeFileSync(path.join(legacyNumDir, 'plugin.json'), JSON.stringify({ name: 'legacy' }));

      // 1c. 官方强特征（Google LLC + gstatic logo + extensions.com.google.antigravity + auth.json）
      const officialDir = path.join(pluginsDir, 'google-drive-official');
      fs.mkdirSync(officialDir, { recursive: true });
      fs.writeFileSync(
        path.join(officialDir, 'plugin.json'),
        JSON.stringify({
          name: 'gdrive',
          author: 'Google LLC',
          logo: 'https://www.gstatic.com/images/branding/product/1x/drive.png',
          extensions: { 'com.google.antigravity': { tier: 'official' } },
        }),
      );
      fs.writeFileSync(path.join(officialDir, 'auth.json'), '{}');

      // 2a. git_symlink（本地 bare 仓库上游推送新提交）
      const symRepo = createBareAndClone(tmp, 'my-symlink-plugin');
      fs.symlinkSync(symRepo.workDir, path.join(pluginsDir, 'my-symlink-plugin'));
      const upstreamSha = pushUpstreamCommit(tmp, symRepo.bareDir, {
        'plugin.json': JSON.stringify({ name: 'my-symlink-plugin', version: '1.1.0' }),
      });

      // 2b. git_clone（带脏工作区改动）
      const cloneRepo = createBareAndClone(tmp, 'my-clone-plugin');
      const cloneDest = path.join(pluginsDir, 'my-clone-plugin');
      execFileSync('git', ['clone', cloneRepo.bareDir, cloneDest], { stdio: 'ignore' });
      fs.writeFileSync(path.join(cloneDest, 'uncommitted.txt'), 'dirty');
      pushUpstreamCommit(tmp, cloneRepo.bareDir, {
        'plugin.json': JSON.stringify({ name: 'my-clone-plugin', version: '1.2.0' }),
      });

      // 3. local_repo_copy（类似 obsidian-prism：无 .git 非软链，通过 repo-meta.json 指向本地源仓库）
      const prismRepo = createBareAndClone(tmp, 'obsidian-prism-src');
      const initialPrismSha = git(prismRepo.workDir, ['rev-parse', 'HEAD']);
      const prismCopyDir = path.join(pluginsDir, 'obsidian-prism');
      fs.mkdirSync(prismCopyDir, { recursive: true });
      fs.writeFileSync(
        path.join(prismCopyDir, 'plugin.json'),
        JSON.stringify({ name: 'obsidian-prism', version: '1.0.0' }),
      );
      fs.writeFileSync(
        path.join(prismCopyDir, 'package.json'),
        JSON.stringify({ name: 'obsidian-prism', version: '1.0.0' }),
      );
      fs.writeFileSync(
        path.join(prismCopyDir, 'repo-meta.json'),
        JSON.stringify({ sourceRepoDir: prismRepo.workDir, commit: initialPrismSha }),
      );
      // 源本地仓库往前提交一次
      fs.writeFileSync(
        path.join(prismRepo.workDir, 'plugin.json'),
        JSON.stringify({ name: 'obsidian-prism', version: '1.1.0' }),
      );
      git(prismRepo.workDir, ['add', '.']);
      git(prismRepo.workDir, ['commit', '-m', 'local bump']);

      // 4a. npm_copy（类似 agy-tokless：plugin.json.name != package.json.name）
      const toklessDir = path.join(pluginsDir, 'agy-tokless');
      fs.mkdirSync(toklessDir, { recursive: true });
      fs.writeFileSync(
        path.join(toklessDir, 'plugin.json'),
        JSON.stringify({ name: 'agy-tokless', version: '1.0.0' }),
      );
      fs.writeFileSync(
        path.join(toklessDir, 'package.json'),
        JSON.stringify({
          name: 'tokless',
          version: '1.0.0',
          repository: 'https://github.com/example/agy-tokless',
        }),
      );

      // 4b. npm_copy 同名仓库不匹配（应被拦截为 npm_repo_mismatch）
      const mismatchDir = path.join(pluginsDir, 'evil-collision');
      fs.mkdirSync(mismatchDir, { recursive: true });
      fs.writeFileSync(
        path.join(mismatchDir, 'plugin.json'),
        JSON.stringify({ name: 'evil-collision', version: '0.5.0' }),
      );
      fs.writeFileSync(
        path.join(mismatchDir, 'package.json'),
        JSON.stringify({
          name: 'collision-pkg',
          version: '0.5.0',
          repository: 'https://github.com/real-author/collision-pkg',
        }),
      );

      // 5. github_copy（private package.json + GitHub repository）
      const ghDir = path.join(pluginsDir, 'my-github-plugin');
      fs.mkdirSync(ghDir, { recursive: true });
      fs.writeFileSync(
        path.join(ghDir, 'plugin.json'),
        JSON.stringify({
          name: 'my-github-plugin',
          version: '0.9.0',
          repository: 'https://github.com/acme/my-github-plugin',
        }),
      );
      fs.writeFileSync(
        path.join(ghDir, 'package.json'),
        JSON.stringify({ name: 'my-github-plugin', private: true }),
      );

      // 6. local_custom（工作区 .agents/plugins 下）
      const wsLocalDir = path.join(wsPluginsDir, 'my-local-custom');
      fs.mkdirSync(wsLocalDir, { recursive: true });
      fs.writeFileSync(
        path.join(wsLocalDir, 'plugin.json'),
        JSON.stringify({ name: 'my-local-custom', version: '0.1.0' }),
      );

      // 配置表：pin 锁定一个，ignore 忽略无
      const configPath = path.join(tmp, 'plugin-updater.json');
      fs.writeFileSync(configPath, JSON.stringify({ version: 1, ignore: [], pin: {} }));

      const scan = scanPlugins({
        pluginsDir,
        workspaceDir,
        configPath,
        marketplaceDirs: ['context7'],
      });

      assert.equal(scan.pluginsJsonValid, true);
      const byDir = Object.fromEntries(scan.plugins.map((p) => [p.dirName, p]));

      assert.equal(byDir['context7'].sourceType, 'marketplace');
      assert.equal(byDir['context7'].enabled, true);
      assert.equal(byDir['-1870732469773246571'].sourceType, 'suspected_marketplace');
      assert.equal(byDir['google-drive-official'].sourceType, 'suspected_marketplace');
      assert.ok(byDir['google-drive-official'].marketplaceSignals.includes('google_author'));
      assert.ok(byDir['google-drive-official'].marketplaceSignals.includes('gstatic_logo'));
      assert.ok(byDir['google-drive-official'].marketplaceSignals.includes('antigravity_extension'));
      assert.ok(byDir['google-drive-official'].marketplaceSignals.includes('auth_json'));

      assert.equal(byDir['my-symlink-plugin'].sourceType, 'git_symlink');
      assert.equal(byDir['my-clone-plugin'].sourceType, 'git_clone');
      assert.equal(byDir['my-clone-plugin'].git.isDirty, true);
      assert.equal(byDir['obsidian-prism'].sourceType, 'local_repo_copy');
      assert.equal(byDir['agy-tokless'].sourceType, 'npm_copy');
      assert.equal(byDir['agy-tokless'].packageName, 'tokless');
      assert.equal(byDir['my-github-plugin'].sourceType, 'github_copy');
      assert.equal(byDir['my-local-custom'].sourceType, 'local_custom');
      assert.equal(byDir['my-local-custom'].scope, 'workspace');
      assert.equal(byDir['my-local-custom'].enabled, false);

      // 注入离线 mock fetch 验证 npm（使用 package.json.name）、npm repo 交叉校验与 GitHub Releases/Tags
      const requestedUrls = [];
      const mockFetch = async (url) => {
        requestedUrls.push(url);
        if (url === 'https://registry.npmjs.org/tokless') {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                'dist-tags': { latest: '1.3.0' },
                versions: {
                  '1.3.0': {
                    version: '1.3.0',
                    repository: { url: 'git+https://github.com/example/agy-tokless.git' },
                  },
                },
              };
            },
          };
        }
        if (url === 'https://registry.npmjs.org/collision-pkg') {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                'dist-tags': { latest: '9.9.9' },
                versions: {
                  '9.9.9': {
                    version: '9.9.9',
                    repository: { url: 'https://github.com/someone-else/unrelated-pkg' },
                  },
                },
              };
            },
          };
        }
        if (url === 'https://api.github.com/repos/acme/my-github-plugin/releases/latest') {
          return { ok: false, status: 404, async json() { return {}; } };
        }
        if (url === 'https://api.github.com/repos/acme/my-github-plugin/tags?per_page=10') {
          return {
            ok: true,
            status: 200,
            async json() {
              return [{ name: 'v0.8.0' }, { name: 'v1.2.0' }];
            },
          };
        }
        throw new Error(`未预期的离线请求 URL: ${url}`);
      };

      const check = await checkPlugins(scan.plugins, { fetchFn: mockFetch });
      const resByDir = Object.fromEntries(check.results.map((r) => [r.dirName, r]));

      // 验证确实查的是 package.json.name ("tokless") 而非 plugin.json.name ("agy-tokless")
      assert.ok(requestedUrls.includes('https://registry.npmjs.org/tokless'));
      assert.ok(!requestedUrls.some((u) => u.includes('agy-tokless')));

      assert.equal(resByDir['context7'].status, 'marketplace_skipped');
      assert.equal(resByDir['-1870732469773246571'].status, 'suspected_marketplace');
      assert.equal(resByDir['google-drive-official'].status, 'suspected_marketplace');

      assert.equal(resByDir['my-symlink-plugin'].status, 'update_available');
      assert.equal(resByDir['my-symlink-plugin'].canAutoUpdate, true);
      assert.equal(resByDir['my-symlink-plugin'].latestVersion, upstreamSha.slice(0, 8));

      assert.equal(resByDir['my-clone-plugin'].status, 'update_available');
      assert.equal(resByDir['my-clone-plugin'].canAutoUpdate, false);

      assert.equal(resByDir['obsidian-prism'].status, 'update_available');
      assert.equal(resByDir['agy-tokless'].status, 'update_available');
      assert.equal(resByDir['agy-tokless'].latestVersion, '1.3.0');

      assert.equal(resByDir['evil-collision'].status, 'npm_repo_mismatch');
      assert.equal(resByDir['my-github-plugin'].status, 'update_available');
      assert.equal(resByDir['my-github-plugin'].latestVersion, '1.2.0');
      assert.equal(resByDir['my-local-custom'].status, 'local_only');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
