const DEFAULT_MASTER_KEY = 'nutflex_eu_master_key_2026_v2';
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36';

const BOT_UA_RE =
  /\b(curl|wget|python-requests|python-urllib|urllib3|python\/|httpx|aiohttp|scrapy|go-http-client|libwww-perl|perl|ruby|php\/|java\/|okhttp|apache-httpclient|axios|node-fetch|undici|got\/|postmanruntime|insomnia|httpie|mechanize|phantomjs|slimerjs|headlesschrome|playwright|puppeteer|selenium|webdriver|cypress|jsdom|happydom|colly|reqwest|restsharp|cfscrape|cloudscraper|zenrows|scrapingbee|apify)\b/i;

const MAX_PLAYLIST_BYTES = 4 * 1024 * 1024;
const PLAYLIST_CACHE_TTL_MS = 60_000;
const MPD_CACHE_TTL_MS = 60_000;
const REWRITE_BATCH_SIZE = 256;
const ST_PLACEHOLDER = '__ZXC_ST__';

const DIRECT_MEDIA_EXT_RE = /\.(?:mp4|m4s|m4v|m4a|cmfv|cmfa|mp3|aac|ts)(\?|$)/i;
const SAFE_SEGPATH_RE = /^[A-Za-z0-9._\-\/]+\.(?:m4s|mp4|m4a|m4v|cmfv|cmfa|vtt)$/i;
const INIT_M4S_RE = /(?:^|\/)init[^/?#]*\.(?:m4s|mp4)$/i;
const MOVIEBOX_CDN_HOST_RE = /(?:^|\.)(?:hakunaymatata|aoneroom|bcdnw)\./i;

const enc = new TextEncoder();
const dec = new TextDecoder();

const keyCache = new Map();
const uaTagCache = new Map();
const verifiedGuardCache = new Map();
const verifiedTargetCache = new Map();
const decodedHeaderCache = new Map();
const rawPlaylistCache = new Map();
const rewrittenPlaylistCache = new Map();
const inflightPlaylistCache = new Map();
const rawMpdCache = new Map();
const inflightMpdCache = new Map();

function setBounded(map, key, val, maxEntries) {
  if (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.delete(key);
  map.set(key, val);
}

function toB64Url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64Url(str) {
  const norm = str.replace(/-/g, '+').replace(/_/g, '/');
  const pad = norm + '='.repeat((4 - (norm.length % 4)) % 4);
  const bin = atob(pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function getCryptoCtx(env) {
  const masterKey = (env.STREAM_SECRET || DEFAULT_MASTER_KEY).trim();
  const guardOverride = (env.API_GUARD_SECRET || env.STREAM_SECRET || '').trim();
  const cacheId = `${masterKey}|${guardOverride}`;
  if (keyCache.has(cacheId)) return keyCache.get(cacheId);

  const [mkHashBuf, aesRaw, hmacRaw] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(`nfx-mk|${masterKey}`)),
    crypto.subtle.digest('SHA-256', enc.encode(`nfx-perm-enc|${masterKey}`)),
    crypto.subtle.digest('SHA-256', enc.encode(`nfx-perm-hmac|${masterKey}`)),
  ]);

  const keyTag = toB64Url(new Uint8Array(mkHashBuf)).slice(0, 12);
  const [aesKey, hmacKey] = await Promise.all([
    crypto.subtle.importKey('raw', aesRaw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']),
    crypto.subtle.importKey('raw', hmacRaw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
  ]);

  let guardSecret = guardOverride;
  if (!guardSecret) {
    const mkHmacKey = await crypto.subtle.importKey(
      'raw',
      enc.encode(masterKey),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const derived = new Uint8Array(
      await crypto.subtle.sign('HMAC', mkHmacKey, enc.encode('zxc-api-guard-v1'))
    );
    guardSecret = Array.from(derived, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  const guardHmacKey = await crypto.subtle.importKey(
    'raw',
    enc.encode(guardSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );

  const ctx = { keyTag, aesKey, hmacKey, guardHmacKey };
  setBounded(keyCache, cacheId, ctx, 8);
  return ctx;
}

async function signToken(ctx, token) {
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', ctx.hmacKey, enc.encode(token)));
  return toB64Url(sig).slice(0, 22);
}

async function verifySignature(ctx, token, signature) {
  if (!token || !signature || !token.startsWith('v3.')) return false;
  try {
    const expected = await signToken(ctx, token);
    return timingSafeEqualStr(signature, expected);
  } catch {
    return false;
  }
}

async function obfuscateString(ctx, value) {
  const rand = crypto.getRandomValues(new Uint8Array(16));
  const iv = rand.subarray(0, 12);
  const nonce = toB64Url(rand.subarray(12, 16));
  const payload = JSON.stringify({ u: value, mk: ctx.keyTag, n: nonce });
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, ctx.aesKey, enc.encode(payload))
  );
  const ctLen = encrypted.length - 16;
  const packed = new Uint8Array(12 + 16 + ctLen);
  packed.set(iv, 0);
  packed.set(encrypted.subarray(ctLen), 12);
  packed.set(encrypted.subarray(0, ctLen), 28);
  return `v3.${toB64Url(packed)}`;
}

async function deobfuscateString(ctx, token) {
  if (!token || !token.startsWith('v3.')) return '';
  try {
    const buf = fromB64Url(token.slice(3));
    if (buf.length < 28) return '';
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const ct = buf.subarray(28);
    const combined = new Uint8Array(ct.length + tag.length);
    combined.set(ct, 0);
    combined.set(tag, ct.length);
    const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, ctx.aesKey, combined);
    const parsed = JSON.parse(dec.decode(plainBuf));
    if (!parsed || typeof parsed.u !== 'string' || parsed.mk !== ctx.keyTag) return '';
    return parsed.u;
  } catch {
    return '';
  }
}

async function getUaTag(ua) {
  const key = ua || 'unknown-ua';
  const cached = uaTagCache.get(key);
  if (cached) return cached;
  const uaHash = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(key)));
  const tag = toB64Url(uaHash).slice(0, 8);
  setBounded(uaTagCache, key, tag, 256);
  return tag;
}

async function verifyGuardToken(ctx, token, ua) {
  if (!token || typeof token !== 'string') return false;
  const trimmed = token.trim();
  const nowSec = Math.floor(Date.now() / 1000);

  // Fast-path: hit synchronous cache before any split/digest work
  const fastKey = `${ctx.keyTag}|${trimmed}|${ua || 'unknown-ua'}`;
  const fastExp = verifiedGuardCache.get(fastKey);
  if (fastExp && fastExp > nowSec) {
    return true;
  }

  const parts = trimmed.split('.');
  if (parts.length !== 6) return false;
  const [ver, expStr, ipTag, uaTag, nonce, sig] = parts;
  if (ver !== 'g1' || !expStr || !ipTag || !uaTag || !nonce || !sig) return false;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp <= nowSec) return false;

  const expectedUaTag = await getUaTag(ua);
  if (!timingSafeEqualStr(uaTag, expectedUaTag)) return false;

  const payload = `${ver}.${expStr}.${ipTag}.${uaTag}.${nonce}`;
  const expectedSig = toB64Url(
    new Uint8Array(await crypto.subtle.sign('HMAC', ctx.guardHmacKey, enc.encode(`zxc-g|${payload}`)))
  );
  if (!timingSafeEqualStr(sig, expectedSig)) return false;

  setBounded(verifiedGuardCache, fastKey, Math.min(exp, nowSec + 300), 1024);
  return true;
}

function stripPort(host) {
  const first = (host || '').split(',')[0].trim().toLowerCase();
  if (!first) return '';
  if (first.startsWith('[')) {
    const idx = first.indexOf(']');
    return idx > 0 ? first.slice(0, idx + 1) : first;
  }
  return first.replace(/:\d+$/, '');
}

function isAllowedHost(hostname, env) {
  const clean = stripPort(hostname);
  if (!clean) return false;
  if (clean === '1embed.lol' || clean === 'www.1embed.lol' || clean.endsWith('.1embed.lol')) {
    return true;
  }
  const extra = (env?.ALLOWED_HOSTS || '').trim();
  if (!extra) return false;
  for (const entry of extra.split(/[\s,]+/)) {
    const h = stripPort(entry);
    if (!h) continue;
    if (clean === h || clean.endsWith(`.${h}`)) return true;
  }
  return false;
}

function verifyOriginLock(request, env) {
  const h = request.headers;
  const secMode = (h.get('sec-fetch-mode') || '').toLowerCase();
  const secDest = (h.get('sec-fetch-dest') || '').toLowerCase();
  const accept = (h.get('accept') || '').toLowerCase();
  if (secMode === 'navigate' || secDest === 'document' || accept.includes('text/html')) {
    return { ok: false, allowedOrigin: null };
  }

  const ua = (h.get('user-agent') || '').trim();
  if (!ua || ua.length < 20 || !/^(Mozilla\/5\.0|Opera\/)/i.test(ua) || BOT_UA_RE.test(ua)) {
    return { ok: false, allowedOrigin: null };
  }

  const originHeader = h.get('origin');
  const refererHeader = h.get('referer');
  let originHost = '';
  let refererHost = '';
  try {
    if (originHeader) originHost = new URL(originHeader).hostname.toLowerCase();
  } catch {
    return { ok: false, allowedOrigin: null };
  }
  try {
    if (refererHeader) refererHost = new URL(refererHeader).hostname.toLowerCase();
  } catch {}

  if (originHost && refererHost && originHost !== refererHost) {
    return { ok: false, allowedOrigin: null };
  }
  const candidate = originHost || refererHost;
  if (!candidate || !isAllowedHost(candidate, env)) {
    return { ok: false, allowedOrigin: null };
  }
  try {
    return { ok: true, allowedOrigin: new URL(originHeader || refererHeader).origin };
  } catch {
    return { ok: true, allowedOrigin: null };
  }
}

function isSafeUpstreamUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return false;
    if (/^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) return false;
    if (host === '::1' || host === '::' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function corsHeaders(allowedOrigin, includeMethods = false, extra = {}) {
  const out = {
    Vary: 'Origin',
    'Access-Control-Allow-Headers': 'Range, If-Range, Content-Type, Accept, Cache-Control, Pragma, x-zxc-guard',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, Content-Type, ETag, Last-Modified',
    ...extra,
  };
  if (allowedOrigin) {
    out['Access-Control-Allow-Origin'] = allowedOrigin;
    out['Access-Control-Allow-Credentials'] = 'true';
  }
  if (includeMethods) {
    out['Access-Control-Allow-Methods'] = 'GET, HEAD, POST, OPTIONS';
    out['Access-Control-Max-Age'] = '86400';
  }
  return out;
}

function copyMediaResponseHeaders(upstream, outHeaders) {
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
    const val = upstream.headers.get(h);
    if (val) outHeaders[h] = val;
  }
}

function normalizeMediaContentType(targetUrl, outHeaders) {
  const ct = (outHeaders['content-type'] || '').toLowerCase();
  const isGeneric = !ct || ct.includes('application/octet-stream') || ct === 'binary/octet-stream';
  if (/\.mp4(\?|$)/i.test(targetUrl) && (isGeneric || !ct.includes('video/'))) {
    outHeaders['content-type'] = 'video/mp4';
  } else if (/\.(?:m4s|cmfv|cmfa)(\?|$)/i.test(targetUrl) && isGeneric) {
    outHeaders['content-type'] = 'video/iso.segment';
  } else if (/\.mpd(\?|$)/i.test(targetUrl) && isGeneric) {
    outHeaders['content-type'] = 'application/dash+xml; charset=utf-8';
  }
}

function decodeDataM3u8Uri(rawUri) {
  if (!/^data:/i.test(rawUri)) return null;
  const idx = rawUri.indexOf(',');
  if (idx === -1) return null;
  const meta = rawUri.slice(5, idx).toLowerCase();
  const payload = rawUri.slice(idx + 1);
  try {
    const decoded = meta.includes(';base64')
      ? dec.decode(Uint8Array.from(atob(payload), (c) => c.charCodeAt(0)))
      : decodeURIComponent(payload);
    return decoded.trimStart().startsWith('#EXTM3U') ? decoded : null;
  } catch {
    return null;
  }
}

function isCacheablePlaylist(rawText) {
  return (
    rawText.includes('#EXT-X-ENDLIST') ||
    rawText.includes('#EXT-X-STREAM-INF:') ||
    /#EXT-X-PLAYLIST-TYPE:\s*VOD/i.test(rawText)
  );
}

function applyGuardTokenToTemplate(template, stParam) {
  if (stParam) {
    return template.replaceAll(ST_PLACEHOLDER, encodeURIComponent(stParam));
  }
  return template.replaceAll(`&st=${ST_PLACEHOLDER}`, '');
}

async function fetchAndCachePlaylist(targetUrl, cacheKey, cleanHeaders) {
  const now = Date.now();
  const cached = rawPlaylistCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.text;
  }
  const inflight = inflightPlaylistCache.get(cacheKey);
  if (inflight) return inflight;

  const task = (async () => {
    try {
      const res = await fetch(targetUrl, {
        method: 'GET',
        headers: cleanHeaders,
        redirect: 'follow',
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return null;
      }
      const text = await res.text();
      if (!text.trimStart().startsWith('#EXTM3U') || text.length > MAX_PLAYLIST_BYTES) {
        return null;
      }
      if (isCacheablePlaylist(text)) {
        setBounded(
          rawPlaylistCache,
          cacheKey,
          { text, expiresAt: Date.now() + PLAYLIST_CACHE_TTL_MS },
          96
        );
      }
      return text;
    } catch {
      return null;
    } finally {
      inflightPlaylistCache.delete(cacheKey);
    }
  })();

  inflightPlaylistCache.set(cacheKey, task);
  return task;
}

async function rewritePlaylist(ctx, text, baseUrl, workerBase, forwardHeaders, hParamExisting, stParam) {
  const rewrittenKey = `${workerBase}|${baseUrl}|${hParamExisting || ''}`;
  const now = Date.now();
  const cachedRewritten = rewrittenPlaylistCache.get(rewrittenKey);
  if (cachedRewritten && cachedRewritten.expiresAt > now) {
    return {
      rewritten: applyGuardTokenToTemplate(cachedRewritten.template, stParam),
      prefetchChildUrls: cachedRewritten.prefetchChildUrls,
    };
  }

  let rbParam = null;
  try {
    if (baseUrl.includes('_rb=')) {
      rbParam = new URL(baseUrl).searchParams.get('_rb');
    }
  } catch {}

  const encH =
    hParamExisting ||
    (Object.keys(forwardHeaders).length > 0
      ? await obfuscateString(ctx, JSON.stringify(forwardHeaders))
      : '');
  const hSuffix = encH ? `&h=${encH}` : '';

  const makeProxyUrlTemplate = async (targetUrl, inlineText = '') => {
    const d = await obfuscateString(ctx, targetUrl);
    const sig = await signToken(ctx, d);
    let url = `${workerBase}?d=${d}&sig=${sig}${hSuffix}&st=${ST_PLACEHOLDER}`;
    if (inlineText) {
      const m = await obfuscateString(ctx, inlineText);
      const msig = await signToken(ctx, m);
      url += `&m=${encodeURIComponent(m)}&msig=${encodeURIComponent(msig)}`;
    }
    return url;
  };

  const resolveUpstream = (rawRef) => {
    const resolved = new URL(rawRef, baseUrl);
    if (rbParam && !resolved.searchParams.has('_rb')) resolved.searchParams.set('_rb', rbParam);
    return resolved.href;
  };

  const lines = text.split('\n');
  const isMaster = text.includes('#EXT-X-STREAM-INF:');
  const masterVariants = [];
  let defaultAudioUrl = '';
  let firstAudioUrl = '';
  let pendingBandwidth = 0;

  if (isMaster) {
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      if (trimmed.startsWith('#EXT-X-STREAM-INF:')) {
        const bwMatch = trimmed.match(/BANDWIDTH=(\d+)/i);
        pendingBandwidth = bwMatch ? parseInt(bwMatch[1], 10) || 0 : 0;
        continue;
      }
      if (trimmed.startsWith('#EXT-X-MEDIA:')) {
        if (/TYPE=AUDIO/i.test(trimmed)) {
          const match = trimmed.match(/URI="([^"]+)"/);
          if (match && !/^(?:data:|blob:)/i.test(match[1].trim())) {
            try {
              const resolvedAudio = resolveUpstream(match[1]);
              if (!firstAudioUrl) firstAudioUrl = resolvedAudio;
              if (/DEFAULT=YES/i.test(trimmed) && !defaultAudioUrl) defaultAudioUrl = resolvedAudio;
            } catch {}
          }
        }
        continue;
      }
      if (trimmed.startsWith('#') || /^(?:data:|blob:)/i.test(trimmed)) continue;
      try {
        masterVariants.push({ url: resolveUpstream(trimmed), bandwidth: pendingBandwidth });
        pendingBandwidth = 0;
      } catch {}
    }
  }

  const processLine = async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return line;

    if (
      trimmed.startsWith('#EXT-X-KEY:') ||
      trimmed.startsWith('#EXT-X-MAP:') ||
      trimmed.startsWith('#EXT-X-MEDIA:')
    ) {
      const match = trimmed.match(/URI="([^"]+)"/);
      if (!match) return line;
      const uriMatch = match[1];
      const cleanUri = uriMatch.trim();
      if (/^(?:data:|blob:)/i.test(cleanUri)) {
        const decodedChild = decodeDataM3u8Uri(cleanUri);
        if (decodedChild) {
          const proxyUrl = await makeProxyUrlTemplate(baseUrl, decodedChild);
          return trimmed.replace(/URI="([^"]+)"/, `URI="${proxyUrl}"`);
        }
        return line;
      }
      try {
        const proxyUrl = await makeProxyUrlTemplate(resolveUpstream(uriMatch));
        return trimmed.replace(/URI="([^"]+)"/, `URI="${proxyUrl}"`);
      } catch {
        return line;
      }
    }

    if (trimmed.startsWith('#')) return line;

    if (/^(?:data:|blob:)/i.test(trimmed)) {
      const decodedChild = decodeDataM3u8Uri(trimmed);
      return decodedChild ? await makeProxyUrlTemplate(baseUrl, decodedChild) : line;
    }

    try {
      return await makeProxyUrlTemplate(resolveUpstream(trimmed));
    } catch {
      return line;
    }
  };

  const out = new Array(lines.length);
  for (let i = 0; i < lines.length; i += REWRITE_BATCH_SIZE) {
    const end = Math.min(i + REWRITE_BATCH_SIZE, lines.length);
    const batch = [];
    for (let j = i; j < end; j++) {
      batch.push(processLine(lines[j]));
    }
    const resolved = await Promise.all(batch);
    for (let j = 0; j < resolved.length; j++) {
      out[i + j] = resolved[j];
    }
  }

  const prefetchChildUrls = [];
  if (masterVariants.length > 0) {
    const sorted = [...masterVariants].sort((a, b) => b.bandwidth - a.bandwidth);
    const primary = sorted.find((v) => v.bandwidth > 0 && v.bandwidth <= 4_500_000) || sorted[0];
    if (primary) prefetchChildUrls.push(primary.url);
    const chosenAudio = defaultAudioUrl || firstAudioUrl;
    if (chosenAudio && !prefetchChildUrls.includes(chosenAudio)) {
      prefetchChildUrls.push(chosenAudio);
    }
  }

  const template = out.join('\n');
  if (isCacheablePlaylist(text) && template.length <= MAX_PLAYLIST_BYTES) {
    setBounded(
      rewrittenPlaylistCache,
      rewrittenKey,
      { template, prefetchChildUrls, expiresAt: Date.now() + PLAYLIST_CACHE_TTL_MS },
      64
    );
  }

  return {
    rewritten: applyGuardTokenToTemplate(template, stParam),
    prefetchChildUrls,
  };
}

