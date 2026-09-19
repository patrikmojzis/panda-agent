import sharp from "sharp";

/** Decode raster bytes before attaching them; file extensions are not MIME evidence. */
export async function validateImageBytes(bytes: Buffer): Promise<{mimeType: string; width: number; height: number}> {
  if (bytes.length === 0) {
    throw new Error("Image file is empty; download or generate it again.");
  }
  const image = sharp(bytes, {failOn: "warning"});
  const metadata = await image.metadata();
  const mimeTypes: Record<string, string> = {
    png: "image/png",
    jpeg: "image/jpeg",
    webp: "image/webp",
    gif: "image/gif",
    tiff: "image/tiff",
  };
  const mimeType = mimeTypes[metadata.format ?? ""];
  if (!mimeType || !metadata.width || !metadata.height) {
    throw new Error("Unsupported raster image format.");
  }
  // Metadata alone accepts truncated files. Stats forces decoding without retaining a raw pixel buffer.
  await image.stats();
  return {mimeType, width: metadata.width, height: metadata.height};
}
