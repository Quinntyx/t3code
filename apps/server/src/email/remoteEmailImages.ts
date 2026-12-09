// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalTimersInEffect:off -- Pinned-DNS SSRF-safe remote image fetching requires Node http/https custom lookup sockets and an overall abort timer.
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export type SupportedMcpImageMimeType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

export interface FetchedEmailImage {
  readonly data: Uint8Array;
  readonly mimeType: SupportedMcpImageMimeType;
  readonly sizeBytes: number;
}

export interface ExtractedHtmlImage {
  readonly url: string;
  readonly alt?: string;
}

export interface ExtractedHtmlImagesResult {
  readonly listed: ReadonlyArray<ExtractedHtmlImage>;
  readonly allByUrl: ReadonlyMap<string, ExtractedHtmlImage>;
  readonly truncated: boolean;
}

export interface SharedByteBudget {
  readonly reserve: (bytes: number) => boolean;
  readonly release: (bytes: number) => void;
}

export function createSharedByteBudget(maxBytes: number): SharedByteBudget {
  let used = 0;
  return {
    reserve: (bytes) => {
      if (bytes < 0 || used + bytes > maxBytes) return false;
      used += bytes;
      return true;
    },
    release: (bytes) => {
      if (bytes > 0) {
        used = Math.max(0, used - bytes);
      }
    },
  };
}

export interface FetchRemoteImageOptions {
  readonly budget?: SharedByteBudget;
  readonly timeoutMs?: number;
  /** Test-only override for local loopback HTTP server tests. Never set in production. */
  readonly allowUnsafeForTest?: boolean;
  /** Test-only override for custom DNS lookup records. */
  readonly lookupForTest?: (
    hostname: string,
  ) => Promise<ReadonlyArray<{ readonly address: string; readonly family: 4 | 6 }>>;
  /** Test-only override for Node `autoSelectFamily` socket behavior. */
  readonly autoSelectFamily?: boolean;
}

export const MAX_MCP_EMAIL_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_REMOTE_EMAIL_IMAGES_LISTED = 20;
const MAX_REMOTE_EMAIL_IMAGES_SCANNED = 500;
export const MAX_REMOTE_EMAIL_IMAGES_LOADED = 5;
export const MAX_REMOTE_EMAIL_IMAGES_TOTAL_BYTES = 12 * 1024 * 1024;
const REMOTE_IMAGE_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;

/** Optional injectable fetcher for deterministic tests (defaults to `fetchSafeRemoteImage`). */
export class RemoteEmailImageFetcher extends Context.Service<
  RemoteEmailImageFetcher,
  {
    readonly fetchImage: (
      url: string,
      options?: Pick<FetchRemoteImageOptions, "budget">,
    ) => Effect.Effect<FetchedEmailImage, string>;
  }
>()("t3/email/remoteEmailImages/RemoteEmailImageFetcher") {}

/** Sniffs magic bytes to verify a supported vision-safe raster image (rejects SVG, HTML, scripts). */
export function detectRasterImageMime(bytes: Uint8Array): SupportedMcpImageMimeType | null {
  if (bytes.byteLength < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  // GIF87a / GIF89a
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  // RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  );
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  );
}

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) | bytes[offset + 1]!;
}

function readUint16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8);
}

function isValidPngStructure(bytes: Uint8Array): boolean {
  // Minimum valid PNG: 8-byte sig + 25-byte IHDR + 12-byte IEND = 45 bytes.
  if (bytes.byteLength < 45) return false;
  let pos = 8;
  let sawIhdr = false;
  while (pos + 12 <= bytes.byteLength) {
    const length = readUint32BE(bytes, pos);
    const t0 = bytes[pos + 4]!;
    const t1 = bytes[pos + 5]!;
    const t2 = bytes[pos + 6]!;
    const t3 = bytes[pos + 7]!;
    const dataStart = pos + 8;
    const chunkEnd = dataStart + length + 4;
    if (chunkEnd > bytes.byteLength) return false;
    if (!sawIhdr) {
      // First chunk must be IHDR (0x49 0x48 0x44 0x52) with 13-byte body and non-zero dimensions.
      if (t0 !== 0x49 || t1 !== 0x48 || t2 !== 0x44 || t3 !== 0x52 || length !== 13) {
        return false;
      }
      const width = readUint32BE(bytes, dataStart);
      const height = readUint32BE(bytes, dataStart + 4);
      if (width === 0 || height === 0) return false;
      sawIhdr = true;
    }
    // IEND (0x49 0x45 0x4E 0x44)
    if (t0 === 0x49 && t1 === 0x45 && t2 === 0x4e && t3 === 0x44) {
      return sawIhdr && length === 0;
    }
    pos = chunkEnd;
  }
  return false;
}

