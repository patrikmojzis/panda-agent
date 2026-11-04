import {readFile} from "node:fs/promises";

import type {ToolResultMessage} from "@earendil-works/pi-ai";

import {prepareImageForPrompt} from "../../lib/image-validation.js";
import {renderImagePreviewNotice} from "../../prompts/runtime/image-preview.js";
import {IMAGE_UNAVAILABLE_NOTICE} from "../../prompts/runtime/image-unavailable.js";
import {readNonNegativeNumber, readPositiveInteger} from "../../lib/numbers.js";
import {isRecord} from "../../lib/records.js";
import {trimToNull} from "../../lib/strings.js";
import {isJsonObject} from "../../lib/json.js";
import type {JsonObject, JsonValue} from "./types.js";

export interface ToolArtifactPreview {
  kind: "image";
  path: string;
  mimeType: string;
  bytes?: number;
  width?: number;
  height?: number;
}

export interface ToolArtifactDescriptor {
  kind: "image" | "pdf";
  source: "browser" | "view_media" | "image_generate";
  path: string;
  storagePath?: string;
  mimeType: string;
  bytes?: number;
  width?: number;
  height?: number;
  originalPath?: string;
  preview?: ToolArtifactPreview;
}

export function readToolArtifact(details: JsonValue | undefined): ToolArtifactDescriptor | null {
  if (!isRecord(details) || !isRecord(details.artifact)) {
    return null;
  }

  const artifact = details.artifact;
  const kind = artifact.kind === "image" || artifact.kind === "pdf" ? artifact.kind : null;
  const source = artifact.source === "browser"
    || artifact.source === "view_media"
    || artifact.source === "image_generate"
    ? artifact.source
    : null;
  const path = trimToNull(artifact.path);
  const mimeType = trimToNull(artifact.mimeType);

  if (!kind || !source || !path || !mimeType) {
    return null;
  }

  let preview: ToolArtifactPreview | undefined;
  if (isRecord(artifact.preview)) {
    const previewPath = trimToNull(artifact.preview.path);
    const previewMimeType = trimToNull(artifact.preview.mimeType);
    const previewBytes = readNonNegativeNumber(artifact.preview.bytes);
    const previewWidth = readPositiveInteger(artifact.preview.width);
    const previewHeight = readPositiveInteger(artifact.preview.height);
    if (artifact.preview.kind === "image" && previewPath && previewMimeType) {
      preview = {
        kind: "image",
        path: previewPath,
        mimeType: previewMimeType,
        ...(previewBytes !== undefined ? {bytes: previewBytes} : {}),
        ...(previewWidth !== undefined ? {width: previewWidth} : {}),
        ...(previewHeight !== undefined ? {height: previewHeight} : {}),
      };
    }
  }

  const artifactBytes = readNonNegativeNumber(artifact.bytes);
  const storagePath = trimToNull(artifact.storagePath);
  const artifactWidth = readPositiveInteger(artifact.width);
  const artifactHeight = readPositiveInteger(artifact.height);
  const originalPath = trimToNull(artifact.originalPath);

  return {
    kind,
    source,
    path,
    ...(storagePath ? {storagePath} : {}),
    mimeType,
    ...(artifactBytes !== undefined ? {bytes: artifactBytes} : {}),
    ...(artifactWidth !== undefined ? {width: artifactWidth} : {}),
    ...(artifactHeight !== undefined ? {height: artifactHeight} : {}),
    ...(originalPath ? {originalPath} : {}),
    ...(preview ? {preview} : {}),
  };
}

export function stripToolArtifactInlineImages(
  message: ToolResultMessage<JsonValue>,
): ToolResultMessage<JsonValue> {
  if (!readToolArtifact(message.details)) {
    return message;
  }

  const content = message.content.filter((part) => part.type !== "image");
  if (content.length === message.content.length) {
    return message;
  }

  return {
    ...message,
    content,
  };
}

export async function rehydrateToolArtifactMessage(
  message: ToolResultMessage<JsonValue>,
): Promise<ToolResultMessage<JsonValue>> {
  const content: ToolResultMessage<JsonValue>["content"] = [];
  let unavailable = false;
  let hasImage = false;
  let changed = false;
  for (const part of message.content) {
    if (part.type !== "image") {
      content.push(part);
      continue;
    }
    try {
      const prepared = await prepareImageForPrompt(Buffer.from(part.data, "base64"));
      content.push(prepared.resized ? {...part, data: prepared.bytes.toString("base64"), mimeType: prepared.mimeType}
        : prepared.mimeType === part.mimeType ? part : {...part, mimeType: prepared.mimeType});
      if (prepared.resized) {
        const text = renderImagePreviewNotice(prepared.originalWidth, prepared.originalHeight, prepared.width, prepared.height);
        if (!content.some(part => part.type === "text" && part.text.includes(text))) content.push({type: "text", text});
      }
      hasImage = true;
      changed ||= prepared.resized || prepared.mimeType !== part.mimeType;
    } catch {
      unavailable = true;
      changed = true;
    }
  }

  const artifact = readToolArtifact(message.details);
  const imagePath = artifact?.kind === "image"
    ? artifact.storagePath ?? artifact.path
    : artifact?.preview?.path;
  if (!hasImage && imagePath) {
    try {
      const bytes = await readFile(imagePath);
      const prepared = await prepareImageForPrompt(bytes);
      content.push({type: "image", data: prepared.bytes.toString("base64"), mimeType: prepared.mimeType});
      if (prepared.resized) {
        const text = renderImagePreviewNotice(prepared.originalWidth, prepared.originalHeight, prepared.width, prepared.height);
        if (!content.some(part => part.type === "text" && part.text.includes(text))) content.push({type: "text", text});
      }
      unavailable = false;
    } catch {
      unavailable = true;
    }
    changed = true;
  }
  if (unavailable && !content.some(part => part.type === "text" && part.text === IMAGE_UNAVAILABLE_NOTICE)) {
    content.push({type: "text", text: IMAGE_UNAVAILABLE_NOTICE});
  }
  return changed ? {...message, content} : message;
}

export function withArtifactDetails(
  details: JsonObject,
  artifact: ToolArtifactDescriptor,
): JsonObject {
  if (!isJsonObject(artifact)) {
    throw new Error("Tool artifact descriptor must be JSON-safe.");
  }

  return {
    ...details,
    artifact,
  };
}
