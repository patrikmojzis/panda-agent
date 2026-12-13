import {spawn} from "node:child_process";
import {once} from "node:events";
import {constants} from "node:fs";
import {open} from "node:fs/promises";

import {z} from "zod";

const MAX_INPUT_BYTES = 32 * 1024 * 1024;
const MAX_PIXELS = 4096 * 4096;
const MAX_FRAMES = 8;
const JPEG_END = Buffer.from([0xff, 0xd9]);
const probeSchema = z.object({
  format: z.object({format_name: z.string(), duration: z.string().optional()}),
  streams: z.array(z.object({
    codec_type: z.string(),
    codec_name: z.string().optional(),
    width: z.number().optional(),
    height: z.number().optional(),
    disposition: z.object({attached_pic: z.number()}),
  })),
});

interface ClipInfo {
  kind: "audio" | "video";
  totalSeconds: number;
  hasAudio: boolean;
  audioCodec?: string;
  formatName: string;
}

interface ProbeOptions {
  signal?: AbortSignal;
  maxBytes?: number;
}

function deadline(signal: AbortSignal | undefined, milliseconds: number): AbortSignal {
  const timeout = AbortSignal.timeout(milliseconds);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

// Pass only a seekable descriptor to FFmpeg. Even nested demuxers cannot open other files or URLs.
async function runMediaCommand(
  filePath: string,
  signal: AbortSignal,
  program: "ffprobe" | "ffmpeg",
  args: string[],
  maxOutput: number,
  maxBytes = MAX_INPUT_BYTES,
): Promise<Buffer> {
  signal.throwIfAborted();
  const file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !stat.size) throw new Error("Expected a non-empty local media file.");
    if (!Number.isFinite(maxBytes) || stat.size > Math.min(maxBytes, MAX_INPUT_BYTES)) {
      throw new Error("Media input exceeds the file size limit.");
    }
    const child = spawn(program, [
      "-v", "error", "-max_alloc", "67108864", "-max_pixels", String(MAX_PIXELS),
      "-threads", "1", "-max_streams", "12", "-protocol_whitelist", "fd",
      "-format_whitelist", "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,ogg,wav,mp3,flac,aac",
      ...args,
    ], {
      env: {PATH: process.env.PATH},
      stdio: [file.fd, "pipe", "ignore"],
      signal,
      killSignal: "SIGKILL",
    });
    let size = 0;
    const chunks: Buffer[] = [];
    child.stdout!.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxOutput) child.kill("SIGKILL");
      else chunks.push(chunk);
    });
    const [exitCode] = await once(child, "close");
    if (size > maxOutput) throw new Error("Decoded media exceeds the output size limit.");
    if (exitCode !== 0 || !size) throw new Error("Invalid or unsupported audio/video file.");
    return Buffer.concat(chunks, size);
  } finally {
    await file.close();
  }
}

/** Inspect local streams by content, excluding album art from the video track count. */
export async function inspectMediaClip(filePath: string, options: ProbeOptions = {}): Promise<ClipInfo> {
  const signal = deadline(options.signal, 8_000);
  const bytes = await runMediaCommand(filePath, signal, "ffprobe", [
    "-of", "json", "-show_entries",
    "format=duration,format_name:stream=codec_type,codec_name,width,height:stream_disposition=attached_pic",
    "-i", "fd:",
  ], 32_768, options.maxBytes);
  const {format, streams} = probeSchema.parse(JSON.parse(bytes.toString()));
  const audio = streams.find(stream => stream.codec_type === "audio");
  const video = streams.find(stream => stream.codec_type === "video" && !stream.disposition.attached_pic);
  if ((!video && !audio) || (audio && !audio.codec_name) || (video && (!video.codec_name
    || !video.width || !video.height || video.width * video.height > MAX_PIXELS))) {
    throw new Error("Unsupported media streams or dimensions.");
  }
  let totalSeconds = Number(format.duration);
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) {
    // Browser-recorded WebM often omits duration. Scan packet timestamps without decoding.
    const progress = await runMediaCommand(filePath, signal, "ffmpeg", [
      "-nostdin", "-i", "fd:", "-map", "0:V:0?", "-map", "0:a:0?", "-c", "copy",
      "-progress", "pipe:1", "-nostats", "-f", "null", "-",
    ], 32_768, options.maxBytes);
    totalSeconds = Number(progress.toString().match(/^out_time_us=(\d+)$/gm)?.at(-1)?.split("=")[1]) / 1e6;
  }
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) throw new Error("Unknown media duration.");
  return {
    kind: video ? "video" : "audio",
    totalSeconds,
    hasAudio: !!audio,
    audioCodec: audio?.codec_name,
    formatName: format.format_name,
  };
}

interface ClipOptions {
  startSeconds?: number;
  durationSeconds?: number;
  signal?: AbortSignal;
  audioOnly?: boolean;
}

/** Decode one bounded window into mono MP3 and evenly spaced, timestamped JPEG previews. */
export async function prepareMediaClip(filePath: string, options: ClipOptions = {}) {
  const startSeconds = options.startSeconds ?? 0;
  if (!Number.isFinite(startSeconds) || startSeconds < 0
    || (options.durationSeconds !== undefined && (!Number.isFinite(options.durationSeconds) || options.durationSeconds <= 0))) {
    throw new Error("Invalid media window.");
  }
  const signal = deadline(options.signal, 25_000);
  const {kind, totalSeconds, hasAudio} = await inspectMediaClip(filePath, {signal});
  if (options.audioOnly && kind === "video") throw new Error("Expected audio without a video track.");
  if (startSeconds >= totalSeconds) throw new Error("Media window starts after the end of the file.");
  const limit = kind === "video" ? 30 : 120;
  const durationSeconds = Math.min(totalSeconds - startSeconds, options.durationSeconds ?? limit, limit);
  const input = [
    "-nostdin", "-ss", String(startSeconds), "-t", String(durationSeconds), "-i", "fd:", "-map_metadata", "-1",
  ];
  const frames: Array<{seconds: number; mimeType: string; data: string}> = [];
  if (kind === "video") {
    const count = Math.min(MAX_FRAMES, Math.ceil(durationSeconds * 2));
    const scale = "scale='min(768,iw)':'min(768,ih)':force_original_aspect_ratio=decrease";
    const bytes = await runMediaCommand(filePath, signal, "ffmpeg", [
      ...input, "-map", "0:V:0", "-filter_threads", "1",
      "-vf", `fps=${count}/${durationSeconds}:start_time=0:round=up:eof_action=pass,${scale}`,
      "-frames:v", String(count), "-threads", "1", "-c:v", "mjpeg", "-q:v", "3", "-f", "image2pipe", "pipe:1",
    ], 5 * 1024 * 1024);
    let offset = 0;
    while (offset < bytes.length) {
      const end = bytes.indexOf(JPEG_END, offset);
      if (end < 0 || frames.length >= count) throw new Error("Invalid video preview.");
      frames.push({
        seconds: startSeconds + frames.length * durationSeconds / count,
        mimeType: "image/jpeg",
        data: bytes.subarray(offset, end + 2).toString("base64"),
      });
      offset = end + 2;
    }
  }
  const audio = hasAudio ? await runMediaCommand(filePath, signal, "ffmpeg", [
    ...input, "-map", "0:a:0", "-ac", "1", "-ar", "24000", "-b:a", "64k", "-f", "mp3", "pipe:1",
  ], 1024 * 1024) : undefined;
  return {
    kind, totalSeconds, startSeconds, durationSeconds, frames,
    ...(audio ? {audio: {mimeType: "audio/mpeg", data: audio.toString("base64")}} : {}),
  };
}
