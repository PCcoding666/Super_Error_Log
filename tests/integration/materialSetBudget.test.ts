import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { MAX_INPUT_TOKEN_RESERVATION, reserveImageTokens } from '../../src/ai/chatClient.js';
import { fitSetPagesToBudget } from '../../src/materials/provider.js';

// Measure actual encoded strings independently of the production accounting formula.
const bytes = (images: Buffer[]) => images.reduce((n, image) => n + Buffer.byteLength('data:image/jpeg;base64,' + image.toString('base64')), 0);
const digest = (image: Buffer) => createHash('sha256').update(image).digest('hex');

async function noisyPages(width: number, height: number, count: number): Promise<Buffer[]> {
  const raw = Buffer.alloc(width * height);
  let seed = 1;
  for (let i = 0; i < raw.length; i++) {
    seed = Math.imul(seed, 1664525) + 1013904223;
    raw[i] = seed >>> 24;
  }
  const pages: Buffer[] = [];
  for (let page = 0; page < count; page++) {
    // Unique grey swatch survives a resize and recompression, even if two pages swap.
    for (let y = 0; y < 64; y++) raw.fill(15 + page * 15, y * width, y * width + 64);
    pages.push(await sharp(raw, { raw: { width, height, channels: 1 } }).jpeg({ quality: 88 }).toBuffer());
  }
  return pages;
}

describe('multi-page locate request size (#372)', () => {
  it('still caps locate copies at 2048 even when the input fits both budgets', async () => {
    const wide = await sharp({ create: { width: 3072, height: 2304, channels: 3, background: 'white' } }).jpeg().toBuffer();
    const small = await noisyPages(160, 128, 1);
    const [copy, unchanged] = await fitSetPagesToBudget([wide, small[0]!]);
    expect(await sharp(copy).metadata()).toMatchObject({ width: 2048, height: 1536 });
    expect(digest(unchanged!)).toBe(digest(small[0]!));
  });

  it('fits all 15 high-entropy pages even when the original dimensions already meet the token budget', async () => {
    const images = await noisyPages(1280, 1008, 15);
    const before = images.map(digest);
    const tokens = MAX_INPUT_TOKEN_RESERVATION - 8192;
    expect(15 * reserveImageTokens(1280, 1008)).toBeLessThan(tokens);
    expect(bytes(images)).toBeGreaterThan(16 * 1024 * 1024);
    const copies = await fitSetPagesToBudget(images);
    expect(bytes(copies)).toBeLessThanOrEqual(15 * 1024 * 1024);
    expect(copies).toHaveLength(15);
    let reserved = 0;
    for (const [index, image] of copies.entries()) {
      const { width, height } = await sharp(image).metadata();
      // These pages fit at a slightly lower JPEG quality, so retain the small print at full size.
      expect([width, height]).toEqual([1280, 1008]);
      reserved += reserveImageTokens(width, height);
      const sample = await sharp(image).extract({ left: 24, top: 24, width: 1, height: 1 }).greyscale().raw().toBuffer();
      expect(Math.abs(sample[0]! - (15 + index * 15))).toBeLessThan(5);
    }
    expect(reserved).toBeLessThanOrEqual(tokens);
    expect(images.map(digest)).toEqual(before);
  });

  it('includes every URI prefix and padding, only recompressing small pages when needed', async () => {
    const images = await noisyPages(320, 224, 2);
    const cap = bytes(images);
    const unchanged = await fitSetPagesToBudget(images, undefined, cap);
    expect(unchanged.map(digest)).toEqual(images.map(digest));
    const smaller = await fitSetPagesToBudget(images, undefined, cap - 1);
    expect(bytes(smaller)).toBeLessThan(cap);
    expect(smaller).toHaveLength(2);
    for (const image of smaller) expect(await sharp(image).metadata()).toMatchObject({ width: 320, height: 224 });
  });

  it('checks actual JPEG sizes after shrinking for tokens, without going below 1024', async () => {
    const images = await noisyPages(1280, 1280, 2);
    const tokens = 2 * reserveImageTokens(1024, 1024);
    const tokenOnly = await fitSetPagesToBudget(images, tokens);
    const cap = bytes(tokenOnly) - 1;
    const fitted = await fitSetPagesToBudget(images, tokens, cap);
    expect(fitted).toHaveLength(2);
    expect(bytes(fitted)).toBeLessThanOrEqual(cap);
    for (const image of fitted) expect(await sharp(image).metadata()).toMatchObject({ width: 1024, height: 1024 });
  });

  it('rejects impossible byte or token budgets without dropping any pages', async () => {
    const images = await noisyPages(96, 72, 2);
    const error = { name: 'MaterialProviderError', code: 'unsupported', retryable: false };
    await expect(fitSetPagesToBudget(images, undefined, 1)).rejects.toMatchObject(error);
    await expect(fitSetPagesToBudget(images, 1)).rejects.toMatchObject(error);
  });
});
