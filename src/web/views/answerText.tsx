/**
 * Deprecated SSR view (#242)。纯排版实现已移入 src/shared/answerText.tsx（#329 审查），
 * 这里仅再导出，供 legacy 视图沿用；SPA 直接引用共享层，不再依赖本目录。
 */
export { AnswerText, MAX_RENDERED_FORMULAS } from '../../shared/answerText.js';
