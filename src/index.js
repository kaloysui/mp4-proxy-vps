const DEFAULT_MASTER_KEY = 'nutflex_eu_master_key_2026_v2';
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36';

const BOT_UA_RE =
  /\b(curl|wget|python-requests|python-urllib|urllib3|python\/|httpx|aiohttp|scrapy|go-http-client|libwww-perl|perl|ruby|php\/|java\/|okhttp|apache-httpclient|axios|node-fetch|undici|got\/|postmanruntime|insomnia|httpie|mechanize|phantomjs|slimerjs|headlesschrome|playwright|puppeteer|selenium|webdriver|cypress|jsdom|happydom|colly|reqwest|restsharp|cfscrape|cloudscraper|zenrows|scrapingbee|apify)\b/i;

const enc = new TextEncoder();
const dec = new TextDecoder();
const keyCache = new Map();
const tokenDecodeCache = new Map();
const obfTokenCache = new Map();
const rawPlaylistCache = new Map();

const MAX_TOKEN_CACHE = 2000;
const MAX_PLAYLIST_CACHE = 400;
const PLAYLIST_CACHE_TTL_MS = 5 * 60 * 1000;

function setBoundedCache(map, key, val, maxEntries) {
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

  const mkHash = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(`nfx-mk|${masterKey}`)));
  const keyTag = toB64Url(mkHash).slice(0, 12);

  const aesRaw = await crypto.subtle.digest('SHA-256', enc.encode(`nfx-perm-enc|${masterKey}`));
  const aesKey = await crypto.subtle.importKey('raw', aesRaw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);

  const hmacRaw = await crypto.subtle.digest('SHA-256', enc.encode(`nfx-perm-hmac|${masterKey}`));
  const hmacKey = await crypto.subtle.importKey('raw', hmacRaw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);

  let guardSecret = guardOverride;
  if (!guardSecret) {
    const mkHmacKey = await crypto.subtle.importKey(
      'raw',
      enc.encode(masterKey),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const derived = new Uint8Array(await crypto.subtle.sign('HMAC', mkHmacKey, enc.encode('zxc-api-guard-v1')));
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
  keyCache.set(cacheId, ctx);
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
  const cacheKey = `${ctx.keyTag}|${value}`;
  const cached = obfTokenCache.get(cacheKey);
  if (cached) return cached;

  // Deterministic SIV-style IV + nonce so identical URLs keep identical proxy tokens (enables HTTP/edge cache hits)
  const sivDigest = new Uint8Array(
    await crypto.subtle.sign('HMAC', ctx.hmacKey, enc.encode(`siv|${value}`))
  );
  const iv = sivDigest.subarray(0, 12);
  const payload = JSON.stringify({
    u: value,
    mk: ctx.keyTag,
    n: toB64Url(sivDigest.subarray(12, 16)),
  });
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, ctx.aesKey, enc.encode(payload))
  );
  const ctLen = encrypted.length - 16;
  const packed = new Uint8Array(12 + 16 + ctLen);
  packed.set(iv, 0);
  packed.set(encrypted.subarray(ctLen), 12);
  packed.set(encrypted.subarray(0, ctLen), 28);
  const token = `v3.${toB64Url(packed)}`;
  setBoundedCache(obfTokenCache, cacheKey, token, MAX_TOKEN_CACHE);
  return token;
}

async function deobfuscateString(ctx, token) {
  if (!token || !token.startsWith('v3.')) return '';
  const cacheKey = `${ctx.keyTag}|${token}`;
  const cached = tokenDecodeCache.get(cacheKey);
  if (cached !== undefined) return cached;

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
    setBoundedCache(tokenDecodeCache, cacheKey, parsed.u, MAX_TOKEN_CACHE);
    return parsed.u;
  } catch {
    return '';
  }
}

async function verifyGuardToken(ctx, token, ua) {
  if (!token || typeof token !== 'string') return false;
  const parts = token.trim().split('.');
  if (parts.length !== 6) return false;
  const [ver, expStr, ipTag, uaTag, nonce, sig] = parts;
  if (ver !== 'g1' || !expStr || !ipTag || !uaTag || !nonce || !sig) return false;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp <= Math.floor(Date.now() / 1000)) return false;

  const uaHash = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(ua || 'unknown-ua')));
  const expectedUaTag = toB64Url(uaHash).slice(0, 8);
  if (!timingSafeEqualStr(uaTag, expectedUaTag)) return false;

  const payload = `${ver}.${expStr}.${ipTag}.${uaTag}.${nonce}`;
  const expectedSig = toB64Url(
    new Uint8Array(await crypto.subtle.sign('HMAC', ctx.guardHmacKey, enc.encode(`zxc-g|${payload}`)))
  );
  return timingSafeEqualStr(sig, expectedSig);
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

