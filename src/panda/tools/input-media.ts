import type {Message} from "@earendil-works/pi-ai";

import {resolveContextPath} from "../../app/runtime/panda-path-context.js";
import type {DefaultAgentSessionContext} from "../../app/runtime/panda-session-context.js";
import {resolveStoredMediaPath} from "../../domain/channels/media-store.js";
import {readSourceMediaFromMessage} from "../../domain/threads/runtime/channel-media.js";
import type {ThreadMessageRecord} from "../../domain/threads/runtime/types.js";
import {resolveAgentMediaDir} from "../../lib/data-dir.js";
import {isRecord} from "../../lib/records.js";
import {CLIP_UNAVAILABLE} from "../../prompts/runtime/media-clip.js";
import {clipPayload, supportsMediaClips} from "./media-clip.js";

/** Only prepare a direct attachment from the admitted sender and the current agent's own media tree. */
export async function prepareInputMedia(
  record: ThreadMessageRecord,
  model: string,
  signal: AbortSignal,
  context: DefaultAgentSessionContext,
): Promise<Message | undefined> {
  const {message, source, metadata} = record;
  if (message.role !== "user" || !record.identityId || !context.agentKey
    || !["telegram", "discord", "whatsapp"].includes(source)
    || !isRecord(metadata) || !isRecord(metadata.route) || metadata.route.source !== source
    || !supportsMediaClips(model)) return;
  const route = metadata.route;
  const media = readSourceMediaFromMessage(record, source).find(item =>
    item.source === source && item.connectorKey === route.connectorKey
    && /^(audio|video)\//i.test(item.mimeType)
    && (!isRecord(item.metadata) || (
      !["sticker", "animation"].includes(String(item.metadata.telegramMediaKind))
      && !item.metadata.discordMediaKind
    )));
  if (!media) return;

  const content = typeof message.content === "string"
    ? [{type: "text" as const, text: message.content}]
    : [...message.content];
  try {
    const file = await resolveStoredMediaPath(
      resolveAgentMediaDir(context.agentKey), media, resolveContextPath(media.localPath, context),
    );
    if (!file) return;
    const clip = await clipPayload(file, {signal, audioOnly: /^audio\//i.test(media.mimeType)});
    content.push(...clip.content);
  } catch {
    signal.throwIfAborted();
    content.push({type: "text", text: CLIP_UNAVAILABLE});
  }
  return {...message, content};
}
