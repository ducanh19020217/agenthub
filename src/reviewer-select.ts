import type { ProfileRow } from './db/index.js';
import type { Engine } from './engines/index.js';
import { CLAUDE_REVIEW_ENGINE_KEY } from './engines/claude-review.js';

export type ReviewerOrderItem = { engine: 'codex' | 'claude'; model: string; profiles?: readonly string[] };
export type ReviewerSelectionDeps = {
  engines?: Map<string, Engine>;
  profiles: ProfileRow[];
  isExhausted?: (profileName: string, family: string) => boolean;
};

/** Shared reviewer engine/profile selection. Conditions intentionally match the pre-publish audit. */
export function selectReviewerEngine(
  reviewerOrder: ReviewerOrderItem[],
  deps: ReviewerSelectionDeps,
  arbiter?: { excludeEngine: string },
): { engine: Engine; profile: ProfileRow; model: string } | undefined {
  let chosenEngine: Engine | undefined;
  let chosenProfile: ProfileRow | undefined;
  let chosenModel = 'gpt-5.6-luna';
  const enabledProfiles = deps.profiles;
  const auditOrder = arbiter
    ? [...reviewerOrder, { engine: 'claude' as const, model: 'sonnet', profiles: [] }, { engine: 'codex' as const, model: 'gpt-5.6-luna', profiles: [] }]
        .filter((item) => item.engine !== arbiter.excludeEngine)
    : reviewerOrder;

  for (const item of auditOrder) {
    const engineKey = item.engine === 'claude' ? CLAUDE_REVIEW_ENGINE_KEY : 'codex';
    const engine = deps.engines?.get(engineKey) || (item.engine === 'codex' ? deps.engines?.get('codex') : undefined);
    if (!engine) continue;
    const family = item.engine === 'claude' ? 'claude' : 'codex';
    const candidates = enabledProfiles.filter((p) => {
      if (p.engine !== item.engine) return false;
      if (item.profiles && item.profiles.length > 0 && !(item.profiles as readonly string[]).includes(p.name)) return false;
      if (p.authState != null && p.authState !== 'ok') return false;
      if (deps.isExhausted?.(p.name, family)) return false;
      return true;
    });
    if (candidates.length > 0) {
      chosenEngine = engine;
      chosenProfile = candidates[0];
      chosenModel = item.model || (item.engine === 'claude' ? 'sonnet' : 'gpt-5.6-luna');
      break;
    }
  }
  // Keep the audit's established fallback, including its existing auth-state behavior.
  if (!arbiter && (!chosenEngine || !chosenProfile) && deps.engines) {
    for (const [key, engine] of deps.engines.entries()) {
      const engName = key === CLAUDE_REVIEW_ENGINE_KEY ? 'claude' : 'codex';
      const profile = enabledProfiles.find((prof) => prof.engine === engName && !deps.isExhausted?.(prof.name, engName));
      if (profile) {
        chosenEngine = engine;
        chosenProfile = profile;
        chosenModel = engName === 'claude' ? 'sonnet' : 'gpt-5.6-luna';
        break;
      }
    }
  }
  return chosenEngine && chosenProfile ? { engine: chosenEngine, profile: chosenProfile, model: chosenModel } : undefined;
}

export const defaultReviewerOrder: ReviewerOrderItem[] = [
  { engine: 'codex', model: 'gpt-5.6-luna', profiles: [] },
  { engine: 'claude', model: 'sonnet', profiles: [] },
];
