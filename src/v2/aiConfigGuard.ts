/**
 * 在启动时验证识别、修改、复盘和讲解所需的 AI 配置。
 * 报错只说缺哪个变量名，不含任何配置值。
 */
export interface V2AiConfig {
  aiMode: string;
  aiBaseUrl: string;
  aiApiKey: string;
  aiModels: Record<string, string>;
}

const V2_STAGES = ['followup', 'correct', 'material_extract', 'material_verify', 'material_answer', 'material_grade', 'explain', 'answer_read'] as const;

export function assertV2AiConfigured(cfg: V2AiConfig): void {
  if (cfg.aiMode !== 'bailian') {
    throw new Error(`单进程装配要求 SEL_AI_MODE=bailian（当前：${cfg.aiMode}），禁止降级为 mock`);
  }
  if (!cfg.aiBaseUrl.trim()) throw new Error('缺少 SEL_AI_BASE_URL');
  if (!cfg.aiApiKey.trim()) throw new Error('缺少 SEL_AI_API_KEY');
  for (const stage of V2_STAGES) {
    if (!(cfg.aiModels[stage] ?? '').trim()) {
      throw new Error(`缺少 SEL_AI_MODEL_${stage.toUpperCase()}（或通用的 SEL_AI_MODEL）`);
    }
  }
}
