import { describe, expect, it } from 'vitest';
import { assertV2AiConfigured } from '../../src/v2/aiConfigGuard.js';

const complete = {
  aiMode: 'bailian',
  aiBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  aiApiKey: 'sk-test',
  aiModels: { followup: 'm', correct: 'm', material_extract: 'm', material_verify: 'm', material_answer: 'm', material_grade: 'm', explain: 'm', answer_read: 'm' },
};

describe('启动时检查录题、复盘、修改和讲解所用的模型', () => {
  it('所用阶段都有模型即可启动，无需为已下线的打印辅导配置模型', () => {
    expect(() => assertV2AiConfigured(complete)).not.toThrow();
  });

  it('非 bailian 模式拒绝（禁止降级为 mock）', () => {
    expect(() => assertV2AiConfigured({ ...complete, aiMode: 'mock' })).toThrow(/SEL_AI_MODE=bailian/);
  });

  it('缺接口地址拒绝', () => {
    expect(() => assertV2AiConfigured({ ...complete, aiBaseUrl: '  ' })).toThrow(/SEL_AI_BASE_URL/);
  });

  it('缺密钥拒绝，报错不含任何密钥内容', () => {
    expect(() => assertV2AiConfigured({ ...complete, aiApiKey: '' })).toThrow(/SEL_AI_API_KEY/);
  });

  it.each(['followup', 'correct', 'material_extract', 'material_verify', 'material_answer', 'material_grade', 'explain', 'answer_read'])('缺 %s 阶段模型拒绝', stage => {
    expect(() => assertV2AiConfigured({ ...complete, aiModels: { ...complete.aiModels, [stage]: '' } }))
      .toThrow(new RegExp(`SEL_AI_MODEL_${stage.toUpperCase()}`));
  });
});
