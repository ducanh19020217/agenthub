import path from 'node:path';
import { describe, expect, it, beforeEach } from 'vitest';
import { currentAgyModels, parseAgyModelsOutput, refreshAgyModels, resetAgyModelsCache } from '../src/models.js';

describe('agy model discovery', () => {
  beforeEach(() => resetAgyModelsCache());

  it('parses tab-separated ids and ignores status/non-id lines', () => {
    expect(parseAgyModelsOutput('Fetching available models...\nfoo\tFoo\nnot an id\tNope\nfoo\tDuplicate')).toEqual(['foo']);
  });

  it('uses the fallback when agy models fails', async () => {
    await expect(refreshAgyModels({ agyPath: '/definitely/missing/agy' })).resolves.toEqual([
      'gemini-4-hydrogen-low', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh',
    ]);
  });

  it('loads and caches a fake agy models response', async () => {
    const fixture = path.resolve('test/fixtures/fake-agy-models.mjs');
    const first = await refreshAgyModels({ agyPath: fixture });
    expect(first).toEqual(['gemini-4-hydrogen-high', 'gemini-4-hydrogen-low']);
    expect(currentAgyModels()).toEqual(first);
    expect(await refreshAgyModels()).toEqual(first);
  });
});
