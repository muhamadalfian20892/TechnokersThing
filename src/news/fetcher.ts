import { RawNewsItem } from './types';

// Simple RSS XML parser for Cloudflare Workers without heavy external DOM dependencies
function parseRssXml(xml: string, sourceName: string): RawNewsItem[] {
  const items: RawNewsItem[] = [];
  const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
  let match: RegExpExecArray | null;

  while ((match = itemRegex.exec(xml)) !== null) {
    const itemContent = match[1];

    const titleMatch = /<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i.exec(itemContent);
    const linkMatch = /<link>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/link>/i.exec(itemContent);
    const pubDateMatch = /<pubDate>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/pubDate>/i.exec(itemContent);
    const contentMatch = /<content:encoded>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/content:encoded>/i.exec(itemContent);
    const descMatch = /<description>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/description>/i.exec(itemContent);

    const title = titleMatch ? cleanText(titleMatch[1]) : '';
    const url = linkMatch ? cleanText(linkMatch[1]) : '';
    const pubDate = pubDateMatch ? pubDateMatch[1].trim() : new Date().toISOString();
    const rawSnippet = contentMatch ? contentMatch[1] : (descMatch ? descMatch[1] : '');
    const snippet = rawSnippet ? stripHtml(cleanText(rawSnippet)).slice(0, 1500) : '';

    if (title && url) {
      items.push({
        id: `rss_${hashString(url)}`,
        title,
        url,
        source: sourceName,
        snippet,
        publishedAt: pubDate,
      });
    }
  }

  return items;
}

function cleanText(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .trim();
}

function stripHtml(html: string): string {
  return html.replace(/<[^>]*>?/gm, '').replace(/\s+/g, ' ').trim();
}

function hashString(str: string): string {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = (hash << 5) - hash + str.charCodeAt(i);
    hash |= 0;
  }
  return Math.abs(hash).toString(36);
}

// Fetch AI stories from Hacker News Algolia Search API
async function fetchHackerNewsAI(): Promise<RawNewsItem[]> {
  try {
    const query = encodeURIComponent('AI OR LLM OR OpenAI OR Anthropic OR Claude OR DeepSeek OR Gemini OR "Artificial Intelligence"');
    const url = `https://hn.algolia.com/api/v1/search_by_date?tags=story&numericFilters=points>15&query=${query}&hitsPerPage=25`;
    const response = await fetch(url, {
      headers: { 'User-Agent': 'TechnokersAIWorker/1.0' },
    });

    if (!response.ok) return [];

    const data = (await response.json()) as {
      hits?: Array<{
        objectID: string;
        title?: string;
        url?: string;
        points?: number;
        story_text?: string;
        created_at?: string;
      }>;
    };

    if (!data.hits) return [];

    return data.hits
      .filter((hit) => hit.title && (hit.url || hit.objectID))
      .map((hit) => ({
        id: `hn_${hit.objectID}`,
        title: hit.title || '',
        url: hit.url || `https://news.ycombinator.com/item?id=${hit.objectID}`,
        source: 'Hacker News (Tech)',
        snippet: hit.story_text
          ? stripHtml(cleanText(hit.story_text)).slice(0, 1500)
          : `Diskusi Komunitas Hacker News (Skor: ${hit.points || 0} upvotes).`,
        publishedAt: hit.created_at || new Date().toISOString(),
      }));
  } catch (err) {
    console.error('Error fetching Hacker News AI:', err);
    return [];
  }
}

// Fetch Google News AI RSS feed
async function fetchGoogleNewsAI(): Promise<RawNewsItem[]> {
  try {
    const url = 'https://news.google.com/rss/search?q=Artificial+Intelligence+when:24h&hl=en-US&gl=US&ceid=US:en';
    const response = await fetch(url, {
      headers: { 'User-Agent': 'TechnokersAIWorker/1.0' },
    });

    if (!response.ok) return [];
    const xml = await response.text();
    return parseRssXml(xml, 'Google News AI');
  } catch (err) {
    console.error('Error fetching Google News AI:', err);
    return [];
  }
}

// Fetch TechCrunch AI category RSS
async function fetchTechCrunchAI(): Promise<RawNewsItem[]> {
  try {
    const url = 'https://techcrunch.com/category/artificial-intelligence/feed/';
    const response = await fetch(url, {
      headers: { 'User-Agent': 'TechnokersAIWorker/1.0' },
    });

    if (!response.ok) return [];
    const xml = await response.text();
    return parseRssXml(xml, 'TechCrunch AI');
  } catch (err) {
    console.error('Error fetching TechCrunch AI:', err);
    return [];
  }
}

// Master fetcher combining all sources and deduplicating by URL and normalized title
export async function fetchLatestAINews(): Promise<RawNewsItem[]> {
  const [hnNews, gNews, tcNews] = await Promise.all([
    fetchHackerNewsAI(),
    fetchGoogleNewsAI(),
    fetchTechCrunchAI(),
  ]);

  const allNews = [...tcNews, ...hnNews, ...gNews];
  const seenUrls = new Set<string>();
  const seenTitles = new Set<string>();
  const uniqueItems: RawNewsItem[] = [];

  for (const item of allNews) {
    const normUrl = item.url.toLowerCase().split('?')[0];
    const normTitle = item.title.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 40);

    if (!seenUrls.has(normUrl) && !seenTitles.has(normTitle)) {
      seenUrls.add(normUrl);
      seenTitles.add(normTitle);
      uniqueItems.push(item);
    }
  }

  return uniqueItems;
}

/** Isi paragraf halaman sumber, supaya AI menulis dari artikelnya dan bukan dari judul saja. */
async function fetchArticleText(url: string): Promise<string> {
  try {
    const response = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; TechnokersAIWorker/1.0)', Accept: 'text/html' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok || !(response.headers.get('content-type') || '').includes('text/html')) return '';
    const html = await response.text();
    const start = html.indexOf('<article');
    const region = html
      .slice(Math.max(0, start), Math.max(0, start) + 250_000)
      .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '');
    const paragraphs: string[] = [];
    const paragraphRegex = /<p(?:\s[^>]*)?>([\s\S]*?)<\/p>/gi;
    let match: RegExpExecArray | null;
    let length = 0;
    while (length < 6000 && (match = paragraphRegex.exec(region)) !== null) {
      const text = cleanText(stripHtml(match[1]));
      if (text.length > 60) {
        paragraphs.push(text);
        length += text.length;
      }
    }
    return paragraphs.join('\n').slice(0, 6000);
  } catch (err) {
    console.warn(`[Fetcher] Failed to read article ${url}:`, err);
    return '';
  }
}

/**
 * Memilih berita yang isinya benar-benar bisa dibaca. Berita yang cuma punya judul dilewati.
 * Berita yang ditambahkan admin lewat /addnews selalu ikut.
 */
export async function selectStories(candidates: RawNewsItem[], count: number): Promise<RawNewsItem[]> {
  const selected: RawNewsItem[] = [];
  let attempts = 0;

  for (const item of candidates) {
    if (selected.length >= count || attempts >= 14) break;
    const manual = item.id.startsWith('manual_');
    // Tautan Google News hanya halaman pengalihan, isinya tidak bisa dibaca.
    if (!manual && item.url.includes('news.google.com')) continue;
    attempts++;
    const article = await fetchArticleText(item.url);
    const best = article.length > (item.snippet?.length ?? 0) ? article : (item.snippet ?? '');
    if (manual || best.length >= 500) selected.push({ ...item, snippet: best });
  }

  return selected;
}
