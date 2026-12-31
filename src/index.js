const DEFAULT_MASTER_KEY = 'nutflex_eu_master_key_2026_v2';
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36';

const BOT_UA_RE =
  /\b(curl|wget|python-requests|python-urllib|urllib3|python\/|httpx|aiohttp|scrapy|go-http-client|libwww-perl|perl|ruby|php\/|java\/|okhttp|apache-httpclient|axios|node-fetch|undici|got\/|postmanruntime|insomnia|httpie|mechanize|phantomjs|slimerjs|headlesschrome|playwright|puppeteer|selenium|webdriver|cypress|jsdom|happydom|colly|reqwest|restsharp|cfscrape|cloudscraper|zenrows|scrapingbee|apify)\b/i;

const MAX_PLAYLIST_BYTES = 4 * 1024 * 1024;
const PLAYLIST_CACHE_TTL_MS = 45_000;
const REWRITE_BATCH_SIZE = 128;

const enc = new TextEncoder();
const dec = new TextDecoder();

const keyCache = new Map();
const uaTagCache = new Map();
const verifiedGuardCache = new Map();
const verifiedTargetCache = new Map();
const decodedHeaderCache = new Map();
const rawPlaylistCache = new Map();
const inflightPlaylistCache = new Map();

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

function isAppleCoreMediaUa(ua) {
  return /^AppleCoreMedia\/[0-9A-Za-z._-]+\s*\((?:iPhone|iPad|iPod|Macintosh|Apple TV);/i.test(
    (ua || '').trim()
  );
}

async function getCryptoCtx(env) {
  const masterKey = (env.STREAM_SECRET || DEFAULT_MASTER_KEY).trim();
  const guardOverride = (env.API_GUARD_SECRET || '').trim();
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
  const parts = trimmed.split('.');
  if (parts.length !== 6) return false;
  const [ver, expStr, ipTag, uaTag, nonce, sig] = parts;
  if (ver !== 'g1' || !expStr || !ipTag || !uaTag || !nonce || !sig) return false;
  const exp = Number(expStr);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(exp) || exp <= nowSec) return false;

  const isCoreMedia = isAppleCoreMediaUa(ua);
  const expectedUaTag = await getUaTag(ua);
  if (!timingSafeEqualStr(uaTag, expectedUaTag) && !isCoreMedia) return false;

  const cacheKey = `${ctx.keyTag}|${trimmed}|${isCoreMedia ? 'cm' : expectedUaTag}`;
  const cachedExp = verifiedGuardCache.get(cacheKey);
  if (cachedExp && cachedExp > nowSec) {
    return true;
  }

  const payload = `${ver}.${expStr}.${ipTag}.${uaTag}.${nonce}`;
  const expectedSig = toB64Url(
    new Uint8Array(await crypto.subtle.sign('HMAC', ctx.guardHmacKey, enc.encode(`zxc-g|${payload}`)))
  );
  if (!timingSafeEqualStr(sig, expectedSig)) return false;

  setBounded(verifiedGuardCache, cacheKey, Math.min(exp, nowSec + 300), 512);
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
  if (
    clean === '1embed.lol' ||
    clean === 'www.1embed.lol' ||
    clean.endsWith('.1embed.lol') ||
    clean === 'localhost' ||
    clean === '127.0.0.1' ||
    clean === '0.0.0.0' ||
    clean.endsWith('.run.app') ||
    clean.endsWith('.googleusercontent.com') ||
    clean.endsWith('.aistudio.google.com') ||
    clean.endsWith('.google.com')
  ) {
    return true;
  }
  const extra = (env?.ALLOWED_HOSTS || '').trim();
  if (!extra) return false;
  for (const entry of extra.split(/[\s,]+/)) {
    const h = stripPort(entry).replace(/^\*\.?/, '').replace(/^\.+/, '');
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
  const allowUa =
    isAppleCoreMediaUa(ua) ||
    (ua.length >= 20 && /^(Mozilla\/5\.0|Opera\/)/i.test(ua));
  if (!allowUa || BOT_UA_RE.test(ua)) {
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

  if (
    originHost &&
    refererHost &&
    originHost !== refererHost &&
    !(isAllowedHost(originHost, env) && isAllowedHost(refererHost, env))
  ) {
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
    'Access-Control-Allow-Headers': 'Range, Content-Type, x-zxc-guard',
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
          64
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
  let rbParam = null;
  try {
    rbParam = new URL(baseUrl).searchParams.get('_rb');
  } catch {}

  const encH =
    hParamExisting ||
    (Object.keys(forwardHeaders).length > 0
      ? await obfuscateString(ctx, JSON.stringify(forwardHeaders))
      : '');
  const hSuffix = encH ? `&h=${encH}` : '';
  const stSuffix = stParam ? `&st=${encodeURIComponent(stParam)}` : '';

  const makeProxyUrl = async (targetUrl, inlineText = '') => {
    const d = await obfuscateString(ctx, targetUrl);
    const sig = await signToken(ctx, d);
    let url = `${workerBase}?d=${d}&sig=${sig}${hSuffix}`;
    if (inlineText) {
      const m = await obfuscateString(ctx, inlineText);
      const msig = await signToken(ctx, m);
      url += `&m=${encodeURIComponent(m)}&msig=${encodeURIComponent(msig)}`;
    }
    if (stSuffix) url += stSuffix;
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
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith('#EXT-X-STREAM-INF:')) {
        const bwMatch = trimmed.match(/BANDWIDTH=(\d+)/i);
        pendingBandwidth = bwMatch ? parseInt(bwMatch[1], 10) || 0 : 0;
        continue;
      }
      if (trimmed.startsWith('#EXT-X-MEDIA:')) {
        const isAudio = /TYPE=AUDIO/i.test(trimmed);
        const match = trimmed.match(/URI="([^"]+)"/);
        if (isAudio && match && !/^(?:data:|blob:)/i.test(match[1].trim())) {
          try {
            const resolvedAudio = resolveUpstream(match[1]);
            if (!firstAudioUrl) firstAudioUrl = resolvedAudio;
            if (/DEFAULT=YES/i.test(trimmed) && !defaultAudioUrl) defaultAudioUrl = resolvedAudio;
          } catch {}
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
          const proxyUrl = await makeProxyUrl(baseUrl, decodedChild);
          return trimmed.replace(/URI="([^"]+)"/, `URI="${proxyUrl}"`);
        }
        return line;
      }
      try {
        const proxyUrl = await makeProxyUrl(resolveUpstream(uriMatch));
        return trimmed.replace(/URI="([^"]+)"/, `URI="${proxyUrl}"`);
      } catch {
        return line;
      }
    }

    if (trimmed.startsWith('#')) return line;

    if (/^(?:data:|blob:)/i.test(trimmed)) {
      const decodedChild = decodeDataM3u8Uri(trimmed);
      return decodedChild ? await makeProxyUrl(baseUrl, decodedChild) : line;
    }

    try {
      return await makeProxyUrl(resolveUpstream(trimmed));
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

  return { rewritten: out.join('\n'), prefetchChildUrls };
}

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
  return [
    'ftyp', 'styp', 'moov', 'moof', 'sidx', 'emsg',
    'free', 'mdat', 'prft', 'uuid', 'trak',
  ].includes(box);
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

