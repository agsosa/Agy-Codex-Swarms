import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';

const slug = 'agy-codex-swarms';
const marker = '.migrated-from-legacy.json';
const config = { mcpServers: { codex: { command: 'node', args: ['${PLUGIN_ROOT}/dist/server/index.mjs'] } } };

function write(dir: string, name: string, content: string | object) {
  const path = join(dir, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
  return path;
}

function read(dir: string, name: string) {
  return readFileSync(join(dir, name), 'utf8');
}

function linkDirectory(t: TestContext, link: string, target: string) {
  mkdirSync(dirname(link), { recursive: true });
  mkdirSync(target, { recursive: true });
  try {
    symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch (error) {
    if (!['EACCES', 'EPERM', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    t.skip('Directory symlinks or junctions are unavailable');
    return false;
  }
}

function fixture(t: TestContext) {
  const base = mkdtempSync(join(realpathSync(tmpdir()), 'agy-codex-swarms-install-'));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }));
  const home = join(base, 'home');
  mkdirSync(home);
  const plugins = join(home, '.gemini', 'config', 'plugins');
  const data = join(home, '.gemini', 'antigravity', 'plugin_data');
  const target = join(plugins, slug);
  const legacy = join(plugins, 'oaiswarm');
  const current = join(data, slug);
  const old = join(data, 'oaiswarm');
  const overrides = {
    AGY_CODEX_SWARMS_PLUGIN_DIR: target,
    AGY_CODEX_SWARMS_LEGACY_PLUGIN_DIR: legacy,
    AGY_CODEX_SWARMS_DATA_DIR: current,
    AGY_CODEX_SWARMS_LEGACY_DATA_DIR: old,
  };

  // Run the actual CLI with a small build fixture, independent of npm run build.
  const pkg = join(base, 'package');
  const script = join(pkg, 'scripts', 'install-plugin.mjs');
  mkdirSync(dirname(script), { recursive: true });
  copyFileSync(new URL('../scripts/install-plugin.mjs', import.meta.url), script);
  write(pkg, 'plugin/plugin.json', { name: slug });
  write(pkg, 'plugin/mcp_config.json', config);
  write(pkg, 'plugin/sidecars/board/sidecar.json', { command: 'node', args: ['main.mjs'] });
  for (const file of [
    'plugin/sidecars/board/main.mjs',
    'dist/server/index.mjs', 'dist/server/worker-bridge-mcp.mjs', 'dist/server/wait-watcher.mjs',
    'dist/server/worktree-worker.mjs', 'dist/server/portfolio-sync.mjs', 'dist/server/cc-lease-cli.mjs', 'dist/server/cc-run-cli.mjs', 'dist/ui/center.html', 'dist/sidecar/index.html',
    'dist/sidecar/styles.css', 'dist/sidecar/app.js', 'README.md',
  ]) write(pkg, file, file);

  // Fail before importing the installer if Node did not honor the temporary
  // home. Simulate Windows file locks deterministically on any host.
  const guard = write(pkg, 'guard.mjs', `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { homedir } from 'node:os';
    if (homedir() !== process.cwd()) throw new Error('Unsafe test home');
    if (process.env.TEST_LEGACY_LOCK) {
      const remove = fs.rmSync;
      fs.rmSync = (path, options) => {
        if (path === process.env.AGY_CODEX_SWARMS_LEGACY_PLUGIN_DIR) {
          throw Object.assign(new Error('locked'), { code: process.env.TEST_LEGACY_LOCK });
        }
        return remove(path, options);
      };
      syncBuiltinESMExports();
    }
  `);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(AGY_CODEX_SWARMS_|OAISWARM_|TEST_LEGACY_LOCK|HOME$|USERPROFILE$)/i.test(name)));
  function run(options: Record<string, string> = {}, success = true) {
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(guard).href, script], {
      cwd: home, env: { ...env, HOME: home, USERPROFILE: home, ...options }, encoding: 'utf8', windowsHide: true,
    });
    assert.ifError(result.error);
    assert.equal(result.status === 0, success, result.stdout + result.stderr);
    return result;
  }
  return { base, pkg, legacy, target, old, current, overrides, run };
}

