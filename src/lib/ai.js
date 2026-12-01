'use strict';

/**
 * AI helpers. Gemini is the default (free tier, generous limits); OpenAI is
 * supported as a drop-in alternative. Both are called over plain HTTPS so
 * there is no SDK dependency.
 *
 * Every function throws a readable Error when the key is missing, so the
 * command layer can tell the user exactly what to set.
 */

const config = require('../config');
const { post, get } = require('./util');

function needKey() {
  const { provider, geminiKey, openaiKey } = config.ai;
  if (provider === 'openai' && !openaiKey) {
    throw new Error('OPENAI_API_KEY is not set on the server.');
  }
  if (provider !== 'openai' && !geminiKey) {
    throw new Error('GEMINI_API_KEY is not set on the server.');
  }
}

/* ── text ───────────────────────────────────────────────────────────── */

/**
 * Ask the model a question. `system` sets the persona.
 * Returns the plain text answer.
 */
async function chat(prompt, { system = null, maxTokens = 1024, temperature = 0.8 } = {}) {
  needKey();
  const { provider } = config.ai;

  if (provider === 'openai') {
    const messages = [];
    if (system) messages.push({ role: 'system', content: system });
    messages.push({ role: 'user', content: prompt });

    const { data } = await post(
      'https://api.openai.com/v1/chat/completions',
      { model: config.ai.openaiModel, messages, max_tokens: maxTokens, temperature },
      { headers: { Authorization: `Bearer ${config.ai.openaiKey}`, 'Content-Type': 'application/json' } }
    );
    const text = data.choices?.[0]?.message?.content;
    if (!text) throw new Error('The model returned an empty answer.');
    return text.trim();
  }

  // Gemini
  const body = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { maxOutputTokens: maxTokens, temperature },
  };
  if (system) body.systemInstruction = { parts: [{ text: system }] };

  const { data } = await post(
    `https://generativelanguage.googleapis.com/v1beta/models/${config.ai.geminiModel}:generateContent?key=${config.ai.geminiKey}`,
    body,
    { headers: { 'Content-Type': 'application/json' } }
  );

  const parts = data.candidates?.[0]?.content?.parts || [];
  const text = parts.map((p) => p.text || '').join('').trim();
  if (!text) {
    const reason = data.candidates?.[0]?.finishReason || data.error?.message || 'no content';
    throw new Error(`The model returned nothing (${reason}).`);
  }
  return text;
}

/* ── images ─────────────────────────────────────────────────────────── */

/**
 * Generate an image from a prompt. Returns a Buffer of PNG/JPEG bytes.
 */
async function image(prompt, { aspect = '1:1' } = {}) {
  needKey();
  const { provider } = config.ai;

  if (provider === 'openai') {
    const { data } = await post(
      'https://api.openai.com/v1/images/generations',
      { model: config.ai.openaiImageModel, prompt, n: 1, size: '1024x1024' },
      { headers: { Authorization: `Bearer ${config.ai.openaiKey}`, 'Content-Type': 'application/json' }, timeout: 120000 }
    );
    const item = data.data?.[0];
    if (item?.b64_json) return Buffer.from(item.b64_json, 'base64');
    if (item?.url) {
      const res = await get(item.url, { responseType: 'arraybuffer', timeout: 60000 });
      return Buffer.from(res.data);
    }
    throw new Error('The image model returned nothing.');
  }

  // Gemini image generation — response carries inline base64 image data.
  const { data } = await post(
    `https://generativelanguage.googleapis.com/v1beta/models/${config.ai.geminiImageModel}:generateContent?key=${config.ai.geminiKey}`,
    {
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { responseModalities: ['TEXT', 'IMAGE'] },
    },
    { headers: { 'Content-Type': 'application/json' }, timeout: 120000 }
  );

  const parts = data.candidates?.[0]?.content?.parts || [];
  for (const p of parts) {
    const inline = p.inlineData || p.inline_data;
    if (inline?.data) return Buffer.from(inline.data, 'base64');
  }
  const msg = data.candidates?.[0]?.finishReason || data.error?.message || 'no image in response';
  throw new Error(`The image model returned no image (${msg}).`);
}

