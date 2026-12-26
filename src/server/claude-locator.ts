import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { compareVersions, parseCodexVersion } from './codex-locator.js';
import type { RuntimeBinaryInfo } from './types.js';

const windows = process.platform === 'win32';
let cached: RuntimeBinaryInfo | undefined;

function probe(path: string, source: string) {
  const isCmdShim = windows && /\.(cmd|bat|ps1)$/i.test(path);
  try {
    const output = execFileSync(isCmdShim ? `"${path}"` : path, ['--version'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      shell: isCmdShim,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const version = parseCodexVersion(output);
    if (!version) return null;
    const info: RuntimeBinaryInfo = {
      runtime: 'claude',
      available: true,
      path,
      source,
      version: version.raw,
      isCmdShim,
    };
    return { version, info };
  } catch {
    return null;
  }
}

function candidates() {
  const paths = new Map<string, { path: string; source: string }>();
  function add(path: string, source: string) {
    const key = windows ? path.toLowerCase() : path;
    if (!paths.has(key) && existsSync(path)) paths.set(key, { path, source });
  }

  const home = homedir();
  if (windows) {
    const userHome = process.env.USERPROFILE || home;
    const local = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    const npm = join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'npm');
    add(join(userHome, '.local', 'bin', 'claude.exe'), 'user:local');
    add(join(userHome, '.claude', 'local', 'claude.exe'), 'claude:local');
    add(join(local, 'Programs', 'claude', 'claude.exe'), 'claude:programs');
    add(join(npm, 'claude.exe'), 'npm');
    add(join(npm, 'claude.cmd'), 'npm:shim');
  } else {
    for (const [dir, source] of [
      [join(home, '.npm-global', 'bin'), 'npm-global:bin'],
      [join(home, '.local', 'bin'), 'user:local'],
      [join(home, '.claude', 'local'), 'claude:local'],
      ['/usr/local/bin', 'dir:/usr/local/bin'],
      ['/opt/homebrew/bin', 'dir:/opt/homebrew/bin'],
    ] as const) {
      add(join(dir, 'claude'), source);
    }
  }

  try {
    const output = execFileSync(windows ? 'where.exe' : 'which', windows ? ['claude'] : ['-a', 'claude'], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    for (const line of output.split(/\r?\n/)) {
      if (line.trim()) add(line.trim(), 'PATH');
    }
  } catch {
    // PATH lookup is best effort when the CLI isn't installed.
  }

  const all = [...paths.values()];
  return windows && all.some(({ path }) => /\.(cmd|exe)$/i.test(path))
    ? all.filter(({ path }) => !/\.ps1$/i.test(path))
    : all;
}

export function locateClaudeBinary(forceRefresh = false): RuntimeBinaryInfo {
  if (cached && !forceRefresh) return cached;
  const override = process.env.CLAUDE_BIN;
  if (override && existsSync(override)) {
    const found = probe(resolve(override), 'env:CLAUDE_BIN');
    if (found) return (cached = found.info);
  }

  let best: ReturnType<typeof probe> = null;
  for (const { path, source } of candidates()) {
    const found = probe(path, source);
    if (!found) continue;
    const cmp = best ? compareVersions(found.version, best.version) : 1;
    if (cmp > 0 || (cmp === 0 && best?.info.isCmdShim && !found.info.isCmdShim)) best = found;
  }
  cached = best?.info ?? {
    runtime: 'claude',
    available: false,
    path: null,
    version: null,
    source: 'not-found',
    error: 'Claude Code CLI (`claude`) not found. Install `@anthropic-ai/claude-code`, sign in with Claude, or set CLAUDE_BIN.',
  };
  return cached;
}