test('fresh install uses the new default directory and installs every bundle', t => {
  const { target, current, run } = fixture(t);
  assert.match(run().stdout, /Installed Agy-Codex-Swarms/);
  assert.equal(JSON.parse(read(target, 'plugin.json')).name, slug);
  assert.deepEqual(JSON.parse(read(target, 'mcp_config.json')), config);
  for (const file of [
    'dist/server/index.mjs', 'dist/server/worker-bridge-mcp.mjs', 'dist/server/wait-watcher.mjs',
    'dist/server/worktree-worker.mjs', 'dist/server/portfolio-sync.mjs', 'dist/server/cc-lease-cli.mjs', 'dist/server/cc-run-cli.mjs', 'dist/ui/center.html', 'README.md',
  ]) assert.equal(read(target, file), file);
  for (const file of ['index.html', 'styles.css', 'app.js']) {
    assert.equal(read(target, 'sidecars/board/' + file), 'dist/sidecar/' + file);
  }
  assert.equal(existsSync(current), false);
});

test('default upgrade preserves the legacy store, retires only the old plugin, and runs once', t => {
  const { target, legacy, old, current, run } = fixture(t);
  write(legacy, 'plugin.json', { name: 'oaiswarm' });
  write(legacy, 'dist/server/index.mjs', 'old bundle');
  const files = {
    'usage-analytics.json': { data: 1 },
    'usage-history.json': { samples: [2] },
    'quota-state.json': { remaining: 3 },
    'quota-history.json': { samples: [4] },
    'index.json': { activeSwarmId: 'one', swarmIds: ['one', 'two'] },
    'swarms/one/members.json': { members: [] },
    'swarms/one/artifacts/report/file.json': { value: 42 },
    'swarms/two/members.json': { title: 'second' },
  };
  for (const [name, value] of Object.entries(files)) write(old, name, value);
  const excluded = ['control.json', 'worktrees/one/dev/.git', 'worktrees/one/dev/edit.txt', 'unknown.txt',
    'swarms/one/control.json', 'swarms/one/worktrees/draft'];
  for (const name of excluded) write(old, name, 'private');

  const result = run();
  assert.match(result.stdout, /Installed[\s\S]+Migrated[\s\S]+Removed/);
  assert.equal(JSON.parse(read(target, 'plugin.json')).name, slug);
  assert.ok(!existsSync(legacy));
  for (const [name, value] of Object.entries(files)) {
    assert.deepEqual(JSON.parse(read(old, name)), value);
    assert.equal(read(current, name), read(old, name));
  }
  for (const name of excluded) {
    assert.equal(read(old, name), 'private');
    assert.ok(!existsSync(join(current, name)), name);
  }
  assert.ok(!existsSync(join(current, 'worktrees')));
  const record = JSON.parse(read(current, marker));
  assert.equal(record.from, old);
  assert.ok(Number.isFinite(Date.parse(record.migratedAt)));
  assert.equal(record.copiedFiles, Object.keys(files).length);
  assert.equal(record.migratedSwarms, 2);

  write(current, 'swarms/one/members.json', 'edited');
  write(current, 'usage-history.json', 'newer history');
  write(old, 'swarms/late/members.json', 'new legacy swarm');
  assert.match(run().stdout, /already completed/);
  assert.equal(read(current, 'swarms/one/members.json'), 'edited');
  assert.equal(read(current, 'usage-history.json'), 'newer history');
  assert.ok(!existsSync(join(current, 'swarms/late')));
  assert.deepEqual(JSON.parse(read(current, marker)), record);
});

