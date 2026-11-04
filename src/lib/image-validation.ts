import sharp from "sharp";

/** Decode raster bytes and return display-oriented dimensions; extensions are not MIME evidence. */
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
  const swapped = [5, 6, 7, 8].includes(metadata.orientation ?? 1);
  return {mimeType, width: swapped ? metadata.height : metadata.width, height: swapped ? metadata.width : metadata.height};
}

// auto/original image detail rejects excess patches instead of resizing them.
// https://developers.openai.com/api/docs/guides/images-vision#image-input-requirements
const PROMPT_IMAGE_PATCH_SIZE = 32;
const MAX_PROMPT_IMAGE_PATCHES = 30_000;
const MAX_PROMPT_IMAGE_DIMENSION = 65_535;

/** Bound only model-facing previews; callers retain the original file and artifact metadata. */
export async function prepareImageForPrompt(bytes: Buffer): Promise<{
  bytes: Buffer;
  mimeType: string;
  width: number;
  height: number;
  originalMimeType: string;
  originalWidth: number;
  originalHeight: number;
  resized: boolean;
}> {
  const original = await validateImageBytes(bytes);
  const withinBudget = (width: number, height: number) =>
    width <= MAX_PROMPT_IMAGE_DIMENSION && height <= MAX_PROMPT_IMAGE_DIMENSION
    && Math.ceil(width / PROMPT_IMAGE_PATCH_SIZE) * Math.ceil(height / PROMPT_IMAGE_PATCH_SIZE) <= MAX_PROMPT_IMAGE_PATCHES;
  const source = {originalMimeType: original.mimeType, originalWidth: original.width, originalHeight: original.height};
  if (withinBudget(original.width, original.height)) {
    return {bytes, ...original, ...source, resized: false};
  }

  // Search integer pixel dimensions so patch-grid rounding cannot overshoot the budget.
  let lower = 0;
  let upper = Math.min(1, MAX_PROMPT_IMAGE_DIMENSION / Math.max(original.width, original.height));
  for (let step = 0; step < 40; step += 1) {
    const scale = (lower + upper) / 2;
    const width = Math.max(1, Math.floor(original.width * scale));
    const height = Math.max(1, Math.floor(original.height * scale));
    if (withinBudget(width, height)) lower = scale;
    else upper = scale;
  }
  const width = Math.max(1, Math.floor(original.width * lower));
  const height = Math.max(1, Math.floor(original.height * lower));
  const image = sharp(bytes, {failOn: "warning"})
    .rotate()
    .resize(width, height, {fit: "fill", withoutEnlargement: true});
  // Keep lossy sources compressed; a large JPEG expanded to PNG can exceed payload limits.
  const mimeType = original.mimeType === "image/jpeg" || original.mimeType === "image/webp"
    ? original.mimeType : "image/png";
  const preview = await (mimeType === "image/jpeg" ? image.jpeg({quality: 90})
    : mimeType === "image/webp" ? image.webp({quality: 90}) : image.png()).toBuffer();
  return {bytes: preview, mimeType, width, height, ...source, resized: true};
}