function isValidJpegStructure(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 16 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  let pos = 2;
  let sawSof = false;
  while (pos < bytes.byteLength) {
    if (bytes[pos] !== 0xff) return false;
    while (pos < bytes.byteLength && bytes[pos] === 0xff) pos += 1;
    if (pos >= bytes.byteLength) return false;
    const marker = bytes[pos]!;
    pos += 1;
    if (marker === 0xd9) return sawSof;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xd8) {
      continue;
    }
    if (pos + 2 > bytes.byteLength) return false;
    const segLen = readUint16BE(bytes, pos);
    if (segLen < 2 || pos + segLen > bytes.byteLength) return false;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      if (segLen < 8) return false;
      const height = readUint16BE(bytes, pos + 3);
      const width = readUint16BE(bytes, pos + 5);
      if (width === 0 || height === 0) return false;
      sawSof = true;
    }
    pos += segLen;
    if (marker === 0xda) {
      // Entropy-coded scan data runs until a non-stuffed, non-restart marker (typically EOI 0xD9).
      while (pos + 1 < bytes.byteLength) {
        if (bytes[pos] === 0xff) {
          let nextIdx = pos + 1;
          while (nextIdx < bytes.byteLength && bytes[nextIdx] === 0xff) nextIdx += 1;
          if (nextIdx >= bytes.byteLength) return false;
          const scanMarker = bytes[nextIdx]!;
          if (scanMarker === 0x00 || (scanMarker >= 0xd0 && scanMarker <= 0xd7)) {
            pos = nextIdx + 1;
            continue;
          }
          if (scanMarker === 0xd9) return sawSof;
          pos = nextIdx - 1;
          break;
        }
        pos += 1;
      }
      if (pos + 1 >= bytes.byteLength) return false;
    }
  }
  return false;
}

function isValidGifStructure(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 14) return false;
  const width = readUint16LE(bytes, 6);
  const height = readUint16LE(bytes, 8);
  if (width === 0 || height === 0) return false;
  // Ignore trailing zero/whitespace padding some encoders append after the 0x3B trailer.
  let end = bytes.byteLength - 1;
  while (end > 12 && (bytes[end] === 0x00 || bytes[end] === 0x20 || bytes[end] === 0x0a)) {
    end -= 1;
  }
  return bytes[end] === 0x3b;
}

function isValidWebpStructure(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 20) return false;
  const riffSize = readUint32LE(bytes, 4);
  if (riffSize < 12 || 8 + riffSize > bytes.byteLength) return false;
  const c0 = bytes[12]!;
  const c1 = bytes[13]!;
  const c2 = bytes[14]!;
  const c3 = bytes[15]!;
  // Must start with VP8 , VP8L, or VP8X chunk whose declared size fits within the file.
  const isVp8 =
    c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && (c3 === 0x20 || c3 === 0x4c || c3 === 0x58);
  if (!isVp8) return false;
  const chunkSize = readUint32LE(bytes, 16);
  if (20 + chunkSize > bytes.byteLength) return false;
  if (c3 === 0x58) {
    // VP8X: 10-byte payload, 24-bit (width-1) at +4..+6 and (height-1) at +7..+9.
    if (chunkSize < 10 || bytes.byteLength < 30) return false;
  } else if (c3 === 0x4c) {
    // VP8L: signature byte 0x2f at offset 20.
    if (chunkSize < 5 || bytes[20] !== 0x2f) return false;
  } else if (c3 === 0x20) {
    // Lossy VP8 keyframe header is at least 10 bytes with start code 9D 01 2A at +3..+5.
    if (chunkSize < 10 || bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) {
      return false;
    }
  }
  return true;
}