test('explicit upgrade copies missing swarms, preserving existing files and active swarm', t => {
  const { target, legacy, old, current, overrides, run } = fixture(t);
  write(target, 'plugin.json', { name: 'oaiswarm' });
  write(legacy, 'mcp_config.json', config);
  write(old, 'index.json', { activeSwarmId: 'old', swarmIds: ['old', 'shared', 'old'] });
  write(current, 'index.json', { activeSwarmId: 'new', swarmIds: ['new', 'shared'], keep: true });
  write(old, 'swarms/old/members.json', 'from old');
  write(old, 'swarms/shared/members.json', 'old members');
  write(old, 'swarms/shared/stale.txt', 'old artifact');
  write(current, 'swarms/shared/members.json', 'new members');
  write(old, 'quota-state.json', 'old');
  write(current, 'quota-state.json', 'new');
  run(overrides);
  assert.equal(JSON.parse(read(target, 'plugin.json')).name, slug);
  assert.ok(!existsSync(legacy));
  assert.deepEqual(JSON.parse(read(current, 'index.json')), {
    activeSwarmId: 'new', swarmIds: ['new', 'shared', 'old'], keep: true,
  });
  assert.equal(read(current, 'swarms/old/members.json'), 'from old');
  assert.equal(read(current, 'swarms/shared/members.json'), 'new members');
  assert.ok(!existsSync(join(current, 'swarms/shared/stale.txt')));
  assert.equal(read(current, 'quota-state.json'), 'new');
});

test('merges records by id without replacing newer entries or writing a marker on failure', t => {
  const { old, current, overrides, run } = fixture(t);
  const added = { id: 'old', title: 'old title' };
  const existing = { id: 'shared', title: 'newer' };
  write(old, 'index.json', { swarms: [{ id: 'shared' }, added, added] });
  write(current, 'index.json', '{');
  assert.match(run(overrides).stderr, /migration did not finish/);
  assert.equal(read(current, 'index.json'), '{');
  assert.ok(!existsSync(join(current, marker)));
  write(current, 'index.json', { swarms: [existing] });
  run(overrides);
  assert.deepEqual(JSON.parse(read(current, 'index.json')), { swarms: [existing, added] });
  assert.ok(existsSync(join(current, marker)));
});

test('a custom plugin path requires both data overrides and explicit legacy plugin opt-in', t => {
  const { base, old, current, legacy, run } = fixture(t);
  const custom = join(base, 'custom', slug);
  const fallback = join(base, 'custom', 'fallback');
  const sibling = join(base, 'custom', 'oaiswarm');
  write(legacy, 'plugin.json', { name: 'oaiswarm' });
  write(sibling, 'plugin.json', { id: 'oaiswarm' });
  write(old, 'usage-history.json', 'history');
  const options = { AGY_CODEX_SWARMS_PLUGIN_DIR: custom, OAISWARM_PLUGIN_DIR: fallback };
  run(options);
  assert.ok(!existsSync(fallback));
  assert.ok(existsSync(join(custom, 'plugin.json')));
  run({ ...options, AGY_CODEX_SWARMS_LEGACY_DATA_DIR: old });
  run({ ...options, AGY_CODEX_SWARMS_DATA_DIR: current });
  run({ OAISWARM_PLUGIN_DIR: fallback });
  assert.ok(existsSync(join(fallback, 'plugin.json')));
  assert.ok(!existsSync(current));
  assert.ok(existsSync(legacy) && existsSync(sibling));
  const destination = join(base, 'explicit-data');
  run({ ...options, AGY_CODEX_SWARMS_LEGACY_DATA_DIR: old, AGY_CODEX_SWARMS_DATA_DIR: destination,
    AGY_CODEX_SWARMS_LEGACY_PLUGIN_DIR: sibling });
  assert.ok(!existsSync(sibling));
  assert.equal(read(destination, 'usage-history.json'), 'history');
  assert.ok(existsSync(legacy) && !existsSync(current));
});

