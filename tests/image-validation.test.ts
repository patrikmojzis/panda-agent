import sharp from "sharp";
import {describe, expect, it} from "vitest";

import {prepareImageForPrompt} from "../src/lib/image-validation.js";

describe("prompt image preparation", () => {
  it("preserves original bytes exactly at the patch budget", async () => {
    const bytes = await sharp({create: {width: 3200, height: 9600, channels: 3, background: "white"}}).jpeg().toBuffer();
    const result = await prepareImageForPrompt(bytes);
    expect(result).toMatchObject({width: 3200, height: 9600, mimeType: "image/jpeg", resized: false});
    expect(result.bytes).toBe(bytes);
  });

  it.each(["jpeg", "webp"] as const)("retains %s encoding and display orientation in resized previews", async (format) => {
    const bytes = await sharp({create: {width: 3200, height: 10000, channels: 3, background: "white"}})
      .toFormat(format).withMetadata({orientation: 6}).toBuffer();
    const result = await prepareImageForPrompt(bytes);
    expect(result).toMatchObject({originalWidth: 10000, originalHeight: 3200, originalMimeType: `image/${format}`, mimeType: `image/${format}`, resized: true});
    expect(result.width / result.height).toBeCloseTo(10000 / 3200, 2);
    const preview = await sharp(result.bytes).metadata();
    expect(preview.format).toBe(format);
    expect(preview.width).toBe(result.width);
    expect(preview.height).toBe(result.height);
    expect(preview.orientation).toBeUndefined();
  });

  it("bounds extremely narrow images by dimension without enlargement or zero-sized output", async () => {
    const bytes = await sharp({create: {width: 1, height: 70000, channels: 3, background: "white"}}).png().toBuffer();
    const result = await prepareImageForPrompt(bytes);
    expect(result.resized).toBe(true);
    expect(result.width).toBe(1);
    expect(result.height).toBeLessThanOrEqual(65535);
    const preview = await sharp(result.bytes).metadata();
    expect(preview.width).toBe(result.width);
    expect(preview.height).toBe(result.height);
  });
});