// ---------------------------------------------------------------------------
// DASH MPD Caching, Rewriting, MPD->HLS & Init Patching
// ---------------------------------------------------------------------------

function parseIsoDurationSec(raw) {
  if (!raw) return 0;
  const m = raw.trim().match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i);
  if (!m) return 0;
  const total = Number(m[1] || 0) * 86400 + Number(m[2] || 0) * 3600 + Number(m[3] || 0) * 60 + Number(m[4] || 0);
  return Number.isFinite(total) && total > 0 ? total : 0;
}

function getXmlAttr(tag, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const m = tag.match(re);
  return (m?.[1] ?? m?.[2] ?? '').replace(/&amp;/g, '&').trim();
}

function parseFrameRateNumber(raw) {
  if (!raw) return 0;
  if (raw.includes('/')) {
    const [n, d] = raw.split('/').map(Number);
    return n > 0 && d > 0 ? n / d : 0;
  }
  const v = Number(raw);
  return Number.isFinite(v) && v > 0 ? v : 0;
}

function expandDashTemplate(tmpl, vars) {
  return tmpl
    .replace(/&amp;/g, '&')
    .trim()
    .replace(/^\.\//, '')
    .replace(/\$RepresentationID\$/g, vars.repId)
    .replace(/\$Bandwidth(?:%0(\d+)d)?\$/g, (_, w) =>
      w ? String(vars.bandwidth ?? 0).padStart(Number(w), '0') : String(vars.bandwidth ?? 0)
    )
    .replace(/\$Number(?:%0(\d+)d)?\$/g, (_, w) =>
      w ? String(vars.number ?? 0).padStart(Number(w), '0') : String(vars.number ?? 0)
    )
    .replace(/\$Time(?:%0(\d+)d)?\$/g, (_, w) =>
      w ? String(vars.time ?? 0).padStart(Number(w), '0') : String(vars.time ?? 0)
    );
}

function formatAudioLabel(lang, idx) {
  const clean = (lang || '').trim().toLowerCase();
  if (!clean || clean === 'und') return idx === 0 ? 'Default Audio' : `Audio ${idx + 1}`;
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(clean) || clean.toUpperCase();
  } catch {
    return clean.toUpperCase();
  }
}

