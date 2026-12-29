import { ChatMessage } from './types';
import { recordUsage, addAuditLog } from './memory';

export interface ToolCall {
  id?: string;
  name: string;
  arguments: Record<string, any>;
}

export interface AiCompletionResult {
  text: string;
  modelUsed: string;
  toolCalls?: ToolCall[];
}

export function extractToolCallsFromText(text: string): { cleanedText: string; toolCalls: ToolCall[] } {
  const toolCalls: ToolCall[] = [];
  let cleaned = text;

  // 1. Tag format: <tool_call>{"name": "...", "arguments": {...}}</tool_call>
  const tagRegex = /<tool_call>([\s\S]*?)<\/tool_call>/gi;
  let match;
  while ((match = tagRegex.exec(text)) !== null) {
    try {
      const parsed = JSON.parse(match[1].trim());
      if (parsed.name) {
        toolCalls.push({
          name: parsed.name,
          arguments: parsed.arguments || parsed.parameters || {},
        });
      }
    } catch (e) {
      console.warn('[Tool Extractor] Failed to parse tag tool_call:', match[1], e);
    }
  }
  cleaned = cleaned.replace(tagRegex, '').trim();

  // 2. Markdown json codeblock containing tool_call or name/arguments
  const codeBlockRegex = /```(?:json)?\s*(\{[\s\S]*?"(?:name|tool_call)"[\s\S]*?\})\s*```/gi;
  while ((match = codeBlockRegex.exec(text)) !== null) {
    try {
      const parsed = JSON.parse(match[1].trim());
      if (parsed.tool_call?.name) {
        toolCalls.push({
          name: parsed.tool_call.name,
          arguments: parsed.tool_call.arguments || {},
        });
        cleaned = cleaned.replace(match[0], '').trim();
      } else if (parsed.name && (parsed.arguments || parsed.parameters)) {
        toolCalls.push({
          name: parsed.name,
          arguments: parsed.arguments || parsed.parameters || {},
        });
        cleaned = cleaned.replace(match[0], '').trim();
      }
    } catch {}
  }

  return { cleanedText: cleaned, toolCalls };
}

/** Model Workers AI (paket gratis) yang dipakai bila model pilihan gagal. */
export const CF_FALLBACK_MODELS = [
  '@cf/aisingapore/gemma-sea-lion-v4-27b-it',
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
];
const CF_TIMEOUT_MS = 90_000;

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: any;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms / 1000}s`)), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

/** Model Workers AI tidak menerima daftar tools di sini, jadi format panggilannya dijelaskan lewat teks. */
function toolInstruction(tools: any[]): string {
  const list = tools
    .map((t) => {
      const fn = t.function ?? t;
      return `- ${fn.name}: ${fn.description ?? ''} Parameter: ${JSON.stringify(fn.parameters?.properties ?? {})}`;
    })
    .join('\n');
  return `CARA MEMANGGIL ALAT:
Kalau (dan hanya kalau) pengguna memang meminta tindakan yang butuh alat, balas HANYA dengan format ini tanpa teks lain:
<tool_call>{"name": "nama_alat", "arguments": {}}</tool_call>
Untuk obrolan biasa, jawab dengan teks biasa dan jangan memanggil alat.
Alat yang tersedia:
${list}`;
}

/** Satu pesan system di depan dan giliran user/assistant berselang-seling (dituntut sebagian model). */
function normalizeForWorkersAi(messages: ChatMessage[], tools?: any[]) {
  const system: string[] = [];
  const turns: { role: 'user' | 'assistant'; content: string }[] = [];
  for (const m of messages) {
    if (m.role === 'system' && turns.length === 0) {
      system.push(m.content);
      continue;
    }
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    const last = turns[turns.length - 1];
    if (last && last.role === role) last.content += `\n\n${m.content}`;
    else turns.push({ role, content: m.content });
  }
  if (turns[0]?.role === 'assistant') turns.shift();
  if (tools && tools.length > 0) system.push(toolInstruction(tools));
  return [{ role: 'system', content: system.join('\n\n') }, ...turns];
}

export async function callWorkersAi(
  env: Env,
  model: string,
  messages: ChatMessage[],
  maxTokens: number,
  tools?: any[]
): Promise<{ text: string; toolCalls?: ToolCall[] }> {
  const response = (await withTimeout(
    env.AI.run(model as any, {
      messages: normalizeForWorkersAi(messages, tools),
      max_tokens: maxTokens,
      temperature: 0.6,
      // Qwen berpikir panjang secara bawaan; itu menghabiskan jatah token sebelum menjawab.
      ...(model.includes('/qwen3') ? { chat_template_kwargs: { enable_thinking: false } } : {}),
    } as any) as Promise<unknown>,
    CF_TIMEOUT_MS,
    'Cloudflare Workers AI'
  )) as { response?: unknown; choices?: Array<{ message?: { content?: string } }> };

  const raw = String(
    typeof response?.response === 'string' ? response.response : (response?.choices?.[0]?.message?.content ?? '')
  )
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim();
  const extracted = extractToolCallsFromText(raw);
  return {
    text: extracted.toolCalls.length > 0 ? extracted.cleanedText : extracted.cleanedText || raw,
    toolCalls: extracted.toolCalls.length > 0 ? extracted.toolCalls : undefined,
  };
}

/**
 * Mencoba model pilihan dulu, lalu model cadangan Workers AI, sampai ada jawaban yang lolos `accept`.
 * Melempar galat bila semuanya gagal.
 */
export async function runUnifiedAiCompletion(
  env: Env,
  targetModel: string,
  messages: ChatMessage[],
  maxTokens: number = 2000,
  tools?: any[],
  accept: (text: string) => boolean = (text) => text.length > 0
): Promise<AiCompletionResult> {
  const candidates = [...new Set([targetModel, ...CF_FALLBACK_MODELS])];
  const errors: string[] = [];

  for (const model of candidates) {
    console.log(`[AI Engine] Trying model ${model}...`);
    try {
      const result = await callWorkersAi(env, model, messages, maxTokens, tools);
      if (!result.toolCalls && !accept(result.text)) {
        throw new Error(`Jawaban kosong atau terlalu pendek (${result.text.length} karakter)`);
      }
      const estTokens = Math.round((result.text.length + (result.toolCalls ? 200 : 0)) / 4);
      await recordUsage(env.AI_NEWS_KV, estTokens);
      return {
        text: result.text,
        modelUsed: model,
        toolCalls: result.toolCalls,
      };
    } catch (err) {
      console.warn(`[AI Engine] Model ${model} failed:`, err);
      errors.push(`${model}: ${String(err).slice(0, 80)}`);
    }
  }

  await addAuditLog(env.AI_NEWS_KV, 'AI_ALL_MODELS_FAILED', 'System', errors.join(' | ').slice(0, 300));
  throw new Error(`Semua model AI gagal. ${errors.join(' | ')}`);
}
