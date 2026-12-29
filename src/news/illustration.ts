/**
 * Gambar untuk posting berita, dengan altText.
 *
 * Alurnya: AI teks merancang adegan dari isi berita, model gambar membuatnya, lalu AI vision melihat
 * hasilnya, menilai kecocokannya dengan berita, dan menulis altText dari gambar yang benar-benar jadi.
 * Semua memakai jatah gratis Workers AI. Kalau gagal, hasilnya null dan berita tetap tayang tanpa gambar.
 */
import { callWorkersAi, CF_FALLBACK_MODELS } from './ai_client';
import { recordUsage } from './memory';
import { RawNewsItem } from './types';
import { escapeHtml, stripEmojis } from '../utils/text';

const IMAGE_MODEL = '@cf/black-forest-labs/flux-2-klein-4b';
const VISION_MODELS = ['@cf/qwen/qwen3.8-27b', '@cf/meta/llama-4-scout-17b-16e-instruct'];
const DESIGN_MODELS = ['@cf/qwen/qwen3.8-27b', ...CF_FALLBACK_MODELS];
const MAX_ATTEMPTS = 3;
const MIN_RELEVANCE = 7;
/** Percobaan baru tidak dimulai lagi setelah waktu ini lewat. */
const RETRY_WINDOW_MS = 45_000;
const CALL_TIMEOUT_MS = 45_000;

/** Sekitar 1,9:1, ukuran pratinjau yang dipakai Telegram dan media sosial. */
export const IMAGE_WIDTH = 1216;
export const IMAGE_HEIGHT = 640;

export interface Illustration {
  bytes: ArrayBuffer;
  mime: string;
  /** altText bahasa Indonesia dan Inggris. */
  alt: string;
  altEn: string;
}

export interface StoredIllustration {
  id: string;
  title: string;
  mime: string;
  alt: string;
  altEn: string;
}

/** Gambar AI klise. Diperiksa oleh kode, di rancangan dan di altText, karena AI kadang melanggar larangannya. */
const CLICHE =
  /sound ?waves?|audio waves?|wave ?forms?|equali[sz]er|spectrogram|binary (code|digits)|matrix|(green|glowing|falling|scrolling|lines of) code|glowing brain|circuit (board|pattern)s?|hologra|neural network|gelombang (suara|audio)|bentuk gelombang|ekualiser|kode biner|baris(an)? kode|otak (bercahaya|menyala)|papan sirkuit|hologram/i;
