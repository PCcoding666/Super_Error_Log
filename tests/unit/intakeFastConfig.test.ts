import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { intakeFastModeEnabled } from '../../src/materials/fastExtract.js';
import { assertMaterialProviderConfigured } from '../../src/materials/provider.js';

const saved = process.env.SEL_INTAKE_FAST_MODE;
afterEach(() => { if (saved === undefined) delete process.env.SEL_INTAKE_FAST_MODE; else process.env.SEL_INTAKE_FAST_MODE = saved; });

describe('SEL_INTAKE_FAST_MODE', () => {
  it('only the exact value 1 turns fast mode on', () => {
    process.env.SEL_INTAKE_FAST_MODE = '1'; expect(intakeFastModeEnabled()).toBe(true);
    delete process.env.SEL_INTAKE_FAST_MODE; expect(intakeFastModeEnabled()).toBe(false);
    for (const value of ['', '0', 'true', ' 1', '1 ', '01', 'yes']) {
      process.env.SEL_INTAKE_FAST_MODE = value; expect(intakeFastModeEnabled()).toBe(false);
    }
  });
});

describe('material_fast model configuration', () => {
  const chat = { baseUrl: 'https://example.com/v1', apiKey: 'synthetic', timeoutMs: 1000, bailianOnly: false, models: { material_extract: 'm', material_verify: 'm', material_answer: 'm', material_grade: 'm' } as Record<string, string> };

  it('requires a material_fast model only while the flag is on', () => {
    process.env.SEL_INTAKE_FAST_MODE = '0';
    expect(() => assertMaterialProviderConfigured({ mode: 'openai', chat })).not.toThrow();
    process.env.SEL_INTAKE_FAST_MODE = '1';
    expect(() => assertMaterialProviderConfigured({ mode: 'openai', chat })).toThrow(/SEL_AI_MODEL_MATERIAL_FAST/);
    expect(() => assertMaterialProviderConfigured({ mode: 'openai', chat: { ...chat, models: { ...chat.models, material_fast: 'fast-m' } } })).not.toThrow();
    expect(() => assertMaterialProviderConfigured({ mode: 'mock' })).not.toThrow();
  });

  function configInFreshProcess(env: Record<string, string>): { aiModels: Record<string, string> } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sel-fast-config-'));
    const modulePath = path.resolve('src/config.ts');
    const base = { ...process.env };
    for (const key of Object.keys(base)) if (key.startsWith('SEL_AI_') || key === 'DASHSCOPE_API_KEY' || key === 'SEL_INTAKE_FAST_MODE') delete base[key];
    const code = `const {config}=await import(${JSON.stringify(modulePath)}); console.log(JSON.stringify({aiModels:config.aiModels}));`;
    const result = execFileSync(process.execPath, ['--import', path.resolve('node_modules/tsx/dist/loader.mjs'), '--input-type=module', '-e', code], { cwd: dir, env: { ...base, ...env }, encoding: 'utf8' });
    return JSON.parse(result) as { aiModels: Record<string, string> };
  }

  it('defaults material_fast to qwen3.8-27b in bailian mode, independent of SEL_AI_MODEL', () => {
    const config = configInFreshProcess({ SEL_AI_MODE: 'bailian', SEL_AI_MODEL: 'some-other-model' });
    expect(config.aiModels.material_fast).toBe('qwen3.8-27b');
    expect(config.aiModels.material_extract).toBe('some-other-model');
  });

  it('falls back to the general default outside bailian and honours an explicit override', () => {
    const openai = configInFreshProcess({ SEL_AI_MODE: 'openai', SEL_AI_MODEL: 'general-model' });
    expect(openai.aiModels.material_fast).toBe('general-model');
    const explicit = configInFreshProcess({ SEL_AI_MODE: 'bailian', SEL_AI_MODEL: 'some-other-model', SEL_AI_MODEL_MATERIAL_FAST: 'chosen-fast' });
    expect(explicit.aiModels.material_fast).toBe('chosen-fast');
  });
});
