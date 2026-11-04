import {mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";

import sharp from "sharp";

import {afterEach, describe, expect, it, vi} from "vitest";

import {Agent, type DefaultAgentSessionContext, MediaTool, RunContext, type ToolResultPayload,} from "../src/index.js";

const macOnlyIt = process.platform === "darwin" ? it : it.skip;

const ONE_PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4//8/AAX+Av5Y8msOAAAAAElFTkSuQmCC";

const SIMPLE_PDF = `%PDF-1.4
1 0 obj
<< /Type /Catalog /Pages 2 0 R >>
endobj
2 0 obj
<< /Type /Pages /Count 1 /Kids [3 0 R] >>
endobj
3 0 obj
<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>
endobj
4 0 obj
<< /Length 55 >>
stream
BT
/F1 24 Tf
72 72 Td
(Hello PDF) Tj
ET
endstream
endobj
5 0 obj
<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>
endobj
xref
0 6
0000000000 65535 f 
0000000010 00000 n 
0000000063 00000 n 
0000000122 00000 n 
0000000248 00000 n 
0000000353 00000 n 
trailer
<< /Size 6 /Root 1 0 R >>
startxref
423
%%EOF
`;

function createAgent() {
  return new Agent({
    name: "test-agent",
    instructions: "Use tools",
  });
}

function createRunContext(context: DefaultAgentSessionContext): RunContext<DefaultAgentSessionContext> {
  return new RunContext({
    agent: createAgent(),
    turn: 1,
    maxTurns: 5,
    messages: [],
    context,
  });
}

describe("MediaTool", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("returns an attached image for image files", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "runtime-media-image-"));
    try {
      const imagePath = path.join(workspace, "image.png");
      await writeFile(imagePath, Buffer.from(ONE_PIXEL_PNG_BASE64, "base64"));

      const tool = new MediaTool();
      const result = await tool.run(
        { path: "image.png" },
        createRunContext({ cwd: workspace }),
      ) as ToolResultPayload;

      expect(result.content[0]).toMatchObject({
        type: "text",
      });
      expect(result.content[1]).toMatchObject({
        type: "image",
        mimeType: "image/png",
      });
      expect(result.details).toMatchObject({
        kind: "image",
        originalPath: "image.png",
        artifact: {
          kind: "image",
          source: "view_media",
          path: imagePath,
          mimeType: "image/png",
          originalPath: "image.png",
        },
      });
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("attaches a bounded preview of a tall screenshot while preserving its source artifact", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "runtime-media-large-"));
    try {
      const imagePath = path.join(workspace, "page.png");
      const bytes = await sharp({create: {width: 1440, height: 28428, channels: 3, background: "white"}}).png().toBuffer();
      await writeFile(imagePath, bytes);
      const result = await new MediaTool().run({path: "page.png"}, createRunContext({cwd: workspace})) as ToolResultPayload;
      const attached = result.content.find(part => part.type === "image");
      expect(attached?.type).toBe("image");
      if (attached?.type !== "image") throw new Error("Expected image preview");
      const preview = await sharp(Buffer.from(attached.data, "base64")).metadata();
      expect(Math.ceil(preview.width! / 32) * Math.ceil(preview.height! / 32)).toBeLessThanOrEqual(30_000);
      expect(preview.width! / preview.height!).toBeCloseTo(1440 / 28428, 3);
      expect(result.content[0]).toMatchObject({type: "text", text: expect.stringContaining("original file is unchanged")});
      expect(result.details).toMatchObject({
        path: imagePath, width: 1440, height: 28428,
        artifact: {path: imagePath, width: 1440, height: 28428, bytes: bytes.length},
      });
      expect(await readFile(imagePath)).toEqual(bytes);
    } finally {
      await rm(workspace, {recursive: true, force: true});
    }
  });

  it.each([
    ["empty", Buffer.alloc(0)],
    ["HTML response", Buffer.from("<html>Access denied</html>")],
    ["truncated PNG", Buffer.from(ONE_PIXEL_PNG_BASE64, "base64").subarray(0, 55)],
    ["corrupt PNG with readable metadata", Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO6p6WQAAAAASUVORK5CYII=", "base64")],
  ])("rejects an %s image as a tool error", async (_label, bytes) => {
    const workspace = await mkdtemp(path.join(tmpdir(), "runtime-media-invalid-"));
    try {
      await writeFile(path.join(workspace, "image.jpg"), bytes);
      await expect(new MediaTool().run({path: "image.jpg"}, createRunContext({cwd: workspace})))
        .rejects.toThrow("Unable to read image");
    } finally {
      await rm(workspace, {recursive: true, force: true});
    }
  });

  it("uses the decoded MIME type when the file extension is wrong", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "runtime-media-mime-"));
    try {
      await writeFile(path.join(workspace, "image.jpg"), Buffer.from(ONE_PIXEL_PNG_BASE64, "base64"));
      const result = await new MediaTool().run({path: "image.jpg"}, createRunContext({cwd: workspace})) as ToolResultPayload;
      expect(result.content[1]).toMatchObject({type: "image", mimeType: "image/png"});
      expect(result.details).toMatchObject({artifact: {mimeType: "image/png", width: 1, height: 1}});
    } finally {
      await rm(workspace, {recursive: true, force: true});
    }
  });

  it("redacts persisted inline image blocks while keeping the artifact ref", () => {
    const tool = new MediaTool();
    const message = {
      role: "toolResult" as const,
      toolCallId: "call-1",
      toolName: "view_media",
      isError: false,
      timestamp: Date.now(),
      content: [
        {type: "text" as const, text: "Image file: image.png"},
        {type: "image" as const, data: "ZmFrZQ==", mimeType: "image/png"},
      ],
      details: {
        kind: "image",
        path: "/tmp/image.png",
        artifact: {
          kind: "image",
          source: "view_media",
          path: "/tmp/image.png",
          mimeType: "image/png",
        },
      },
    };

    const redacted = tool.redactResultMessage(message);

    expect(redacted.content).toEqual([
      {type: "text", text: "Image file: image.png"},
    ]);
    expect(redacted.details).toMatchObject({
      kind: "image",
      path: "/tmp/image.png",
      artifact: {
        kind: "image",
        source: "view_media",
        path: "/tmp/image.png",
        mimeType: "image/png",
      },
    });
  });

  macOnlyIt("returns a preview image for pdf files", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "runtime-media-pdf-"));
    const dataDir = await mkdtemp(path.join(tmpdir(), "runtime-media-store-"));
    try {
      vi.stubEnv("DATA_DIR", dataDir);
      const pdfPath = path.join(workspace, "document.pdf");
      await writeFile(pdfPath, SIMPLE_PDF, "utf8");

      const tool = new MediaTool();
      const result = await tool.run(
        { path: "document.pdf" },
        createRunContext({ cwd: workspace, agentKey: "jozef", threadId: "thread-1" }),
      ) as ToolResultPayload;

      expect(result.content[0]).toMatchObject({
        type: "text",
      });
      expect(result.content[1]).toMatchObject({
        type: "image",
        mimeType: "image/png",
      });
      expect(result.details).toMatchObject({
        kind: "pdf",
        originalPath: "document.pdf",
        artifact: {
          kind: "pdf",
          source: "view_media",
          path: pdfPath,
          mimeType: "application/pdf",
          originalPath: "document.pdf",
          preview: {
            kind: "image",
            mimeType: "image/png",
          },
        },
      });
      const previewPath = String((result.details as Record<string, unknown>).previewPath);
      expect(previewPath).toContain(path.join(dataDir, "agents", "jozef", "media", "view_media", "previews"));
      expect((await stat(previewPath)).isFile()).toBe(true);
    } finally {
      await rm(workspace, { recursive: true, force: true });
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  macOnlyIt("reuses the same durable preview path for repeated pdf views", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "runtime-media-pdf-cache-"));
    const dataDir = await mkdtemp(path.join(tmpdir(), "runtime-media-store-"));
    try {
      vi.stubEnv("DATA_DIR", dataDir);
      const pdfPath = path.join(workspace, "document.pdf");
      await writeFile(pdfPath, SIMPLE_PDF, "utf8");

      const tool = new MediaTool();
      const first = await tool.run(
        {path: "document.pdf"},
        createRunContext({cwd: workspace, agentKey: "jozef", threadId: "thread-1"}),
      ) as ToolResultPayload;
      const second = await tool.run(
        {path: "document.pdf"},
        createRunContext({cwd: workspace, agentKey: "jozef", threadId: "thread-2"}),
      ) as ToolResultPayload;

      expect((first.details as Record<string, unknown>).previewPath).toBe(
        (second.details as Record<string, unknown>).previewPath,
      );
    } finally {
      await rm(workspace, {recursive: true, force: true});
      await rm(dataDir, {recursive: true, force: true});
    }
  });

  it("reads runner agent-home paths when remote bash is enabled", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "runtime-media-remote-"));
    try {
      vi.stubEnv("BASH_EXECUTION_MODE", "remote");
      vi.stubEnv("BASH_SERVER_CWD_TEMPLATE", "/root/.panda/agents/{agentKey}");
      vi.stubEnv("DATA_DIR", dataDir);

      const localImagePath = path.join(dataDir, "agents", "jozef", "media", "telegram", "photo.png");
      await mkdir(path.dirname(localImagePath), {recursive: true});
      await writeFile(localImagePath, Buffer.from(ONE_PIXEL_PNG_BASE64, "base64"));

      const tool = new MediaTool();
      const originalPath = "/root/.panda/agents/jozef/media/telegram/photo.png";
      const result = await tool.run(
        {path: originalPath},
        createRunContext({agentKey: "jozef"}),
      ) as ToolResultPayload;
      const resolvedLocalImagePath = await realpath(localImagePath);

      expect(result.content[1]).toMatchObject({
        type: "image",
        mimeType: "image/png",
      });
      expect(result.details).toMatchObject({
        kind: "image",
        path: resolvedLocalImagePath,
        originalPath,
        artifact: {
          kind: "image",
          source: "view_media",
          path: resolvedLocalImagePath,
          mimeType: "image/png",
          originalPath,
        },
      });
    } finally {
      await rm(dataDir, {recursive: true, force: true});
    }
  });
});
