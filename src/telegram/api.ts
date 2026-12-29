import { stripEmojis } from '../utils/text';

export interface TelegramResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
}

export interface SendTelegramMessageOptions {
  parseMode?: 'HTML' | 'Markdown' | 'MarkdownV2';
  disableWebPagePreview?: boolean;
  replyToMessageId?: number;
  singlePostOnly?: boolean;
  /** Halaman yang gambarnya ditampilkan besar di atas teks. */
  previewUrl?: string;
}

export function truncateToSinglePost(text: string, maxChars: number = 3900): string {
  if (text.length <= maxChars) return text;

  // Find footer if exists (e.g. hashtag / link channel)
  const footerMatch = /(?:Link Channel|Bergabung dengan komunitas|#\w+)[\s\S]*$/i.exec(text);
  const footer = footerMatch ? `\n\n${footerMatch[0].trim()}` : '';
  const allowedBodyLength = Math.max(500, maxChars - footer.length - 20);

  let body = text.slice(0, allowedBodyLength);
  const lastParaIndex = body.lastIndexOf('\n\n');
  if (lastParaIndex > allowedBodyLength * 0.6) {
    body = body.slice(0, lastParaIndex);
  }

  // Auto-close any unclosed HTML tags (<b>, <i>, <code>, <a>)
  const openTags = ['b', 'i', 'code', 'a'];
  let closedBody = body;
  for (const tag of openTags) {
    const openCount = (closedBody.match(new RegExp(`<${tag}\\b[^>]*>`, 'gi')) || []).length;
    const closeCount = (closedBody.match(new RegExp(`</${tag}>`, 'gi')) || []).length;
    if (openCount > closeCount) {
      closedBody += `</${tag}>`.repeat(openCount - closeCount);
    }
  }

  return `${closedBody}${footer}`;
}

export async function sendTelegramMessage(
  token: string,
  chatId: string | number,
  text: string,
  options?: SendTelegramMessageOptions
): Promise<{ ok: boolean; messageId?: number; description?: string }> {
  const isChannel = String(chatId).startsWith('@') || String(chatId).startsWith('-100');

  // CHANNEL POSTS OR SINGLE-POST-ONLY MUST NEVER BE SPLIT INTO MULTIPLE MESSAGES!
  // It is strictly forbidden to send multiple bubbles to a channel for a single digest.
  if (isChannel || options?.singlePostOnly) {
    const safeText = truncateToSinglePost(text, 3950);
    return sendSingleMessage(token, chatId, safeText, options);
  }

  // If text is within Telegram's safe limit, send directly
  if (text.length <= 4000) {
    return sendSingleMessage(token, chatId, text, options);
  }

  // Split into chunks only for non-channel conversational chat
  const chunks = splitMessageIntoChunks(text, 3900);
  let lastResult: { ok: boolean; messageId?: number; description?: string } = {
    ok: true,
  };

  for (const chunk of chunks) {
    lastResult = await sendSingleMessage(token, chatId, chunk, options);
    if (!lastResult.ok) {
      break;
    }
    // Small delay between chunks
    await new Promise((resolve) => setTimeout(resolve, 300));
  }

  return lastResult;
}

async function sendSingleMessage(
  token: string,
  chatId: string | number,
  text: string,
  options?: {
    parseMode?: 'HTML' | 'Markdown' | 'MarkdownV2';
    disableWebPagePreview?: boolean;
    replyToMessageId?: number;
    previewUrl?: string;
  }
): Promise<{ ok: boolean; messageId?: number; description?: string }> {
  const url = `https://api.telegram.org/bot${token}/sendMessage`;

  const cleanText = stripEmojis(text);

  const linkPreview = options?.previewUrl
    ? { url: options.previewUrl, prefer_large_media: true, show_above_text: true }
    : { is_disabled: options?.disableWebPagePreview ?? true };

  const payload: Record<string, unknown> = {
    chat_id: chatId,
    text: cleanText,
    parse_mode: options?.parseMode ?? 'HTML',
    link_preview_options: linkPreview,
  };

  if (options?.replyToMessageId) {
    payload.reply_to_message_id = options.replyToMessageId;
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    const data = (await res.json()) as TelegramResponse<{ message_id: number }>;

    if (!data.ok) {
      console.error('Failed to send Telegram message:', data.description);
      // Fallback: If parse_mode fails due to unclosed tags, retry once with plain text
      if (data.description?.includes('can\'t parse entities')) {
        console.warn('Retrying message without HTML parsing...');
        const plainRes = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: chatId,
            text: stripBasicHtml(text),
            link_preview_options: linkPreview,
          }),
        });
        const plainData = (await plainRes.json()) as TelegramResponse<{ message_id: number }>;
        return {
          ok: plainData.ok,
          messageId: plainData.result?.message_id,
          description: plainData.description,
        };
      }
    }

    return {
      ok: data.ok,
      messageId: data.result?.message_id,
      description: data.description,
    };
  } catch (err) {
    console.error('Network error sending Telegram message:', err);
    return { ok: false, description: String(err) };
  }
}

