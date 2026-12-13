import {execFile} from "node:child_process";
import {createHash, randomUUID} from "node:crypto";
import {mkdir, mkdtemp, readdir, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {promisify} from "node:util";

import type {ToolResultMessage} from "@earendil-works/pi-ai";
import {z} from "zod";

import {isClipBlock} from "../../kernel/agent/audio-content.js";
import {CLIP_OMITTED, CLIP_UNSUPPORTED, MEDIA_TOOL_DESCRIPTION} from "../../prompts/runtime/media-clip.js";
import {clipPayload, supportsMediaClips} from "./media-clip.js";
import {Tool} from "../../kernel/agent/tool.js";
import {ToolError} from "../../kernel/agent/exceptions.js";
import type {RunContext} from "../../kernel/agent/run-context.js";
import {stripToolArtifactInlineImages, withArtifactDetails} from "../../kernel/agent/tool-artifacts.js";
import type {ToolResultPayload} from "../../kernel/agent/types.js";
import type {JsonValue} from "../../lib/json.js";
import type {DefaultAgentSessionContext} from "../../app/runtime/panda-session-context.js";
import {resolveContextPath} from "../../app/runtime/panda-path-context.js";
import {prepareImageForPrompt} from "../../lib/image-validation.js";
import {renderImagePreviewNotice} from "../../prompts/runtime/image-preview.js";
import {assertPathReadable} from "../../lib/fs.js";
import {resolveToolArtifactMediaRoot} from "./artifact-paths.js";

const execFileAsync = promisify(execFile);
const DEFAULT_PDF_PREVIEW_SIZE = 1600;
const CLIP_EXTENSIONS = new Set([
  ".aac", ".bin", ".flac", ".m4a", ".m4v", ".mka", ".mkv", ".mov", ".mp3", ".mp4", ".oga", ".ogg", ".opus", ".wav", ".webm",
]);
const IMAGE_EXTENSIONS = new Map<string, string>([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
  [".bmp", "image/bmp"],
  [".tif", "image/tiff"],
  [".tiff", "image/tiff"],
]);

export interface MediaToolOptions {
  pdfPreviewSize?: number;
}

async function writeDurablePdfPreview(
  previewPath: string,
  sourcePath: string,
  previewSize: number,
  context: DefaultAgentSessionContext | undefined,
  env: NodeJS.ProcessEnv,
): Promise<{path: string; bytes: Buffer; width: number; height: number}> {
  const root = resolveToolArtifactMediaRoot({
    context,
    env,
    source: "view_media",
  });
  const artifactDir = path.join(root, "view_media", "previews");
  await mkdir(artifactDir, {recursive: true});

  const cacheKey = createHash("sha256")
    .update(sourcePath)
    .update("\0")
    .update(String(previewSize))
    .digest("hex");
  const destination = path.join(artifactDir, `${cacheKey}.png`);
  const metadata = await prepareImageForPrompt(await readFile(previewPath));
  const bytes = metadata.bytes;
  await writeFile(destination, bytes);

  return {
    path: destination,
    bytes,
    width: metadata.width,
    height: metadata.height,
  };
}

async function imagePayload(filePath: string, originalPath: string): Promise<ToolResultPayload> {
  const bytes = await readFile(filePath);
  let metadata;
  try {
    metadata = await prepareImageForPrompt(bytes);
  } catch (error) {
    throw new ToolError(`Unable to read image ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const {originalMimeType: mimeType, originalWidth: width, originalHeight: height} = metadata;

  const details = withArtifactDetails({
    kind: "image",
    path: filePath,
    originalPath,
    mimeType,
    bytes: bytes.length,
    ...(metadata.resized ? {previewWidth: metadata.width, previewHeight: metadata.height} : {}),
    width,
    height,
  }, {
    kind: "image",
    source: "view_media",
    path: filePath,
    mimeType,
    bytes: bytes.length,
    width,
    height,
    originalPath,
  });

  return {
    content: [
      {
        type: "text",
        text: [
          `Image file: ${path.basename(filePath)}`,
          `Resolved path: ${filePath}`,
          `Dimensions: ${width} x ${height}`,
          ...(metadata.resized ? [renderImagePreviewNotice(width, height, metadata.width, metadata.height)] : []),
        ].join("\n"),
      },
      {
        type: "image",
        data: metadata.bytes.toString("base64"),
        mimeType: metadata.mimeType,
      },
    ],
    details,
  };
}

async function pdfPayload(
  filePath: string,
  originalPath: string,
  previewSize: number,
  context: DefaultAgentSessionContext | undefined,
  env: NodeJS.ProcessEnv,
): Promise<ToolResultPayload> {
  const tempDirectory = await mkdtemp(path.join(tmpdir(), `runtime-pdf-preview-${randomUUID()}-`));

  try {
    await execFileAsync("qlmanage", ["-t", "-s", String(previewSize), "-o", tempDirectory, filePath], {
      encoding: "utf8",
    });

    const generatedFiles = (await readdir(tempDirectory))
      .filter((entry) => entry.toLowerCase().endsWith(".png"))
      .map((entry) => path.join(tempDirectory, entry));

    const previewPath = generatedFiles[0];
    if (!previewPath) {
      throw new ToolError(`Unable to render a preview for ${filePath}`);
    }

    const durablePreview = await writeDurablePdfPreview(previewPath, filePath, previewSize, context, env);
    const metadata = durablePreview;

    const details = withArtifactDetails({
      kind: "pdf",
      path: filePath,
      originalPath,
      previewPath: durablePreview.path,
      previewMimeType: "image/png",
      previewBytes: durablePreview.bytes.length,
      ...(metadata.width !== undefined ? { previewWidth: metadata.width } : {}),
      ...(metadata.height !== undefined ? { previewHeight: metadata.height } : {}),
    }, {
      kind: "pdf",
      source: "view_media",
      path: filePath,
      mimeType: "application/pdf",
      originalPath,
      preview: {
        kind: "image",
        path: durablePreview.path,
        mimeType: "image/png",
        bytes: durablePreview.bytes.length,
        ...(metadata.width !== undefined ? {width: metadata.width} : {}),
        ...(metadata.height !== undefined ? {height: metadata.height} : {}),
      },
    });

    return {
      content: [
        {
          type: "text",
          text: [
            `PDF file: ${path.basename(filePath)}`,
            `Resolved path: ${filePath}`,
            "Attached preview image is generated from the PDF in this environment.",
          ].join("\n"),
        },
        {
          type: "image",
          data: durablePreview.bytes.toString("base64"),
          mimeType: "image/png",
        },
      ],
      details,
    };
  } catch (error) {
    if (error instanceof ToolError) {
      throw error;
    }

    const message = error instanceof Error ? error.message : String(error);
    throw new ToolError(`Unable to render PDF preview for ${filePath}: ${message}`);
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

export class MediaTool<TContext = DefaultAgentSessionContext> extends Tool<typeof MediaTool.schema, TContext> {
  static schema = z.object({
    path: z.string().trim().min(1).describe(
      "Absolute path or path relative to the current working directory. In remote bash mode, agent-home runner paths are translated automatically.",
    ),
    startSeconds: z.number().nonnegative().optional().describe("Start of the recording window in seconds."),
    durationSeconds: z.number().positive().optional().describe("Up to 120 seconds of audio or 30 seconds of video."),
  });

  name = "view_media";
  description = MEDIA_TOOL_DESCRIPTION;
  schema = MediaTool.schema;

  private readonly pdfPreviewSize: number;

  constructor(options: MediaToolOptions = {}) {
    super();
    this.pdfPreviewSize = options.pdfPreviewSize ?? DEFAULT_PDF_PREVIEW_SIZE;
  }

  override formatCall(args: Record<string, unknown>): string {
    return typeof args.path === "string" ? args.path : super.formatCall(args);
  }

  override redactResultMessage(message: ToolResultMessage<JsonValue>): ToolResultMessage<JsonValue> {
    if (message.toolName !== this.name) {
      return message;
    }

    if (message.content.some(isClipBlock)) {
      return {...message, content: [{type: "text", text: CLIP_OMITTED}]};
    }
    return stripToolArtifactInlineImages(message);
  }

  async handle(
    args: z.output<typeof MediaTool.schema>,
    run: RunContext<TContext>,
  ): Promise<ToolResultPayload> {
    const resolvedPath = resolveContextPath(args.path, run.context);
    await assertPathReadable(resolvedPath, (missingPath) => new ToolError(`No readable file found at ${missingPath}`));

    const extension = path.extname(resolvedPath).toLowerCase();
    const mimeType = IMAGE_EXTENSIONS.get(extension);
    if (mimeType) {
      return imagePayload(resolvedPath, args.path);
    }

    if (extension === ".pdf") {
      return pdfPayload(
        resolvedPath,
        args.path,
        this.pdfPreviewSize,
        run.context as DefaultAgentSessionContext | undefined,
        process.env,
      );
    }

    // Gateway v2 stores uploads as an extensionless payload. The decoder verifies the actual streams.
    if (!extension || CLIP_EXTENSIONS.has(extension)) {
      if (run.model && !supportsMediaClips(run.model)) throw new ToolError(CLIP_UNSUPPORTED);
      try {
        return await clipPayload(resolvedPath, {
          startSeconds: args.startSeconds, durationSeconds: args.durationSeconds, signal: run.signal,
        });
      } catch (error) {
        run.signal?.throwIfAborted();
        throw new ToolError(`Unable to read recording: ${error instanceof Error ? error.message : "decode failed"}`);
      }
    }

    throw new ToolError(
      `Unsupported file type for ${resolvedPath}. Supported types are images (${[...IMAGE_EXTENSIONS.keys()].join(", ")}), .pdf, audio and video.`,
    );
  }
}
