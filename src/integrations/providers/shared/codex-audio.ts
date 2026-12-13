import type {Context, ImageContent, SimpleStreamOptions, TextContent} from "@earendil-works/pi-ai";

import {isClipBlock, readAudioContent} from "../../../kernel/agent/audio-content.js";
import {generateOpaqueToken} from "../../../lib/opaque-tokens.js";
import {isRecord} from "../../../lib/records.js";

/** Audio input and audio tool results have been verified on this Codex transport. */
export function supportsCodexAudio(providerName: string, modelId: string): boolean {
  return providerName === "openai-codex" && modelId === "gpt-6.3-astra";
}

function codexContent(parts: (TextContent | ImageContent)[]) {
  const content = [];
  for (const part of parts) {
    if (part.type === "image") {
      content.push({type: "input_image", detail: "auto", image_url: `data:${part.mimeType};base64,${part.data}`});
      continue;
    }
    // Drop unpaired surrogates, as pi-ai does for its own text blocks.
    const text = part.text.replace(/[\uD800-\uDFFF]/gu, "");
    if (text) content.push({type: "input_text", text});
    const audio = readAudioContent(part);
    if (audio) content.push({type: "input_audio", audio_url: `data:${audio.mimeType};base64,${audio.data}`});
  }
  return content;
}

/**
 * pi-ai merges tool text, moves images and can insert missing tool results.
 * Mark each clip separately to restore its block order, including silent video.
 */
export function prepareCodexAudio(context: Context, options: SimpleStreamOptions) {
  const clips = new Map<string, (TextContent | ImageContent)[]>();
  const messages = context.messages.map(message => {
    if (message.role === "assistant" || typeof message.content === "string"
      || !message.content.some(isClipBlock)) return message;
    const marker = generateOpaqueToken("audio");
    clips.set(marker, message.content);
    return {...message, content: [{type: "text" as const, text: marker}]};
  });
  if (!clips.size) return {context, options};

  const onPayload = (payload: unknown) => {
    if (!isRecord(payload) || !Array.isArray(payload.input)) throw new Error("Missing Codex input for audio.");
    const pending = new Map(clips);
    for (const item of payload.input) {
      if (!isRecord(item)) continue;
      const field = item.role === "user" ? "content" : item.type === "function_call_output" ? "output" : null;
      if (!field) continue;
      const value = item[field];
      const marker = Array.isArray(value) && value.length === 1 && isRecord(value[0]) ? value[0].text : value;
      if (typeof marker !== "string") continue;
      const parts = pending.get(marker);
      if (!parts) continue;
      item[field] = codexContent(parts);
      pending.delete(marker);
    }
    if (pending.size) throw new Error("Codex audio input was lost during serialization.");
  };
  return {context: {...context, messages}, options: {...options, onPayload}};
}
