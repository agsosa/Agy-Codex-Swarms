import { randomUUID } from 'node:crypto';
import {
  constants, copyFileSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const slug = 'agy-codex-swarms';
const legacySlug = 'oaiswarm';
const geminiDir = join(homedir(), '.gemini');
const env = process.env;
const customTarget = env.AGY_CODEX_SWARMS_PLUGIN_DIR || env.OAISWARM_PLUGIN_DIR;
const targetDir = resolve(customTarget || join(geminiDir, 'config', 'plugins', slug));
const legacyPluginDir = resolve(env.AGY_CODEX_SWARMS_LEGACY_PLUGIN_DIR || join(dirname(targetDir), legacySlug));
const dataRoot = join(geminiDir, 'antigravity', 'plugin_data');
const legacyDataDir = resolve(env.AGY_CODEX_SWARMS_LEGACY_DATA_DIR || join(dataRoot, legacySlug));
const newDataDir = resolve(env.AGY_CODEX_SWARMS_DATA_DIR || join(dataRoot, slug));

function inside(parent, child) {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
}

function overlaps(a, b) {
  return inside(a, b) || inside(b, a);
}

function checkedEntry(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) throw new Error(`Refusing to follow a symlink or junction at ${path}`);
  return stat;
}

// lstat only checks the final component. Inspect ancestors from the root down
// before reading, creating or removing anything under a configurable directory.
function checkedDirectory(dir) {
  const parent = dirname(dir);
  if (parent !== dir) checkedDirectory(parent);
  const stat = checkedEntry(dir);
  if (stat && !stat.isDirectory()) throw new Error(`Expected a directory at ${dir}`);
  return stat;
}

function checkPluginTree(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (/^(\.git|worktrees)$/i.test(name)) throw new Error(`Refusing to modify a plugin containing ${path}`);
    if (checkedEntry(path)?.isDirectory()) checkPluginTree(path);
  }
}

function readManifest(path) {
  if (!checkedEntry(path)?.isFile()) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function pluginManifest(dir) {
  const primary = join(dir, 'plugin.json');
  // An invalid or foreign manifest must never fall through to the MCP fallback.
  if (checkedEntry(primary)) return readManifest(primary) ?? {};
  const nested = join(dir, '.antigravity-plugin');
  if (checkedEntry(nested)?.isDirectory()) {
    const path = join(nested, 'plugin.json');
    if (checkedEntry(path)) return readManifest(path) ?? {};
  }
  return null;
}

function hasServerBundle(dir, filename) {
  const config = readManifest(join(dir, filename));
  return Object.values(config?.mcpServers ?? {}).some(server =>
    Array.isArray(server?.args) && server.args.some(arg =>
      typeof arg === 'string' && /^(?:(?:\$\{PLUGIN_ROOT\}|\.)\/)?dist\/server\/index\.mjs$/.test(arg.replaceAll('\\', '/'))));
}

function recognizedInstallation(dir) {
  const manifest = pluginManifest(dir);
  if (manifest !== null) return [manifest?.name, manifest?.id].some(value =>
    typeof value === 'string' && [slug, legacySlug].includes(value.trim().toLowerCase()));
  return hasServerBundle(dir, 'mcp_config.json') || hasServerBundle(dir, 'mcp.json');
}

function recognizedLegacyInstallation(dir) {
  const manifest = pluginManifest(dir);
  if (manifest !== null) return manifest?.name === legacySlug || manifest?.id === legacySlug;
  return hasServerBundle(dir, 'mcp_config.json');
}

function installPlugin() {
  if (targetDir.split(sep).some(name => name.toLowerCase() === '.git') ||
      overlaps(targetDir, legacyDataDir) || overlaps(targetDir, newDataDir)) {
    throw new Error(`Refusing to install the Agy-Codex-Swarms plugin in a Git metadata or data directory at ${targetDir}`);
  }
  if (checkedDirectory(targetDir)) {
    if (readdirSync(targetDir).length && !recognizedInstallation(targetDir)) {
      throw new Error(`Refusing to modify an unrecognized Agy-Codex-Swarms plugin directory at ${targetDir}`);
    }
    checkPluginTree(targetDir);
    checkedDirectory(join(targetDir, 'hooks'));
  }

  const files = [
    ['dist/server/index.mjs'],
    ['dist/server/worker-bridge-mcp.mjs'],
    ['dist/server/wait-watcher.mjs'],
    ['dist/server/worktree-worker.mjs'],
    ['dist/server/portfolio-sync.mjs'],
    ['dist/server/cc-lease-cli.mjs'],
    ['dist/server/cc-run-cli.mjs'],
    ['dist/ui/center.html'],
    ['dist/sidecar/index.html', 'sidecars/board/index.html'],
    ['dist/sidecar/styles.css', 'sidecars/board/styles.css'],
    ['dist/sidecar/app.js', 'sidecars/board/app.js'],
    ['README.md'],
  ];
  if (files.some(([file]) => !checkedEntry(join(root, file))?.isFile())) {
    throw new Error('Missing build artifacts. Run `npm run build` first.');
  }
  const plugin = join(root, 'plugin');
  checkedDirectory(plugin);
  checkPluginTree(plugin);
  if (readManifest(join(plugin, 'plugin.json'))?.name !== slug ||
      !hasServerBundle(plugin, 'mcp_config.json') ||
      !readManifest(join(plugin, 'sidecars/board/sidecar.json')) ||
      !checkedEntry(join(plugin, 'sidecars/board/main.mjs'))?.isFile()) {
    throw new Error(`Incomplete or invalid Agy-Codex-Swarms plugin package at ${plugin}`);
  }
  mkdirSync(targetDir, { recursive: true });

  // Remove stale hooks and the legacy inline pill only after all preflight checks.
  rmSync(join(targetDir, 'hooks.json'), { force: true });
  rmSync(join(targetDir, 'hooks'), { recursive: true, force: true });
  rmSync(join(targetDir, 'dist', 'ui', 'pill.html'), { force: true });
  cpSync(plugin, targetDir, { recursive: true, force: true });
  for (const [source, destination = source] of files) {
    const output = join(targetDir, destination);
    mkdirSync(dirname(output), { recursive: true });
    cpSync(join(root, source), output, { force: true });
  }
  console.log(`Installed Agy-Codex-Swarms Antigravity plugin to ${targetDir}`);
}

// A link is neither a regular file nor a directory to lstat. Leave it in place
// and skip just that entry so other swarms and artifacts can still migrate.
function dataEntry(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) console.warn(`Skipping symlink or junction at ${path}`);
  return stat;
}