function isAllowedHost(hostname) {
  const clean = stripPort(hostname);
  if (!clean) return false;
  return clean === '1embed.lol' || clean === 'www.1embed.lol' || clean.endsWith('.1embed.lol');
}

function verifyOriginLock(request) {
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
  if (!candidate || !isAllowedHost(candidate)) {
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

function isCacheablePlaylistText(text) {
  return text.includes('#EXT-X-ENDLIST') || text.includes('#EXT-X-STREAM-INF');
}

async function rewritePlaylist(ctx, text, baseUrl, workerBase, forwardHeaders, stParam) {
  let rbParam = null;
  try {
    rbParam = new URL(baseUrl).searchParams.get('_rb');
  } catch {}

  const encH = Object.keys(forwardHeaders).length > 0 ? await obfuscateString(ctx, JSON.stringify(forwardHeaders)) : '';

  const makeProxyUrl = async (targetUrl, inlineText = '') => {
    const d = await obfuscateString(ctx, targetUrl);
    const sig = await signToken(ctx, d);
    let url = `${workerBase}?d=${d}&sig=${sig}`;
    if (encH) url += `&h=${encH}`;
    if (inlineText) {
      const m = await obfuscateString(ctx, inlineText);
      const msig = await signToken(ctx, m);
      url += `&m=${encodeURIComponent(m)}&msig=${encodeURIComponent(msig)}`;
    }
    if (stParam) url += `&st=${encodeURIComponent(stParam)}`;
    return url;
  };

  const resolveUpstream = (rawRef) => {
    const resolved = new URL(rawRef, baseUrl);
    if (rbParam && !resolved.searchParams.has('_rb')) resolved.searchParams.set('_rb', rbParam);
    return resolved.href;
  };

  const lines = text.split('\n');
  const out = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      out.push(line);
      continue;
    }

    if (
      trimmed.startsWith('#EXT-X-KEY:') ||
      trimmed.startsWith('#EXT-X-MAP:') ||
      trimmed.startsWith('#EXT-X-MEDIA:')
    ) {
      const match = trimmed.match(/URI="([^"]+)"/);
      if (!match) {
        out.push(line);
        continue;
      }
      const uriMatch = match[1];
      const cleanUri = uriMatch.trim();
      if (/^(?:data:|blob:)/i.test(cleanUri)) {
        const decodedChild = decodeDataM3u8Uri(cleanUri);
        if (decodedChild) {
          const proxyUrl = await makeProxyUrl(baseUrl, decodedChild);
          out.push(trimmed.replace(/URI="([^"]+)"/, `URI="${proxyUrl}"`));
          continue;
        }
        out.push(line);
        continue;
      }
      try {
        const proxyUrl = await makeProxyUrl(resolveUpstream(uriMatch));
        out.push(trimmed.replace(/URI="([^"]+)"/, `URI="${proxyUrl}"`));
      } catch {
        out.push(line);
      }
      continue;
    }

    if (trimmed.startsWith('#')) {
      out.push(line);
      continue;
    }

    if (/^(?:data:|blob:)/i.test(trimmed)) {
      const decodedChild = decodeDataM3u8Uri(trimmed);
      out.push(decodedChild ? await makeProxyUrl(baseUrl, decodedChild) : line);
      continue;
    }

    try {
      out.push(await makeProxyUrl(resolveUpstream(trimmed)));
    } catch {
      out.push(line);
    }
  }

  return out.join('\n');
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

function xorInPlace(chunk) {
  for (let i = 0; i < chunk.byteLength; i++) chunk[i] ^= 0xa5;
  return chunk;
}

