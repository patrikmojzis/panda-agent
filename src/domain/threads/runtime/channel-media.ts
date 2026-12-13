import {isRecord} from "../../../lib/records.js";
import type {MediaDescriptor} from "../../channels/types.js";
import type {ThreadMessageRecord} from "./types.js";

function readMediaDescriptor(record: unknown): MediaDescriptor | null {
  if (
    !isRecord(record)
    || typeof record.id !== "string"
    || !record.id.trim()
    || typeof record.source !== "string"
    || !record.source.trim()
    || typeof record.connectorKey !== "string"
    || !record.connectorKey.trim()
    || typeof record.mimeType !== "string"
    || !record.mimeType.trim()
    || typeof record.sizeBytes !== "number"
    || !Number.isFinite(record.sizeBytes)
    || typeof record.localPath !== "string"
    || !record.localPath.trim()
    || typeof record.createdAt !== "number"
    || !Number.isFinite(record.createdAt)
  ) {
    return null;
  }

  return {
    id: record.id,
    source: record.source,
    connectorKey: record.connectorKey,
    mimeType: record.mimeType,
    sizeBytes: record.sizeBytes,
    localPath: record.localPath,
    ...(typeof record.originalFilename === "string" && record.originalFilename.trim()
      ? {originalFilename: record.originalFilename}
      : {}),
    ...(isRecord(record.metadata)
      ? {metadata: record.metadata as MediaDescriptor["metadata"]}
      : {}),
    createdAt: record.createdAt,
  };
}

/** Read validated channel attachment descriptors from a persisted input. */
export function readSourceMediaFromMessage(message: ThreadMessageRecord, source: string): readonly MediaDescriptor[] {
  const metadata = isRecord(message.metadata) ? message.metadata[source] : undefined;
  const media = isRecord(metadata) ? metadata.media : undefined;
  if (!Array.isArray(media)) {
    return [];
  }

  return media.flatMap((entry) => {
    const descriptor = readMediaDescriptor(entry);
    return descriptor ? [descriptor] : [];
  });
}