function splitMessageIntoChunks(text: string, maxChunkLength: number): string[] {
  const chunks: string[] = [];
  const paragraphs = text.split('\n\n');
  let currentChunk = '';

  for (const para of paragraphs) {
    if ((currentChunk + '\n\n' + para).length <= maxChunkLength) {
      currentChunk = currentChunk ? currentChunk + '\n\n' + para : para;
    } else {
      if (currentChunk) {
        chunks.push(currentChunk);
      }
      if (para.length > maxChunkLength) {
        // If single paragraph is too large, split by lines
        const lines = para.split('\n');
        let lineChunk = '';
        for (const line of lines) {
          if ((lineChunk + '\n' + line).length <= maxChunkLength) {
            lineChunk = lineChunk ? lineChunk + '\n' + line : line;
          } else {
            if (lineChunk) chunks.push(lineChunk);
            lineChunk = line;
          }
        }
        if (lineChunk) currentChunk = lineChunk;
        else currentChunk = '';
      } else {
        currentChunk = para;
      }
    }
  }

  if (currentChunk) {
    chunks.push(currentChunk);
  }

  return chunks;
}

export interface TelegramFile {
  file_id: string;
  file_unique_id: string;
  file_size?: number;
  file_path?: string;
}

export async function sendChatAction(
  token: string,
  chatId: string | number,
  action:
    | 'typing'
    | 'upload_photo'
    | 'record_video'
    | 'upload_video'
    | 'record_voice'
    | 'upload_voice'
    | 'choose_sticker' = 'typing'
): Promise<void> {
  const url = `https://api.telegram.org/bot${token}/sendChatAction`;
  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, action }),
    });
  } catch (err) {
    console.error('Error sending chat action:', err);
  }
}

export async function getTelegramFile(
  token: string,
  fileId: string
): Promise<TelegramResponse<TelegramFile>> {
  const url = `https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(fileId)}`;
  try {
    const res = await fetch(url);
    return (await res.json()) as TelegramResponse<TelegramFile>;
  } catch (err) {
    console.error('Error in getTelegramFile:', err);
    return { ok: false, description: String(err) };
  }
}

export async function downloadTelegramFile(
  token: string,
  filePath: string
): Promise<{ ok: boolean; buffer?: ArrayBuffer; error?: string }> {
  const url = `https://api.telegram.org/file/bot${token}/${filePath}`;
  try {
    const res = await fetch(url);
    if (!res.ok) {
      return { ok: false, error: `Telegram file download failed: ${res.status} ${res.statusText}` };
    }
    const buffer = await res.arrayBuffer();
    return { ok: true, buffer };
  } catch (err) {
    console.error('Error downloading Telegram file:', err);
    return { ok: false, error: String(err) };
  }
}

export async function setTelegramWebhook(
  token: string,
  webhookUrl: string,
  secretToken?: string
): Promise<TelegramResponse<boolean>> {
  const url = `https://api.telegram.org/bot${token}/setWebhook`;
  const body: Record<string, unknown> = {
    url: webhookUrl,
    allowed_updates: ['message', 'channel_post'],
  };

  if (secretToken) {
    body.secret_token = secretToken;
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  return (await res.json()) as TelegramResponse<boolean>;
}

export async function getTelegramWebhookInfo(
  token: string
): Promise<TelegramResponse<Record<string, unknown>>> {
  const url = `https://api.telegram.org/bot${token}/getWebhookInfo`;
  const res = await fetch(url);
  return (await res.json()) as TelegramResponse<Record<string, unknown>>;
}

export async function getTelegramMe(
  token: string
): Promise<TelegramResponse<Record<string, unknown>>> {
  const url = `https://api.telegram.org/bot${token}/getMe`;
  const res = await fetch(url);
  return (await res.json()) as TelegramResponse<Record<string, unknown>>;
}

function stripBasicHtml(html: string): string {
  return html.replace(/<[^>]*>?/gm, '');
}
