// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalTimersInEffect:off -- Pinned-DNS SSRF-safe remote image fetching requires Node http/https custom lookup sockets and an overall abort timer.
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as NodeZlib from "node:zlib";
import { readImageDimensions } from "@t3tools/shared/imageDimensions";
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
export const MAX_REMOTE_IMAGE_URL_LENGTH = 2048;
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

// GIF extensions and palettes can contain arbitrary bytes, including image and trailer markers.
function hasGifFrames(data: Buffer): boolean {
  const paletteBytes = (flags: number) => ((flags & 0x80) === 0 ? 0 : 6 << (flags & 7));
  let cursor = 13 + paletteBytes(data[10]!);
  let hasFrame = false;
  while (cursor < data.length) {
    const tag = data[cursor++];
    if (tag === 0x3b) return hasFrame && cursor === data.length;
    if (tag === 0x21) {
      cursor += 1; // extension label
    } else if (tag === 0x2c) {
      if (cursor + 9 > data.length) return false;
      const width = data.readUInt16LE(cursor + 4);
      const height = data.readUInt16LE(cursor + 6);
      if (!width || !height || width > data.readUInt16LE(6) || height > data.readUInt16LE(8))
        return false;
      cursor += 9 + paletteBytes(data[cursor + 8]!);
      const codeSize = data[cursor++];
      if (!codeSize || codeSize < 2 || codeSize > 8 || !data[cursor]) return false;
      hasFrame = true;
    } else return false;
    while (cursor < data.length) {
      const length = data[cursor++]!;
      if (!length) break;
      cursor += length;
    }
  }
  return false;
}

function hasWebpFrame(data: Buffer, start: number, end: number, insideFrame = false): boolean {
  let found = false;
  let pos = start;
  while (pos + 8 <= end) {
    const tag = data.toString("latin1", pos, pos + 4);
    const length = data.readUInt32LE(pos + 4);
    pos += 8;
    if (pos + length > end) return false;
    if (tag === "VP8 " || tag === "VP8L") {
      if (
        tag === "VP8 "
          ? length <= 10 || data.readUIntBE(pos + 3, 3) !== 0x9d012a
          : length <= 5 || data[pos] !== 0x2f
      )
        return false;
      found = true;
    } else if (tag === "ANMF") {
      if (insideFrame || length <= 16 || !hasWebpFrame(data, pos + 16, pos + length, true))
        return false;
      found = true;
    }
    pos += length + (length % 2);
  }
  return found && pos === end;
}

// File previews can sniff a prefix; native model blocks require bounded dimensions and a complete container.
export function visionImageMime(bytes: Uint8Array): SupportedMcpImageMimeType | null {
  if (bytes.length > MAX_MCP_EMAIL_IMAGE_BYTES) return null;
  const mime = detectRasterImageMime(bytes);
  if (!mime) return null;
  const dimensions = readImageDimensions(bytes);
  if (
    !dimensions ||
    dimensions.width > 16384 ||
    dimensions.height > 16384 ||
    dimensions.width * dimensions.height > 40_000_000
  )
    return null;
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  switch (mime) {
    case "image/png": {
      if (data.readUInt32BE(8) !== 13) return null;
      let hasData = false;
      for (let pos = 8; pos + 12 <= data.length;) {
        const length = data.readUInt32BE(pos);
        const checksum = pos + 8 + length;
        if (
          checksum + 4 > data.length ||
          NodeZlib.crc32(data.subarray(pos + 4, checksum)) !== data.readUInt32BE(checksum)
        )
          return null;
        const chunk = data.toString("latin1", pos + 4, pos + 8);
        pos = checksum + 4;
        if (chunk === "IDAT" && length > 0) hasData = true;
        if (chunk === "IEND") return hasData && length === 0 && pos === data.length ? mime : null;
      }
      return null;
    }
    case "image/jpeg":
      return data.readUInt16BE(data.length - 2) === 0xffd9 && data.includes("\xff\xda", 0, "latin1")
        ? mime
        : null;
    case "image/gif":
      return hasGifFrames(data) ? mime : null;
    case "image/webp":
      return data.readUInt32LE(4) + 8 === data.length && hasWebpFrame(data, 12, data.length)
        ? mime
        : null;
  }
}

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

function findRawTextCloseEnd(
  html: string,
  lowerHtml: string,
  from: number,
  tagName: string,
): number {
  const needle = `</${tagName}`;
  let idx = from;
  while (idx < lowerHtml.length) {
    const hit = lowerHtml.indexOf(needle, idx);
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
  let lowerHtml: string | null = null;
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

    // Parse attributes up to the real unquoted `>` closing this start tag.
    while (i < len) {
      while (i < len && (isHtmlSpace(html[i]) || html[i] === "/")) {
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
      let attrValue = "";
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
      if (isImg) {
        // HTML5 ignores duplicate attributes after the first occurrence.
        if (attrName === "src" && rawSrc === undefined) {
          rawSrc = decodeHtmlEntitiesBasic(attrValue).trim();
        } else if (attrName === "alt" && rawAlt === undefined) {
          rawAlt = decodeHtmlEntitiesBasic(attrValue).trim();
        }
      }
    }

    // HTML5 rawtext/RCDATA elements are never self-closing in HTML documents.
    if (HTML_RAW_OR_RCDATA_TAGS.has(tagName)) {
      // HTML tag matching folds ASCII only; Unicode case conversion can shift source offsets.
      lowerHtml ??= html.replace(/[A-Z]+/g, (value) => value.toLowerCase());
      i = findRawTextCloseEnd(html, lowerHtml, i, tagName);
      continue;
    }

    if (!isImg || !rawSrc || rawSrc.length > MAX_REMOTE_IMAGE_URL_LENGTH) continue;
    const parsed = URL.parse(rawSrc);
    if (parsed === null) continue;
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
    if (parsed.username !== "" || parsed.password !== "") continue;
    const normalized = parsed.toString();
    if (normalized.length > MAX_REMOTE_IMAGE_URL_LENGTH || allByUrl.has(normalized)) continue;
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
  if (a === 192 && b === 88 && c === 99) return false; // Deprecated 6to4 relay anycast (RFC 7526)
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
  const lower = bare.toLowerCase().replace(/\.+$/, "");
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
            const requestedFamily =
              typeof lookupOptions === "object" && lookupOptions !== null
                ? lookupOptions.family
                : undefined;
            const chosen =
              (requestedFamily === 4 || requestedFamily === 6
                ? pinned.find((entry) => entry.family === requestedFamily)
                : undefined) ?? pinned[0]!;
            callback(null, chosen.address, chosen.family);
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
        if (parsed === null || parsed.href.length > MAX_REMOTE_IMAGE_URL_LENGTH) {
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
        const mimeType = visionImageMime(outcome.bytes);
        if (mimeType === null) {
          options?.budget?.release(outcome.bytes.byteLength);
          throw new Error("Remote asset is not a supported raster image (PNG, JPEG, GIF, WebP).");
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
