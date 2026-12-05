import { QuotaMarkRepo, ProfileRepo } from '../db/index.js';
import { sameAccount } from '../profiles/account.js';

export interface RunnableCapacityEntry {
  profileName: string;
  engine: 'agy' | 'codex';
  family: string;
  model: string;
}

export interface QuotaCapacitySnapshot {
  runnable: RunnableCapacityEntry[];
  nextResetAt: number | null;
  nextReset?: { profileName: string; model: string; at: number };
}

/** Human-readable summary for quota notifications. The source of truth stays
 * in the runnable entries, so callers cannot accidentally describe a family
 * as a system-wide outage while another engine/model is available. */
export function formatRunnableCapacity(snapshot: QuotaCapacitySnapshot): string {
  const groups = new Map<string, Set<string>>();
  for (const entry of snapshot.runnable) {
    const label = entry.family === 'codex' ? 'Codex'
      : entry.family === 'gpt' ? 'GPT'
      : entry.family.charAt(0).toUpperCase() + entry.family.slice(1);
    const profiles = groups.get(label) || new Set<string>();
    profiles.add(entry.profileName);
    groups.set(label, profiles);
  }
  return [...groups.entries()].map(([label, profiles]) => {
    const names = [...profiles].sort();
    if (names.length === 1) return `${label} (${names[0]})`;
    return `${label} (${names.length} tài khoản)`;
  }).join(', ');
}

export class QuotaService {
  constructor(
    private quotaMarkRepo: QuotaMarkRepo,
    private profileRepo: ProfileRepo,
  ) {}

  /**
   * Mark a profile (and same-email profiles) as quota exhausted
   */
  mark(profileName: string, family: string, resetSeconds: number, reason?: string): boolean {
    const until = Math.floor(Date.now() / 1000) + resetSeconds;
    const shouldEmit = this.quotaMarkRepo.mark(profileName, family, until, reason);

    // Propagate to profiles with same email
    const profile = this.profileRepo.get(profileName);
    if (profile?.email) {
      const allProfiles = this.profileRepo.getAll();
      for (const p of allProfiles) {
        if (p.name !== profileName && sameAccount(p, profile)) {
          this.quotaMarkRepo.mark(p.name, family, until, reason);
        }
      }
    }
    return shouldEmit;
  }

  /**
   * Clear a quota mark
   */
  clear(profileName: string, family: string): void {
    this.quotaMarkRepo.clear(profileName, family);

    const profile = this.profileRepo.get(profileName);
    if (profile?.email) {
      for (const other of this.profileRepo.getAll()) {
        if (other.name !== profileName && sameAccount(other, profile)) {
          this.quotaMarkRepo.clear(other.name, family);
        }
      }
    }
  }

  /**
   * Get all active quota marks
   */
  getActive() {
    return this.quotaMarkRepo.getActive();
  }

  /**
   * Check if a profile is exhausted for a given family
   */
  isExhausted(profileName: string, family: string): boolean {
    return this.quotaMarkRepo.isExhausted(profileName, family);
  }

  /** Whether every enabled account for an engine is unavailable for a family. */
  allProfilesForEngineExhausted(engine: string, family: string): boolean {
    const profiles = this.profileRepo.getEnabled().filter((profile) => profile.engine === engine);
    if (profiles.length === 0) return false;
    return profiles.every((profile) => this.quotaMarkRepo.isExhausted(profile.name, family));
  }

  /**
   * Return the quota-bearing profile/model combinations the scheduler can use.
   * This is deliberately independent of a particular quota event: consumers
   * must answer “can anything run?” rather than “is this family exhausted?”.
   */
  runnableCapacity(models: string[] = [...KNOWN_AGY_MODELS, 'codex:gpt-5.6-luna'], now = Math.floor(Date.now() / 1000)): RunnableCapacityEntry[] {
    const profiles = this.profileRepo.getEnabled().filter((profile) => !profile.authState || profile.authState === 'ok');
    const activeMarks = this.quotaMarkRepo.getActive(now);
    return models.flatMap((model) => {
      const family = getModelFamily(model);
      const engine = getModelEngine(model);
      return profiles
        .filter((profile) => profile.engine === engine && !activeMarks.some((mark) => mark.profileName === profile.name && mark.family === family))
        .map((profile) => ({ profileName: profile.name, engine, family, model }));
    });
  }

