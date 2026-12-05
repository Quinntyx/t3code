import { isSvgAttachment } from "@t3tools/shared/image";
import * as Base64 from "effect/encoding/Base64";

/** A URL for a local file, such as a draft attachment: SVG as a data: URL. */
export async function localFileUrl(
  file: Blob,
  name: string,
): Promise<{ readonly url: string; readonly revoke: () => void }> {
  if (isSvgAttachment({ name, mimeType: file.type })) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    return { url: `data:image/svg+xml;base64,${Base64.encode(bytes)}`, revoke: () => undefined };
  }
  const url = URL.createObjectURL(file);
  return { url, revoke: () => URL.revokeObjectURL(url) };
}
