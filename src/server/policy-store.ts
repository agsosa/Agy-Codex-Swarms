import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicTempPath } from './data-paths.js';
import {
  DEFAULT_QUOTA_POLICY,
  normalizeQuotaPolicy,
  type QuotaPolicyConfig,
} from './quota-policy.js';

export class PolicyStore {
  readonly filePath: string;
  private cached: QuotaPolicyConfig;
  private lastMtimeMs = 0;

  constructor(dataDir: string) {
    this.filePath = join(dataDir, 'policy.json');
    this.cached = normalizeQuotaPolicy(undefined, DEFAULT_QUOTA_POLICY);
    this.reloadFromDisk();
  }

  get(): QuotaPolicyConfig {
    this.reloadIfChanged();
    return this.cached;
  }

  update(patch: unknown): QuotaPolicyConfig {
    const base = this.get();
    const merged = normalizeQuotaPolicy(patch, base);
    merged.updatedAt = new Date().toISOString();
    this.save(merged);
    return this.cached;
  }

  reset(): QuotaPolicyConfig {
    const fresh = normalizeQuotaPolicy(undefined, DEFAULT_QUOTA_POLICY);
    fresh.updatedAt = new Date().toISOString();
    this.save(fresh);
    return this.cached;
  }

  private reloadIfChanged(): void {
    try {
      if (!existsSync(this.filePath)) return;
      const st = statSync(this.filePath);
      if (st.mtimeMs !== this.lastMtimeMs) {
        this.reloadFromDisk();
      }
    } catch {
      // Keep cached policy on transient stat errors
    }
  }

  private reloadFromDisk(): void {
    try {
      if (!existsSync(this.filePath)) {
        this.cached = normalizeQuotaPolicy(undefined, DEFAULT_QUOTA_POLICY);
        this.lastMtimeMs = 0;
        return;
      }
      const st = statSync(this.filePath);
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8'));
      this.cached = normalizeQuotaPolicy(parsed, DEFAULT_QUOTA_POLICY);
      this.lastMtimeMs = st.mtimeMs;
    } catch {
      // Fall back to safe defaults if file is malformed
      this.cached = normalizeQuotaPolicy(undefined, DEFAULT_QUOTA_POLICY);
    }
  }

  private save(policy: QuotaPolicyConfig): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = atomicTempPath(this.filePath);
    writeFileSync(tmp, JSON.stringify(policy, null, 2) + '\n', 'utf8');
    renameSync(tmp, this.filePath);
    this.cached = policy;
    try {
      this.lastMtimeMs = statSync(this.filePath).mtimeMs;
    } catch {
      this.lastMtimeMs = Date.now();
    }
  }
}
