// @effect-diagnostics nodeBuiltinImport:off -- Pinned-DNS SSRF-safe remote image fetching requires Node http/https custom lookup sockets.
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

export const MAX_MCP_EMAIL_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_REMOTE_EMAIL_IMAGES_LISTED = 20;
export const MAX_REMOTE_EMAIL_IMAGES_LOADED = 5;
export const MAX_REMOTE_EMAIL_IMAGES_TOTAL_BYTES = 12 * 1024 * 1024;
const REMOTE_IMAGE_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;

/** Optional injectable fetcher for deterministic tests (defaults to `fetchSafeRemoteImage`). */
export class RemoteEmailImageFetcher extends Context.Service<
  RemoteEmailImageFetcher,
  {
    readonly fetchImage: (url: string) => Effect.Effect<FetchedEmailImage, string>;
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
  // GIF: GIF87a or GIF89a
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
  // WebP: RIFF....WEBP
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

function decodeHtmlEntitiesBasic(input: string): string {
  return input
    .replaceAll("&amp;", "&")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    });
}

function parseImgAttribute(tag: string, name: string): string | undefined {
  const regex = new RegExp(
    `(?:^|[\\s/])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\`]+))`,
    "i",
  );
  const match = regex.exec(tag);
  if (match === null) return undefined;
  const raw = match[1] ?? match[2] ?? match[3] ?? "";
  return decodeHtmlEntitiesBasic(raw).trim();
}

/** Extracts unique remote `http(s)` image URLs from an HTML email part. */
export function extractHtmlImageUrls(
  html: string,
  limit = MAX_REMOTE_EMAIL_IMAGES_LISTED,
): ReadonlyArray<ExtractedHtmlImage> {
  const results: Array<ExtractedHtmlImage> = [];
  const seen = new Set<string>();
  const imgTagRegex = /<img\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = imgTagRegex.exec(html)) !== null) {
    const tag = match[0];
    const rawSrc = parseImgAttribute(tag, "src");
    if (!rawSrc || rawSrc.length > 2048) continue;
    let parsed: URL;
    try {
      parsed = new URL(rawSrc);
    } catch {
      continue;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
    if (parsed.username !== "" || parsed.password !== "") continue;
    const normalized = parsed.toString();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    const alt = parseImgAttribute(tag, "alt");
    results.push({
      url: normalized,
      ...(alt ? { alt: alt.slice(0, 200) } : {}),
    });
    if (results.length >= limit) break;
  }
  return results;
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

/** Returns true strictly for publicly routable unicast IPv4/IPv6 addresses (SSRF guard). */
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
    // Unspecified (::) and loopback (::1)
    const allZeroPrefix = groups.slice(0, 7).every((g) => g === 0);
    if (allZeroPrefix && (groups[7] === 0 || groups[7] === 1)) return false;
    // IPv4-mapped (::ffff:0:0/96) or IPv4-translated / NAT64 (64:ff9b::/96)
    const isIpv4Mapped =
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0xffff;
    const isNat64 =
      groups[0] === 0x0064 &&
      groups[1] === 0xff9b &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0;
    if (isIpv4Mapped || isNat64) {
      const a = (groups[6]! >> 8) & 0xff;
      const b = groups[6]! & 0xff;
      const c = (groups[7]! >> 8) & 0xff;
      const d = groups[7]! & 0xff;
      return isPublicIpv4Octets(a, b, c, d);
    }
    const first = groups[0]!;
    if (first === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return false; // Discard
    if (first === 0x2001 && groups[1] === 0x0db8) return false; // Documentation
    if (first >= 0xfc00 && first <= 0xfdff) return false; // Unique local (ULA)
    if (first >= 0xfe80 && first <= 0xfebf) return false; // Link-local
    if (first >= 0xff00) return false; // Multicast
    return true;
  }
  return false;
}