function stripOriginHeader(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'origin') continue;
    out[k] = v;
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
      return Response.json(
        { error: 'Forbidden', code: 'FORBIDDEN' },
        { status: 403, headers: corsHeaders(lock.allowedOrigin) }
      );
    }

    const ctx = await getCryptoCtx(env);
    const sp = reqUrl.searchParams;
    const stParam = sp.get('st');
    const guardToken = request.headers.get('x-zxc-guard') || stParam;
    const effectiveStParam = stParam || guardToken;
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
        return Response.json(
          { error: 'Invalid target URL' },
          { status: 400, headers: corsHeaders(lock.allowedOrigin) }
        );
      }
      setBounded(verifiedTargetCache, targetCacheKey, targetUrl, 2000);
    }

    const upstreamHeaders = { 'User-Agent': DEFAULT_UA };
    const hParam = sp.get('h');
    if (hParam) {
      const hCacheKey = `${ctx.keyTag}|${hParam}`;
      let parsedHeaders = decodedHeaderCache.get(hCacheKey);
      if (!parsedHeaders) {
        const rawH = await deobfuscateString(ctx, hParam);
        if (rawH) {
          try {
            const parsed = JSON.parse(rawH);
            if (parsed && typeof parsed === 'object') {
              parsedHeaders = parsed;
              setBounded(decodedHeaderCache, hCacheKey, parsedHeaders, 256);
            }
          } catch {}
        }
      }
      if (parsedHeaders) {
        Object.assign(upstreamHeaders, parsedHeaders);
      }
    }

    const preferXorA5 =
      (upstreamHeaders['x-zxc-xor'] || upstreamHeaders['X-Zxc-Xor'] || '').toLowerCase() === 'a5';
    const cleanHeaders = {};
    for (const [k, v] of Object.entries(upstreamHeaders)) {
      const lk = k.toLowerCase();
      if (lk === 'x-zxc-h2' || lk === 'x-zxc-xor') continue;
      cleanHeaders[k] = v;
    }

    if (request.method === 'POST') {
      const reqCt = request.headers.get('content-type');
      if (reqCt && !cleanHeaders['Content-Type'] && !cleanHeaders['content-type']) {
        cleanHeaders['Content-Type'] = reqCt;
      }
    }

    const baseHeadersNoRange = { ...cleanHeaders };
    delete baseHeadersNoRange.Range;
    delete baseHeadersNoRange.range;

    const range = request.headers.get('range');
    if (range) cleanHeaders.Range = range;

    const forwardHeaders = {
      ...baseHeadersNoRange,
      ...(preferXorA5 ? { 'x-zxc-xor': 'a5' } : {}),
    };
    const workerBase = `${reqUrl.origin}/v`;

    const scheduleChildPrefetch = (childUrls) => {
      if (!execCtx?.waitUntil || !childUrls || childUrls.length === 0) return;
      for (const childUrl of childUrls) {
        if (!isSafeUpstreamUrl(childUrl)) continue;
        const childCacheKey = `${childUrl}|${hParam || ''}`;
        const existing = rawPlaylistCache.get(childCacheKey);
        if ((existing && existing.expiresAt > Date.now()) || inflightPlaylistCache.has(childCacheKey)) {
          continue;
        }
        execCtx.waitUntil(fetchAndCachePlaylist(childUrl, childCacheKey, baseHeadersNoRange));
      }
    };

    const mParam = sp.get('m');
    const mSig = sp.get('msig');
    if (request.method !== 'POST' && mParam && mSig && (await verifySignature(ctx, mParam, mSig))) {
      const inlineManifest = await deobfuscateString(ctx, mParam);
      if (inlineManifest && inlineManifest.trimStart().startsWith('#EXTM3U')) {
        const { rewritten, prefetchChildUrls } = await rewritePlaylist(
          ctx,
          inlineManifest,
          targetUrl,
          workerBase,
          forwardHeaders,
          hParam || '',
          effectiveStParam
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
    const looksLikePlaylist =
      /\.m3u8(\?|$)/i.test(targetUrl) ||
      /\/playlist(?:\.(?:m3u8|txt|jpg|jpeg|png|webp))?(\?|$)/i.test(targetUrl);
    const isApiRelay =
      request.method === 'POST' ||
      targetUrl.includes('/backend/') ||
      targetUrl.includes('/servers/');

    const playlistCacheKey = `${targetUrl}|${hParam || ''}`;
    if (request.method === 'GET' && !range && (looksLikePlaylist || isRangeUrl)) {
      const cachedPlaylist = rawPlaylistCache.get(playlistCacheKey);
      if (cachedPlaylist && cachedPlaylist.expiresAt > Date.now()) {
        const { rewritten, prefetchChildUrls } = await rewritePlaylist(
          ctx,
          cachedPlaylist.text,
          targetUrl,
          workerBase,
          forwardHeaders,
          hParam || '',
          effectiveStParam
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

    if (!looksLikePlaylist && !isApiRelay) {
      if (!cleanHeaders['Accept-Encoding'] && !cleanHeaders['accept-encoding']) {
        cleanHeaders['Accept-Encoding'] = 'identity';
      }
      if (!cleanHeaders['Accept'] && !cleanHeaders['accept']) {
        cleanHeaders['Accept'] =
          'video/mp2t, video/*, image/png, image/jpeg, application/octet-stream;q=0.9, */*;q=0.5';
      }
    }

    const reqBody = request.method === 'POST' ? await request.arrayBuffer() : undefined;
    const maxAttempts = 2;
    let decoyBlocked = false;
    let nextHeadersOverride = null;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const baseAttemptHeaders = nextHeadersOverride || cleanHeaders;
      nextHeadersOverride = null;
      const attemptHeaders =
        attempt === 0
          ? baseAttemptHeaders
          : { ...baseAttemptHeaders, 'Cache-Control': 'no-cache', Pragma: 'no-cache' };

      const upstream = await fetch(targetUrl, {
        method: request.method,
        headers: attemptHeaders,
        ...(reqBody !== undefined ? { body: reqBody } : {}),
        redirect: 'follow',
        cf: looksLikePlaylist || isApiRelay || isRangeUrl ? undefined : { cacheTtl: 0 },
      });

      if ((upstream.status === 403 || upstream.status === 401) && attempt + 1 < maxAttempts) {
        await upstream.body?.cancel().catch(() => {});
        nextHeadersOverride = stripOriginHeader(cleanHeaders);
        continue;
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
        for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
          const val = upstream.headers.get(h);
          if (val) outHeaders[h] = val;
        }
        return new Response(null, { status: upstream.status, headers: outHeaders });
      }

      const ct = (upstream.headers.get('content-type') || '').toLowerCase();
      const isM3u8 =
        request.method !== 'POST' && (ct.includes('mpegurl') || /\.m3u8(\?|$)/i.test(targetUrl));

      if (isM3u8 && upstream.body) {
        const text = await upstream.text();
        if (!text.trimStart().startsWith('#EXTM3U')) {
          decoyBlocked = true;
          continue;
        }
        if (isCacheablePlaylist(text) && text.length <= MAX_PLAYLIST_BYTES) {
          setBounded(
            rawPlaylistCache,
            playlistCacheKey,
            { text, expiresAt: Date.now() + PLAYLIST_CACHE_TTL_MS },
            64
          );
        }
        const { rewritten, prefetchChildUrls } = await rewritePlaylist(
          ctx,
          text,
          targetUrl,
          workerBase,
          forwardHeaders,
          hParam || '',
          effectiveStParam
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
                  return new Response('Playlist too large', {
                    status: 413,
                    headers: corsHeaders(lock.allowedOrigin),
                  });
                }
                chunks.push(next.value);
              }
            }
          }
          try { reader.releaseLock(); } catch {}
          const text = dec.decode(concatBytes(chunks, total));
          if (isCacheablePlaylist(text) && text.length <= MAX_PLAYLIST_BYTES) {
            setBounded(
              rawPlaylistCache,
              playlistCacheKey,
              { text, expiresAt: Date.now() + PLAYLIST_CACHE_TTL_MS },
              64
            );
          }
          const { rewritten, prefetchChildUrls } = await rewritePlaylist(
            ctx,
            text,
            targetUrl,
            workerBase,
            forwardHeaders,
            hParam || '',
            effectiveStParam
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

        if (!ct.includes('video/') && headText.startsWith('WEBVTT')) {
          const outHeaders = corsHeaders(lock.allowedOrigin, false, {
            'Content-Type': 'text/vtt; charset=utf-8',
            'Cache-Control': upstream.headers.get('cache-control') || 'private, max-age=3600',
          });
          for (const h of ['content-length', 'content-range', 'accept-ranges']) {
            const val = upstream.headers.get(h);
            if (val) outHeaders[h] = val;
          }
          return new Response(createPrefixedStream(chunks, reader, ended), {
            status: upstream.status,
            headers: outHeaders,
          });
        }

        const { isPng, payloadStart, exactTsLength, overrideContentType: pngOverrideCt } =
          parsePngPayload(combined);
        let overrideContentType = pngOverrideCt;
        const isRiffWebp = isRiffWebpBytes(combined);

        if (!overrideContentType && !isRiffWebp) {
          if (isMp4BoxBytes(combined)) {
            overrideContentType = 'video/mp4';
          } else if (isMpegTsBytes(combined)) {
            overrideContentType = 'video/mp2t';
          }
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
          if (exactTsLength !== null) {
            outHeaders['Content-Length'] = String(exactTsLength);
          }
          return new Response(
            createTrimmedStream(combined, reader, ended, payloadStart, exactTsLength),
            { status: upstream.status, headers: outHeaders }
          );
        }

        for (const h of ['content-length', 'content-range', 'accept-ranges']) {
          const val = upstream.headers.get(h);
          if (val) outHeaders[h] = val;
        }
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
      for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
        const val = upstream.headers.get(h);
        if (val) outHeaders[h] = val;
      }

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
