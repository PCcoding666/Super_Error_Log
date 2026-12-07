import { describe, expect, it } from 'vitest';
import { questionLabel } from '../../src/web/questionLabel.js';

describe('questionLabel', () => {
  it('numbers printed questions and keeps word headings as they are', () => {
    expect(questionLabel('5')).toBe('第 5 题');
    expect(questionLabel(7)).toBe('第 7 题');
    expect(questionLabel('8(3)')).toBe('第 8(3) 题');
    expect(questionLabel('易错点睛')).toBe('易错点睛');
    expect(questionLabel('')).toBe('题号不清');
    expect(questionLabel(null)).toBe('题号不清');
    expect(questionLabel(undefined)).toBe('题号不清');
  });
});
