export const EVALUATION_REGIONS = ['beijing', 'singapore'] as const;
export type EvaluationRegion = typeof EVALUATION_REGIONS[number];

export interface TokenRates {
  inputCnyPerMillion: number;
  outputCnyPerMillion: number;
}

export interface EvaluationModel {
  id: string;
  multimodal: true;
  rates: Record<EvaluationRegion, TokenRates>;
  settings: typeof EVALUATION_SETTINGS;
  sourceUrl: string;
  verifiedDate: '2026-09-07' | '2026-12-20';
}

export const EVALUATION_SETTINGS = {
  temperature: 0,
  inputTokenCeiling: 100_000,
  maxOutputTokens: 8_192,
  thinking: false,
} as const;

export const MODEL_CATALOG = {
  'qwen3.8-27b': {
    id: 'qwen3.8-27b', multimodal: true,
    rates: {
      beijing: { inputCnyPerMillion: 3, outputCnyPerMillion: 12 },
      singapore: { inputCnyPerMillion: 3.646, outputCnyPerMillion: 21.875 },
    },
    settings: EVALUATION_SETTINGS,
    sourceUrl: 'https://help.aliyun.com/zh/model-studio/qwen3-8-27b',
    verifiedDate: '2026-09-07',
  },
  'qwen3.8-max-0902': {
    id: 'qwen3.8-max-0902', multimodal: true,
    rates: {
      beijing: { inputCnyPerMillion: 12, outputCnyPerMillion: 36 },
      singapore: { inputCnyPerMillion: 14.988, outputCnyPerMillion: 44.965 },
    },
    settings: EVALUATION_SETTINGS,
    sourceUrl: 'https://help.aliyun.com/zh/model-studio/qwen3-8-max',
    verifiedDate: '2026-09-07',
  },
  'qwen3.8-flash': {
    id: 'qwen3.8-flash', multimodal: true,
    rates: {
      beijing: { inputCnyPerMillion: 0.8, outputCnyPerMillion: 2.7 },
      singapore: { inputCnyPerMillion: 1.094, outputCnyPerMillion: 3.427 },
    },
    settings: EVALUATION_SETTINGS,
    sourceUrl: 'https://help.aliyun.com/zh/model-studio/qwen3-8-flash',
    verifiedDate: '2026-09-07',
  },
  // issue #376：生产 strict json_schema 阶段（material_extract/verify/fast、explain、explainer）的默认模型。
  // 北京按量价 10 / 30 为 Issue #376 核实的 DashScope 北京按量付费价；新加坡暂按北京同价参考（未单独核实）。
  'qwen4-max': {
    id: 'qwen4-max', multimodal: true,
    rates: {
      beijing: { inputCnyPerMillion: 10, outputCnyPerMillion: 30 },
      singapore: { inputCnyPerMillion: 10, outputCnyPerMillion: 30 },
    },
    settings: EVALUATION_SETTINGS,
    sourceUrl: 'https://help.aliyun.com/zh/model-studio/models',
    verifiedDate: '2026-12-20',
  },
} as const satisfies Record<string, EvaluationModel>;

export type CatalogModelId = keyof typeof MODEL_CATALOG;

export function isCatalogModel(model: string): model is CatalogModelId {
  return Object.hasOwn(MODEL_CATALOG, model);
}

export function estimateReservationCny(model: CatalogModelId, region: EvaluationRegion): number {
  const rates: TokenRates = MODEL_CATALOG[model].rates[region];
  return (EVALUATION_SETTINGS.inputTokenCeiling * rates.inputCnyPerMillion
    + EVALUATION_SETTINGS.maxOutputTokens * rates.outputCnyPerMillion) / 1_000_000;
}

export function estimateActualCostCny(
  model: CatalogModelId,
  region: EvaluationRegion,
  promptTokens: number | null,
  completionTokens: number | null,
): number | null {
  if (promptTokens === null || completionTokens === null) return null;
  const rates: TokenRates = MODEL_CATALOG[model].rates[region];
  return (promptTokens * rates.inputCnyPerMillion + completionTokens * rates.outputCnyPerMillion) / 1_000_000;
}