  /** Central quota state used by notification, digest and status consumers. */
  capacitySnapshot(models?: string[], now = Math.floor(Date.now() / 1000)): QuotaCapacitySnapshot {
    const candidates = models || [...KNOWN_AGY_MODELS, 'codex:gpt-5.6-luna'];
    const runnable = this.runnableCapacity(candidates, now);
    const marks = this.quotaMarkRepo.getActive(now);
    const eligibleProfiles = new Map(
      this.profileRepo.getEnabled()
        .filter((profile) => !profile.authState || profile.authState === 'ok')
        .map((profile) => [profile.name, profile]),
    );
    // A reset is actionable only when that engine/family has no runnable profile.
    // Marks on a family that still has another available account must not hide the
    // earliest reset for the exhausted family being reported.
    const runnableFamilies = new Set(runnable.map((entry) => `${entry.engine}:${entry.family}`));
    const resetCandidates = marks
      .flatMap((mark) => candidates
        .filter((model) => {
          const profile = eligibleProfiles.get(mark.profileName);
          const engine = getModelEngine(model);
          return getModelFamily(model) === mark.family && profile?.engine === engine && !runnableFamilies.has(`${engine}:${mark.family}`);
        })
        .map((model) => ({ profileName: mark.profileName, model, at: mark.until })))
      .sort((a, b) => a.at - b.at)[0];
    const nextResetAt = resetCandidates?.at ?? null;
    return { runnable, nextResetAt, nextReset: resetCandidates };
  }

  /**
   * Get expired marks (for scheduler to re-queue waiting_quota tasks)
   */
  cleanupExpired(): { profileName: string; family: string }[] {
    const all = this.quotaMarkRepo.getAll();
    const now = Math.floor(Date.now() / 1000);
    const expired: { profileName: string; family: string }[] = [];
    for (const m of all) {
      if (m.until <= now) {
        expired.push({ profileName: m.profileName, family: m.family });
        this.quotaMarkRepo.clear(m.profileName, m.family);
      }
    }
    return expired;
  }
}

/**
 * Get model family from a model string.
 * "claude-opus-anything" → "claude"
 * "gemini-4-hydrogen-high" → "gemini"
 * "codex:gpt-5.6-luna" → "codex"
 * "gpt-any-model" → "gpt"
 */
export function getModelFamily(model: string): string {
  const image = parseImageModel(model);
  if (image) return `image-${image.engine}`;
  if (model.startsWith('codex:')) return 'codex';
  const idx = model.indexOf('-');
  return idx > 0 ? model.substring(0, idx) : model;
}

/**
 * Get the engine id for a model string.
 * Models starting with "codex:" use codex engine, everything else uses agy.
 */
export function getModelEngine(model: string): 'agy' | 'codex' {
  const image = parseImageModel(model);
  if (image) return image.engine;
  return model.startsWith('codex:') ? 'codex' : 'agy';
}

export const KNOWN_IMAGE_MODELS = new Set([
  'image:agy:gemini-nano-banana-2.1',
  'image:codex:gpt-image',
]);

export const IMAGE_MODEL_DISPLAY_NAMES: Record<string, string> = {
  'image:agy:gemini-nano-banana-2.1': 'Antigravity (Gemini)',
  'image:codex:gpt-image': 'Codex (GPT Image)',
};

export function isImageModel(id: string): boolean { return id.startsWith('image:'); }

export function parseImageModel(id: string): { engine: 'agy' | 'codex'; model: string } | null {
  const match = id.match(/^image:(agy|codex):(.+)$/);
  return match ? { engine: match[1] as 'agy' | 'codex', model: match[2] } : null;
}

export function getModelCapability(id: string): 'text' | 'image' { return isImageModel(id) ? 'image' : 'text'; }

export const KNOWN_AGY_MODELS = new Set([
  'gemini-4-hydrogen-high',
  'gemini-4-hydrogen-xhigh',
  'gemini-4-hydrogen-medium',
  'gemini-4-hydrogen-low',
]);

export const KNOWN_CODEX_MODELS = new Set([
  'codex:gpt-5.6-luna',
  ...(process.env.VITEST ? ['codex:gpt-test'] : []),
]);

/** Task model chains intentionally allow custom strings, but the scheduler
 * must not treat an unknown string as an agy model and wait forever. */
export function isKnownModel(model: string, discoveredModels?: Iterable<string>): boolean {
  if (isImageModel(model)) {
    if (discoveredModels) {
      for (const m of discoveredModels) if (m === model) return true;
    }
    return KNOWN_IMAGE_MODELS.has(model);
  }
  if (model.startsWith('image:')) return false;
  if (discoveredModels) {
    for (const m of discoveredModels) {
      if (m === model) return true;
    }
    const engine = getModelEngine(model);
    let hasEngineModels = false;
    for (const m of discoveredModels) {
      if (getModelEngine(m) === engine) {
        hasEngineModels = true;
        break;
      }
    }
    if (!hasEngineModels) {
      return engine === 'codex'
        ? (KNOWN_CODEX_MODELS.has(model) || KNOWN_CODEX_MODELS.has(`codex:${model}`))
        : KNOWN_AGY_MODELS.has(model);
    }
    return false;
  }
  return getModelEngine(model) === 'codex'
    ? (KNOWN_CODEX_MODELS.has(model) || KNOWN_CODEX_MODELS.has(`codex:${model}`))
    : KNOWN_AGY_MODELS.has(model);
}
