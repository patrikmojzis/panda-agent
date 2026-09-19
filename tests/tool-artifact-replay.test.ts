import {mkdtemp, rm, writeFile} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {describe, expect, it} from "vitest";

import {IMAGE_UNAVAILABLE_NOTICE} from "../src/prompts/runtime/image-unavailable.js";
import {rehydrateToolArtifactMessage} from "../src/kernel/agent/tool-artifacts.js";

const ONE_PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4//8/AAX+Av5Y8msOAAAAAElFTkSuQmCC";

describe("tool artifact replay", () => {
  it("rehydrates persisted image artifacts back into inline image blocks", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "runtime-tool-artifact-image-"));

    try {
      const imagePath = path.join(directory, "shot.png");
      await writeFile(imagePath, Buffer.from(ONE_PIXEL_PNG_BASE64, "base64"));

      const message = await rehydrateToolArtifactMessage({
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "browser",
        isError: false,
        timestamp: Date.now(),
        content: [
          {type: "text", text: "Browser screenshot saved to disk"},
        ],
        details: {
          action: "screenshot",
          artifact: {
            kind: "image",
            source: "browser",
            path: imagePath,
            mimeType: "image/png",
          },
        },
      });

      expect(message.content).toMatchObject([
        {type: "text", text: "Browser screenshot saved to disk"},
        {type: "image", mimeType: "image/png"},
      ]);
    } finally {
      await rm(directory, {recursive: true, force: true});
    }
  });

  it("rehydrates worker-visible image artifacts from their internal storage path", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "runtime-tool-artifact-worker-image-"));

    try {
      const storagePath = path.join(directory, "shot.png");
      await writeFile(storagePath, Buffer.from(ONE_PIXEL_PNG_BASE64, "base64"));

      const message = await rehydrateToolArtifactMessage({
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "browser",
        isError: false,
        timestamp: Date.now(),
        content: [
          {type: "text", text: "Browser screenshot saved to /artifacts/media/browser/thread-1/shot.png"},
        ],
        details: {
          action: "screenshot",
          artifact: {
            kind: "image",
            source: "browser",
            path: "/artifacts/media/browser/thread-1/shot.png",
            storagePath,
            mimeType: "image/png",
          },
        },
      });

      expect(message.content).toMatchObject([
        {type: "text", text: "Browser screenshot saved to /artifacts/media/browser/thread-1/shot.png"},
        {type: "image", mimeType: "image/png"},
      ]);
    } finally {
      await rm(directory, {recursive: true, force: true});
    }
  });

  it("rehydrates pdf artifacts from their preview image when available", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "runtime-tool-artifact-pdf-"));

    try {
      const previewPath = path.join(directory, "preview.png");
      await writeFile(previewPath, Buffer.from(ONE_PIXEL_PNG_BASE64, "base64"));

      const message = await rehydrateToolArtifactMessage({
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "view_media",
        isError: false,
        timestamp: Date.now(),
        content: [
          {type: "text", text: "PDF preview cached"},
        ],
        details: {
          kind: "pdf",
          artifact: {
            kind: "pdf",
            source: "view_media",
            path: path.join(directory, "document.pdf"),
            mimeType: "application/pdf",
            preview: {
              kind: "image",
              path: previewPath,
              mimeType: "image/png",
            },
          },
        },
      });

      expect(message.content).toMatchObject([
        {type: "text", text: "PDF preview cached"},
        {type: "image", mimeType: "image/png"},
      ]);
    } finally {
      await rm(directory, {recursive: true, force: true});
    }
  });

  it.each([
    ["empty", Buffer.alloc(0)],
    ["HTML", Buffer.from("<html>Denied</html>")],
    ["truncated", Buffer.from(ONE_PIXEL_PNG_BASE64, "base64").subarray(0, 55)],
  ])("keeps replay usable when an artifact becomes %s", async (_label, bytes) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "runtime-artifact-broken-"));
    try {
      const imagePath = path.join(directory, "image.jpg");
      await writeFile(imagePath, bytes);
      const original = {
        role: "toolResult" as const, toolCallId: "call-1", toolName: "view_media",
        isError: false, timestamp: Date.now(),
        content: [{type: "text" as const, text: "Original tool output"}],
        details: {artifact: {kind: "image", source: "view_media", path: imagePath, mimeType: "image/jpeg"}},
      };
      const replayed = await rehydrateToolArtifactMessage(original);
      expect(replayed.content).toEqual([
        ...original.content, {type: "text", text: IMAGE_UNAVAILABLE_NOTICE},
      ]);
      expect(original.content).toHaveLength(1);
      expect((await rehydrateToolArtifactMessage(replayed)).content).toEqual(replayed.content);
    } finally {
      await rm(directory, {recursive: true, force: true});
    }
  });

  it("removes invalid legacy inline images while preserving valid images and text", async () => {
    const valid = {type: "image" as const, mimeType: "image/png", data: ONE_PIXEL_PNG_BASE64};
    const replayed = await rehydrateToolArtifactMessage({
      role: "toolResult", toolCallId: "call-1", toolName: "browser", isError: false, timestamp: Date.now(),
      content: [{type: "text", text: "Screenshot"}, {type: "image", mimeType: "image/png", data: ""}, valid],
    });
    expect(replayed.content).toEqual([
      {type: "text", text: "Screenshot"}, valid, {type: "text", text: IMAGE_UNAVAILABLE_NOTICE},
    ]);
  });

  it("fails soft when the artifact file is gone", async () => {
    const message = await rehydrateToolArtifactMessage({
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "browser",
      isError: false,
      timestamp: Date.now(),
      content: [
        {type: "text", text: "Missing artifact"},
      ],
      details: {
        artifact: {
          kind: "image",
          source: "browser",
          path: "/definitely/missing/screenshot.png",
          mimeType: "image/png",
        },
      },
    });

    expect(message.content).toEqual([
      {type: "text", text: "Missing artifact"},
      {type: "text", text: IMAGE_UNAVAILABLE_NOTICE},
    ]);
  });
});
