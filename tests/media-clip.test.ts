import {execFileSync, spawnSync} from "node:child_process";
import {mkdtemp, rm, truncate, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";

import {afterEach, beforeEach, describe, expect, it} from "vitest";

import {inspectMediaClip, prepareMediaClip} from "../src/lib/media-clip.js";

const canDecode = ["ffmpeg", "ffprobe"].every(tool =>
  /^\s*fd\s*$/m.test(spawnSync(tool, ["-v", "error", "-protocols"], {encoding: "utf8"}).stdout ?? ""),
);

let root: string;
let file: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "panda-clip-"));
  file = path.join(root, "attachment");
});
afterEach(async () => {
  await rm(root, {recursive: true, force: true});
});

it("rejects empty, oversized and non-regular input before starting a decoder", async () => {
  await writeFile(file, "");
  await expect(inspectMediaClip(file)).rejects.toThrow("non-empty");
  await expect(inspectMediaClip(root)).rejects.toThrow("non-empty");
  await truncate(file, 64);
  await expect(inspectMediaClip(file, {maxBytes: 32})).rejects.toThrow("size limit");
  await truncate(file, 32 * 1024 * 1024 + 1);
  await expect(inspectMediaClip(file, {maxBytes: 64 * 1024 * 1024})).rejects.toThrow("size limit");
});

it("rejects invalid windows and honors cancellation before opening input", async () => {
  await expect(prepareMediaClip(file, {startSeconds: -1})).rejects.toThrow("window");
  await expect(prepareMediaClip(file, {durationSeconds: 0})).rejects.toThrow("window");
  await expect(prepareMediaClip(file, {durationSeconds: Infinity})).rejects.toThrow("window");
  await expect(prepareMediaClip(file, {signal: AbortSignal.abort()})).rejects.toMatchObject({name: "AbortError"});
});

describe.skipIf(!canDecode)("local FFmpeg media decoding", () => {
  function generate(...args: string[]): void {
    execFileSync("ffmpeg", ["-v", "error", "-nostdin", "-threads", "1", ...args, file], {timeout: 10_000});
  }

  it.each([
    ["ogg", "libopus"],
    ["mp3", "libmp3lame"],
    ["ipod", "aac"],
    ["wav", "pcm_s16le"],
  ])("converts extensionless %s audio to mono 24 kHz MP3", async (format, codec) => {
    generate("-f", "lavfi", "-i", "sine=duration=1", "-c:a", codec, "-f", format);
    const clip = await prepareMediaClip(file, {audioOnly: true});
    expect(clip).toMatchObject({kind: "audio", frames: [], audio: {mimeType: "audio/mpeg"}});
    if (format === "ogg") expect((await inspectMediaClip(file)).audioCodec).toBe("opus");
    const bytes = Buffer.from(clip.audio!.data, "base64");
    const audio = execFileSync("ffprobe", [
      "-v", "error", "-show_entries", "stream=codec_name,channels,sample_rate", "-of", "json", "pipe:0",
    ], {input: bytes, encoding: "utf8"});
    expect(JSON.parse(audio).streams).toEqual([{codec_name: "mp3", channels: 1, sample_rate: "24000"}]);
  });

  it("measures unfinalized WebM recordings and caps long audio windows", async () => {
    const bytes = execFileSync("ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "anullsrc=r=24000:cl=mono:d=125",
      "-c:a", "libopus", "-f", "webm", "pipe:1",
    ]);
    await writeFile(file, bytes);
    const clip = await prepareMediaClip(file, {durationSeconds: 125});
    expect(clip.durationSeconds).toBe(120);
    expect(clip.totalSeconds).toBeCloseTo(125, 1);
    expect(clip.audio?.data.length).toBeGreaterThan(1_000_000);
    await expect(prepareMediaClip(file, {startSeconds: 126})).rejects.toThrow("after the end");
  });

  it("samples a bounded window with timestamps and sound, never treating video as an audio note", async () => {
    generate("-f", "lavfi", "-i", "testsrc2=size=960x540:rate=3:duration=34",
      "-f", "lavfi", "-i", "sine=duration=34", "-c:v", "mpeg4", "-c:a", "aac", "-f", "mp4");
    await expect(prepareMediaClip(file, {audioOnly: true})).rejects.toThrow("video track");
    const clip = await prepareMediaClip(file, {startSeconds: 2, durationSeconds: 31});
    expect(clip.kind).toBe("video");
    expect(clip.durationSeconds).toBe(30);
    expect(clip.frames).toHaveLength(8);
    expect(clip.frames[0]?.seconds).toBe(2);
    expect(clip.frames.at(-1)?.seconds).toBeLessThan(32);
    expect(clip.audio?.mimeType).toBe("audio/mpeg");
    const dimensions = execFileSync("ffprobe", [
      "-v", "error", "-show_entries", "stream=width,height", "-of", "json", "pipe:0",
    ], {input: Buffer.from(clip.frames[0]!.data, "base64"), encoding: "utf8"});
    expect(JSON.parse(dimensions).streams).toEqual([{width: 768, height: 432}]);
  });

  it("previews silent video without inventing audio", async () => {
    generate("-f", "lavfi", "-i", "color=red:size=80x80:duration=1", "-c:v", "mpeg4", "-f", "mov");
    const clip = await prepareMediaClip(file);
    expect(clip.audio).toBeUndefined();
    expect(clip.frames[0]).toMatchObject({mimeType: "image/jpeg", seconds: 0});
  });

  it("rejects playlists even when they reference a readable local clip", async () => {
    generate("-f", "lavfi", "-i", "sine=duration=1", "-f", "wav");
    const playlist = path.join(root, "playlist");
    await writeFile(playlist, "ffconcat version 1.0\nfile attachment\n");
    await expect(prepareMediaClip(playlist)).rejects.toThrow("unsupported");
  });
});