function parseDashRepresentations(mpdText) {
  const mpdOpenTag = (mpdText.match(/<MPD\b[^>]*>/i) || [''])[0];
  const totalDurationSec = parseIsoDurationSec(getXmlAttr(mpdOpenTag, 'mediaPresentationDuration'));
  const maxSegmentDurationSec = parseIsoDurationSec(getXmlAttr(mpdOpenTag, 'maxSegmentDuration'));
  const reps = [];

  const adaptRe = /<AdaptationSet\b([^>]*)>([\s\S]*?)<\/AdaptationSet>/gi;
  let adaptMatch;
  while ((adaptMatch = adaptRe.exec(mpdText)) !== null) {
    const adaptAttrs = adaptMatch[1] || '';
    const adaptBody = adaptMatch[2] || '';
    const contentType = getXmlAttr(adaptAttrs, 'contentType').toLowerCase();
    const adaptMime = getXmlAttr(adaptAttrs, 'mimeType').toLowerCase();
    const adaptCodecs = getXmlAttr(adaptAttrs, 'codecs');
    const adaptLang = getXmlAttr(adaptAttrs, 'lang') || 'und';
    const adaptFps = parseFrameRateNumber(getXmlAttr(adaptAttrs, 'frameRate'));

    const bodyWithoutReps = adaptBody.replace(/<Representation\b[^>]*>[\s\S]*?<\/Representation>/gi, '');
    const adaptSegTmpl = bodyWithoutReps.match(/<SegmentTemplate\b([^>]*)(?:\/>|>([\s\S]*?)<\/SegmentTemplate>)/i);
    const adaptSegAttrs = adaptSegTmpl?.[1] || '';
    const adaptSegInner = adaptSegTmpl?.[2] || '';
    const adaptTimeline =
      (adaptSegInner.match(/<SegmentTimeline\b[^>]*>([\s\S]*?)<\/SegmentTimeline>/i) || [])[1] || '';

    const repRe = /<Representation\b([^>]*)(?:\/>|>([\s\S]*?)<\/Representation>)/gi;
    let repMatch;
    while ((repMatch = repRe.exec(adaptBody)) !== null) {
      const repAttrs = repMatch[1] || '';
      const repInner = repMatch[2] || '';
      const id = getXmlAttr(repAttrs, 'id');
      if (!id) continue;

      const mime = (getXmlAttr(repAttrs, 'mimeType') || adaptMime).toLowerCase();
      const kind =
        contentType === 'video' || mime.startsWith('video/')
          ? 'video'
          : contentType === 'audio' || mime.startsWith('audio/')
            ? 'audio'
            : null;
      if (!kind) continue;

      const repSegTmpl = repInner.match(/<SegmentTemplate\b([^>]*)(?:\/>|>([\s\S]*?)<\/SegmentTemplate>)/i);
      const segAttrs = repSegTmpl?.[1] || adaptSegAttrs;
      const segInner = repSegTmpl?.[2] || adaptSegInner;
      if (!segAttrs) continue;

      const timelineXml =
        (segInner.match(/<SegmentTimeline\b[^>]*>([\s\S]*?)<\/SegmentTimeline>/i) || [])[1] || adaptTimeline;
      const timescale = Number(getXmlAttr(segAttrs, 'timescale')) || 1;
      const duration = Number(getXmlAttr(segAttrs, 'duration')) || 0;
      const startNumber = Number(getXmlAttr(segAttrs, 'startNumber')) || 1;
      const initTemplate = getXmlAttr(segAttrs, 'initialization');
      const mediaTemplate = getXmlAttr(segAttrs, 'media');
      if (!initTemplate || !mediaTemplate) continue;

      const codecs = (getXmlAttr(repAttrs, 'codecs') || adaptCodecs).replace(/^hev1(\.|$)/i, 'hvc1$1');
      const width = Number(getXmlAttr(repAttrs, 'width')) || 0;
      const height = Number(getXmlAttr(repAttrs, 'height')) || 0;
      const bandwidth = Number(getXmlAttr(repAttrs, 'bandwidth')) || 0;
      const frameRate = parseFrameRateNumber(getXmlAttr(repAttrs, 'frameRate')) || adaptFps;
      const chanTag = (
        repInner.match(/<AudioChannelConfiguration\b[^>]*>/i) ||
        bodyWithoutReps.match(/<AudioChannelConfiguration\b[^>]*>/i) ||
        ['']
      )[0];
      const channels = Number(getXmlAttr(chanTag, 'value')) || 0;

      reps.push({
        id, kind, bandwidth, width, height, frameRate, codecs,
        lang: adaptLang, channels, timescale, duration, startNumber,
        initTemplate, mediaTemplate, timelineXml,
      });
    }
  }
  return { totalDurationSec, maxSegmentDurationSec, reps };
}

