import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicTempPath } from './data-paths.js';
import {
  DEFAULT_QUOTA_POLICY,
  normalizeQuotaPolicy,
  type QuotaPolicyConfig,
} from './quota-policy.js';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sanitizePolicyPatch(raw: unknown): Record<string, unknown> {
  if (!isPlainObject(raw)) return {};
  const out: Record<string, unknown> = { ...raw };
  if ('bands' in out && !isPlainObject(out.bands)) delete out.bands;
  if ('normalModels' in out && !isPlainObject(out.normalModels)) delete out.normalModels;
  if ('conservationModels' in out && !isPlainObject(out.conservationModels)) delete out.conservationModels;
  if ('crossFamilyModels' in out && !isPlainObject(out.crossFamilyModels)) delete out.crossFamilyModels;
  return out;
}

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
    const merged = normalizeQuotaPolicy(sanitizePolicyPatch(patch), base);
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
      if (!existsSync(this.filePath)) {
        if (this.lastMtimeMs !== 0) {
          this.cached = normalizeQuotaPolicy(undefined, DEFAULT_QUOTA_POLICY);
          this.lastMtimeMs = 0;
        }
        return;
      }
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
      const rawText = readFileSync(this.filePath, 'utf8');
      if (!rawText.trim()) {
        this.cached = normalizeQuotaPolicy(undefined, DEFAULT_QUOTA_POLICY);
        return;
      }
      const parsed: unknown = JSON.parse(rawText);
      if (!isPlainObject(parsed)) {
        this.cached = normalizeQuotaPolicy(undefined, DEFAULT_QUOTA_POLICY);
        return;
      }
      this.cached = normalizeQuotaPolicy(sanitizePolicyPatch(parsed), DEFAULT_QUOTA_POLICY);
      this.lastMtimeMs = st.mtimeMs;
    } catch {
      // Fall back to safe defaults if file is malformed
      this.cached = normalizeQuotaPolicy(undefined, DEFAULT_QUOTA_POLICY);
    }
  }

  private save(policy: QuotaPolicyConfig): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = atomicTempPath(this.filePath);
    try {
      writeFileSync(tmp, JSON.stringify(policy, null, 2) + '\n', 'utf8');
      renameSync(tmp, this.filePath);
    } catch (err) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // ignore cleanup failure
      }
      throw err;
    }
    this.cached = policy;
    try {
      this.lastMtimeMs = statSync(this.filePath).mtimeMs;
    } catch {
      this.lastMtimeMs = Date.now();
    }
  }
}
