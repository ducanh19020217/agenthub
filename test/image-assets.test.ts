import { describe, expect, it } from 'vitest';
import {
  getModelCapability,
  getModelEngine,
  getModelFamily,
  isImageModel,
  isKnownModel,
  KNOWN_IMAGE_MODELS,
  parseImageModel,
} from '../src/quota/index.js';
import { DEFAULT_IMAGE_MODEL_CHAIN } from '../src/config.js';
import { ProjectSettingsInputSchema, ProjectSettingsSchema } from '../src/projects/settings.js';
import { ApplyPresetInputSchema } from '../src/presets.js';
import { UpdateConfigSchema } from '../src/services/index.js';
import { parseProjectSettings } from '../src/projects/settings.js';

describe('image model ids and asset settings', () => {
  it('parses image ids without changing text model behavior', () => {
    expect(parseImageModel('image:agy:gemini-nano-banana-2.1')).toEqual({ engine: 'agy', model: 'gemini-nano-banana-2.1' });
    expect(parseImageModel('image:codex:gpt-image')).toEqual({ engine: 'codex', model: 'gpt-image' });
    expect(parseImageModel('image:claude:art')).toBeNull();
    expect(isImageModel('image:agy:gemini-2.5-flash-image')).toBe(true);
    expect(getModelEngine('image:codex:gpt-image')).toBe('codex');
    expect(getModelFamily('image:codex:gpt-image')).toBe('image-codex');
    expect(getModelFamily('image:agy:gemini-nano-banana-2.1')).toBe('image-agy');
    expect(getModelCapability('image:agy:gemini-nano-banana-2.1')).toBe('image');
    expect([...KNOWN_IMAGE_MODELS]).toEqual(['image:agy:gemini-nano-banana-2.1', 'image:codex:gpt-image']);
    expect(isKnownModel('image:codex:gpt-image')).toBe(true);
    expect(isKnownModel('image:agy:unknown')).toBe(false);
    expect(isKnownModel('gemini-4-hydrogen-high')).toBe(true);
    expect(isKnownModel('codex:gpt-5.6-luna')).toBe(true);
  });

  it('defaults project asset settings and rejects unsafe paths or text chains', () => {
    expect(ProjectSettingsSchema.parse({}).assets).toMatchObject({ enabled: false, outputDir: 'assets/generated', modelChain: [], allowedProfiles: [] });
    expect(ProjectSettingsSchema.parse({ assets: { size: 'bad', format: 'gif' } }).assets).not.toHaveProperty('size');
    expect(ProjectSettingsSchema.parse({ assets: { size: '1024x1024', format: 'png' } }).assets).not.toHaveProperty('format');
    expect(parseProjectSettings(JSON.stringify({ assets: { size: '1024x1024', format: 'png', modelChain: ['image:agy:gemini-2.5-flash-image'] } })).assets).toMatchObject({ modelChain: [] });
    expect(ProjectSettingsInputSchema.safeParse({ assets: { outputDir: '../outside' } }).success).toBe(false);
    expect(ProjectSettingsInputSchema.parse({ assets: { size: 'wide', format: 'bad' } })).toEqual({ assets: {} });
    expect(ProjectSettingsInputSchema.safeParse({ assets: { modelChain: ['gemini-4-hydrogen-high'] } }).success).toBe(false);
  });

  it('validates global image chains and keeps code chains text-only', () => {
    expect(UpdateConfigSchema.parse({ imageModelChain: DEFAULT_IMAGE_MODEL_CHAIN }).imageModelChain).toEqual(DEFAULT_IMAGE_MODEL_CHAIN);
    expect(UpdateConfigSchema.safeParse({ modelChainHard: ['image:agy:gemini-nano-banana-2.1'] }).success).toBe(false);
    expect(ApplyPresetInputSchema.safeParse({ scope: 'project:game', preset: 'game' }).success).toBe(true);
  });
});
