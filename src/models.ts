import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { findAgyBin } from './agy.js';

const execFileAsync = promisify(execFile);
export const FALLBACK_AGY_MODELS = [
  'gemini-4-hydrogen-low', 'gemini-4-hydrogen-medium',
  'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh',
] as const;
const CACHE_MS = 6 * 60 * 60 * 1000;
let cached: { models: string[]; expiresAt: number } | null = null;
let inFlight: Promise<string[]> | null = null;

export function parseAgyModelsOutput(output: string): string[] {
  const models: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    const id = line.split('\t', 1)[0]?.trim();
    if (!line.includes('\t') || !id || !/^[a-z0-9][a-z0-9._:-]*$/i.test(id)) continue;
    if (!models.includes(id)) models.push(id);
  }
  return models;
}

export function currentAgyModels(): string[] {
  if (cached && cached.expiresAt <= Date.now() && !inFlight) void refreshAgyModels();
  return [...(cached?.models.length ? cached.models : FALLBACK_AGY_MODELS)];
}

export function isSupportedAgyModel(model: string): boolean {
  return currentAgyModels().includes(model);
}

export async function refreshAgyModels(options: { agyPath?: string; force?: boolean } = {}): Promise<string[]> {
  if (!options.force && cached && cached.expiresAt > Date.now()) return currentAgyModels();
  if (inFlight) return inFlight;
  inFlight = (async () => {
    try {
      const agyPath = options.agyPath || findAgyBin() || path.join(os.homedir(), '.gemini', 'bin', 'agy');
      const { stdout, stderr } = await execFileAsync(agyPath, ['models'], { timeout: 30_000, encoding: 'utf8', maxBuffer: 1024 * 1024 });
      const parsed = parseAgyModelsOutput(`${stdout}\n${stderr}`);
      if (parsed.length > 0) cached = { models: parsed, expiresAt: Date.now() + CACHE_MS };
    } catch {
      // Preserve the last good result or the safe built-in fallback.
    } finally {
      inFlight = null;
    }
    return currentAgyModels();
  })();
  return inFlight;
}

export function resetAgyModelsCache(): void {
  cached = null;
  inFlight = null;
}