/**
 * Verifies both magic bytes AND container framing/dimensions so truncated or malformed files
 * are rejected before being packaged as native MCP vision blocks.
 */
export function validateRasterImage(bytes: Uint8Array): SupportedMcpImageMimeType | null {
  const mime = detectRasterImageMime(bytes);
  if (mime === null) return null;
  switch (mime) {
    case "image/png":
      return isValidPngStructure(bytes) ? mime : null;
    case "image/jpeg":
      return isValidJpegStructure(bytes) ? mime : null;
    case "image/gif":
      return isValidGifStructure(bytes) ? mime : null;
    case "image/webp":
      return isValidWebpStructure(bytes) ? mime : null;
  }
}

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  quot: '"',
  apos: "'",
  lt: "<",
  gt: ">",
};

/** Single-pass HTML entity decoder so `&amp;#65;` decodes once to `&#65;`, never double-decoding. */
export function decodeHtmlEntitiesBasic(input: string): string {
  return input.replace(
    /&(?:(amp|quot|apos|lt|gt)|#(\d+)|#x([0-9a-fA-F]+));/gi,
    (full, named, dec, hex) => {
      if (typeof named === "string") {
        return NAMED_HTML_ENTITIES[named.toLowerCase()] ?? full;
      }
      if (typeof dec === "string") {
        const code = Number.parseInt(dec, 10);
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : "";
      }
      if (typeof hex === "string") {
        const code = Number.parseInt(hex, 16);
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : "";
      }
      return full;
    },
  );
}

const HTML_RAW_OR_RCDATA_TAGS = new Set([
  "script",
  "style",
  "textarea",
  "title",
  "xmp",
  "iframe",
  "noembed",
  "noframes",
  "noscript",
]);

function isHtmlSpace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

function isHtmlTagNameStart(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function findRawTextCloseEnd(html: string, from: number, tagName: string): number {
  const lower = html.toLowerCase();
  const needle = `</${tagName}`;
  let idx = from;
  while (idx < lower.length) {
    const hit = lower.indexOf(needle, idx);
    if (hit === -1) return html.length;
    const afterName = hit + needle.length;
    const nextCh = html[afterName];
    if (nextCh === ">" || nextCh === "/" || isHtmlSpace(nextCh)) {
      const closeGt = html.indexOf(">", afterName);
      return closeGt === -1 ? html.length : closeGt + 1;
    }
    idx = afterName;
  }
  return html.length;
}

/**
 * Extracts unique remote `http(s)` `<img src>` URLs via a non-fetching HTML5 tokenizer.
 * `listed` caps preview metadata at `limit` (20) while `allByUrl` retains up to 500 discovered URLs.
 */
export function extractHtmlImageUrls(
  html: string,
  limit = MAX_REMOTE_EMAIL_IMAGES_LISTED,
): ExtractedHtmlImagesResult {
  const listed: Array<ExtractedHtmlImage> = [];
  const allByUrl = new Map<string, ExtractedHtmlImage>();
  let truncated = false;
  const len = html.length;
  let i = 0;

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt === -1) break;
    i = lt + 1;
    if (i >= len) break;

    const first = html[i];
    // HTML comment `<!-- ... -->` (including HTML5 abrupt-closing forms) or declaration `<!...>`
    if (first === "!") {
      if (html.startsWith("<!--", lt)) {
        if (html.startsWith("<!-->", lt)) {
          i = lt + 5;
        } else if (html.startsWith("<!--->", lt)) {
          i = lt + 6;
        } else {
          const end = html.indexOf("-->", lt + 4);
          i = end === -1 ? len : end + 3;
        }
      } else {
        const end = html.indexOf(">", i + 1);
        i = end === -1 ? len : end + 1;
      }
      continue;
    }
    // Processing instruction / bogus comment `<?...>`
    if (first === "?") {
      const end = html.indexOf(">", i + 1);
      i = end === -1 ? len : end + 1;
      continue;
    }
    // Closing tag `</...>`
    if (first === "/") {
      const end = html.indexOf(">", i + 1);
      i = end === -1 ? len : end + 1;
      continue;
    }
    if (!isHtmlTagNameStart(first)) {
      continue;
    }

    const nameStart = i;
    while (i < len && !isHtmlSpace(html[i]) && html[i] !== "/" && html[i] !== ">") {
      i += 1;
    }
    const tagName = html.slice(nameStart, i).toLowerCase();
    const isImg = tagName === "img";
    let rawSrc: string | undefined;
    let rawAlt: string | undefined;
    let selfClosing = false;

    // Parse attributes up to the real unquoted `>` closing this start tag.
    while (i < len) {
      while (i < len && (isHtmlSpace(html[i]) || html[i] === "/")) {
        if (html[i] === "/" && html[i + 1] === ">") {
          selfClosing = true;
        }
        i += 1;
      }
      if (i >= len) break;
      if (html[i] === ">") {
        i += 1;
        break;
      }
      const attrStart = i;
      while (
        i < len &&
        !isHtmlSpace(html[i]) &&
        html[i] !== "=" &&
        html[i] !== ">" &&
        html[i] !== "/"
      ) {
        i += 1;
      }
      const attrName = html.slice(attrStart, i).toLowerCase();
      while (i < len && isHtmlSpace(html[i])) i += 1;
      let attrValue: string | undefined;
      if (html[i] === "=") {
        i += 1;
        while (i < len && isHtmlSpace(html[i])) i += 1;
        const quote = html[i];
        if (quote === '"' || quote === "'") {
          i += 1;
          const valStart = i;
          const closeQuote = html.indexOf(quote, i);
          if (closeQuote === -1) {
            attrValue = html.slice(valStart);
            i = len;
          } else {
            attrValue = html.slice(valStart, closeQuote);
            i = closeQuote + 1;
          }
        } else {
          const valStart = i;
          while (i < len && !isHtmlSpace(html[i]) && html[i] !== ">") {
            i += 1;
          }
          attrValue = html.slice(valStart, i);
        }
      }
      if (isImg && attrValue !== undefined) {
        // HTML5 ignores duplicate attributes after the first occurrence.
        if (attrName === "src" && rawSrc === undefined) {
          rawSrc = decodeHtmlEntitiesBasic(attrValue).trim();
        } else if (attrName === "alt" && rawAlt === undefined) {
          rawAlt = decodeHtmlEntitiesBasic(attrValue).trim();
        }
      }
    }

    if (!selfClosing && HTML_RAW_OR_RCDATA_TAGS.has(tagName)) {
      i = findRawTextCloseEnd(html, i, tagName);
      continue;
    }

    if (!isImg || !rawSrc || rawSrc.length > 2048) continue;
    const parsed = URL.parse(rawSrc);
    if (parsed === null) continue;
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
    if (parsed.username !== "" || parsed.password !== "") continue;
    const normalized = parsed.toString();
    if (allByUrl.has(normalized)) continue;
    const entry: ExtractedHtmlImage = {
      url: normalized,
      ...(rawAlt ? { alt: rawAlt.slice(0, 200) } : {}),
    };
    if (allByUrl.size < MAX_REMOTE_EMAIL_IMAGES_SCANNED) {
      allByUrl.set(normalized, entry);
    }
    if (listed.length < limit) {
      listed.push(entry);
    } else {
      truncated = true;
    }
    if (allByUrl.size >= MAX_REMOTE_EMAIL_IMAGES_SCANNED) break;
  }

  return { listed, allByUrl, truncated };
}

