import type { LearningContext } from '../learning/contracts.js';
import { LOW_CONFIDENCE_THRESHOLD } from './provider.js';

/** 文字、逐级提示和视频共享同一个讲解起点。 */
export const CONTINUE_FROM_WORK = [
  '按小问分别核对。已做对的部分简短承接。未完成或有误的部分，从学生原作中最后一个能验证的正确步骤接着讲，尽量沿用原来的方法和符号。前一问的结果只在本问仍成立时使用。',
  '先独立核对推理。若有偏差，指出第一处不成立的等式或条件，说明怎样检验，退回此前成立的一步。只有答案不能反推做法。空白、看不清、归属不明或无可靠原作时，从题目中一个具体已知和目标起步，不声称学生做过什么。',
  '只把可靠的 student_work 当作原作。订正、批改、参考答案和其他来源均不能充当学生的进度。只谈题目和能核实的算式，不推测心理或动机，不代写反思、备注，不复述个人信息。',
  '每个关键转折先提出学生现在能尝试的具体问题，再解释为什么能想到下一步：目标还缺什么量或关系，哪个条件恰好能补上，为什么选这个方法，最后才示范操作并检验。不要先报结论、直接命令作辅助线或只背公式。试算只能提出猜想，还要证明并检查成立条件。',
  '例如要比较动三角形的面积，先问哪条边始终沿同一直线移动。若对面顶点也固定，到这条直线的距离就不变，因此选这条边作底只需比较长度。例子只示范讲法，不套用到无关题。',
  '遵循题目和学生指定的学段与方法限制。初中题只用初中知识，不用求导。学段不明时优先选择从已有步骤能理解的基础方法。',
].join('\n');

/** 旧解答没有逐问提示。视频没有原图可核对，只提供可信的原作文字。 */
export function originalWork(context: LearningContext): string[] {
  return context.observations
    .filter(o => o.kind === 'student_work' && o.confidence >= LOW_CONFIDENCE_THRESHOLD)
    .map(o => o.text.trim()).filter(Boolean);
}