async function resolveAndValidateHost(
  hostname: string,
): Promise<{ readonly address: string; readonly family: 4 | 6 }> {
  const bare = hostname.replace(/^\[|\]$/g, "");
  if (NodeNet.isIP(bare) !== 0) {
    if (!isPublicUnicastIp(bare)) {
      throw new Error("Blocked non-public IP address.");
    }
    return { address: bare, family: NodeNet.isIPv6(bare) ? 6 : 4 };
  }
  const lower = bare.toLowerCase();
  if (lower === "localhost" || lower.endsWith(".localhost") || lower.endsWith(".local")) {
    throw new Error("Blocked local hostname.");
  }
  const records = await NodeDnsPromises.lookup(bare, { all: true, verbatim: true });
  if (records.length === 0) {
    throw new Error("Could not resolve image host.");
  }
  for (const record of records) {
    if (!isPublicUnicastIp(record.address)) {
      throw new Error("Blocked non-public resolved IP address.");
    }
  }
  const first = records[0]!;
  return { address: first.address, family: first.family === 6 ? 6 : 4 };
}

async function requestPinned(
  parsedUrl: URL,
  pinned: { readonly address: string; readonly family: 4 | 6 },
): Promise<
  | { readonly kind: "redirect"; readonly location: string }
  | { readonly kind: "body"; readonly bytes: Uint8Array }
> {
  return await new Promise((resolve, reject) => {
    const isHttps = parsedUrl.protocol === "https:";
    const transport = isHttps ? NodeHttps : NodeHttp;
    const req = transport.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port: parsedUrl.port ? Number.parseInt(parsedUrl.port, 10) : isHttps ? 443 : 80,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: "GET",
        timeout: REMOTE_IMAGE_TIMEOUT_MS,
        headers: {
          Accept: "image/png,image/jpeg,image/gif,image/webp;q=0.9,*/*;q=0.1",
          "User-Agent": "T3Code-EmailImageLoader/1.0",
        },
        lookup: (_hostname, _options, callback) => {
          callback(null, [{ address: pinned.address, family: pinned.family }]);
        },
        ...(isHttps ? { servername: parsedUrl.hostname.replace(/^\[|\]$/g, "") } : {}),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && typeof res.headers.location === "string") {
          res.resume();
          resolve({ kind: "redirect", location: res.headers.location });
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          reject(new Error(`Remote image returned HTTP ${status}.`));
          return;
        }
        const declaredLength = Number.parseInt(String(res.headers["content-length"] ?? ""), 10);
        if (Number.isFinite(declaredLength) && declaredLength > MAX_MCP_EMAIL_IMAGE_BYTES) {
          res.destroy();
          reject(new Error("Remote image exceeds 4 MiB limit."));
          return;
        }
        const chunks: Array<Buffer> = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > MAX_MCP_EMAIL_IMAGE_BYTES) {
            res.destroy();
            reject(new Error("Remote image exceeds 4 MiB limit."));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          resolve({ kind: "body", bytes: new Uint8Array(Buffer.concat(chunks, total)) });
        });
        res.on("error", (err) => reject(err));
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("Remote image fetch timed out."));
    });
    req.on("error", (err) => reject(err));
    req.end();
  });
}

/**
 * Safely fetches a remote image over HTTP(S) with strict SSRF, DNS-rebinding, redirect,
 * size (4 MiB), timeout (10 s), and raster magic-byte enforcement.
 */
export function fetchSafeRemoteImage(rawUrl: string): Effect.Effect<FetchedEmailImage, string> {
  return Effect.tryPromise({
    try: async () => {
      let currentUrl = rawUrl;
      for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        let parsed: URL;
        try {
          parsed = new URL(currentUrl);
        } catch {
          throw new Error("Invalid image URL.");
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          throw new Error("Only http(s) image URLs are allowed.");
        }
        if (parsed.username !== "" || parsed.password !== "") {
          throw new Error("Image URLs with embedded credentials are not allowed.");
        }
        const pinned = await resolveAndValidateHost(parsed.hostname);
        const outcome = await requestPinned(parsed, pinned);
        if (outcome.kind === "redirect") {
          if (hop === MAX_REDIRECTS) {
            throw new Error("Too many redirects while fetching image.");
          }
          currentUrl = new URL(outcome.location, parsed).toString();
          continue;
        }
        const mimeType = detectRasterImageMime(outcome.bytes);
        if (mimeType === null) {
          throw new Error("Remote asset is not a supported raster image (PNG, JPEG, GIF, WebP).");
        }
        return {
          data: outcome.bytes,
          mimeType,
          sizeBytes: outcome.bytes.byteLength,
        };
      }
      throw new Error("Too many redirects while fetching image.");
    },
    catch: (cause) => (cause instanceof Error ? cause.message : "Could not fetch remote image."),
  });
}