async function decodeXorA5Stream(body) {
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  let pngOffset = null;
  let ended = false;

  while (total < 256 * 1024) {
    const { done, value } = await reader.read();
    if (done) {
      ended = true;
      break;
    }
    if (!value || value.byteLength === 0) continue;
    chunks.push(value);
    total += value.byteLength;
    const merged = concatBytes(chunks, total);
    if (merged.byteLength >= 8) {
      const found = findPngEndOffset(merged);
      if (found !== null) {
        pngOffset = found;
        if (found === 0 || merged.byteLength > found) break;
      }
    }
  }

  const combined = concatBytes(chunks, total);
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
          reader.releaseLock();
          controller.close();
        }
        return;
      }
      const { done, value } = await reader.read();
      if (done) {
        reader.releaseLock();
        controller.close();
        return;
      }
      if (value && value.byteLength > 0) controller.enqueue(xorInPlace(new Uint8Array(value)));
    },
    async cancel() {
      try { await reader.cancel(); } catch {}
    },
  });

  return { stream, strippedBytes, isVtt };
}

async function inspectImageSegment(body) {
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  let ended = false;

  const first = await reader.read();
  if (first.done || !first.value) {
    ended = true;
  } else {
    chunks.push(first.value);
    total += first.value.byteLength;
    if (
      total < 128 &&
      first.value.byteLength >= 4 &&
      first.value[0] === 0x89 && first.value[1] === 0x50 && first.value[2] === 0x4e && first.value[3] === 0x47
    ) {
      while (total < 128) {
        const next = await reader.read();
        if (next.done) { ended = true; break; }
        if (!next.value || next.value.byteLength === 0) continue;
        chunks.push(next.value);
        total += next.value.byteLength;
      }
    }
  }

  const combined = concatBytes(chunks, total);
  let payloadStart = 0;
  let exactTsLength = null;
  let overrideContentType = null;

  if (
    combined.byteLength >= 8 &&
    combined[0] === 0x89 && combined[1] === 0x50 && combined[2] === 0x4e && combined[3] === 0x47
  ) {
    const view = new DataView(combined.buffer, combined.byteOffset, combined.byteLength);
    let pos = 8;
    while (pos + 12 <= combined.byteLength) {
      const len = view.getUint32(pos, false);
      const isTsDa = combined[pos + 4] === 0x74 && combined[pos + 5] === 0x73 && combined[pos + 6] === 0x44 && combined[pos + 7] === 0x61;
      const isIend = combined[pos + 4] === 0x49 && combined[pos + 5] === 0x45 && combined[pos + 6] === 0x4e && combined[pos + 7] === 0x44;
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

  if (!overrideContentType && combined.byteLength >= 8) {
    const box = String.fromCharCode(combined[4], combined[5], combined[6], combined[7]);
    if (['ftyp', 'styp', 'moov', 'moof', 'sidx', 'emsg', 'free', 'mdat'].includes(box)) {
      overrideContentType = 'video/mp4';
    } else if (combined[0] === 0x47 && (combined.byteLength < 189 || combined[188] === 0x47)) {
      overrideContentType = 'video/mp2t';
    }
  }

  const firstSlice =
    exactTsLength !== null
      ? combined.subarray(payloadStart, Math.min(combined.byteLength, payloadStart + exactTsLength))
      : combined.subarray(payloadStart);
  let remaining = exactTsLength !== null ? Math.max(0, exactTsLength - firstSlice.byteLength) : Infinity;
  let sentFirst = false;

  const stream = new ReadableStream({
    async pull(controller) {
      if (!sentFirst) {
        sentFirst = true;
        if (firstSlice.byteLength > 0) controller.enqueue(firstSlice);
        if (ended || remaining === 0) {
          if (remaining === 0 && !ended) await reader.cancel().catch(() => {});
          reader.releaseLock();
          controller.close();
        }
        return;
      }
      const { done, value } = await reader.read();
      if (done) { reader.releaseLock(); controller.close(); return; }
      if (value && value.byteLength > 0) {
        if (Number.isFinite(remaining)) {
          const take = Math.min(value.byteLength, remaining);
          if (take > 0) {
            controller.enqueue(take === value.byteLength ? value : value.subarray(0, take));
            remaining -= take;
          }
          if (remaining <= 0) {
            await reader.cancel().catch(() => {});
            reader.releaseLock();
            controller.close();
          }
        } else {
          controller.enqueue(value);
        }
      }
    },
    async cancel() {
      try { await reader.cancel(); } catch {}
    },
  });

  return { stream, overrideContentType, exactContentLength: exactTsLength };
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
  async fetch(request, env) {
    const reqUrl = new URL(request.url);
    if (reqUrl.pathname !== '/v' && reqUrl.pathname !== '/') {
      return new Response('Not Found', { status: 404 });
    }

    const lock = verifyOriginLock(request);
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
    if (!d || !sig || !(await verifySignature(ctx, d, sig))) {
      return Response.json(
        { error: 'Forbidden', code: 'FORBIDDEN' },
        { status: 403, headers: corsHeaders(lock.allowedOrigin) }
      );
    }

    const targetUrl = await deobfuscateString(ctx, d);
    if (!targetUrl || !isSafeUpstreamUrl(targetUrl)) {
      return Response.json({ error: 'Invalid target URL' }, { status: 400 });
    }

    let upstreamHeaders = { 'User-Agent': DEFAULT_UA };
    const hParam = sp.get('h');
    if (hParam) {
      const rawH = await deobfuscateString(ctx, hParam);
      if (rawH) {
        try {
          const parsed = JSON.parse(rawH);
          if (parsed && typeof parsed === 'object') upstreamHeaders = { ...upstreamHeaders, ...parsed };
        } catch {}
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

    const mParam = sp.get('m');
    const mSig = sp.get('msig');
    if (request.method !== 'POST' && mParam && mSig && (await verifySignature(ctx, mParam, mSig))) {
      const inlineManifest = await deobfuscateString(ctx, mParam);
      if (inlineManifest && inlineManifest.trimStart().startsWith('#EXTM3U')) {
        const rewritten = await rewritePlaylist(ctx, inlineManifest, targetUrl, workerBase, forwardHeaders, stParam);
        const cacheHeader = isCacheablePlaylistText(inlineManifest)
          ? 'private, max-age=300'
          : 'no-cache, no-store, must-revalidate';
        return new Response(request.method === 'HEAD' ? null : rewritten, {
          status: 200,
          headers: corsHeaders(lock.allowedOrigin, false, {
            'Content-Type': 'application/vnd.apple.mpegurl',
            'Cache-Control': cacheHeader,
          }),
        });
      }
    }

    const looksLikePlaylist =
      /\.m3u8(\?|$)/i.test(targetUrl) ||
      /\/playlist(?:\.(?:m3u8|txt|jpg|jpeg|png|webp))?(\?|$)/i.test(targetUrl);
    const isApiRelay =
      request.method === 'POST' ||
      targetUrl.includes('/backend/') ||
      targetUrl.includes('/servers/');

    // Fast isolate cache hit for VOD/Master playlists (skips upstream fetch completely)
    const plCacheKey = `${targetUrl}|${hParam || ''}`;
    if (request.method === 'GET' && !range && looksLikePlaylist && !isApiRelay) {
      const cachedPl = rawPlaylistCache.get(plCacheKey);
      if (cachedPl && cachedPl.expiresAt > Date.now()) {
        const rewritten = await rewritePlaylist(ctx, cachedPl.text, targetUrl, workerBase, forwardHeaders, stParam);
        return new Response(rewritten, {
          status: 200,
          headers: corsHeaders(lock.allowedOrigin, false, {
            'Content-Type': 'application/vnd.apple.mpegurl',
            'Cache-Control': 'private, max-age=300',
          }),
        });
      }
      if (cachedPl) rawPlaylistCache.delete(plCacheKey);
    }

    if (!looksLikePlaylist && !isApiRelay && !cleanHeaders['Accept-Encoding'] && !cleanHeaders['accept-encoding']) {
      cleanHeaders['Accept-Encoding'] = 'identity';
    }

    const reqBody = request.method === 'POST' ? await request.arrayBuffer() : undefined;

    const upstream = await fetch(targetUrl, {
      method: request.method,
      headers: cleanHeaders,
      ...(reqBody !== undefined ? { body: reqBody } : {}),
      redirect: 'follow',
      cf: isApiRelay
        ? undefined
        : { cacheTtl: looksLikePlaylist ? 300 : 7200, cacheEverything: true },
    });

    if (upstream.status >= 400 && upstream.status !== 206) {
      return new Response(`Upstream error: ${upstream.status}`, {
        status: upstream.status,
        headers: corsHeaders(lock.allowedOrigin),
      });
    }

    if (request.method === 'HEAD') {
      const outHeaders = corsHeaders(lock.allowedOrigin);
      for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
        const val = upstream.headers.get(h);
        if (val) outHeaders[h] = val;
      }
      return new Response(null, { status: upstream.status, headers: outHeaders });
    }

    const ct = (upstream.headers.get('content-type') || '').toLowerCase();
    const isM3u8 = request.method !== 'POST' && (ct.includes('mpegurl') || /\.m3u8(\?|$)/i.test(targetUrl));

    if (isM3u8 && upstream.body) {
      const text = await upstream.text();
      const cacheablePl = isCacheablePlaylistText(text);
      if (cacheablePl && !range) {
        setBoundedCache(rawPlaylistCache, plCacheKey, {
          text,
          expiresAt: Date.now() + PLAYLIST_CACHE_TTL_MS,
        }, MAX_PLAYLIST_CACHE);
      }
      const rewritten = await rewritePlaylist(ctx, text, targetUrl, workerBase, forwardHeaders, stParam);
      return new Response(rewritten, {
        status: 200,
        headers: corsHeaders(lock.allowedOrigin, false, {
          'Content-Type': 'application/vnd.apple.mpegurl',
          'Cache-Control': cacheablePl ? 'private, max-age=300' : 'no-cache, no-store, must-revalidate',
        }),
      });
    }

    if (
      request.method !== 'POST' &&
      (ct.includes('text/plain') || ct.includes('javascript') || targetUrl.includes('playlist')) &&
      upstream.body
    ) {
      const buf = new Uint8Array(await upstream.arrayBuffer());
      const head = dec.decode(buf.subarray(0, 64)).trimStart();
      if (head.startsWith('#EXTM3U')) {
        const text = dec.decode(buf);
        const cacheablePl = isCacheablePlaylistText(text);
        if (cacheablePl && !range) {
          setBoundedCache(rawPlaylistCache, plCacheKey, {
            text,
            expiresAt: Date.now() + PLAYLIST_CACHE_TTL_MS,
          }, MAX_PLAYLIST_CACHE);
        }
        const rewritten = await rewritePlaylist(
          ctx,
          text,
          targetUrl,
          workerBase,
          forwardHeaders,
          stParam
        );
        return new Response(rewritten, {
          status: 200,
          headers: corsHeaders(lock.allowedOrigin, false, {
            'Content-Type': 'application/vnd.apple.mpegurl',
            'Cache-Control': cacheablePl ? 'private, max-age=300' : 'no-cache, no-store, must-revalidate',
          }),
        });
      }
      return new Response(buf, {
        status: upstream.status,
        headers: corsHeaders(lock.allowedOrigin, false, {
          'Content-Type': upstream.headers.get('content-type') || 'application/octet-stream',
          'Cache-Control': 'private, max-age=7200',
        }),
      });
    }

    if (preferXorA5 && upstream.body) {
      const { stream, strippedBytes, isVtt } = await decodeXorA5Stream(upstream.body);
      const outHeaders = corsHeaders(lock.allowedOrigin, false, {
        'Content-Type': isVtt ? 'text/vtt; charset=utf-8' : 'application/octet-stream',
        'Cache-Control': 'private, max-age=7200',
      });
      const lenRaw = upstream.headers.get('content-length');
      if (lenRaw && Number.isFinite(Number(lenRaw)) && Number(lenRaw) >= strippedBytes) {
        outHeaders['Content-Length'] = String(Number(lenRaw) - strippedBytes);
      }
      return new Response(stream, { status: upstream.status, headers: outHeaders });
    }

    if (!preferXorA5 && upstream.body && (ct.includes('image/png') || ct.includes('image/jpeg'))) {
      const { stream, overrideContentType, exactContentLength } = await inspectImageSegment(upstream.body);
      if (overrideContentType) {
        const outHeaders = corsHeaders(lock.allowedOrigin, false, {
          'Content-Type': overrideContentType,
          'Cache-Control': 'private, max-age=7200',
        });
        if (exactContentLength !== null) outHeaders['Content-Length'] = String(exactContentLength);
        return new Response(stream, { status: upstream.status, headers: outHeaders });
      }
      return new Response(stream, {
        status: upstream.status,
        headers: corsHeaders(lock.allowedOrigin, false, {
          'Content-Type': ct || 'application/octet-stream',
          'Cache-Control': 'private, max-age=7200',
        }),
      });
    }

    const outHeaders = corsHeaders(lock.allowedOrigin, false, {
      'Cache-Control':
        isApiRelay || ct.includes('application/json')
          ? 'no-store'
          : 'private, max-age=7200',
    });
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      const val = upstream.headers.get(h);
      if (val) outHeaders[h] = val;
    }

    return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
  },
};