/** Tulisan buatan model gambar hampir selalu salah eja, jadi adegan yang meminta tulisan dirancang ulang. */
const WANTS_TEXT = /\b(label(l?ed)?|reads|reading|saying|titled|inscribed|the words?)\b[^.]{0,20}["'“‘]/i;

const STYLE =
  'Hand-painted editorial magazine illustration, gouache texture, visible brushwork, warm natural colours, one clear focal point, uncluttered background. No text, no letters, no numbers, no logos, no watermark.';

const BRIEF_PROMPT = `You are the art director of a technology news channel. Design ONE picture for the news story you are given.

Rules:
- Show the concrete event, product, place, job or everyday situation that THIS story is about. Someone who sees only the picture should be able to guess the topic.
- Build the picture around one or two physical objects or places that belong to this story and not to any other technology story. If the story is abstract, turn its main idea into a simple physical situation or visual metaphor, for example a padlock being reinforced for a security update, or a small shop next to a huge new store for a start-up facing a giant.
- People are welcome when they do something specific to the story. Never use the default scene of people sitting at laptops, meeting in an office, or looking at screens.
- Forbidden cliches: sound waves, waveforms, equalizers, falling green code, matrix effects, binary digits, glowing brains, circuit boards as background, neural network dots and lines, holograms, humanoid robots (unless the story is about a physical robot), handshakes, light bulbs.
- No real or recognisable people, no brand logos, and nothing that needs readable text, such as screens full of words, signs or newspapers.
- Do not depict the story as more dramatic than it is, and do not invent an event that is not in the story.

Reply with JSON only: {"scene": "<one English paragraph of 40 to 70 words: subject, action, setting, a few telling objects, light>"}`;

const REVIEW_PROMPT = `You check illustrations for a news channel that has many blind readers. Look at the picture first, then compare it with the story.

Reply with JSON only, in this order:
{"alt_id": "<alt text in natural Indonesian>", "alt_en": "<the same alt text in English>", "reason": "<one short English sentence: how the picture relates to the story, or why it does not>", "relevance": <0 to 10>, "defect": "<empty, or one serious defect in English>"}

Alt text rules: one or two sentences, 80 to 250 characters. Describe only what is really visible: main subject, action, setting, important details. Do not start with "gambar", "ilustrasi", "image" or "picture". Do not explain the news, guess names, or mention things from the story that are not visible.

Relevance scale: 9-10 shows the subject of the story directly; 7-8 shows a clear part of it or a visual metaphor that makes sense once you read the headline; 4-6 would fit almost any technology story; 0-3 unrelated or misleading. These are symbolic illustrations, so they do not need to show every detail, name or place in the story.

Serious defects are only: visibly deformed people or objects, prominent garbled text, a prominent brand logo, or a picture that is mainly sound waves, computer code, binary digits, a glowing brain, circuit boards or network dots. Leave "defect" empty otherwise.`;

/** Memaksa jawaban pemeriksa lengkap; tanpa ini nilainya kadang tidak ikut ditulis. */
const REVIEW_FORMAT = {
  type: 'json_schema',
  json_schema: {
    name: 'review',
    schema: {
      type: 'object',
      properties: {
        alt_id: { type: 'string' },
        alt_en: { type: 'string' },
        reason: { type: 'string' },
        relevance: { type: 'integer' },
        defect: { type: 'string' },
      },
      required: ['alt_id', 'alt_en', 'reason', 'relevance', 'defect'],
    },
  },
};

/** Mengambil objek JSON pertama dari jawaban model. */
function parseJson(text: string): Record<string, unknown> {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('Jawaban AI bukan JSON');
  return JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
}

const clean = (value: unknown, max: number): string => {
  const text = stripEmojis(typeof value === 'string' ? value : '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1).replace(/\s+\S*$/, '')}…` : text;
};

function limit<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} terlalu lama`)), CALL_TIMEOUT_MS);
  });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

async function designScene(env: Env, story: string, feedback: string): Promise<string> {
  let lastError: unknown;
  for (const model of DESIGN_MODELS) {
    try {
      const { text } = await limit(
        callWorkersAi(
          env,
          model,
          [
            { role: 'system', content: BRIEF_PROMPT },
            {
              role: 'user',
              content: feedback ? `${story}\n\nThe previous picture was rejected: ${feedback}\nDesign a clearly different scene.` : story,
            },
          ],
          400
        ),
        'Rancangan gambar'
      );
      const scene = clean(parseJson(text).scene, 900);
      if (scene.length < 60) throw new Error('Rancangan gambar terlalu pendek');
      const banned = CLICHE.exec(scene)?.[0] ?? WANTS_TEXT.exec(scene)?.[0];
      if (banned) throw new Error(`Rancangan memuat hal terlarang: ${banned}`);
      await recordUsage(env.AI_NEWS_KV, Math.round(text.length / 4));
      return scene;
    } catch (err) {
      console.warn(`[Illustration] ${model} gagal merancang gambar:`, String(err));
      lastError = err;
    }
  }
  throw lastError;
}

async function drawScene(env: Env, scene: string): Promise<string> {
  const form = new FormData();
  form.append('prompt', `${scene} ${STYLE}`);
  form.append('width', String(IMAGE_WIDTH));
  form.append('height', String(IMAGE_HEIGHT));
  // Response dipakai untuk menyusun badan multipart beserta batasnya, sesuai yang diminta model ini.
  const encoded = new Response(form);
  const out = (await limit(
    env.AI.run(
      IMAGE_MODEL as any,
      { multipart: { body: encoded.body, contentType: encoded.headers.get('content-type') } } as any
    ) as Promise<unknown>,
    'Pembuatan gambar'
  )) as { image?: string };
  if (!out.image) throw new Error('Model gambar tidak mengembalikan gambar');
  return out.image;
}

/** Jenis gambar dibaca dari awal datanya (base64). */
function mimeOf(base64: string): string {
  if (base64.startsWith('/9j/')) return 'image/jpeg';
  if (base64.startsWith('iVBOR')) return 'image/png';
  if (base64.startsWith('UklGR')) return 'image/webp';
  throw new Error('Format gambar tidak dikenal');
}

/** Mengecilkan berkas supaya ringan di HP. Kalau jatah gratis Cloudflare Images habis, berkas aslinya dipakai. */
async function compress(env: Env, base64: string, mime: string): Promise<{ bytes: ArrayBuffer; mime: string }> {
  try {
    const source = new Response(base64).body!;
    const out = await env.IMAGES.input(source, { encoding: 'base64' }).output({ format: 'image/jpeg', quality: 75 });
    const bytes = await out.response().arrayBuffer();
    if (bytes.byteLength > 1000) return { bytes, mime: 'image/jpeg' };
  } catch (err) {
    console.warn('[Illustration] Gambar tidak bisa dikecilkan, memakai berkas asli:', err);
  }
  // Penguraian base64 lewat fetch berjalan di luar JavaScript, jadi hemat jatah CPU.
  return { bytes: await (await fetch(`data:${mime};base64,${base64}`)).arrayBuffer(), mime };
}

interface Review {
  alt: string;
  altEn: string;
  relevance: number;
  reason: string;
  defect: string;
}

async function reviewImage(env: Env, dataUri: string, story: string): Promise<Review> {
  let lastError: unknown;
  for (const model of VISION_MODELS) {
    try {
      const out = (await limit(
        env.AI.run(
          model as any,
          {
            max_tokens: 700,
            temperature: 0.2,
            // Tanpa mode berpikir panjang, supaya cepat dan hemat kuota.
            chat_template_kwargs: { enable_thinking: false },
            response_format: REVIEW_FORMAT,
            messages: [
              { role: 'system', content: REVIEW_PROMPT },
              {
                role: 'user',
                content: [
                  { type: 'text', text: `STORY:\n${story}` },
                  { type: 'image_url', image_url: { url: dataUri } },
                ],
              },
            ],
          } as any
        ) as Promise<unknown>,
        'Pemeriksaan gambar'
      )) as { response?: unknown; choices?: { message?: { content?: string } }[] };
      const answer = out.choices?.[0]?.message?.content ?? out.response;
      const data =
        typeof answer === 'object' && answer !== null
          ? (answer as Record<string, unknown>)
          : parseJson(String(answer ?? '').replace(/<think>[\s\S]*?<\/think>/gi, ''));
      const alt = clean(data.alt_id, 300);
      const altEn = clean(data.alt_en, 300);
      const reason = clean(data.reason, 300);
      const relevance = Number(data.relevance);
      if (alt.length < 20 || altEn.length < 20 || !reason || !Number.isFinite(relevance)) {
        throw new Error(`Jawaban pemeriksa tidak lengkap: ${JSON.stringify(data).slice(0, 300)}`);
      }
      await recordUsage(env.AI_NEWS_KV, Math.round((alt.length + altEn.length) / 4));
      return { alt, altEn, relevance, reason, defect: clean(data.defect, 200).replace(/^(none|no|empty|n\/a|null|-)\.?$/i, '') };
    } catch (err) {
      console.warn(`[Illustration] ${model} gagal memeriksa gambar:`, err);
      lastError = err;
    }
  }
  throw lastError;
}

/** Membuat gambar untuk berita. Tidak pernah melempar galat: tanpa gambar yang cocok, hasilnya null. */
export async function illustrateStories(env: Env, items: RawNewsItem[]): Promise<Illustration | null> {
  if (items.length === 0) return null;
  const [main, ...others] = items;
  const story = [
    `Headline: ${main.title}`,
    `Content: ${(main.snippet ?? '').slice(0, 1800)}`,
    // Edisi rekap berisi beberapa berita; gambarnya mewakili berita pertama supaya tetap jelas.
    others.length > 0 ? `(This is the lead story of a weekly recap. Illustrate only this story.)` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const started = Date.now();
  let feedback = '';
  for (let attempt = 1; attempt <= MAX_ATTEMPTS && Date.now() - started < RETRY_WINDOW_MS; attempt++) {
    try {
      const scene = await designScene(env, story, feedback);
      const base64 = await drawScene(env, scene);
      const mime = mimeOf(base64);
      const review = await reviewImage(env, `data:${mime};base64,${base64}`, story);
      const cliche = CLICHE.exec(`${review.alt} ${review.altEn}`)?.[0];
      if (cliche) review.defect ||= `It shows a cliche: ${cliche}`;
      const accepted = review.relevance >= MIN_RELEVANCE && !review.defect;
      console.log(
        `[Illustration] Percobaan ${attempt} ${accepted ? 'diterima' : 'ditolak'}: nilai ${review.relevance}, ${review.defect || review.reason} | adegan: ${scene}`
      );
      if (accepted) {
        return { ...(await compress(env, base64, mime)), alt: review.alt, altEn: review.altEn };
      }
      feedback = `${review.defect || review.reason} (rejected scene: ${scene})`;
    } catch (err) {
      console.warn(`[Illustration] Percobaan ${attempt} gagal:`, err);
    }
  }
  return null;
}

// ==========================================
// Penyimpanan di KV dan halaman publik /gambar
// ==========================================

type Meta = Omit<StoredIllustration, 'id'>;

export async function saveIllustration(kv: KVNamespace, image: Illustration, title: string): Promise<StoredIllustration> {
  const id = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  const meta: Meta = { title: clean(title, 200), mime: image.mime, alt: image.alt, altEn: image.altEn };
  await kv.put(`image:${id}`, image.bytes, { metadata: { mime: image.mime } });
  await kv.put(`image_meta:${id}`, JSON.stringify(meta));
  return { id, ...meta };
}

/** Menghubungkan gambar dengan nomor pesan di kanal, supaya situs bisa menemukannya. */
export async function linkIllustrationToMessage(kv: KVNamespace, messageId: number, id: string): Promise<void> {
  await kv.put(`image_message:${messageId}`, id);
}

const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } });

/**
 * GET /gambar/<id>            halaman dengan gambar dan altText (dibaca Telegram untuk pratinjau)
 * GET /gambar/<id>/berkas     berkas gambarnya
 * GET /gambar/pesan/<nomor>   data gambar untuk satu pesan kanal (dibaca situs)
 */
export async function handleIllustrationRequest(kv: KVNamespace, url: URL): Promise<Response | null> {
  const byMessage = /^\/gambar\/pesan\/(\d{1,12})$/.exec(url.pathname);
  if (byMessage) {
    const id = await kv.get(`image_message:${byMessage[1]}`);
    const meta = id ? await kv.get<Meta>(`image_meta:${id}`, 'json') : null;
    if (!meta) return json({ error: 'Tidak ada gambar' }, 404);
    return json({ path: `/gambar/${id}/berkas`, mime: meta.mime, alt: meta.alt, altEn: meta.altEn });
  }

  const match = /^\/gambar\/([a-f0-9]{16})(\/berkas)?$/.exec(url.pathname);
  if (!match) return null;
  const [, id, file] = match;

  if (file) {
    const { value, metadata } = await kv.getWithMetadata<{ mime?: string }>(`image:${id}`, 'stream');
    if (!value) return new Response('Gambar tidak ditemukan.', { status: 404 });
    return new Response(value, {
      headers: {
        'content-type': metadata?.mime ?? 'image/jpeg',
        'cache-control': 'public, max-age=31536000, immutable',
        'x-content-type-options': 'nosniff',
      },
    });
  }

  const meta = await kv.get<Meta>(`image_meta:${id}`, 'json');
  if (!meta) return new Response('Gambar tidak ditemukan.', { status: 404 });
  const title = escapeHtml(meta.title);
  const alt = escapeHtml(meta.alt);
  const src = `${url.origin}/gambar/${id}/berkas`;
  return new Response(
    `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${title}</title>
<meta property="og:title" content="${title}">
<meta property="og:type" content="article">
<meta property="og:image" content="${src}">
<meta property="og:image:type" content="${escapeHtml(meta.mime)}">
<meta property="og:image:width" content="${IMAGE_WIDTH}">
<meta property="og:image:height" content="${IMAGE_HEIGHT}">
<meta property="og:image:alt" content="${alt}">
<meta name="twitter:card" content="summary_large_image">
<style>body{margin:0;background:#fff;color:#1a1a1a;font:1.125rem/1.6 system-ui,sans-serif}main{max-width:60rem;margin:auto;padding:1.5rem}img{width:100%;height:auto;border-radius:12px}@media(prefers-color-scheme:dark){body{background:#121212;color:#f2f2f2}a{color:#9cc9ff}}</style>
</head>
<body>
<main>
<h1>${title}</h1>
<img src="/gambar/${id}/berkas" width="${IMAGE_WIDTH}" height="${IMAGE_HEIGHT}" alt="${alt}">
<p>Ilustrasi dibuat dengan AI, bukan foto kejadian.</p>
<p><a href="https://t.me/aicomindo">Buka kanal @aicomindo</a></p>
</main>
</body>
</html>`,
    { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=3600' } }
  );
}

/** Menaruh baris deskripsi gambar sebelum tautan kanal, karena Telegram tidak punya altText. */
export function addAltLine(digestHtml: string, alt: string): string {
  const line = `<i>Gambar: ${escapeHtml(alt)} (Ilustrasi AI)</i>`;
  const footer = digestHtml.search(/\n[^\n]*Link Channel/i);
  if (footer === -1) return `${digestHtml}\n\n${line}`;
  return `${digestHtml.slice(0, footer).trimEnd()}\n\n${line}\n\n${digestHtml.slice(footer).trimStart()}`;
}