function copySwarm(source, destination) {
  let copied = 0;
  for (const name of readdirSync(source)) {
    if (/^(worktrees|control\.json)$/i.test(name)) continue;
    const from = join(source, name);
    const to = join(destination, name);
    const stat = dataEntry(from);
    if (stat?.isDirectory()) {
      mkdirSync(to);
      copied += copySwarm(from, to);
    } else if (stat?.isFile()) {
      copyFileSync(from, to, constants.COPYFILE_EXCL);
      copied++;
    }
  }
  return copied;
}

function mergeIndex(source, destination) {
  const legacy = JSON.parse(readFileSync(source, 'utf8'));
  const original = readFileSync(destination, 'utf8');
  const current = JSON.parse(original);
  // BoardStore uses swarmIds. Also accept lists of swarm records keyed by id.
  const entries = index => Array.isArray(index) ? index : index?.swarmIds ?? index?.swarms;
  const incoming = entries(legacy);
  const existing = entries(current);
  if (!Array.isArray(incoming) || !Array.isArray(existing)) {
    throw new Error('Unrecognized swarm index format. Both index files were left unchanged.');
  }
  const idOf = entry => typeof entry === 'string' ? entry : entry?.id;
  const ids = new Set(existing.map(idOf));
  const initialLength = existing.length;
  for (const entry of incoming) {
    const id = idOf(entry);
    if (typeof id !== 'string' || !id.trim() || /[/\\:\0]/.test(id) || id === '.' || id === '..' || ids.has(id)) continue;
    existing.push(existing === current.swarmIds ? id : entry);
    ids.add(id);
  }
  if (existing.length === initialLength) return;

  // Preserve the destination's active swarm and other metadata. Never truncate
  // a live index in place, and abort if another writer changed it during merge.
  const temp = join(newDataDir, `.agy-codex-swarms-${process.pid}-${randomUUID()}.tmp`);
  writeFileSync(temp, JSON.stringify(current, null, 2) + '\n', { flag: 'wx' });
  try {
    if (!checkedEntry(destination)?.isFile() || readFileSync(destination, 'utf8') !== original) {
      throw new Error('The destination index changed during migration. Re-run the installer.');
    }
    renameSync(temp, destination);
  } finally {
    rmSync(temp, { force: true });
  }
}

