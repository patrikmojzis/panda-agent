import type {TextContent} from "@earendil-works/pi-ai";

interface AudioContent {
  data: string;
  mimeType: string;
  durationSeconds: number;
}

// pi-ai accepts text and images. Keep the optional soundtrack off the serialized message.
const clips = new WeakMap<object, AudioContent | undefined>();

/** Mark the start of a live clip, including a silent video with only image blocks. */
export function audioText(text: string, value?: AudioContent): TextContent {
  const block: TextContent = {type: "text", text};
  clips.set(block, value);
  return block;
}

/** Identify live clip results before they are reduced to replayable text. */
export function isClipBlock(block: object): boolean {
  return clips.has(block);
}

/** Only live blocks can supply audio to an inference request. */
export function readAudioContent(block: unknown): AudioContent | undefined {
  return typeof block === "object" && block ? clips.get(block) : undefined;
}