function isPublicIpv4Octets(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT / Tailscale
  if (a === 169 && b === 254) return false; // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false; // Private RFC 1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 192 && b === 168) return false; // Private RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return false; // Benchmarking
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a >= 224) return false; // Multicast & reserved
  return true;
}

function parseIpv6Groups(raw: string): Array<number> | null {
  const withoutZone = raw.split("%")[0]!.toLowerCase();
  let normalized = withoutZone;
  const lastColon = normalized.lastIndexOf(":");
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes(".")) {
    const v4Parts = normalized.slice(lastColon + 1).split(".");
    if (v4Parts.length !== 4) return null;
    const octets = v4Parts.map((part) => Number.parseInt(part, 10));
    if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return null;
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] === "" ? [] : halves[0]!.split(":");
  const right = halves.length === 2 && halves[1] !== "" ? halves[1]!.split(":") : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const groups = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  if (groups.length !== 8) return null;
  const parsed: Array<number> = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    parsed.push(Number.parseInt(group, 16));
  }
  return parsed;
}

/**
 * Strict allowlist for publicly routable unicast IPv4/IPv6 addresses (SSRF guard).
 * IPv6 allows only global unicast `2000::/3` (minus IANA special-purpose/documentation/Teredo/6to4
 * ranges) and IPv4-mapped `::ffff:0:0/96` wrapping a public IPv4 address.
 */
