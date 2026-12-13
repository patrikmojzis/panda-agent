import path from "node:path";

import {supportsCodexAudio} from "../../integrations/providers/shared/codex-audio.js";
import {audioText} from "../../kernel/agent/audio-content.js";
import type {ToolResultPayload} from "../../kernel/agent/types.js";
import {resolveModelSelector} from "../../kernel/models/model-selector.js";
import {prepareMediaClip} from "../../lib/media-clip.js";
import {renderClipNotice} from "../../prompts/runtime/media-clip.js";

export function supportsMediaClips(model: string): boolean {
  const {providerName, modelId} = resolveModelSelector(model);
  return supportsCodexAudio(providerName, modelId);
}

export async function clipPayload(
  filePath: string,
  options: Parameters<typeof prepareMediaClip>[1],
): Promise<ToolResultPayload> {
  const {kind, startSeconds, durationSeconds, totalSeconds, frames, audio} = await prepareMediaClip(filePath, options);
  const details = {
    kind, path: filePath, startSeconds, durationSeconds, totalSeconds,
    frameCount: frames.length, hasAudio: !!audio,
  };
  const content: ToolResultPayload["content"] = [
    audioText(renderClipNotice(details, path.basename(filePath)), audio && {...audio, durationSeconds}),
  ];
  for (const frame of frames) {
    content.push({type: "text", text: `Frame near ${frame.seconds.toFixed(2)}s`},
      {type: "image", data: frame.data, mimeType: frame.mimeType});
  }
  return {content, details};
}
