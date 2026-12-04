/**
 * 讲解视频的逐句配音。bailian 走 CosyVoice（2026-12-01 用真实密钥验证过的接口），mock 给确定性静音 WAV，
 * openai 明确不支持（服务把整个功能标为 unavailable，绝不降级为 mock）。测试里注入桩，绝不真连网络。
 * 不打印密钥，也不打印带签名的音频 URL。
 */
import { config } from '../config.js';
import { AiError } from './errors.js';

export interface SynthesizedAudio { mime: string; audio: Buffer }

const TTS_ENDPOINT = 'https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer';
const TTS_TIMEOUT_MS = 30_000;
const MAX_AUDIO_BYTES = 2 * 1024 * 1024;

/** 8 kHz 单声道 8-bit PCM 静音 WAV，时长 max(0.6, 码点数 / 4.8) 秒；同一文本永远一致。 */
function mockWav(text: string): SynthesizedAudio {
  const seconds = Math.max(0.6, [...text].length / 4.8);
  const samples = Math.round(seconds * 8000);
  const buf = Buffer.alloc(44 + samples);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + samples, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);          // fmt chunk size
  buf.writeUInt16LE(1, 20);           // PCM
  buf.writeUInt16LE(1, 22);           // mono
  buf.writeUInt32LE(8000, 24);        // sample rate
  buf.writeUInt32LE(8000, 28);        // byte rate
  buf.writeUInt16LE(1, 32);           // block align
  buf.writeUInt16LE(8, 34);           // bits per sample
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(samples, 40);
  buf.fill(128, 44);                  // 8-bit unsigned silence
  return { mime: 'audio/wav', audio: buf };
}

async function bailianTts(text: string): Promise<SynthesizedAudio> {
  let response: Response;
  try {
    response = await fetch(TTS_ENDPOINT, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(TTS_TIMEOUT_MS),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${config.aiApiKey}` },
      body: JSON.stringify({ model: config.ttsModel, input: { text, voice: config.ttsVoice, format: 'mp3', sample_rate: 24000, rate: config.ttsRate } }),
    });
  } catch (error) {
    throw error instanceof Error && error.name === 'TimeoutError' ? new AiError('timeout', '配音调用超时') : new AiError('provider_error', '配音服务连接失败');
  }
  if (response.status === 429) throw new AiError('rate_limited', '配音服务限流');
  if (!response.ok) throw new AiError('provider_error', `配音服务暂时不可用 HTTP ${response.status}`);
  let body: { code?: unknown; output?: { audio?: { url?: unknown } } };
  try { body = await response.json() as typeof body; } catch { throw new AiError('invalid_json', '配音服务响应不是 JSON'); }
  if (body.code) throw new AiError('provider_error', '配音服务返回错误');
  const url = body.output?.audio?.url;
  if (typeof url !== 'string' || !url) throw new AiError('invalid_json', '配音服务没有返回音频地址');
  let audioResponse: Response;
  try {
    audioResponse = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(TTS_TIMEOUT_MS) });
  } catch (error) {
    throw error instanceof Error && error.name === 'TimeoutError' ? new AiError('timeout', '下载配音超时') : new AiError('provider_error', '下载配音失败');
  }
  if (!audioResponse.ok) throw new AiError('provider_error', `下载配音失败 HTTP ${audioResponse.status}`);
  const audio = Buffer.from(await audioResponse.arrayBuffer());
  if (audio.length > MAX_AUDIO_BYTES) throw new AiError('unsupported', '配音音频超过 2MB');
  if (!audio.length) throw new AiError('invalid_json', '配音音频为空');
  return { mime: 'audio/mpeg', audio };
}

/** 合成一句配音。mock 静音 WAV；bailian 真实 CosyVoice；openai 抛错（不支持）。 */
export async function synthesizeLine(text: string): Promise<SynthesizedAudio> {
  if (config.aiMode === 'mock') return mockWav(text);
  if (config.aiMode === 'openai') throw new AiError('unsupported', '当前 AI 模式不支持讲解视频配音');
  return bailianTts(text);
}