export function isPublicUnicastIp(ip: string): boolean {
  const trimmed = ip.trim().replace(/^\[|\]$/g, "");
  if (NodeNet.isIPv4(trimmed)) {
    const parts = trimmed.split(".").map((part) => Number.parseInt(part, 10));
    if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
      return false;
    }
    return isPublicIpv4Octets(parts[0]!, parts[1]!, parts[2]!, parts[3]!);
  }
  if (NodeNet.isIPv6(trimmed)) {
    const groups = parseIpv6Groups(trimmed);
    if (groups === null) return false;
    // IPv4-mapped IPv6 (`::ffff:a.b.c.d`)
    const isIpv4Mapped =
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0xffff;
    if (isIpv4Mapped) {
      const a = (groups[6]! >> 8) & 0xff;
      const b = groups[6]! & 0xff;
      const c = (groups[7]! >> 8) & 0xff;
      const d = groups[7]! & 0xff;
      return isPublicIpv4Octets(a, b, c, d);
    }
    const first = groups[0]!;
    // Only allow global unicast `2000::/3` (0x2000..0x3fff); rejects loopback, ULA, link-local,
    // site-local (`fec0::/10`), NAT64 (`64:ff9b::`), IPv4-compatible (`::127.0.0.1`),
    // IPv4-translated (`::ffff:0:127.0.0.1`), discard, multicast, etc.
    if ((first & 0xe000) !== 0x2000) return false;
    // IANA IETF Protocol Assignments `2001:0000::/23` (Teredo `2001::/32`, benchmarking, ORCHID, etc.)
    if (first === 0x2001 && (groups[1]! & 0xfe00) === 0x0000) return false;
    // Documentation `2001:db8::/32`
    if (first === 0x2001 && groups[1] === 0x0db8) return false;
    // 6to4 `2002::/16`
    if (first === 0x2002) return false;
    // Documentation RFC 9637 `3fff::/20`
    if (first === 0x3fff && (groups[1]! & 0xf000) === 0x0000) return false;
    return true;
  }
  return false;
}