/* ── speech ─────────────────────────────────────────────────────────── */

/**
 * Text → speech. Returns an mp3 Buffer.
 * Uses Google Translate's public TTS endpoint, which needs no key and
 * covers ~40 languages. Good enough for .tts; swap in a paid TTS if you
 * need studio quality.
 */
async function tts(text, lang = 'en') {
  const clean = String(text).slice(0, 200);
  const url = 'https://translate.google.com/translate_tts';
  const res = await get(url, {
    params: { ie: 'UTF-8', q: clean, tl: lang, client: 'tw-ob' },
    responseType: 'arraybuffer',
    timeout: 30000,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
      Referer: 'https://translate.google.com/',
    },
  });
  const buf = Buffer.from(res.data);
  if (buf.length < 1000) throw new Error('TTS returned no audio.');
  return buf;
}

/* ── translation ────────────────────────────────────────────────────── */

const LANGS = {
  en: 'English', sw: 'Swahili', fr: 'French', es: 'Spanish', de: 'German',
  pt: 'Portuguese', it: 'Italian', ar: 'Arabic', hi: 'Hindi', zh: 'Chinese',
  ja: 'Japanese', ko: 'Korean', ru: 'Russian', tr: 'Turkish', nl: 'Dutch',
  id: 'Indonesian', th: 'Thai', vi: 'Vietnamese', pl: 'Polish', sv: 'Swedish',
};

/**
 * Translate text. Uses the model when a key is present (better quality and
 * handles slang), otherwise falls back to the free MyMemory endpoint.
 *
 * MyMemory needs an explicit source language — it rejects "auto"/"AUTO" — so
 * we detect the source first and, if the pair is unsupported, retry English.
 */
async function translate(text, target = 'en') {
  const langName = LANGS[target] || target;

  if (config.ai.geminiKey || config.ai.openaiKey) {
    try {
      return await chat(
        `Translate the following text into ${langName}. Reply with the translation only — no notes, no quotes, no explanation.\n\n${text}`,
        { maxTokens: 1024, temperature: 0.2 }
      );
    } catch { /* fall through to the free endpoint */ }
  }

  const src = detectLang(text);
  const q = String(text).slice(0, 500);

  const attempt = async (from) => {
    const res = await get('https://api.mymemory.translated.net/get', {
      params: { q, langpair: `${from}|${target}` },
      timeout: 20000,
    });
    const out = (res.data?.responseData?.translatedText || '').trim();
    if (!out || /MYMEMORY WARNING|INVALID SOURCE LANGUAGE|QUERY LENGTH LIMIT/i.test(out)) return null;
    return out;
  };

  // Try the detected pair, then English → target as a fallback.
  const first = await attempt(src).catch(() => null);
  if (first) return first;

  if (src !== 'en') {
    const second = await attempt('en').catch(() => null);
    if (second) return second;
  }

  throw new Error('Translation service is rate-limited right now — try again in a minute.');
}

/** Crude but reliable script/keyword-based source-language guess. */
function detectLang(text) {
  const s = String(text);
  if (/[\u0600-\u06FF]/.test(s)) return 'ar';
  if (/[\u0900-\u097F]/.test(s)) return 'hi';
  if (/[\u4E00-\u9FFF]/.test(s)) return 'zh';
  if (/[\u3040-\u30FF]/.test(s)) return 'ja';
  if (/[\uAC00-\uD7AF]/.test(s)) return 'ko';
  if (/[\u0400-\u04FF]/.test(s)) return 'ru';
  if (/[\u0E00-\u0E7F]/.test(s)) return 'th';
  return 'en';
}

module.exports = { chat, image, tts, translate, LANGS };
