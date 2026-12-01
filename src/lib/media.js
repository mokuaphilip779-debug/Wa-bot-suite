'use strict';

/**
 * Media helpers: yt-dlp wrapper, ffmpeg conversions, image fetching.
 *
 * Everything here shells out to ffmpeg / yt-dlp and writes into config.tmpDir.
 * Files are always cleaned up by the caller (or by sweepTmp on a timer).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const config = require('../config');
const { download } = require('./util');

fs.mkdirSync(config.tmpDir, { recursive: true });

function tmpPath(ext) {
  return path.join(config.tmpDir, `${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${ext}`);
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, {
      timeout: opts.timeout || 120000,
      maxBuffer: 32 * 1024 * 1024,
      cwd: opts.cwd || config.tmpDir,
    }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = String(stderr || '').slice(-1200);
        return reject(err);
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function cleanup(...files) {
  for (const f of files) {
    if (!f) continue;
    try { fs.unlinkSync(f); } catch { /* ignore */ }
  }
}

/** Delete tmp files older than an hour. Called on an interval from index.js. */
function sweepTmp(maxAgeMs = 60 * 60 * 1000) {
  let removed = 0;
  try {
    for (const name of fs.readdirSync(config.tmpDir)) {
      const p = path.join(config.tmpDir, name);
      try {
        const st = fs.statSync(p);
        if (Date.now() - st.mtimeMs > maxAgeMs) { fs.unlinkSync(p); removed++; }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return removed;
}

/* ── yt-dlp ─────────────────────────────────────────────────────────── */

/**
 * Search YouTube and return metadata for the first hit.
 * Uses yt-dlp's ytsearch1: pseudo-URL, so no API key is needed.
 */
async function ytSearch(query) {
  const { stdout } = await run(config.media.ytdlp, [
    `ytsearch1:${query}`,
    '--dump-single-json',
    '--no-playlist',
    '--no-warnings',
    '--skip-download',
    '--flat-playlist',
  ], { timeout: 60000 });

  const data = JSON.parse(stdout);
  const entry = data.entries?.[0] || data;
  if (!entry || !entry.id) throw new Error('No results found');

  return {
    id: entry.id,
    title: entry.title || 'Unknown title',
    url: entry.webpage_url || `https://www.youtube.com/watch?v=${entry.id}`,
    duration: entry.duration || 0,
    durationText: fmtDuration(entry.duration || 0),
    channel: entry.channel || entry.uploader || 'Unknown',
    views: entry.view_count || 0,
    thumbnail: entry.thumbnails?.slice(-1)[0]?.url || `https://i.ytimg.com/vi/${entry.id}/hqdefault.jpg`,
  };
}

function fmtDuration(sec) {
  if (!sec) return '—';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const p = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(s)}` : `${m}:${p(s)}`;
}

/**
 * Download audio from a YouTube URL as mp3.
 * Returns { file, title, duration, thumbnail }.
 */
async function ytAudio(url, { bitrate = '128k' } = {}) {
  const out = tmpPath('mp3');
  await run(config.media.ytdlp, [
    url,
    '-x',
    '--audio-format', 'mp3',
    '--audio-quality', bitrate,
    '-o', out,
    '--no-playlist',
    '--no-warnings',
    '--ffmpeg-location', config.media.ffmpeg,
    '--max-filesize', `${config.media.maxDownloadMb}M`,
  ], { timeout: 180000 });

  if (!fs.existsSync(out)) throw new Error('Download produced no file');
  return out;
}

/**
 * Download video from a YouTube URL, capped at 480p to keep the file small
 * enough for WhatsApp.
 */
async function ytVideo(url, { quality = '480' } = {}) {
  const out = tmpPath('mp4');
  await run(config.media.ytdlp, [
    url,
    '-f', `bestvideo[height<=${quality}][ext=mp4]+bestaudio[ext=m4a]/best[height<=${quality}][ext=mp4]/best[height<=${quality}]`,
    '--merge-output-format', 'mp4',
    '-o', out,
    '--no-playlist',
    '--no-warnings',
    '--ffmpeg-location', config.media.ffmpeg,
    '--max-filesize', `${config.media.maxDownloadMb}M`,
  ], { timeout: 240000 });

  if (!fs.existsSync(out)) throw new Error('Download produced no file');
  return out;
}

/** Fetch a page's HTML as text (for scraping titles, meta tags). */
async function fetchHtml(url) {
  const res = await require('axios').get(url, {
    timeout: 20000,
    responseType: 'text',
    maxRedirects: 5,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
      'Accept-Language': 'en-US,en;q=0.9',
    },
  });
  return String(res.data || '');
}

/* ── ffmpeg conversions ─────────────────────────────────────────────── */

/** Image buffer → WhatsApp sticker (webp, 512px, transparent padding). */
async function imageToSticker(buffer) {
  const input = tmpPath('img');
  const out = tmpPath('webp');
  fs.writeFileSync(input, buffer);
  try {
    await run(config.media.ffmpeg, [
      '-y', '-i', input,
      '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
      '-c:v', 'libwebp',
      '-lossless', '0',
      '-q:v', '70',
      '-preset', 'default',
      '-an',
      '-vsync', '0',
      out,
    ], { timeout: 60000 });
    return fs.readFileSync(out);
  } finally {
    cleanup(input, out);
  }
}

/** Video buffer → animated WhatsApp sticker (webp, ≤6s, 512px). */
async function videoToSticker(buffer) {
  const input = tmpPath('mp4');
  const out = tmpPath('webp');
  fs.writeFileSync(input, buffer);
  try {
    await run(config.media.ffmpeg, [
      '-y', '-i', input,
      '-t', '6',
      '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000,fps=15',
      '-c:v', 'libwebp',
      '-lossless', '0',
      '-q:v', '60',
      '-loop', '0',
      '-an',
      '-vsync', '0',
      out,
    ], { timeout: 120000 });
    return fs.readFileSync(out);
  } finally {
    cleanup(input, out);
  }
}

/** Sticker (webp) → png, for .take / .toimg style conversions. */
async function stickerToImage(buffer) {
  const input = tmpPath('webp');
  const out = tmpPath('png');
  fs.writeFileSync(input, buffer);
  try {
    await run(config.media.ffmpeg, ['-y', '-i', input, out], { timeout: 60000 });
    return fs.readFileSync(out);
  } finally {
    cleanup(input, out);
  }
}

/** Audio buffer → ogg/opus voice note. */
async function toVoiceNote(buffer) {
  const input = tmpPath('audio');
  const out = tmpPath('ogg');
  fs.writeFileSync(input, buffer);
  try {
    await run(config.media.ffmpeg, [
      '-y', '-i', input,
      '-c:a', 'libopus',
      '-b:a', '64k',
      '-ar', '48000',
      '-ac', '1',
      '-vbr', 'on',
      out,
    ], { timeout: 90000 });
    return fs.readFileSync(out);
  } finally {
    cleanup(input, out);
  }
}

/** Any audio/video buffer → mp3. */
async function toMp3(buffer) {
  const input = tmpPath('in');
  const out = tmpPath('mp3');
  fs.writeFileSync(input, buffer);
  try {
    await run(config.media.ffmpeg, ['-y', '-i', input, '-vn', '-c:a', 'libmp3lame', '-b:a', '128k', out], { timeout: 120000 });
    return fs.readFileSync(out);
  } finally {
    cleanup(input, out);
  }
}

/** Probe a media buffer for duration/size. Returns { duration, width, height }. */
async function probe(buffer, ext = 'mp4') {
  const input = tmpPath(ext);
  fs.writeFileSync(input, buffer);
  try {
    const { stdout } = await run('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration:stream=width,height',
      '-of', 'json',
      input,
    ], { timeout: 30000 });
    const j = JSON.parse(stdout);
    const stream = j.streams?.[0] || {};
    return {
      duration: parseFloat(j.format?.duration || 0),
      width: stream.width || 0,
      height: stream.height || 0,
    };
  } catch {
    return { duration: 0, width: 0, height: 0 };
  } finally {
    cleanup(input);
  }
}

/* ── image sources ──────────────────────────────────────────────────── */

/**
 * Search openly-licensed images via Openverse (no key needed).
 * Returns validated image bytes for a random hit, trying each in turn
 * because some results link to dead hosts.
 */
async function searchImage(query, { animated = false } = {}) {
  const { get } = require('./util');
  const res = await get('https://api.openverse.org/v1/images/', {
    params: {
      q: query,
      page_size: 20,
      ...(animated ? { extension: 'gif' } : {}),
    },
    timeout: 20000,
  });

  const results = res.data?.results || [];

  // Prefer Openverse's own thumbnails: they are served from a CDN that does
  // not rate-limit like upload.wikimedia.org does, and they are far smaller.
  const candidates = [];
  for (const r of results) {
    if (r.thumbnail) candidates.push(r.thumbnail);
    if (r.url) candidates.push(r.url);
  }

  if (!candidates.length) throw new Error(`No images found for "${query}".`);

  const shuffled = candidates.sort(() => Math.random() - 0.5);
  let lastErr;
  for (const u of shuffled.slice(0, 8)) {
    try {
      const buf = await download(u, 16);
      if (buf.length > 1000) return buf;
    } catch (err) {
      lastErr = err;
      // A 429 from an image host means slow down, not give up immediately.
      if (err?.response?.status === 429) {
        await new Promise((r) => setTimeout(r, 700));
      }
    }
  }
  throw new Error(
    `Could not download any result for "${query}".` +
    (lastErr?.response?.status === 429 ? ' The image host is rate-limiting; try again shortly.' : '')
  );
}

/** Random image from a keyword, via Unsplash's public source endpoint. */
async function randomImage(keyword, w = 1080, h = 1080) {
  const url = `https://source.unsplash.com/${w}x${h}/?${encodeURIComponent(keyword)}&sig=${Date.now()}`;
  return download(url, 16);
}

/** Fetch a remote image into a buffer. */
async function fetchImage(url) {
  return download(url, 16);
}

module.exports = {
  run, cleanup, sweepTmp, tmpPath,
  ytSearch, ytAudio, ytVideo, fmtDuration, fetchHtml,
  imageToSticker, videoToSticker, stickerToImage, toVoiceNote, toMp3, probe,
  searchImage, randomImage, fetchImage,
};
