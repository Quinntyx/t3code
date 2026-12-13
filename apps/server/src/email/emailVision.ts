import { readImageDimensions } from "@t3tools/shared/imageDimensions";

export type SupportedMcpImageMimeType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";
export const MAX_MCP_EMAIL_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_PIXELS = 40_000_000;

export async function visionImageMime(
  bytes: Uint8Array,
): Promise<SupportedMcpImageMimeType | null> {
  if (bytes.length > MAX_MCP_EMAIL_IMAGE_BYTES) return null;
  const mime = detectRasterImageMime(bytes);
  if (!mime) return null;
  const dimensions = readImageDimensions(bytes);
  if (
    !dimensions ||
    dimensions.width > 16384 ||
    dimensions.height > 16384 ||
    dimensions.width * dimensions.height > MAX_PIXELS
  )
    return null;
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Some decoders tolerate truncated files or extra bytes after the last frame.
  if (mime === "image/jpeg" && data.readUInt16BE(data.length - 2) !== 0xffd9) return null;
  if (mime === "image/gif" && data.at(-1) !== 0x3b) return null;
  if (mime === "image/webp" && data.readUInt32LE(4) + 8 !== data.length) return null;
  if (mime === "image/png" && data.toString("ascii", data.length - 8, data.length - 4) !== "IEND")
    return null;
  try {
    const { default: sharp } = await import("sharp");
    // Decode all pages under one pixel limit without retaining a full-size raw copy.
    await sharp(data, { animated: true, failOn: "warning", limitInputPixels: MAX_PIXELS })
      .timeout({ seconds: 5 })
      .resize({ width: 1, withoutEnlargement: true })
      .raw()
      .toBuffer();
    return mime;
  } catch {
    return null;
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