test('a missing build artifact or failed final copy leaves legacy plugin and data alone', t => {
  const { pkg, legacy, old, current, target, run } = fixture(t);
  write(legacy, 'plugin.json', { name: 'oaiswarm' });
  write(old, 'usage-history.json', 'history');
  const worker = 'dist/server/worktree-worker.mjs';
  rmSync(join(pkg, worker));
  assert.match(run({}, false).stderr, /Missing build artifacts/);
  assert.ok(existsSync(legacy) && !existsSync(current) && !existsSync(target));
  write(pkg, worker, 'worker');
  write(target, 'plugin.json', { name: slug });
  mkdirSync(join(target, 'README.md'));
  run({}, false);
  assert.ok(existsSync(legacy) && !existsSync(current));
  assert.equal(read(old, 'usage-history.json'), 'history');
});

test('a damaged source package cannot replace a working plugin or start migration', t => {
  const { pkg, legacy, old, current, target, run } = fixture(t);
  write(legacy, 'plugin.json', { name: 'oaiswarm' });
  write(old, 'usage-history.json', 'history');
  for (const file of ['plugin/plugin.json', 'plugin/mcp_config.json', 'plugin/sidecars/board/sidecar.json']) {
    const original = read(pkg, file);
    write(pkg, file, '{');
    assert.match(run({}, false).stderr, /invalid Agy-Codex-Swarms plugin package/);
    assert.ok(existsSync(legacy) && !existsSync(current) && !existsSync(target));
    write(pkg, file, original);
  }
});

for (const danger of ['.git', 'unknown manifest', 'new plugin', 'malformed manifest', 'unrelated MCP'] as const) {
  test('keeps legacy folder containing ' + danger, t => {
    const { legacy, target, run } = fixture(t);
    write(legacy, 'mcp_config.json', config);
    if (danger === '.git') {
      write(legacy, 'plugin.json', { name: 'oaiswarm' });
      write(legacy, '.git/HEAD', 'ref: refs/heads/main');
    } else if (danger === 'unrelated MCP') {
      write(legacy, 'mcp_config.json', { mcpServers: { codex: { args: ['elsewhere/dist/server/index.mjs'] } } });
    } else if (danger === 'malformed manifest') {
      write(legacy, 'plugin.json', '{');
    } else {
      write(legacy, 'plugin.json', { name: danger === 'new plugin' ? slug : 'another-plugin' });
    }
    write(legacy, 'sentinel.txt', 'keep');
    assert.match(run().stderr, /Refusing to remove/);
    assert.equal(read(legacy, 'sentinel.txt'), 'keep');
    assert.ok(existsSync(join(target, 'plugin.json')));
  });
}

test('overlapping legacy plugin overrides cannot erase a data directory or the new install', t => {
  const { legacy, target, old, current, overrides, run } = fixture(t);
  write(old, 'plugin.json', { id: 'oaiswarm' });
  write(old, 'usage-history.json', 'history');
  for (const path of [old, current, target, dirname(target)]) {
    const result = run({ ...overrides, AGY_CODEX_SWARMS_LEGACY_PLUGIN_DIR: path });
    assert.match(result.stderr, /overlapping/);
    assert.equal(read(old, 'usage-history.json'), 'history');
    assert.equal(read(current, 'usage-history.json'), 'history');
    assert.ok(existsSync(join(target, 'plugin.json')));
    assert.ok(!existsSync(legacy));
  }
});

test('locked legacy extension reports recovery steps without failing installation', t => {
  const { legacy, target, overrides, run } = fixture(t);
  write(legacy, 'plugin.json', { id: 'oaiswarm' });
  for (const code of ['EBUSY', 'EPERM']) {
    const result = run({ ...overrides, TEST_LEGACY_LOCK: code });
    assert.match(result.stderr, /Restart Antigravity and re-run/);
    assert.ok(result.stderr.includes(legacy));
    assert.ok(existsSync(legacy) && existsSync(join(target, 'plugin.json')));
  }
});