interface PinnedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new Error("Remote image fetch aborted."),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(
        signal.reason instanceof Error ? signal.reason : new Error("Remote image fetch aborted."),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

async function resolveAndValidateHost(
  hostname: string,
  signal: AbortSignal,
  options?: FetchRemoteImageOptions,
): Promise<ReadonlyArray<PinnedAddress>> {
  const bare = hostname.replace(/^\[|\]$/g, "");
  if (NodeNet.isIP(bare) !== 0) {
    if (options?.allowUnsafeForTest !== true && !isPublicUnicastIp(bare)) {
      throw new Error("Blocked non-public IP address.");
    }
    return [{ address: bare, family: NodeNet.isIPv6(bare) ? 6 : 4 }];
  }
  const lower = bare.toLowerCase();
  if (
    options?.allowUnsafeForTest !== true &&
    (lower === "localhost" || lower.endsWith(".localhost") || lower.endsWith(".local"))
  ) {
    throw new Error("Blocked local hostname.");
  }
  const lookupPromise = options?.lookupForTest
    ? options.lookupForTest(bare)
    : NodeDnsPromises.lookup(bare, { all: true, verbatim: true }).then((recs) =>
        recs.map((rec) => ({ address: rec.address, family: (rec.family === 6 ? 6 : 4) as 4 | 6 })),
      );
  const records = await raceWithAbort(lookupPromise, signal);
  if (records.length === 0) {
    throw new Error("Could not resolve image host.");
  }
  for (const record of records) {
    if (options?.allowUnsafeForTest !== true && !isPublicUnicastIp(record.address)) {
      throw new Error("Blocked non-public resolved IP address.");
    }
  }
  return records;
}

async function requestPinned(
  parsedUrl: URL,
  pinned: ReadonlyArray<PinnedAddress>,
  signal: AbortSignal,
  options?: FetchRemoteImageOptions,
): Promise<
  | { readonly kind: "redirect"; readonly location: string }
  | { readonly kind: "body"; readonly bytes: Uint8Array }
> {
  if (signal.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("Remote image fetch aborted.");
  }
  return await new Promise((resolve, reject) => {
    const isHttps = parsedUrl.protocol === "https:";
    const transport = isHttps ? NodeHttps : NodeHttp;
    const bareHost = parsedUrl.hostname.replace(/^\[|\]$/g, "");
    const sendSni = isHttps && NodeNet.isIP(bareHost) === 0;
    const budget = options?.budget;
    let settled = false;
    let reservedBytes = 0;
    let activeRes: NodeHttp.IncomingMessage | null = null;

    const cleanupSignal = () => {
      signal.removeEventListener("abort", onAbort);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      if (reservedBytes > 0) {
        budget?.release(reservedBytes);
        reservedBytes = 0;
      }
      activeRes?.destroy();
      req.destroy();
      reject(err);
    };
    const succeed = (
      result:
        | { readonly kind: "redirect"; readonly location: string }
        | { readonly kind: "body"; readonly bytes: Uint8Array },
    ) => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      resolve(result);
    };
    const onAbort = () => {
      fail(
        signal.reason instanceof Error ? signal.reason : new Error("Remote image fetch aborted."),
      );
    };

    const req = transport.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port: parsedUrl.port ? Number.parseInt(parsedUrl.port, 10) : isHttps ? 443 : 80,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: "GET",
        agent: false,
        headers: {
          Accept: "image/png,image/jpeg,image/gif,image/webp;q=0.9,*/*;q=0.1",
          "User-Agent": "T3Code-EmailImageLoader/1.0",
        },
        ...(options?.autoSelectFamily !== undefined
          ? { autoSelectFamily: options.autoSelectFamily }
          : {}),
        lookup: (_hostname, lookupOptions, callback) => {
          const wantsAll =
            typeof lookupOptions === "object" &&
            lookupOptions !== null &&
            lookupOptions.all === true;
          if (wantsAll) {
            callback(
              null,
              pinned.map((entry) => ({ address: entry.address, family: entry.family })),
            );
          } else {
            callback(null, pinned[0]!.address, pinned[0]!.family);
          }
        },
        ...(sendSni ? { servername: bareHost } : {}),
      },
      (res) => {
        activeRes = res;
        if (settled || signal.aborted) {
          res.destroy();
          return;
        }
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && typeof res.headers.location === "string") {
          const location = res.headers.location;
          res.destroy();
          succeed({ kind: "redirect", location });
          return;
        }
        if (status < 200 || status >= 300) {
          res.destroy();
          fail(new Error(`Remote image returned HTTP ${status}.`));
          return;
        }
        const declaredLength = Number.parseInt(String(res.headers["content-length"] ?? ""), 10);
        if (Number.isFinite(declaredLength) && declaredLength > MAX_MCP_EMAIL_IMAGE_BYTES) {
          res.destroy();
          fail(new Error("Remote image exceeds 4 MiB limit."));
          return;
        }
        const chunks: Array<Buffer> = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          if (settled) {
            res.destroy();
            return;
          }
          total += chunk.byteLength;
          if (total > MAX_MCP_EMAIL_IMAGE_BYTES) {
            fail(new Error("Remote image exceeds 4 MiB limit."));
            return;
          }
          if (budget !== undefined) {
            if (!budget.reserve(chunk.byteLength)) {
              fail(new Error("Exceeded 12 MiB total remote image budget for this call."));
              return;
            }
            reservedBytes += chunk.byteLength;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          if (settled) return;
          if (res.destroyed && !res.complete) {
            fail(new Error("Remote image stream interrupted."));
            return;
          }
          succeed({ kind: "body", bytes: new Uint8Array(Buffer.concat(chunks, total)) });
        });
        res.on("close", () => {
          if (!settled && !res.complete) {
            fail(new Error("Remote image stream closed prematurely."));
          }
        });
        res.on("error", (err) => fail(err instanceof Error ? err : new Error(String(err))));
      },
    );
    signal.addEventListener("abort", onAbort, { once: true });
    req.on("error", (err) => fail(err instanceof Error ? err : new Error(String(err))));
    req.end();
  });
}