function migrateData() {
  if (customTarget && !(env.AGY_CODEX_SWARMS_LEGACY_DATA_DIR && env.AGY_CODEX_SWARMS_DATA_DIR)) return;
  if (overlaps(legacyDataDir, newDataDir)) {
    throw new Error('Legacy and new data directories must be separate.');
  }
  if (!checkedDirectory(legacyDataDir)) return;
  checkedDirectory(newDataDir);
  const marker = join(newDataDir, '.migrated-from-legacy.json');
  if (checkedEntry(marker)) {
    console.log(`Legacy data migration already completed in ${newDataDir}`);
    return;
  }

  mkdirSync(newDataDir, { recursive: true });
  let copiedFiles = 0;
  let migratedSwarms = 0;
  const oldSwarms = join(legacyDataDir, 'swarms');
  const newSwarms = join(newDataDir, 'swarms');
  if (dataEntry(oldSwarms)?.isDirectory()) {
    const dest = dataEntry(newSwarms);
    if (!dest || dest.isDirectory()) {
      mkdirSync(newSwarms, { recursive: true });
      for (const id of readdirSync(oldSwarms)) {
        const from = join(oldSwarms, id);
        const to = join(newSwarms, id);
        if (/^(worktrees|control\.json)$/i.test(id) || !dataEntry(from)?.isDirectory() || dataEntry(to)) continue;

        // Publish only complete swarms. A failed copy must not leave a partial
        // swarms/<id> that would be mistaken for existing data on retry.
        const staging = mkdtempSync(join(newDataDir, '.agy-codex-swarms-copy-'));
        try {
          copiedFiles += copySwarm(from, staging);
          renameSync(staging, to);
          migratedSwarms++;
        } catch (error) {
          rmSync(staging, { recursive: true, force: true });
          throw error;
        }
      }
    }
  }

  // Allowlist both generations of history filenames. Never descend into the
  // old worktrees or import the old server's control.json credentials.
  for (const name of ['usage-history.json', 'quota-history.json', 'usage-analytics.json', 'quota-state.json', 'index.json']) {
    const from = join(legacyDataDir, name);
    const to = join(newDataDir, name);
    if (!dataEntry(from)?.isFile()) continue;
    const dest = dataEntry(to);
    if (!dest) {
      copyFileSync(from, to, constants.COPYFILE_EXCL);
      copiedFiles++;
    } else if (name === 'index.json' && dest.isFile()) {
      mergeIndex(from, to);
    }
  }

  const record = { migratedAt: new Date().toISOString(), from: legacyDataDir, copiedFiles, migratedSwarms };
  writeFileSync(marker, JSON.stringify(record, null, 2) + '\n', { flag: 'wx' });
  console.log(`Migrated ${migratedSwarms} swarms and copied ${copiedFiles} files to ${newDataDir}. ` +
    `Original data and worktrees remain in ${legacyDataDir}.`);
}

function removeLegacyPlugin() {
  if (customTarget && !env.AGY_CODEX_SWARMS_LEGACY_PLUGIN_DIR) return;
  if (!checkedDirectory(legacyPluginDir)) return;
  if (legacyPluginDir.split(sep).some(name => name.toLowerCase() === '.git') || inside(legacyPluginDir, root) ||
      [targetDir, legacyDataDir, newDataDir].some(dir => overlaps(legacyPluginDir, dir))) {
    throw new Error(`Refusing to remove a protected or overlapping directory at ${legacyPluginDir}`);
  }
  if (checkedEntry(join(legacyPluginDir, '.git')) || !recognizedLegacyInstallation(legacyPluginDir)) {
    throw new Error(`Refusing to remove a Git checkout or unrecognized legacy plugin at ${legacyPluginDir}`);
  }
  checkPluginTree(legacyPluginDir);
  try {
    rmSync(legacyPluginDir, { recursive: true, force: true });
    console.log(`Removed the old ${legacySlug} plugin from ${legacyPluginDir}`);
  } catch (error) {
    if (error.code !== 'EBUSY' && error.code !== 'EPERM') throw error;
    console.warn(`The old plugin is locked. Restart Antigravity and re-run npm run install:plugin, ` +
      `or delete the old plugin folder at ${legacyPluginDir}.`);
  }
}

// No migration or legacy cleanup can run until the complete bundle is installed.
installPlugin();
try {
  migrateData();
} catch (error) {
  console.warn(`Legacy data migration did not finish. ${error.message}`);
}
try {
  removeLegacyPlugin();
} catch (error) {
  console.warn(`Could not remove the legacy plugin. ${error.message}`);
}