function buildDashSegProxyUrl(baseProxyUrl, relPath) {
  const normalized = (relPath || '').replace(/^\.\//, '').trim();
  if (
    !normalized ||
    normalized.startsWith('/') ||
    normalized.includes('..') ||
    normalized.includes('\\') ||
    normalized.includes(':') ||
    normalized.includes('?') ||
    normalized.includes('#') ||
    !SAFE_SEGPATH_RE.test(normalized)
  ) {
    return null;
  }
  return `${baseProxyUrl}&segpath=${encodeURIComponent(normalized)}`;
}

function rewriteDashMpd(mpdText, baseProxyUrl) {
  const segPrefix = `${baseProxyUrl.replace(/&/g, '&amp;')}&amp;segpath=`;
  const rewriteAttr = (rawVal) => {
    const decoded = rawVal.replace(/&amp;/g, '&').trim();
    if (!decoded || /^(?:https?:\/\/|\/\/|\/api\/v\?|data:|blob:)/i.test(decoded)) return null;
    const norm = decoded.replace(/^\.\//, '');
    if (
      norm.startsWith('/') || norm.includes('..') || norm.includes('\\') ||
      norm.includes(':') || norm.includes('?') || norm.includes('#') ||
      !/^[A-Za-z0-9._\-\/$%]+$/.test(norm)
    ) {
      return null;
    }
    return `${segPrefix}${norm}`;
  };

  return mpdText
    .replace(/<SegmentTemplate\b([^>]*)>/gi, (_, attrs) => {
      const updated = attrs.replace(
        /\b(initialization|media)="([^"]*)"/gi,
        (match, attrName, attrVal) => {
          const next = rewriteAttr(attrVal);
          return next ? `${attrName}="${next}"` : match;
        }
      );
      return `<SegmentTemplate${updated}>`;
    })
    .replace(/\bcodecs=(["'])hev1(\.[^"']*)?\1/gi, 'codecs=$1hvc1$2$1');
}

function convertDashMpdToHls(mpdText, baseProxyUrl, repId, vrepFilter) {
  const { totalDurationSec, maxSegmentDurationSec, reps } = parseDashRepresentations(mpdText);
  if (reps.length === 0) return null;

  if (!repId) {
    const videoReps = reps
      .filter((r) => r.kind === 'video')
      .sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);
    const audioReps = reps.filter((r) => r.kind === 'audio');
    if (videoReps.length === 0) return null;

    let selectedVideoReps = videoReps;
    const rawFilter = typeof vrepFilter === 'string' ? vrepFilter.trim() : '';
    if (rawFilter) {
      if (rawFilter.toLowerCase() === 'max') {
        selectedVideoReps = [videoReps[0]];
      } else {
        const byId = videoReps.find((v) => v.id === rawFilter);
        if (byId) {
          selectedVideoReps = [byId];
        } else {
          const parsedH = parseInt(rawFilter, 10);
          selectedVideoReps = [
            (Number.isFinite(parsedH) && parsedH > 0 ? videoReps.find((v) => v.height === parsedH) : null) ||
              videoReps[0],
          ];
        }
      }
    }

    const lines = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-INDEPENDENT-SEGMENTS'];
    const audioGroupId = audioReps.length > 0 ? 'audio' : '';
    const defaultAudioCodec = audioReps[0]?.codecs || 'mp4a.40.2';

    audioReps.forEach((a, idx) => {
      const attrs = [
        'TYPE=AUDIO',
        `GROUP-ID="${audioGroupId}"`,
        `NAME="${formatAudioLabel(a.lang, idx).replace(/"/g, '')}"`,
        `LANGUAGE="${(a.lang || 'und').replace(/"/g, '')}"`,
        `DEFAULT=${idx === 0 ? 'YES' : 'NO'}`,
        `AUTOSELECT=${idx === 0 ? 'YES' : 'NO'}`,
      ];
      if (a.channels > 0) attrs.push(`CHANNELS="${a.channels}"`);
      attrs.push(`URI="${baseProxyUrl}&as=hls&rep=${encodeURIComponent(a.id)}"`);
      lines.push(`#EXT-X-MEDIA:${attrs.join(',')}`);
    });

    for (const v of selectedVideoReps) {
      const codecList = [v.codecs, ...(audioReps.length > 0 ? [defaultAudioCodec] : [])].filter(Boolean);
      const attrs = [`BANDWIDTH=${Math.max(1, v.bandwidth || 1)}`];
      if (v.width > 0 && v.height > 0) attrs.push(`RESOLUTION=${v.width}x${v.height}`);
      if (v.frameRate > 0) attrs.push(`FRAME-RATE=${v.frameRate.toFixed(3)}`);
      if (codecList.length > 0) attrs.push(`CODECS="${codecList.join(',')}"`);
      if (audioGroupId) attrs.push(`AUDIO="${audioGroupId}"`);
      lines.push(`#EXT-X-STREAM-INF:${attrs.join(',')}`);
      lines.push(`${baseProxyUrl}&as=hls&rep=${encodeURIComponent(v.id)}`);
    }
    return lines.join('\n');
  }

  const rep = reps.find((r) => r.id === repId);
  if (!rep) return null;

  const initPath = expandDashTemplate(rep.initTemplate, { repId: rep.id, bandwidth: rep.bandwidth });
  const initUrl = buildDashSegProxyUrl(baseProxyUrl, initPath);
  if (!initUrl) return null;

  const segments = [];
  let maxSegDur = 0;

  if (rep.timelineXml) {
    const sTags = rep.timelineXml.match(/<S\b[^>]*\/?>/gi) || [];
    let currentTime = 0;
    let segNum = rep.startNumber;
    const endTimeLimit = totalDurationSec > 0 ? Math.round(totalDurationSec * rep.timescale) : 0;

    for (let i = 0; i < sTags.length && segments.length < 10000; i++) {
      const sTag = sTags[i];
      const tAttr = getXmlAttr(sTag, 't');
      const dAttr = getXmlAttr(sTag, 'd');
      const rAttr = getXmlAttr(sTag, 'r');
      if (tAttr) {
        const tVal = Number(tAttr);
        if (Number.isFinite(tVal)) currentTime = tVal;
      }
      const dVal = Number(dAttr);
      if (!Number.isFinite(dVal) || dVal <= 0) continue;

      let count = 1;
      if (rAttr !== '') {
        const rVal = Number(rAttr);
        if (rVal === -1) {
          let nextT = endTimeLimit;
          if (i + 1 < sTags.length) {
            const nt = Number(getXmlAttr(sTags[i + 1], 't'));
            if (Number.isFinite(nt) && nt > currentTime) nextT = nt;
          }
          count = nextT > currentTime ? Math.ceil((nextT - currentTime) / dVal) : 1;
        } else if (Number.isFinite(rVal) && rVal >= 0) {
          count = rVal + 1;
        }
      }

      const durSec = dVal / rep.timescale;
      for (let k = 0; k < count && segments.length < 10000; k++) {
        const segRel = expandDashTemplate(rep.mediaTemplate, {
          repId: rep.id, number: segNum, bandwidth: rep.bandwidth, time: currentTime,
        });
        const segUrl = buildDashSegProxyUrl(baseProxyUrl, segRel);
        if (!segUrl) break;
        segments.push({ durSec, url: segUrl });
        if (durSec > maxSegDur) maxSegDur = durSec;
        currentTime += dVal;
        segNum += 1;
      }
    }
  } else if (rep.duration > 0 && totalDurationSec > 0) {
    const segDurSec = rep.duration / rep.timescale;
    const fullSegs = Math.floor(totalDurationSec / segDurSec);
    const totalCount = Math.min(10000, Math.max(1, fullSegs + (totalDurationSec - fullSegs * segDurSec > 0.5 ? 1 : 0)));
    for (let idx = 0; idx < totalCount; idx++) {
      const segNum = rep.startNumber + idx;
      const segTime = idx * rep.duration;
      const durSec = Math.max(0.1, Math.min(segDurSec, totalDurationSec - idx * segDurSec));
      const segRel = expandDashTemplate(rep.mediaTemplate, {
        repId: rep.id, number: segNum, bandwidth: rep.bandwidth, time: segTime,
      });
      const segUrl = buildDashSegProxyUrl(baseProxyUrl, segRel);
      if (!segUrl) break;
      segments.push({ durSec, url: segUrl });
      if (durSec > maxSegDur) maxSegDur = durSec;
    }
    maxSegDur = Math.max(maxSegDur * 2, maxSegmentDurationSec * 2, 12);
  }

  if (segments.length === 0) return null;

  const out = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    `#EXT-X-TARGETDURATION:${Math.max(1, Math.ceil(maxSegDur))}`,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    `#EXT-X-MAP:URI="${initUrl}"`,
  ];
  for (const seg of segments) {
    out.push(`#EXTINF:${seg.durSec.toFixed(3)},`);
    out.push(seg.url);
  }
  out.push('#EXT-X-ENDLIST');
  return out.join('\n');
}

function readBoxHeader(buf, view, offset, end) {
  if (offset + 8 > end) return null;
  let size = view.getUint32(offset, false);
  const type = String.fromCharCode(buf[offset + 4], buf[offset + 5], buf[offset + 6], buf[offset + 7]);
  let headerSize = 8;
  if (size === 1) {
    if (offset + 16 > end) return null;
    size = view.getUint32(offset + 8, false) * 0x100000000 + view.getUint32(offset + 12, false);
    headerSize = 16;
  } else if (size === 0) {
    size = end - offset;
  }
  if (size < headerSize || offset + size > end) return null;
  return { type, headerSize, boxEnd: offset + size };
}

function hvcCHasParameterSets(buf, view, start, end) {
  if (start + 23 > end || buf[start] !== 1) return false;
  const numArrays = buf[start + 22];
  let pos = start + 23;
  let hasVps = false, hasSps = false, hasPps = false;
  for (let i = 0; i < numArrays; i++) {
    if (pos + 3 > end) return false;
    const nalType = buf[pos] & 0x3f;
    const numNalus = view.getUint16(pos + 1, false);
    pos += 3;
    for (let j = 0; j < numNalus; j++) {
      if (pos + 2 > end) return false;
      pos += 2 + view.getUint16(pos, false);
      if (pos > end) return false;
    }
    if (nalType === 32 && numNalus > 0) hasVps = true;
    else if (nalType === 33 && numNalus > 0) hasSps = true;
    else if (nalType === 34 && numNalus > 0) hasPps = true;
  }
  return hasVps && hasSps && hasPps;
}

function patchHev1InitToHvc1(input) {
  if (input.byteLength < 64) return input;
  const buf = new Uint8Array(input);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let patched = false;

  const walk = (start, end) => {
    let pos = start;
    while (pos < end) {
      const box = readBoxHeader(buf, view, pos, end);
      if (!box) break;
      const pStart = pos + box.headerSize;
      if (box.type === 'moov' || box.type === 'trak' || box.type === 'mdia' || box.type === 'minf' || box.type === 'stbl') {
        walk(pStart, box.boxEnd);
      } else if (box.type === 'stsd' && pStart + 8 <= box.boxEnd) {
        const count = view.getUint32(pStart + 4, false);
        let ePos = pStart + 8;
        for (let i = 0; i < count && ePos < box.boxEnd; i++) {
          const entry = readBoxHeader(buf, view, ePos, box.boxEnd);
          if (!entry) break;
          if (entry.type === 'hev1' && ePos + entry.headerSize + 78 <= entry.boxEnd) {
            let cPos = ePos + entry.headerSize + 78;
            while (cPos < entry.boxEnd) {
              const child = readBoxHeader(buf, view, cPos, entry.boxEnd);
              if (!child) break;
              if (child.type === 'hvcC') {
                if (hvcCHasParameterSets(buf, view, cPos + child.headerSize, child.boxEnd)) {
                  buf[ePos + 4] = 0x68; buf[ePos + 5] = 0x76; buf[ePos + 6] = 0x63; buf[ePos + 7] = 0x31;
                  patched = true;
                }
                break;
              }
              cPos = child.boxEnd;
            }
          }
          ePos = entry.boxEnd;
        }
      }
      pos = box.boxEnd;
    }
  };
  walk(0, buf.byteLength);
  return patched ? buf : input;
}

async function fetchAndCacheMpd(targetUrl, cacheKey, cleanHeaders) {
  const now = Date.now();
  const cached = rawMpdCache.get(cacheKey);
  if (cached && cached.expiresAt > now) return cached.text;
  const inflight = inflightMpdCache.get(cacheKey);
  if (inflight) return inflight;

  const task = (async () => {
    try {
      const res = await fetch(targetUrl, { method: 'GET', headers: cleanHeaders, redirect: 'follow' });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return null;
      }
      const text = await res.text();
      if (!/<MPD[\s>]/i.test(text) || text.length > MAX_PLAYLIST_BYTES) return null;
      setBounded(rawMpdCache, cacheKey, { text, expiresAt: Date.now() + MPD_CACHE_TTL_MS }, 48);
      return text;
    } catch {
      return null;
    } finally {
      inflightMpdCache.delete(cacheKey);
    }
  })();

  inflightMpdCache.set(cacheKey, task);
  return task;
}

