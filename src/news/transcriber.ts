import { recordUsage } from './memory';
import { stripEmojis } from '../utils/text';

export interface TranscriptionResult {
  text: string;
  provider: 'cloudflare' | 'cloudflare-turbo';
  modelUsed: string;
}

// Known repetitive hallucination artifacts produced by Whisper on silent or low-noise audio
const WHISPER_HALLUCINATIONS = [
  'thank you for watching',
  'terima kasih telah menonton',
  'terima kasih sudah menonton',
  'subtitles by the amara.org community',
  'transcription by',
  'mbc 뉴스',
  '[blank_audio]',
  '[music]',
  '[applause]',
  '[laughter]',
  '(silence)',
  '(music)',
  'you',
  '.',
  '..',
  '...',
  'bye',
  'bye-bye',
];

/**
 * Checks if the transcribed text is a false positive / Whisper hallucination artifact.
 * Accurately handles short words (like 'you' or 'bye') with exact match so legitimate
 * words starting with those prefixes (e.g. 'youtube', 'you are') are never wrongly discarded.
 */
export function isHallucinationOrEmpty(text: string): boolean {
  const normalized = text.toLowerCase().trim().replace(/[.,!?;:"]/g, '');
  if (!normalized) return true;
  return WHISPER_HALLUCINATIONS.some((h) => {
    if (h.length <= 4) {
      return normalized === h;
    }
    return normalized === h || normalized.startsWith(h);
  });
}

/**
 * Helper to convert an ArrayBuffer to a Base64 string safely without call stack overflow.
 */
export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  let binary = '';
  const bytes = new Uint8Array(buffer);
  const chunkSize = 8192;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, chunk as unknown as number[]);
  }
  return btoa(binary);
}

/**
 * High-performance speech-to-text transcription engine.
 * Supports Cloudflare Workers AI Whisper with automatic multi-tiered failover.
 * Strictly WCAG 2.1 AAA compliant (zero emojis, cleaned accessible text).
 */
export async function transcribeAudio(
  env: Env,
  audioBuffer: ArrayBuffer
): Promise<TranscriptionResult> {
  const uint8 = new Uint8Array(audioBuffer);
  const audioBytes = Array.from(uint8);
  const base64Audio = arrayBufferToBase64(audioBuffer);

  // 1. Primary: Cloudflare Workers AI Whisper (@cf/openai/whisper)
  try {
    console.log('[Transcriber] Running primary Cloudflare Workers AI Whisper (@cf/openai/whisper)...');
    const cfResponse = (await env.AI.run('@cf/openai/whisper', {
      audio: audioBytes,
    })) as { text?: string };

    if (cfResponse && typeof cfResponse.text === 'string' && cfResponse.text.trim().length > 0) {
      const rawText = cfResponse.text.trim();
      if (!isHallucinationOrEmpty(rawText)) {
        const clean = stripEmojis(rawText);
        const estTokens = Math.max(10, Math.round(clean.length / 4));
        await recordUsage(env.AI_NEWS_KV, estTokens);
        return {
          text: clean,
          provider: 'cloudflare',
          modelUsed: '@cf/openai/whisper',
        };
      }
    }
  } catch (cfErr) {
    console.warn('[Transcriber] Primary @cf/openai/whisper failed or unavailable:', cfErr);
  }

  // 2. Secondary: Cloudflare Workers AI Whisper Large V3 Turbo (@cf/openai/whisper-large-v3-turbo)
  // Whisper Large V3 Turbo expects base64 string audio
  try {
    console.log('[Transcriber] Falling back to @cf/openai/whisper-large-v3-turbo...');
    const turboResponse = (await env.AI.run('@cf/openai/whisper-large-v3-turbo' as any, {
      audio: base64Audio,
    })) as { text?: string };

    if (turboResponse && typeof turboResponse.text === 'string' && turboResponse.text.trim().length > 0) {
      const rawText = turboResponse.text.trim();
      if (!isHallucinationOrEmpty(rawText)) {
        const clean = stripEmojis(rawText);
        const estTokens = Math.max(10, Math.round(clean.length / 4));
        await recordUsage(env.AI_NEWS_KV, estTokens);
        return {
          text: clean,
          provider: 'cloudflare-turbo',
          modelUsed: '@cf/openai/whisper-large-v3-turbo',
        };
      }
    }
  } catch (turboErr) {
    console.warn('[Transcriber] Secondary @cf/openai/whisper-large-v3-turbo failed:', turboErr);
  }

  // If all failed or audio was genuinely silent
  return {
    text: '',
    provider: 'cloudflare',
    modelUsed: '@cf/openai/whisper',
  };
}
