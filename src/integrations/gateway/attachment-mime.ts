import {inspectMediaClip} from "../../lib/media-clip.js";
import {GatewayHttpError} from "./http-body.js";

const SIGNATURE_BYTES = 64;
const WEBM_DOC_TYPE = Buffer.from("\x42\x82\x84webm", "latin1");

export function normalizeGatewayMimeType(value: string): string {
  return value.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

function startsWith(bytes: Buffer, signature: readonly number[]): boolean {
  return signature.every((value, index) => bytes[index] === value);
}

function sniffBinaryMimeType(bytes: Buffer): string | undefined {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return "image/png";
  }
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) {
    return "image/jpeg";
  }
  const firstSix = bytes.subarray(0, 6).toString("ascii");
  if (firstSix === "GIF87a" || firstSix === "GIF89a") {
    return "image/gif";
  }
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") {
    return "image/webp";
  }
  if (bytes.subarray(0, 5).toString("ascii") === "%PDF-") {
    return "application/pdf";
  }
  return undefined;
}

function sniffClipContainer(bytes: Buffer): string | undefined {
  const magic = bytes.toString("latin1", 0, 4);
  if (magic === "OggS") return "ogg";
  if (magic === "RIFF" && bytes.toString("latin1", 8, 12) === "WAVE") return "wav";
  // ffprobe groups Matroska with WebM and QuickTime/3GP with MP4.
  if (startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) return bytes.includes(WEBM_DOC_TYPE) ? "webm" : "matroska";
  if (bytes.length >= 12 && bytes.toString("latin1", 4, 8) === "ftyp") {
    const brand = bytes.toString("latin1", 8, 12);
    return /^(iso[m2-9]|mp4[12]|M4[AVB] |avc1|dash|MSNV)$/.test(brand) ? "mp4" : "mov";
  }
  if (magic.startsWith("ID3") || (bytes[0] === 0xff && bytes[1] !== undefined && (bytes[1] & 0xe0) === 0xe0)) {
    return "mp3";
  }
  return undefined;
}

// A container signature alone cannot distinguish a voice note from a video with a soundtrack.
async function inspectClipMimeType(filePath: string, container: string, mimeType: string, expiresAt: number): Promise<string> {
  const signal = AbortSignal.timeout(Math.max(0, expiresAt - Date.now()));
  const clip = await inspectMediaClip(filePath, {signal}).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new GatewayHttpError(503, "Media inspection is unavailable.");
    }
    return null;
  });
  if (signal.aborted || Date.now() >= expiresAt) throw new GatewayHttpError(408, "Attachment upload deadline exceeded.");
  if (!clip || !clip.formatName.split(",").includes(container) || (mimeType === "audio/opus" && clip.audioCodec !== "opus")) {
    throw new GatewayHttpError(415, "Invalid or unsupported media attachment.");
  }
  return `${clip.kind}/${container === "mp3" ? "mpeg" : container}`;
}

function declaredMimeCompatibleWithSniffed(declared: string, sniffed: string): boolean {
  if (declared === sniffed) {
    return true;
  }
  return (declared === "audio/m4a" && sniffed === "audio/mp4")
    || (declared === "audio/opus" && sniffed === "audio/ogg");
}

export function requireGatewayAttachmentMimeType(declared: string, allowedMimeTypes: readonly string[]): string {
  const mimeType = normalizeGatewayMimeType(declared);
  if (!mimeType) {
    throw new GatewayHttpError(415, "Attachment Content-Type is required.");
  }
  if (mimeType === "application/octet-stream") {
    throw new GatewayHttpError(415, "Attachment Content-Type must be specific, not application/octet-stream.");
  }
  const allowed = new Set(allowedMimeTypes.map((value) => normalizeGatewayMimeType(value)).filter(Boolean));
  if (!allowed.has(mimeType)) {
    throw new GatewayHttpError(415, "Unsupported attachment Content-Type.");
  }
  return mimeType;
}

function assertCompatibleMime(mimeType: string, sniffedMimeType?: string): {mimeType: string; sniffedMimeType?: string} {
  if (sniffedMimeType && !declaredMimeCompatibleWithSniffed(mimeType, sniffedMimeType)) {
    throw new GatewayHttpError(415, "Attachment Content-Type does not match the file signature.");
  }
  return {
    mimeType,
    ...(sniffedMimeType ? {sniffedMimeType} : {}),
  };
}

/** Validates the entire text stream while retaining only the signature prefix. */
export function createGatewayAttachmentMimeValidator(mimeType: string) {
  const decoder = new TextDecoder("utf-8", {fatal: true});
  let prefix = Buffer.alloc(0);
  let textValid = true;
  let firstTextCharacter: string | undefined;
  const inspectText = (text: string) => {
    if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(text)) textValid = false;
    firstTextCharacter ??= text.trimStart()[0];
  };
  return {
    update(bytes: Buffer): void {
      if (prefix.length < SIGNATURE_BYTES) prefix = Buffer.concat([prefix, bytes.subarray(0, SIGNATURE_BYTES - prefix.length)]);
      if (textValid) {
        try { inspectText(decoder.decode(bytes, {stream: true})); } catch { textValid = false; }
      }
    },
    async finish(filePath: string, expiresAt: number) {
      const container = sniffClipContainer(prefix);
      const declaredClip = mimeType.startsWith("audio/") || mimeType.startsWith("video/");
      if (container || declaredClip) {
        if (!container || !declaredClip) {
          throw new GatewayHttpError(415, "Attachment Content-Type does not match the file signature.");
        }
        return assertCompatibleMime(mimeType, await inspectClipMimeType(filePath, container, mimeType, expiresAt));
      }
      if (textValid) {
        try { inspectText(decoder.decode()); } catch { textValid = false; }
      }
      const sniffed = sniffBinaryMimeType(prefix) ?? (textValid
        ? firstTextCharacter === "{" || firstTextCharacter === "[" ? "application/json" : "text/plain"
        : undefined);
      return assertCompatibleMime(mimeType, sniffed);
    },
  };
}