// ---------------------------------------------------------------------------
// PNG / Decoy / XOR Helpers (for disguised HLS segments)
// ---------------------------------------------------------------------------

function findPngEndOffset(buf) {
  if (
    buf.byteLength < 8 ||
    buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47 ||
    buf[4] !== 0x0d || buf[5] !== 0x0a || buf[6] !== 0x1a || buf[7] !== 0x0a
  ) {
    return 0;
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let pos = 8;
  while (pos + 12 <= buf.byteLength) {
    const chunkLen = view.getUint32(pos, false);
    const isEnd =
      buf[pos + 4] === 0x49 && buf[pos + 5] === 0x45 && buf[pos + 6] === 0x4e && buf[pos + 7] === 0x44;
    pos += chunkLen + 12;
    if (isEnd) return pos;
    if (pos > buf.byteLength) return null;
  }
  return null;
}

function isRiffWebpBytes(buf) {
  return (
    buf.byteLength >= 12 &&
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  );
}

function isMp4BoxBytes(buf) {
  if (buf.byteLength < 8) return false;
  const box = String.fromCharCode(buf[4], buf[5], buf[6], buf[7]);
  return ['ftyp', 'styp', 'moov', 'moof', 'sidx', 'emsg', 'free', 'mdat', 'prft', 'uuid', 'trak'].includes(box);
}

function isMpegTsBytes(buf) {
  return buf.byteLength >= 1 && buf[0] === 0x47 && (buf.byteLength < 189 || buf[188] === 0x47);
}

function xorInPlace(chunk) {
  for (let i = 0; i < chunk.byteLength; i++) chunk[i] ^= 0xa5;
  return chunk;
}

function xorCopy(chunk) {
  const out = new Uint8Array(chunk.byteLength);
  for (let i = 0; i < chunk.byteLength; i++) out[i] = chunk[i] ^ 0xa5;
  return out;
}

async function decodeXorA5Stream(body) {
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  let pngOffset = null;
  let ended = false;
  let checkedNonPng = false;

  while (total < 256 * 1024) {
    const { done, value } = await reader.read();
    if (done) {
      ended = true;
      break;
    }
    if (!value || value.byteLength === 0) continue;
    chunks.push(value);
    total += value.byteLength;

    if (!checkedNonPng && total >= 8) {
      const head = chunks.length === 1 ? chunks[0] : concatBytes(chunks, total);
      const isPng =
        head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47 &&
        head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a;
      checkedNonPng = true;
      if (!isPng) {
        pngOffset = 0;
        break;
      }
      const found = findPngEndOffset(head);
      if (found !== null) {
        pngOffset = found;
        if (head.byteLength > found) break;
      }
    } else if (checkedNonPng) {
      let hasIend = false;
      for (let i = 0; i + 3 < value.byteLength; i++) {
        if (value[i] === 0x49 && value[i + 1] === 0x45 && value[i + 2] === 0x4e && value[i + 3] === 0x44) {
          hasIend = true;
          break;
        }
      }
      if (hasIend || total >= 256 * 1024) {
        const merged = concatBytes(chunks, total);
        const found = findPngEndOffset(merged);
        if (found !== null) {
          pngOffset = found;
          if (merged.byteLength > found) break;
        }
      }
    }
  }

  const combined = concatBytes(chunks, total);
  if (pngOffset === null && combined.byteLength >= 8) {
    pngOffset = findPngEndOffset(combined);
  }
  const strippedBytes = pngOffset !== null && pngOffset <= combined.byteLength ? pngOffset : 0;
  const firstPayload = xorInPlace(combined.slice(strippedBytes));
  const isVtt =
    firstPayload.byteLength >= 6 &&
    firstPayload[0] === 0x57 && firstPayload[1] === 0x45 && firstPayload[2] === 0x42 &&
    firstPayload[3] === 0x56 && firstPayload[4] === 0x54 && firstPayload[5] === 0x54;

  let sentFirst = false;
  const stream = new ReadableStream({
    async pull(controller) {
      if (!sentFirst) {
        sentFirst = true;
        if (firstPayload.byteLength > 0) controller.enqueue(firstPayload);
        if (ended) {
          try { reader.releaseLock(); } catch {}
          controller.close();
        }
        return;
      }
      const { done, value } = await reader.read();
      if (done) {
        try { reader.releaseLock(); } catch {}
        controller.close();
        return;
      }
      if (value && value.byteLength > 0) controller.enqueue(xorCopy(value));
    },
    async cancel() {
      try { await reader.cancel(); } catch {}
      try { reader.releaseLock(); } catch {}
    },
  });

  return { stream, strippedBytes, isVtt };
}

async function peekBodyBytes(reader, defaultMin = 192, pngMin = 512) {
  const chunks = [];
  let total = 0;
  let ended = false;

  const first = await reader.read();
  if (first.done || !first.value) {
    return { chunks, total, ended: true };
  }
  chunks.push(first.value);
  total += first.value.byteLength;

  const isPngStart =
    first.value.byteLength >= 4 &&
    first.value[0] === 0x89 && first.value[1] === 0x50 &&
    first.value[2] === 0x4e && first.value[3] === 0x47;
  const minPeek = isPngStart ? pngMin : defaultMin;

  while (total < minPeek) {
    const next = await reader.read();
    if (next.done) {
      ended = true;
      break;
    }
    if (!next.value || next.value.byteLength === 0) continue;
    chunks.push(next.value);
    total += next.value.byteLength;
  }

  return { chunks, total, ended };
}

function parsePngPayload(combined) {
  let payloadStart = 0;
  let exactTsLength = null;
  let overrideContentType = null;

  const isPng =
    combined.byteLength >= 8 &&
    combined[0] === 0x89 && combined[1] === 0x50 &&
    combined[2] === 0x4e && combined[3] === 0x47;

  if (isPng) {
    const view = new DataView(combined.buffer, combined.byteOffset, combined.byteLength);
    let pos = 8;
    while (pos + 12 <= combined.byteLength) {
      const len = view.getUint32(pos, false);
      const isTsDa =
        combined[pos + 4] === 0x74 && combined[pos + 5] === 0x73 &&
        combined[pos + 6] === 0x44 && combined[pos + 7] === 0x61;
      const isIend =
        combined[pos + 4] === 0x49 && combined[pos + 5] === 0x45 &&
        combined[pos + 6] === 0x4e && combined[pos + 7] === 0x44;
      if (isTsDa && len > 0) {
        payloadStart = pos + 8;
        exactTsLength = len;
        overrideContentType = 'video/mp2t';
        break;
      }
      pos += len + 12;
      if (isIend) {
        if (combined.byteLength > pos) {
          payloadStart = pos;
          overrideContentType = 'video/mp2t';
        }
        break;
      }
    }
  }

  return { isPng, payloadStart, exactTsLength, overrideContentType };
}

function createTrimmedStream(combined, reader, ended, payloadStart, exactTsLength) {
  const firstSlice =
    exactTsLength !== null
      ? combined.subarray(payloadStart, Math.min(combined.byteLength, payloadStart + exactTsLength))
      : combined.subarray(payloadStart);
  let remaining = exactTsLength !== null ? Math.max(0, exactTsLength - firstSlice.byteLength) : Infinity;
  let sentFirst = false;

  return new ReadableStream({
    async pull(controller) {
      if (!sentFirst) {
        sentFirst = true;
        if (firstSlice.byteLength > 0) controller.enqueue(firstSlice);
        if (ended || remaining === 0) {
          if (remaining === 0 && !ended) await reader.cancel().catch(() => {});
          try { reader.releaseLock(); } catch {}
          controller.close();
        }
        return;
      }
      const { done, value } = await reader.read();
      if (done) {
        try { reader.releaseLock(); } catch {}
        controller.close();
        return;
      }
      if (value && value.byteLength > 0) {
        if (Number.isFinite(remaining)) {
          const take = Math.min(value.byteLength, remaining);
          if (take > 0) {
            controller.enqueue(take === value.byteLength ? value : value.subarray(0, take));
            remaining -= take;
          }
          if (remaining <= 0) {
            await reader.cancel().catch(() => {});
            try { reader.releaseLock(); } catch {}
            controller.close();
          }
        } else {
          controller.enqueue(value);
        }
      }
    },
    async cancel() {
      try { await reader.cancel(); } catch {}
      try { reader.releaseLock(); } catch {}
    },
  });
}

function createPrefixedStream(firstChunks, reader, streamEnded = false) {
  let sentFirst = false;
  return new ReadableStream({
    async pull(controller) {
      if (!sentFirst) {
        sentFirst = true;
        for (const chunk of firstChunks) {
          if (chunk && chunk.byteLength > 0) controller.enqueue(chunk);
        }
        if (streamEnded) {
          try { reader.releaseLock(); } catch {}
          controller.close();
        }
        return;
      }
      const { done, value } = await reader.read();
      if (done) {
        try { reader.releaseLock(); } catch {}
        controller.close();
        return;
      }
      if (value && value.byteLength > 0) controller.enqueue(value);
    },
    async cancel() {
      try { await reader.cancel(); } catch {}
      try { reader.releaseLock(); } catch {}
    },
  });
}

function concatBytes(chunks, total) {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

export default {
  async fetch(request, env, execCtx) {
    const reqUrl = new URL(request.url);
    if (reqUrl.pathname !== '/v' && reqUrl.pathname !== '/') {
      return new Response('Not Found', { status: 404 });
    }

    const lock = verifyOriginLock(request, env);
    if (request.method === 'OPTIONS') {
      if (!lock.ok) return new Response(null, { status: 403 });
      return new Response(null, { status: 204, headers: corsHeaders(lock.allowedOrigin, true) });
    }

    if (request.method !== 'GET' && request.method !== 'HEAD' && request.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405 });
    }

    if (!lock.ok) {
      return Response.json({ error: 'Forbidden', code: 'FORBIDDEN' }, { status: 403 });
    }

    const ctx = await getCryptoCtx(env);
    const sp = reqUrl.searchParams;
    const stParam = sp.get('st');
    const guardToken = request.headers.get('x-zxc-guard') || stParam;
    const ua = request.headers.get('user-agent') || '';

    if (!(await verifyGuardToken(ctx, guardToken, ua))) {
      return Response.json(
        { error: 'Session verification required', code: 'GUARD_REQUIRED' },
        { status: 403, headers: corsHeaders(lock.allowedOrigin) }
      );
    }

    const d = sp.get('d');
    const sig = sp.get('sig');
    if (!d || !sig) {
      return Response.json(
        { error: 'Forbidden', code: 'FORBIDDEN' },
        { status: 403, headers: corsHeaders(lock.allowedOrigin) }
      );
    }

    const targetCacheKey = `${ctx.keyTag}|${d}|${sig}`;
    let targetUrl = verifiedTargetCache.get(targetCacheKey);
    if (!targetUrl) {
      if (!(await verifySignature(ctx, d, sig))) {
        return Response.json(
          { error: 'Forbidden', code: 'FORBIDDEN' },
          { status: 403, headers: corsHeaders(lock.allowedOrigin) }
        );
      }
      targetUrl = await deobfuscateString(ctx, d);
      if (!targetUrl || !isSafeUpstreamUrl(targetUrl)) {
        return Response.json({ error: 'Invalid target URL' }, { status: 400 });
      }
      setBounded(verifiedTargetCache, targetCacheKey, targetUrl, 4000);
    }

    // Parse & cache decoded header metadata once per unique h param
    const hParam = sp.get('h');
    let headerMeta;
    if (hParam) {
      const hCacheKey = `${ctx.keyTag}|${hParam}`;
      headerMeta = decodedHeaderCache.get(hCacheKey);
      if (!headerMeta) {
        const rawH = await deobfuscateString(ctx, hParam);
        const baseHeaders = { 'User-Agent': DEFAULT_UA };
        let preferXorA5 = false;
        if (rawH) {
          try {
            const parsed = JSON.parse(rawH);
            if (parsed && typeof parsed === 'object') {
              for (const [k, v] of Object.entries(parsed)) {
                const lk = k.toLowerCase();
                if (lk === 'x-zxc-xor') {
                  if (String(v).toLowerCase() === 'a5') preferXorA5 = true;
                  continue;
                }
                if (lk === 'x-zxc-h2' || lk === 'range') continue;
                baseHeaders[k] = v;
              }
            }
          } catch {}
        }
        headerMeta = {
          baseHeadersNoRange: baseHeaders,
          preferXorA5,
          forwardHeaders: preferXorA5 ? { ...baseHeaders, 'x-zxc-xor': 'a5' } : baseHeaders,
        };
        setBounded(decodedHeaderCache, hCacheKey, headerMeta, 512);
      }
    } else {
      const defaultHeaders = { 'User-Agent': DEFAULT_UA };
      headerMeta = {
        baseHeadersNoRange: defaultHeaders,
        preferXorA5: false,
        forwardHeaders: defaultHeaders,
      };
    }

    const preferXorA5 = headerMeta.preferXorA5;
    let baseHeadersNoRange = headerMeta.baseHeadersNoRange;

    // Auto-inject MovieBox Referer/Origin if omitted (prevents 403/429 roundtrips on MP4/MPD)
    try {
      const host = new URL(targetUrl).hostname.toLowerCase();
      if (!/^bcdnt\./i.test(host) && MOVIEBOX_CDN_HOST_RE.test(host)) {
        if (!baseHeadersNoRange.Referer && !baseHeadersNoRange.referer && !baseHeadersNoRange.Origin && !baseHeadersNoRange.origin) {
          baseHeadersNoRange = {
            ...baseHeadersNoRange,
            Referer: 'https://movieboxhd.net/',
            Origin: 'https://movieboxhd.net',
          };
        }
      }
    } catch {}

    const forwardHeaders = headerMeta.forwardHeaders;
    const workerBase = `${reqUrl.origin}/v`;
    const stQuerySuffix = stParam ? `&st=${encodeURIComponent(stParam)}` : '';
    const baseSelfProxyUrl = `${workerBase}?d=${encodeURIComponent(d)}&sig=${encodeURIComponent(sig)}${hParam ? `&h=${encodeURIComponent(hParam)}` : ''}${stQuerySuffix}`;

    const segpathParam = sp.get('segpath');
    if (segpathParam) {
      const trimmedSeg = segpathParam.trim().replace(/^\.\//, '');
      if (
        !trimmedSeg ||
        trimmedSeg.startsWith('/') ||
        trimmedSeg.includes('..') ||
        trimmedSeg.includes('\\') ||
        trimmedSeg.includes(':') ||
        trimmedSeg.includes('?') ||
        trimmedSeg.includes('#') ||
        !SAFE_SEGPATH_RE.test(trimmedSeg)
      ) {
        return new Response('Invalid segment path', { status: 400, headers: corsHeaders(lock.allowedOrigin) });
      }
      try {
        targetUrl = new URL(trimmedSeg, targetUrl).href;
      } catch {
        return new Response('Invalid segment URL', { status: 400, headers: corsHeaders(lock.allowedOrigin) });
      }
      if (!isSafeUpstreamUrl(targetUrl)) {
        return new Response('Forbidden', { status: 403, headers: corsHeaders(lock.allowedOrigin) });
      }
    }

    const cleanHeaders = { ...baseHeadersNoRange };
    if (request.method === 'POST') {
      const reqCt = request.headers.get('content-type');
      if (reqCt && !cleanHeaders['Content-Type'] && !cleanHeaders['content-type']) {
        cleanHeaders['Content-Type'] = reqCt;
      }
    }

    const range = request.headers.get('range');
    if (range) cleanHeaders.Range = range;
    const ifRange = request.headers.get('if-range');
    if (ifRange) cleanHeaders['If-Range'] = ifRange;
    const ifNoneMatch = request.headers.get('if-none-match');
    if (ifNoneMatch) cleanHeaders['If-None-Match'] = ifNoneMatch;
    const ifModifiedSince = request.headers.get('if-modified-since');
    if (ifModifiedSince) cleanHeaders['If-Modified-Since'] = ifModifiedSince;

    const scheduleChildPrefetch = (childUrls) => {
      if (!execCtx?.waitUntil || !childUrls || childUrls.length === 0) return;
      for (const childUrl of childUrls) {
        if (!isSafeUpstreamUrl(childUrl)) continue;
        const childCacheKey = `${childUrl}|${hParam || ''}`;
        const childRewrittenKey = `${workerBase}|${childUrl}|${hParam || ''}`;
        const existingRewritten = rewrittenPlaylistCache.get(childRewrittenKey);
        if (existingRewritten && existingRewritten.expiresAt > Date.now()) continue;

        execCtx.waitUntil(
          fetchAndCachePlaylist(childUrl, childCacheKey, baseHeadersNoRange).then((rawText) => {
            if (rawText) {
              return rewritePlaylist(ctx, rawText, childUrl, workerBase, forwardHeaders, hParam || '', null);
            }
          })
        );
      }
    };

    const mParam = sp.get('m');
    const mSig = sp.get('msig');
    if (!segpathParam && request.method !== 'POST' && mParam && mSig && (await verifySignature(ctx, mParam, mSig))) {
      const inlineManifest = await deobfuscateString(ctx, mParam);
      if (inlineManifest && inlineManifest.trimStart().startsWith('#EXTM3U')) {
        const { rewritten, prefetchChildUrls } = await rewritePlaylist(
          ctx,
          inlineManifest,
          targetUrl,
          workerBase,
          forwardHeaders,
          hParam || '',
          stParam
        );
        scheduleChildPrefetch(prefetchChildUrls);
        return new Response(request.method === 'HEAD' ? null : rewritten, {
          status: 200,
          headers: corsHeaders(lock.allowedOrigin, false, {
            'Content-Type': 'application/vnd.apple.mpegurl',
            'Cache-Control': 'no-cache, no-store, must-revalidate',
          }),
        });
      }
    }

    const isRangeUrl = targetUrl.includes('/range/');
    const looksLikeDashManifestUrl = !segpathParam && /\.mpd(\?|$)/i.test(targetUrl);
    const asHlsParam = !segpathParam && looksLikeDashManifestUrl && sp.get('as') === 'hls';
    const repParam = sp.get('rep');
    const vrepParam = sp.get('vrep') || sp.get('q');

    if (asHlsParam) {
      const mpdCacheKey = `${targetUrl}|${hParam || ''}`;
      const mpdText = await fetchAndCacheMpd(targetUrl, mpdCacheKey, baseHeadersNoRange);
      if (!mpdText) {
        return new Response('DASH manifest unavailable', {
          status: 502,
          headers: corsHeaders(lock.allowedOrigin),
        });
      }
      const hlsText = convertDashMpdToHls(mpdText, baseSelfProxyUrl, repParam, vrepParam);
      if (!hlsText) {
        return new Response('Unable to convert DASH manifest to HLS', {
          status: 404,
          headers: corsHeaders(lock.allowedOrigin),
        });
      }
      return new Response(request.method === 'HEAD' ? null : hlsText, {
        status: 200,
        headers: corsHeaders(lock.allowedOrigin, false, {
          'Content-Type': 'application/vnd.apple.mpegurl',
          'Cache-Control': 'no-cache, no-store, must-revalidate',
        }),
      });
    }

    const looksLikePlaylist =
      !segpathParam &&
      !looksLikeDashManifestUrl &&
      (/\.m3u8(\?|$)/i.test(targetUrl) ||
        /\/playlist(?:\.(?:m3u8|txt|jpg|jpeg|png|webp))?(\?|$)/i.test(targetUrl));
    const isApiRelay =
      request.method === 'POST' ||
      targetUrl.includes('/backend/') ||
      targetUrl.includes('/servers/');

    // Fast-path playlist RAM hit (already encrypted & rewritten!)
    const playlistCacheKey = `${targetUrl}|${hParam || ''}`;
    const rewrittenKey = `${workerBase}|${targetUrl}|${hParam || ''}`;
    if (!segpathParam && request.method === 'GET' && !range && (looksLikePlaylist || isRangeUrl)) {
      const cachedRewritten = rewrittenPlaylistCache.get(rewrittenKey);
      if (cachedRewritten && cachedRewritten.expiresAt > Date.now()) {
        scheduleChildPrefetch(cachedRewritten.prefetchChildUrls);
        return new Response(applyGuardTokenToTemplate(cachedRewritten.template, stParam), {
          status: 200,
          headers: corsHeaders(lock.allowedOrigin, false, {
            'Content-Type': 'application/vnd.apple.mpegurl',
            'Cache-Control': 'no-cache, no-store, must-revalidate',
          }),
        });
      }
      const cachedPlaylist = rawPlaylistCache.get(playlistCacheKey);
      if (cachedPlaylist && cachedPlaylist.expiresAt > Date.now()) {
        const { rewritten, prefetchChildUrls } = await rewritePlaylist(
          ctx,
          cachedPlaylist.text,
          targetUrl,
          workerBase,
          forwardHeaders,
          hParam || '',
          stParam
        );
        scheduleChildPrefetch(prefetchChildUrls);
        return new Response(rewritten, {
          status: 200,
          headers: corsHeaders(lock.allowedOrigin, false, {
            'Content-Type': 'application/vnd.apple.mpegurl',
            'Cache-Control': 'no-cache, no-store, must-revalidate',
          }),
        });
      }
    }

    const isDirectMediaExt = !isRangeUrl && DIRECT_MEDIA_EXT_RE.test(targetUrl);
    const isFastZeroCopyBinary =
      !isApiRelay &&
      !looksLikePlaylist &&
      !looksLikeDashManifestUrl &&
      !preferXorA5 &&
      (Boolean(segpathParam) || isDirectMediaExt || (!isRangeUrl && Boolean(range)));

    if (!looksLikePlaylist && !looksLikeDashManifestUrl && !isApiRelay) {
      if (!cleanHeaders['Accept-Encoding'] && !cleanHeaders['accept-encoding']) {
        cleanHeaders['Accept-Encoding'] = 'identity';
      }
      if (!cleanHeaders['Accept'] && !cleanHeaders['accept']) {
        cleanHeaders['Accept'] = isFastZeroCopyBinary
          ? '*/*'
          : 'video/mp2t, video/*, image/png, image/jpeg, application/octet-stream;q=0.9, */*;q=0.5';
      }
    }

    const reqBody = request.method === 'POST' ? await request.arrayBuffer() : undefined;
    const maxAttempts =
      request.method === 'GET' && !isFastZeroCopyBinary && !isApiRelay && !looksLikePlaylist && !looksLikeDashManifestUrl && !preferXorA5
        ? 2
        : 1;
    let decoyBlocked = false;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const attemptHeaders =
        attempt === 0
          ? cleanHeaders
          : { ...cleanHeaders, 'Cache-Control': 'no-cache', Pragma: 'no-cache' };

      // Crucial MP4 speedup: do NOT force cacheTtl: 0 on fast MP4/Range/segpath transfers;
      // leave cf undefined so Cloudflare streams exact byte ranges straight through keep-alive sockets.
      const upstream = await fetch(targetUrl, {
        method: request.method,
        headers: attemptHeaders,
        ...(reqBody !== undefined ? { body: reqBody } : {}),
        redirect: 'follow',
        cf: isFastZeroCopyBinary || looksLikePlaylist || isApiRelay || isRangeUrl ? undefined : { cacheTtl: 0 },
      });

      if (upstream.status === 304) {
        const outHeaders = corsHeaders(lock.allowedOrigin);
        copyMediaResponseHeaders(upstream, outHeaders);
        return new Response(null, { status: 304, headers: outHeaders });
      }

      if (upstream.status >= 400 && upstream.status !== 206) {
        await upstream.body?.cancel().catch(() => {});
        return new Response(`Upstream error: ${upstream.status}`, {
          status: upstream.status,
          headers: corsHeaders(lock.allowedOrigin),
        });
      }

      if (request.method === 'HEAD') {
        await upstream.body?.cancel().catch(() => {});
        const outHeaders = corsHeaders(lock.allowedOrigin);
        copyMediaResponseHeaders(upstream, outHeaders);
        normalizeMediaContentType(targetUrl, outHeaders);
        return new Response(null, { status: upstream.status, headers: outHeaders });
      }

      const ct = (upstream.headers.get('content-type') || '').toLowerCase();

      // Zero-copy fast path for MP4, M4S, Range chunks, and segpath DASH segments!
      if (
        isFastZeroCopyBinary ||
        upstream.status === 206 ||
        ct.includes('video/mp4') ||
        ct.includes('audio/mp4')
      ) {
        if (segpathParam && INIT_M4S_RE.test(targetUrl) && upstream.body) {
          const buf = new Uint8Array(await upstream.arrayBuffer());
          const patched = patchHev1InitToHvc1(buf);
          const outHeaders = corsHeaders(lock.allowedOrigin, false, {
            'Cache-Control': upstream.headers.get('cache-control') || 'private, max-age=3600',
          });
          copyMediaResponseHeaders(upstream, outHeaders);
          outHeaders['content-type'] = 'video/mp4';
          outHeaders['content-length'] = String(patched.byteLength);
          return new Response(patched, { status: upstream.status, headers: outHeaders });
        }

        const outHeaders = corsHeaders(lock.allowedOrigin, false, {
          'Cache-Control': upstream.headers.get('cache-control') || 'private, max-age=3600',
        });
        copyMediaResponseHeaders(upstream, outHeaders);
        normalizeMediaContentType(targetUrl, outHeaders);
        return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
      }

      // Raw MPD XML rewrite + RAM cache
      if ((looksLikeDashManifestUrl || ct.includes('dash+xml')) && upstream.body) {
        const mpdText = await upstream.text();
        const hasMpd = /<MPD[\s>]/i.test(mpdText);
        if (hasMpd && mpdText.length <= MAX_PLAYLIST_BYTES) {
          setBounded(rawMpdCache, `${targetUrl}|${hParam || ''}`, { text: mpdText, expiresAt: Date.now() + MPD_CACHE_TTL_MS }, 48);
        }
        const responseMpd = hasMpd ? rewriteDashMpd(mpdText, baseSelfProxyUrl) : mpdText;
        return new Response(responseMpd, {
          status: 200,
          headers: corsHeaders(lock.allowedOrigin, false, {
            'Content-Type': hasMpd ? 'application/dash+xml; charset=utf-8' : ct || 'application/xml; charset=utf-8',
            'Cache-Control': 'no-cache, no-store, must-revalidate',
          }),
        });
      }

      const isM3u8 =
        request.method !== 'POST' && (ct.includes('mpegurl') || /\.m3u8(\?|$)/i.test(targetUrl));

      if (isM3u8 && upstream.body) {
        const text = await upstream.text();
        if (!text.trimStart().startsWith('#EXTM3U')) {
          decoyBlocked = true;
          continue;
        }
        if (isCacheablePlaylist(text) && text.length <= MAX_PLAYLIST_BYTES) {
          setBounded(rawPlaylistCache, playlistCacheKey, { text, expiresAt: Date.now() + PLAYLIST_CACHE_TTL_MS }, 96);
        }
        const { rewritten, prefetchChildUrls } = await rewritePlaylist(
          ctx, text, targetUrl, workerBase, forwardHeaders, hParam || '', stParam
        );
        scheduleChildPrefetch(prefetchChildUrls);
        return new Response(rewritten, {
          status: 200,
          headers: corsHeaders(lock.allowedOrigin, false, {
            'Content-Type': 'application/vnd.apple.mpegurl',
            'Cache-Control': 'no-cache, no-store, must-revalidate',
          }),
        });
      }

      if (preferXorA5 && upstream.body) {
        const { stream, strippedBytes, isVtt } = await decodeXorA5Stream(upstream.body);
        const outHeaders = corsHeaders(lock.allowedOrigin, false, {
          'Content-Type': isVtt ? 'text/vtt; charset=utf-8' : 'application/octet-stream',
          'Cache-Control': upstream.headers.get('cache-control') || 'private, max-age=3600',
        });
        const lenRaw = upstream.headers.get('content-length');
        if (lenRaw && Number.isFinite(Number(lenRaw)) && Number(lenRaw) >= strippedBytes) {
          outHeaders['Content-Length'] = String(Number(lenRaw) - strippedBytes);
        }
        return new Response(stream, { status: upstream.status, headers: outHeaders });
      }

      const shouldPeek =
        request.method !== 'POST' &&
        !isApiRelay &&
        upstream.body &&
        (isRangeUrl ||
          targetUrl.includes('playlist') ||
          ct.includes('text/plain') ||
          ct.includes('text/html') ||
          ct.includes('text/css') ||
          ct.includes('javascript') ||
          ct.includes('image/png') ||
          ct.includes('image/jpeg') ||
          ct.includes('image/webp') ||
          ct.includes('image/gif') ||
          ct.includes('audio/ogg') ||
          ct.includes('font/') ||
          ct.includes('woff') ||
          ct.includes('video/') ||
          ct.includes('application/octet-stream') ||
          ct === '');

      if (shouldPeek) {
        const reader = upstream.body.getReader();
        const { chunks, total: initialTotal, ended } = await peekBodyBytes(reader, 192, 512);
        const combined = concatBytes(chunks, initialTotal);
        const headText = dec.decode(combined.subarray(0, 64)).trimStart();
        const headLower = headText.toLowerCase();

        // 1. Disguised HLS playlist
        if (!ct.includes('video/') && headText.startsWith('#EXTM3U')) {
          let total = initialTotal;
          if (!ended) {
            while (true) {
              const next = await reader.read();
              if (next.done) break;
              if (next.value && next.value.byteLength > 0) {
                total += next.value.byteLength;
                if (total > MAX_PLAYLIST_BYTES) {
                  await reader.cancel().catch(() => {});
                  try { reader.releaseLock(); } catch {}
                  return new Response('Playlist too large', { status: 413, headers: corsHeaders(lock.allowedOrigin) });
                }
                chunks.push(next.value);
              }
            }
          }
          try { reader.releaseLock(); } catch {}
          const text = dec.decode(concatBytes(chunks, total));
          if (isCacheablePlaylist(text) && text.length <= MAX_PLAYLIST_BYTES) {
            setBounded(rawPlaylistCache, playlistCacheKey, { text, expiresAt: Date.now() + PLAYLIST_CACHE_TTL_MS }, 96);
          }
          const { rewritten, prefetchChildUrls } = await rewritePlaylist(
            ctx, text, targetUrl, workerBase, forwardHeaders, hParam || '', stParam
          );
          scheduleChildPrefetch(prefetchChildUrls);
          return new Response(rewritten, {
            status: 200,
            headers: corsHeaders(lock.allowedOrigin, false, {
              'Content-Type': 'application/vnd.apple.mpegurl',
              'Cache-Control': 'no-cache, no-store, must-revalidate',
            }),
          });
        }

        // 2. Disguised WebVTT subtitles
        if (!ct.includes('video/') && headText.startsWith('WEBVTT')) {
          const outHeaders = corsHeaders(lock.allowedOrigin, false, {
            'Content-Type': 'text/vtt; charset=utf-8',
            'Cache-Control': upstream.headers.get('cache-control') || 'private, max-age=3600',
          });
          copyMediaResponseHeaders(upstream, outHeaders);
          return new Response(createPrefixedStream(chunks, reader, ended), {
            status: upstream.status,
            headers: outHeaders,
          });
        }

        // 3. PNG wrapper stripping + MP4 / MPEG-TS magic detection + Decoy blocking
        const { isPng, payloadStart, exactTsLength, overrideContentType: pngOverrideCt } = parsePngPayload(combined);
        let overrideContentType = pngOverrideCt;
        const isRiffWebp = isRiffWebpBytes(combined);

        if (!overrideContentType && !isRiffWebp) {
          if (isMp4BoxBytes(combined)) overrideContentType = 'video/mp4';
          else if (isMpegTsBytes(combined)) overrideContentType = 'video/mp2t';
        }

        const isHtmlError =
          !overrideContentType &&
          (headLower.startsWith('<!doctype') || headLower.startsWith('<html')) &&
          (isRangeUrl || ct.includes('image/') || ct.includes('video/'));

        const isDecoy =
          isRiffWebp ||
          isHtmlError ||
          (ct.includes('image/webp') && !overrideContentType) ||
          (isPng && ended && !overrideContentType && combined.byteLength <= 1024);

        if (isDecoy) {
          await reader.cancel().catch(() => {});
          try { reader.releaseLock(); } catch {}
          decoyBlocked = true;
          continue;
        }

        const outHeaders = corsHeaders(lock.allowedOrigin, false, {
          'Content-Type': overrideContentType || ct || 'application/octet-stream',
          'Cache-Control': upstream.headers.get('cache-control') || 'private, max-age=3600',
        });

        if (payloadStart > 0 || exactTsLength !== null) {
          if (exactTsLength !== null) outHeaders['Content-Length'] = String(exactTsLength);
          return new Response(
            createTrimmedStream(combined, reader, ended, payloadStart, exactTsLength),
            { status: upstream.status, headers: outHeaders }
          );
        }

        copyMediaResponseHeaders(upstream, outHeaders);
        return new Response(createPrefixedStream(chunks, reader, ended), {
          status: upstream.status,
          headers: outHeaders,
        });
      }

      const outHeaders = corsHeaders(lock.allowedOrigin, false, {
        'Cache-Control':
          isApiRelay || ct.includes('application/json')
            ? 'no-store'
            : upstream.headers.get('cache-control') || 'private, max-age=3600',
      });
      copyMediaResponseHeaders(upstream, outHeaders);
      return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
    }

    return new Response(decoyBlocked ? 'Upstream decoy blocked' : 'Bad Gateway', {
      status: 502,
      headers: corsHeaders(lock.allowedOrigin, false, {
        'Cache-Control': 'no-store',
        'X-Zxc-Decoy-Blocked': '1',
      }),
    });
  },
};
