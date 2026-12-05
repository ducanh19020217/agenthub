import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import type { ProfileRow, ProjectRow } from './db/index.js';
import type { Engine } from './engines/index.js';
import type { AgentHubConfig } from './config.js';
import { HttpError } from './errors.js';
import { projectSettings } from './projects/settings.js';
import { defaultReviewerOrder, selectReviewerEngine } from './reviewer-select.js';

export type StyleSuggestionResult = { style: string; summary: string; engine: string; model: string; profile: string };
export type StyleSuggestionDeps = {
  project: ProjectRow;
  profiles: ProfileRow[];
  engines?: Map<string, Engine>;
  isExhausted?: (profileName: string, family: string) => boolean;
  markQuota?: (profileName: string, family: string, seconds: number, reason: string) => void;
  hubHome: string;
  config?: AgentHubConfig;
  timeoutMs?: number;
};

export function buildAssetStyleSuggestionPrompt(project: ProjectRow, current?: string): string {
  const settings = projectSettings(project);
  const outputDir = path.resolve(project.path, settings.assets.outputDir || 'assets/generated');
  return `You are examining a game project to infer a consistent visual style for its assets.\n\n` +
    `READ-ONLY MODE: inspect files only. You must not modify, create, or delete any file.\n` +
    `Read README files, docs, game design documents (GDD), existing images in the asset output directory (${outputDir}) and other image folders, and code that references sprites, tiles, or colors. Infer the game's genre, mood, color scheme, rendering style (pixel art, vector, painterly, or another fitting style), outline and shading rules, and character style.\n` +
    `Write ONE comma-separated English style prompt of about 40–80 words that applies to EVERY asset in this game. Do not include a background colour or the word "background"; sprites usually need transparency, so use "color scheme" wording instead. Do not specify camera angle or view (such as top-down, side view, or isometric), image size or resolution, or file format; those vary by task.\n` +
    (current?.trim() ? `The user's current style prompt is:\n${current.trim()}\nRefine it while preserving the user's intent.\n` : '') +
    `If the project contains little information, still give a reasonable suggestion based on what is available and mention this limitation in the summary. Output ONLY a JSON object {"style":"...","summary":"..."}. The summary must be in Vietnamese and contain 2–4 sentences explaining what you inferred.`;
}

function parseSuggestion(text: string): { style: string; summary: string } | undefined {
  const starts: number[] = [];
  for (let i = 0; i < text.length; i++) if (text[i] === '{') starts.push(i);
  // Prefer the last object: logs may echo the prompt's {"style":"..."} example first.
  for (const start of starts.reverse()) {
    let depth = 0; let quoted = false; let escaped = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (quoted) { if (escaped) escaped = false; else if (ch === '\\') escaped = true; else if (ch === '"') quoted = false; continue; }
      if (ch === '"') quoted = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) {
        try {
          const value = JSON.parse(text.slice(start, i + 1)) as Record<string, unknown>;
          if (typeof value.style === 'string') {
            const style = value.style.trim();
            if (style && style !== '...') return { style, summary: typeof value.summary === 'string' ? value.summary.trim() : '' };
          }
        } catch { /* continue searching for a balanced JSON object */ }
        break;
      }
    }
  }
  return undefined;
}

export async function suggestAssetStyle(deps: StyleSuggestionDeps, current?: string): Promise<StyleSuggestionResult> {
  const settings = projectSettings(deps.project);
  const order = settings.review?.order?.length ? settings.review.order : deps.config?.reviewer?.order?.length ? deps.config.reviewer.order : defaultReviewerOrder;
  const selected = selectReviewerEngine(order, { engines: deps.engines, profiles: deps.profiles, isExhausted: deps.isExhausted });
  if (!selected) throw new HttpError(503, 'style_suggestion_unavailable', 'Không tìm thấy AI engine hoặc profile khả dụng để gợi ý phong cách');

  const tmpDir = path.join(deps.hubHome, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const id = crypto.randomUUID();
  const logPath = path.join(tmpDir, `style-suggestion-${id}.log`);
  const outputPath = path.join(tmpDir, `style-suggestion-${id}.final.json`);
  let child: ChildProcess | undefined;
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  try {
    try {
      child = selected.engine.spawn({ profile: selected.profile, model: selected.model, cwd: deps.project.path,
        prompt: buildAssetStyleSuggestionPrompt(deps.project, current), logPath, outputPath, readOnly: true,
        env: { AGENTHUB_STYLE_SUGGESTION: '1' }, hubHome: deps.hubHome, project: deps.project, workerCount: 1 });
    } catch (error) {
      throw new HttpError(502, 'style_suggestion_failed', `Không thể khởi chạy AI gợi ý: ${error instanceof Error ? error.message : String(error)}`);
    }
    const timeoutMs = deps.timeoutMs ?? 240_000;
    const outcome = await Promise.race([
      new Promise<{ code: number | null; error?: Error }>((resolve) => {
        child!.once('error', (error) => resolve({ code: null, error }));
        child!.once('exit', (code) => resolve({ code }));
      }),
      new Promise<{ code: number | null; error: Error }>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          const pid = child?.pid;
          if (pid) {
            try { process.kill(-pid, 'SIGTERM'); } catch { /* process may have exited */ }
            try { process.kill(pid, 'SIGTERM'); } catch { /* process may have exited */ }
            const killTimer = setTimeout(() => {
              try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
              try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
            }, 2000);
            killTimer.unref();
          }
          resolve({ code: null, error: new Error(`Quá thời gian chờ ${Math.round(timeoutMs / 1000)} giây`) });
        }, timeoutMs);
      }),
    ]);
    if (timer) clearTimeout(timer);
    const log = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
    const output = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, 'utf8') : '';
    const failed = Boolean(outcome.error) || outcome.code !== 0;
    if (failed && selected.engine.detectQuota(`${log}\n${output}`).exhausted) {
      const family = selected.profile.engine === 'claude' ? 'claude' : 'codex';
      const quota = selected.engine.detectQuota(`${log}\n${output}`);
      deps.markQuota?.(selected.profile.name, family, quota.resetSeconds && quota.resetSeconds > 0 ? quota.resetSeconds : 300, 'Style suggestion quota exhausted');
      throw new HttpError(503, 'style_suggestion_quota', 'AI gợi ý đã hết quota. Vui lòng thử lại sau.');
    }
    if (timedOut) throw new HttpError(504, 'style_suggestion_timeout', 'AI gợi ý mất quá nhiều thời gian. Vui lòng thử lại.');
    if (failed) throw new HttpError(502, 'style_suggestion_failed', `AI gợi ý gặp lỗi${outcome.error ? `: ${outcome.error.message}` : ` (mã thoát ${outcome.code})`}`);
    const parsed = parseSuggestion(output || log) || parseSuggestion(log);
    if (!parsed) throw new HttpError(502, 'style_suggestion_invalid_output', 'AI trả về gợi ý không đúng định dạng. Vui lòng thử lại.');
    return { ...parsed, engine: selected.profile.engine, model: selected.model, profile: selected.profile.name };
  } finally {
    if (timer) clearTimeout(timer);
    try { fs.unlinkSync(outputPath); } catch { /* cleanup best effort */ }
    try { fs.unlinkSync(logPath); } catch { /* cleanup best effort */ }
  }
}
