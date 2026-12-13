export const MEDIA_TOOL_DESCRIPTION = "Read an image, PDF preview, audio recording or sampled video with sound. On Codex Astra 6.3, use startSeconds to inspect later sections of a recording. Use attached clips directly without a separate transcription service.";

export function renderClipNotice(clip: {
  kind: "audio" | "video";
  startSeconds: number;
  durationSeconds: number;
  totalSeconds: number;
  frameCount: number;
  hasAudio: boolean;
}, filename: string): string {
  const end = clip.startSeconds + clip.durationSeconds;
  return [
    `Attached ${clip.kind} from ${filename}, ${clip.startSeconds.toFixed(2)}–${end.toFixed(2)}s of ${clip.totalSeconds.toFixed(2)}s.`,
    clip.frameCount ? `${clip.frameCount} sampled frames${clip.hasAudio ? " with audio" : " without audio"}. Brief events may be missed.` : "",
    end < clip.totalSeconds - 0.001 ? `Continue with view_media at startSeconds=${Number(end.toFixed(3))}.` : "",
    "Use this clip directly. Only use an external transcription service if explicitly requested.",
  ].filter(Boolean).join(" ");
}

export const CLIP_OMITTED = "Recording preview omitted from history. Reopen with view_media if needed.";
export const CLIP_UNAVAILABLE = "Recording could not be attached. Use view_media on the file to check it. Do not send it to an external transcription service without permission.";
export const CLIP_UNSUPPORTED = "Audio and video input requires openai-codex/gpt-6.3-astra. The original file is unchanged.";