function validatePort(parsed: URL, allowUnsafeForTest: boolean): void {
  if (allowUnsafeForTest) return;
  if (parsed.port === "") return;
  const port = Number.parseInt(parsed.port, 10);
  if (parsed.protocol === "https:" && port === 443) return;
  if (parsed.protocol === "http:" && port === 80) return;
  throw new Error("Remote image URLs must use standard HTTP (80) or HTTPS (443) ports.");
}

/**
 * Safely fetches a remote image over HTTP(S) with strict SSRF, DNS-rebinding, standard-port,
 * redirect (max 3), per-image size (4 MiB), streaming aggregate budget, end-to-end cancellable
 * deadline (10 s), and raster magic-byte enforcement.
 */
export function fetchSafeRemoteImage(
  rawUrl: string,
  options?: FetchRemoteImageOptions,
): Effect.Effect<FetchedEmailImage, string> {
  return Effect.callback<FetchedEmailImage, string>((resume) => {
    const controller = new AbortController();
    const timeoutMs = options?.timeoutMs ?? REMOTE_IMAGE_TIMEOUT_MS;
    const timer = setTimeout(() => {
      controller.abort(new Error("Remote image fetch timed out."));
    }, timeoutMs);

    const run = async (): Promise<FetchedEmailImage> => {
      let currentUrl = rawUrl;
      for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        const parsed = URL.parse(currentUrl);
        if (parsed === null) {
          throw new Error("Invalid image URL.");
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          throw new Error("Only http(s) image URLs are allowed.");
        }
        if (parsed.username !== "" || parsed.password !== "") {
          throw new Error("Image URLs with embedded credentials are not allowed.");
        }
        validatePort(parsed, options?.allowUnsafeForTest === true);
        const pinned = await resolveAndValidateHost(parsed.hostname, controller.signal, options);
        const outcome = await requestPinned(parsed, pinned, controller.signal, options);
        if (outcome.kind === "redirect") {
          if (hop === MAX_REDIRECTS) {
            throw new Error("Too many redirects while fetching image.");
          }
          const next = URL.parse(outcome.location, parsed.toString());
          if (next === null) {
            throw new Error("Invalid redirect URL while fetching image.");
          }
          currentUrl = next.toString();
          continue;
        }
        const sniffed = detectRasterImageMime(outcome.bytes);
        if (sniffed === null) {
          options?.budget?.release(outcome.bytes.byteLength);
          throw new Error("Remote asset is not a supported raster image (PNG, JPEG, GIF, WebP).");
        }
        const mimeType = validateRasterImage(outcome.bytes);
        if (mimeType === null) {
          options?.budget?.release(outcome.bytes.byteLength);
          throw new Error("Downloaded remote image is truncated or malformed.");
        }
        return {
          data: outcome.bytes,
          mimeType,
          sizeBytes: outcome.bytes.byteLength,
        };
      }
      throw new Error("Too many redirects while fetching image.");
    };

    run().then(
      (value) => {
        clearTimeout(timer);
        resume(Effect.succeed(value));
      },
      (cause) => {
        clearTimeout(timer);
        resume(
          Effect.fail(cause instanceof Error ? cause.message : "Could not fetch remote image."),
        );
      },
    );

    return Effect.sync(() => {
      clearTimeout(timer);
      controller.abort(new Error("Remote image fetch cancelled."));
    });
  });
}
