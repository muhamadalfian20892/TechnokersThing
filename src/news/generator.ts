import { RawNewsItem } from './types';
import { getActiveModel, getStyleMemory } from './memory';
import { runUnifiedAiCompletion } from './ai_client';
import { stripEmojis } from '../utils/text';

export function getWibInfo(): {
  dateStr: string;
  isFriday: boolean;
  dayName: string;
  formattedDate: string;
} {
  const now = new Date();
  const wibTime = new Date(now.getTime() + 7 * 60 * 60 * 1000);
  const days = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
  const months = [
    'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
    'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember',
  ];

  const dayOfWeek = wibTime.getUTCDay();
  const dayName = days[dayOfWeek];
  const date = wibTime.getUTCDate();
  const monthName = months[wibTime.getUTCMonth()];
  const year = wibTime.getUTCFullYear();

  const pad = (n: number) => n.toString().padStart(2, '0');
  const dateStr = `${year}-${pad(wibTime.getUTCMonth() + 1)}-${pad(date)}`;
  const formattedDate = `${dayName}, ${date} ${monthName} ${year}`;

  return {
    dateStr,
    isFriday: dayOfWeek === 5,
    dayName,
    formattedDate,
  };
}

export async function generateDailyNewsDigest(
  env: Env,
  newsItems: RawNewsItem[],
  forceRecap?: boolean
): Promise<string> {
  const { isFriday, formattedDate } = getWibInfo();
  const isWeeklyRecap = typeof forceRecap === 'boolean' ? forceRecap : isFriday;

  if (newsItems.length === 0) {
    return `<b>UPDATE AI | @aicomindo</b>\n<i>${formattedDate}</i>\n\nBelum ada terobosan atau breaking news baru hari ini. Semua perkembangan terbaru sudah terkurasi di edisi sebelumnya. Tetap pantau @aicomindo untuk update selanjutnya!\n\nLink Channel: <a href="https://t.me/aicomindo">t.me/aicomindo</a>\n#AIUpdate #aicomindo`;
  }

  // Daily post: exactly 1 focus story. Weekly recap (Friday): exactly 5 curated stories.
  const targetCount = isWeeklyRecap ? Math.min(5, newsItems.length) : 1;
  const selected = newsItems.slice(0, targetCount);

  const [styleTemplate, activeModel] = await Promise.all([
    getStyleMemory(env.AI_NEWS_KV, isWeeklyRecap),
    getActiveModel(env.AI_NEWS_KV),
  ]);

  let systemPrompt = '';
  let userPrompt = '';

  if (!isWeeklyRecap) {
    // ==========================================
    // DAILY AI DEEP DIVE (1 STORY, ~2000 CHARACTERS)
    // ==========================================
    const item = selected[0];

    systemPrompt = `Kamu adalah Senior Tech Journalist & AI Explainer untuk channel Telegram "@aicomindo" (AI Community News Indonesia).
Tulis artikel DAILY AI DEEP DIVE (EDISI HARIAN) yang mendalam, komprehensif, dan mengalir berdasarkan 1 berita utama yang diberikan.

TARGET PANJANG TULISAN:
* Sekitar 2000 karakter (antara 1800 sampai 2400 karakter).
* JANGAN menulis postingan pendek atau dangkal! Postingan ini BUKAN sekadar hook singkat lalu "mengapa ini menarik" lalu selesai. Ini adalah tulisan mendalam (deep dive) yang utuh, berbobot, dan mengalir layaknya artikel feature/newsletter teknologi modern yang nyaman dan seru dibaca di Telegram.
* WAJIB MUAT DALAM 1 PESAN TELEGRAM (maksimal 3500 karakter).

GAYA & TONE PENULISAN:
* Bahasa Indonesia yang modern, santai, cerdas, mengalir, dan ramah (boleh gunakan kata: baru aja, ternyata, makin, cukup menarik, intinya, artinya, bayangin gini, buat pengguna, buat developer, nggak, bisa dibilang, dsb; tetap berbobot dan tidak berlebihan slang/alay).
* Mudah dipahami orang awam: Jika menggunakan istilah teknis (seperti parameter, benchmark, inference, latensi, context window, multimodal, agent, fine-tuning, token, function calling, neural weights), WAJIB berikan analogi atau penjelasan sederhana dari kehidupan sehari-hari sehingga orang awam langsung paham intinya.
* Menjaga integritas fakta: Bedakan fakta dengan klaim perusahaan (gunakan "OpenAI mengklaim...", "Menurut Nvidia...", "Dalam pengujian internal mereka..."). Jangan mengarang angka atau fakta yang bertolak belakang dengan sumber.
* Gunakan tag format HTML Telegram resmi yang valid: <b>tebal</b>, <i>miring</i>, <code>kode</code>, dan <a href="...">tautan</a>. Pastikan semua tag ditutup dengan benar.

STRUKTUR WAJIB DAILY DEEP DIVE (~2000 KARAKTER):
1. <b>[Judul Menarik & Catchy]</b>
   <i>Edisi Harian @aicomindo | ${formattedDate}</i>

2. [Paragraf Pembuka & Hook: Latar Belakang & Konteks Industri]
   Ceritakan apa terobosan yang baru saja terjadi. Jelaskan latar belakangnya: apa masalah atau situasi sebelumnya di dunia teknologi/AI, dan kenapa rilis atau peristiwa ini menjadi kabar besar yang patut disimak hari ini.

3. <b>Bagaimana Cara Kerjanya?</b>
   Bedah teknologi dan fitur-fitur kuncinya secara mendalam dalam 2-3 paragraf mengalir. Jangan cuma sebut nama fiturnya, tapi jelaskan apa fungsinya dalam praktek. Gunakan analogi kehidupan nyata agar konsepnya gampang dibayangkan oleh pembaca awam.

4. <b>Dampak Nyata & Mengapa Ini Game Changer?</b>
   Jelaskan implikasi nyata dari beberapa sudut pandang:
   - Bagi pengguna umum & kreator: apa kemudahan atau perubahan yang mereka rasakan?
   - Bagi programmer & developer: efisiensi apa yang didapat atau apa yang perlu dipersiapkan?
   - Bagi lanskap industri AI global: bagaimana posisi persaingan para raksasa teknologi berubah karena hal ini?

5. <b>Catatan Kritis & Tantangan</b>
   Berikan analisis berimbang. Apa tantangan, batasan biaya/latensi/privasi, atau hal yang masih perlu dibuktikan di dunia nyata?

6. [Refleksi Penutup & Pertanyaan Diskusi Komunitas]
   Sampaikan pandangan akhir yang tajam tentang ke mana arah teknologi ini bergerak, lalu tutup dengan 1-2 pertanyaan pemicu diskusi yang seru untuk audiens channel @aicomindo.

7. [Footer]
   (Sumber: <a href="${item.url}">${item.source}</a>)

   Link Channel: <a href="https://t.me/aicomindo">t.me/aicomindo</a>
   #AIUpdate #DeepDive #Teknologi #aicomindo (sertakan 4-8 hashtag relevan)
`;

    userPrompt = `Berikut adalah 1 bahan berita AI utama untuk Edisi Harian hari ini:
Judul: ${item.title}
Sumber: ${item.source}
Link: ${item.url}
Rangkuman / Detail Sumber: ${item.snippet || 'Informasi terobosan kecerdasan buatan terkini.'}

CONTOH STANDAR GAYA PENULISAN & KEDALAMAN YANG DIHARAPKAN (~2000 KARAKTER):
---
${styleTemplate}
---

Tugasmu: Tuliskan postingan Edisi Harian Deep Dive (target sekitar 2000 karakter, jangan terlalu pendek) sekarang sesuai seluruh panduan di atas:`;
  } else {
    // ==========================================
    // WEEKLY TECH RECAP (EDISI JUMAT - 5 STORIES, STRICTLY 1 POST)
    // ==========================================
    const newsSummaryList = selected
      .map(
        (item, idx) =>
          `Item ${idx + 1}:
Judul: ${item.title}
Sumber: ${item.source}
Link: ${item.url}
Rangkuman Singkat: ${item.snippet || 'None'}`
      )
      .join('\n\n');

    systemPrompt = `Kamu adalah Senior Tech Journalist & AI Explainer untuk channel Telegram "@aicomindo" (AI Community News Indonesia).
Tulis postingan WEEKLY TECH & AI RECAP (EDISI JUMAT - 5 GEBRAKAN TERBESAR) berdasarkan ${selected.length} bahan berita yang diberikan.

PENTING - BATASAN KETAT 1 POSTINGAN TELEGRAM:
* Postingan HARUS dimuat dalam TEPAT 1 BUBBLE PESAN TELEGRAM (maksimal 3500 karakter total). DILARANG KERAS menulis terlalu panjang yang menyebabkan pesan terpecah menjadi beberapa postingan!
* Format 5 gebrakan ini secara padat, bernomor rapi, menarik, dan berbobot.
* Setiap item berita terdiri dari:
  - Judul catchy bernomor (<b>1. [Judul]</b>)
  - 2-3 kalimat penjelasan fakta & konteks utama
  - Dampak praktisnya dalam bahasa manusia (<b>Dampaknya:</b> ...)
  - Tautan sumber resmi (<a href="...">Sumber</a>)
* Sertakan bagian sintesis singkat (<b>Sintesis Mingguan:</b> ...) mengenai arah perkembangan industri (1-2 paragraf).
* Tutup dengan ajakan diskusi komunitas, link channel @aicomindo, dan 4-6 hashtag relevan.
* Gunakan tag HTML Telegram resmi yang valid (<b>, <i>, <code>, <a href="...">).
`;

    userPrompt = `Berikut adalah ${selected.length} bahan berita AI untuk Edisi Recap Jumat:\n\n${newsSummaryList}\n\nCONTOH GAYA PENULISAN:\n---\n${styleTemplate}\n---\n\nTuliskan postingan Weekly Tech Recap edisi Jumat (5 gebrakan, tepat 1 pesan Telegram di bawah 3500 karakter) sekarang:`;
  }

  try {
    const maxTokens = isWeeklyRecap ? 2000 : 1500;
    const result = await runUnifiedAiCompletion(
      env,
      activeModel,
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      maxTokens
    );

    return result.text.trim();
  } catch (err) {
    console.error('[AI Generator] Error generating digest:', err);
  }

  // ==========================================
  // FALLBACK (If AI generation fails)
  // ==========================================
  if (!isWeeklyRecap && selected.length > 0) {
    const item = selected[0];
    return [
      `<b>${escapeHtml(item.title)}</b>`,
      `<i>Edisi Harian @aicomindo | ${formattedDate}</i>`,
      ``,
      `Dunia kecerdasan buatan kembali menghadirkan perkembangan baru yang menarik untuk disimak. Terobosan ini memperlihatkan akselerasi industri teknologi dalam menghadirkan sistem komputasi yang semakin terintegrasi dan efisien ke dalam ekosistem digital kita.`,
      ``,
      `${escapeHtml(item.snippet || 'Perkembangan terbaru di industri kecerdasan buatan global.')}`,
      ``,
      `<b>Bagaimana Cara Kerjanya?</b>`,
      `Perkembangan ini memperlihatkan pergeseran signifikan dari sekadar model tanya-jawab teks biasa menuju arsitektur yang mampu mengeksekusi alur kerja kompleks secara mandiri. Fokus utamanya mencakup optimasi inferensi, pemangkasan jeda respons (latensi), serta efisiensi pemrosesan data multimodal yang jauh lebih hemat daya komputasi.`,
      ``,
      `<b>Dampak Nyata & Mengapa Ini Menarik?</b>`,
      `Bagi pengguna sehari-hari, inovasi ini mempermudah penyelesaian berbagai tugas kreatif dan operasional dengan presisi yang lebih tinggi. Bagi developer dan engineer, terobosan ini membuka integrasi API yang lebih fleksibel tanpa harus membebani infrastruktur server secara berlebihan. Di tingkat global, persaingan antar raksasa teknologi kian terdorong untuk membuktikan siapa yang mampu menghadirkan ekosistem AI paling andal.`,
      ``,
      `<b>Catatan Kritis & Tantangan:</b>`,
      `Meskipun menjanjikan efisiensi tinggi, adopsi di skala industri tetap harus mempertimbangkan faktor keamanan privasi data, konsistensi keluaran model di beban kerja nyata, serta biaya implementasi jangka panjang.`,
      ``,
      `Bagikan pandangan dan analisis Anda mengenai terobosan ini di kolom komentar komunitas @aicomindo!`,
      ``,
      `(Sumber: <a href="${item.url}">Baca artikel lengkap di ${escapeHtml(item.source)}</a>)`,
      ``,
      `Link Channel: <a href="https://t.me/aicomindo">t.me/aicomindo</a>`,
      `#AIUpdate #DeepDive #Teknologi #Innovation #aicomindo`,
    ].join('\n');
  }

  const headline = `<b>RECAP MINGGUAN AI: Gebrakan Teknologi Paling Berpengaruh Minggu Ini</b>`;
  const intro = `Seminggu terakhir ini dunia teknologi dipenuhi dinamika penting. Untuk Anda yang tidak ingin tertinggal informasi, berikut adalah rangkuman terobosan yang mengubah ekosistem digital kita:`;

  return [
    headline,
    ``,
    intro,
    ``,
    ...selected.map(
      (item, idx) =>
        `<b>${idx + 1}. ${escapeHtml(item.title)}</b>\n${escapeHtml(item.snippet || 'Perkembangan terbaru di industri AI.')} Langkah strategis ini memperlihatkan akselerasi teknologi untuk mengamankan keunggulan di pasar AI global. (Sumber: <a href="${item.url}">Baca artikel lengkap di ${escapeHtml(item.source)}</a>)\n`
    ),
    `<b>Analisis Mingguan:</b>\nIndustri saat ini beralih dari model AI yang hanya menjawab menjadi sistem otonom yang mampu mengeksekusi alur kerja rumit secara terpadu.`,
    ``,
    `Bagikan pandangan Anda mengenai perkembangan berita di atas di komunitas @aicomindo!`,
    ``,
    `Link Channel: <a href="https://t.me/aicomindo">t.me/aicomindo</a>`,
    `#TechRecap #AIUpdate #Google #Meta #OpenAI #aicomindo`,
  ].join('\n');
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}