test('skips links inside source and destination data and refuses to remove a plugin with nested links', t => {
  const { base, legacy, old, current, run } = fixture(t);
  const external = join(base, 'outside');
  write(external, 'keep.txt', 'untouched');
  write(legacy, 'plugin.json', { name: 'oaiswarm' });
  write(old, 'swarms/one/members.json', 'safe');
  write(old, 'swarms/blocked/members.json', 'blocked');
  write(old, 'worktrees/one/dev/edit.txt', 'draft');
  for (const link of [
    join(old, 'swarms', 'one', 'artifacts', 'redirect'),
    join(old, 'swarms', 'redirect'),
    join(old, 'worktrees', 'one', 'dev', 'node_modules'),
    join(current, 'swarms', 'blocked'),
    join(legacy, 'hooks', 'nested', 'redirect'),
  ]) if (!linkDirectory(t, link, external)) return;
  const result = run();
  assert.match(result.stderr, /Skipping symlink or junction/);
  assert.match(result.stderr, /Refusing to follow/);
  assert.ok(!result.stderr.includes('node_modules'), 'legacy worktrees should not even be scanned');
  assert.equal(read(current, 'swarms/one/members.json'), 'safe');
  assert.ok(!existsSync(join(current, 'swarms/one/artifacts/redirect')));
  assert.ok(!existsSync(join(current, 'swarms/redirect')));
  assert.ok(!existsSync(join(external, 'members.json')));
  assert.equal(read(external, 'keep.txt'), 'untouched');
  assert.equal(read(old, 'worktrees/one/dev/edit.txt'), 'draft');
  assert.ok(lstatSync(join(legacy, 'hooks/nested/redirect')).isSymbolicLink());
});

test('rejects links at or above either data directory, and above a legacy plugin', t => {
  const { base, old, current, legacy, overrides, run } = fixture(t);
  write(old, 'usage-history.json', 'history');
  write(legacy, 'plugin.json', { name: 'oaiswarm' });
  const alias = join(base, 'alias');
  if (!linkDirectory(t, alias, dirname(old))) return;
  const rootLink = join(base, 'store');
  if (!linkDirectory(t, rootLink, old)) return;
  const pluginsLink = join(base, 'plugins-link');
  if (!linkDirectory(t, pluginsLink, dirname(legacy))) return;
  for (const option of [
    { AGY_CODEX_SWARMS_LEGACY_DATA_DIR: join(alias, 'oaiswarm') },
    { AGY_CODEX_SWARMS_DATA_DIR: join(alias, slug) },
    { AGY_CODEX_SWARMS_LEGACY_DATA_DIR: rootLink },
    { AGY_CODEX_SWARMS_DATA_DIR: rootLink },
  ]) {
    const result = run({ ...overrides, ...option, AGY_CODEX_SWARMS_LEGACY_PLUGIN_DIR: join(pluginsLink, 'oaiswarm') });
    assert.match(result.stderr, /migration did not finish.*symlink or junction/);
    assert.match(result.stderr, /legacy plugin.*symlink or junction/);
    assert.ok(!existsSync(current) && !existsSync(join(old, marker)));
    assert.ok(existsSync(legacy));
  }
});

test('a redirected bundle destination is rejected before removing hooks or migrating data', t => {
  const { base, target, legacy, old, current, run } = fixture(t);
  write(old, 'usage-history.json', 'history');
  write(legacy, 'plugin.json', { name: 'oaiswarm' });
  write(target, 'plugin.json', { name: slug });
  write(target, 'hooks/pre-commit', 'keep');
  const other = join(base, 'other');
  if (!linkDirectory(t, join(target, 'dist', 'server'), other)) return;
  assert.match(run({}, false).stderr, /Refusing to follow/);
  assert.equal(read(target, 'hooks/pre-commit'), 'keep');
  assert.ok(!existsSync(join(other, 'index.mjs')) && !existsSync(current) && existsSync(legacy));
});
