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

  it('defaults material_fast and material_extract to qwen4-max in bailian mode, independent of SEL_AI_MODEL', () => {
    const config = configInFreshProcess({ SEL_AI_MODE: 'bailian', SEL_AI_MODEL: 'some-other-model' });
    expect(config.aiModels.material_fast).toBe('qwen4-max');
    // material_extract is a strict json_schema stage with its own qwen4-max default (#376); material_answer is a
    // json_object stage NOT in stageDefaults, so it still follows SEL_AI_MODEL.
    expect(config.aiModels.material_extract).toBe('qwen4-max');
    expect(config.aiModels.material_answer).toBe('some-other-model');
  });

  it('clean env: the 5 strict json_schema stages default to qwen4-max, answer_read to qwen3.8-max, json_object stages to qwen3.8-27b', () => {
    // configInFreshProcess runs in a fresh temp dir with no .env and every SEL_AI_* / DASHSCOPE_API_KEY stripped,
    // so only SEL_AI_MODE=bailian is set here.
    const config = configInFreshProcess({ SEL_AI_MODE: 'bailian' });
    for (const stage of ['material_extract', 'material_verify', 'material_fast', 'explain', 'explainer']) {
      expect(config.aiModels[stage]).toBe('qwen4-max');
    }
    expect(config.aiModels.answer_read).toBe('qwen3.8-max');
    for (const stage of ['material_answer', 'material_grade', 'followup', 'correct', 'coach']) {
      expect(config.aiModels[stage]).toBe('qwen3.8-27b');
    }
  });

  it('explicit per-stage env vars each override both stageDefaults (qwen4-max) and SEL_AI_MODEL', () => {
    const config = configInFreshProcess({
      SEL_AI_MODE: 'bailian',
      SEL_AI_MODEL: 'general-model',
      SEL_AI_MODEL_MATERIAL_EXTRACT: 'pick-extract',
      SEL_AI_MODEL_MATERIAL_VERIFY: 'pick-verify',
      SEL_AI_MODEL_MATERIAL_FAST: 'pick-fast',
      SEL_AI_MODEL_EXPLAIN: 'pick-explain',
      SEL_AI_MODEL_EXPLAINER: 'pick-explainer',
    });
    expect(config.aiModels.material_extract).toBe('pick-extract');
    expect(config.aiModels.material_verify).toBe('pick-verify');
    expect(config.aiModels.material_fast).toBe('pick-fast');
    expect(config.aiModels.explain).toBe('pick-explain');
    expect(config.aiModels.explainer).toBe('pick-explainer');
    // Stages without an explicit override keep their own stageDefault or fall back to SEL_AI_MODEL.
    expect(config.aiModels.answer_read).toBe('qwen3.8-max');
    expect(config.aiModels.material_answer).toBe('general-model');
  });

  it('falls back to the general default outside bailian and honours an explicit override', () => {
    const openai = configInFreshProcess({ SEL_AI_MODE: 'openai', SEL_AI_MODEL: 'general-model' });
    // Outside bailian stageDefaults is empty, so every stage follows SEL_AI_MODEL.
    for (const stage of ['material_extract', 'material_verify', 'material_fast', 'explain', 'explainer', 'answer_read', 'material_answer', 'material_grade', 'followup', 'correct', 'coach']) {
      expect(openai.aiModels[stage]).toBe('general-model');
    }
    const explicit = configInFreshProcess({ SEL_AI_MODE: 'bailian', SEL_AI_MODEL: 'some-other-model', SEL_AI_MODEL_MATERIAL_FAST: 'chosen-fast' });
    expect(explicit.aiModels.material_fast).toBe('chosen-fast');
  });
});
