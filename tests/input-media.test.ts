import {mkdir, mkdtemp, rm, symlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";

import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";

import type {ThreadMessageRecord} from "../src/domain/threads/runtime/types.js";
import {Agent} from "../src/kernel/agent/agent.js";
import {readAudioContent} from "../src/kernel/agent/audio-content.js";
import {RunContext} from "../src/kernel/agent/run-context.js";
import {estimateVisibleMessageTokens} from "../src/kernel/transcript/token-estimation.js";
import * as decoder from "../src/lib/media-clip.js";
import {prepareInputMedia} from "../src/panda/tools/input-media.js";
import {MediaTool} from "../src/panda/tools/media-tool.js";

const context = {agentKey: "test", sessionId: "session", threadId: "thread"};
const signal = new AbortController().signal;
const model = "openai-codex/gpt-6.3-astra";
const clip = {
  kind: "audio" as const, totalSeconds: 148, startSeconds: 0, durationSeconds: 120, frames: [],
  audio: {mimeType: "audio/mpeg", data: "dm9pY2U="},
};
let directory: string;
let file: string;

function input(source: string, extra = {}): ThreadMessageRecord {
  return {
    id: "input", threadId: "thread", createdAt: 1, sequence: 1, source, origin: "input", identityId: "sender",
    message: {role: "user", timestamp: 1, content: "attached"},
    metadata: {
      route: {source, connectorKey: "account"},
      [source]: {media: [{
        id: "clip", source, connectorKey: "account", mimeType: "audio/ogg", localPath: file,
        createdAt: 1, sizeBytes: 4, ...extra,
      }]},
    },
  };
}

describe("channel recording intake", () => {
  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "panda-input-"));
    vi.stubEnv("DATA_DIR", directory);
    vi.stubEnv("BASH_EXECUTION_MODE", "remote");
    vi.stubEnv("BASH_SERVER_CWD_TEMPLATE", path.join(directory, "agents/{agentKey}"));
    vi.spyOn(decoder, "prepareMediaClip").mockResolvedValue(clip);
    file = path.join(directory, "agents/test/media/discord/account/1970-01/clip.ogg");
    await mkdir(path.dirname(file), {recursive: true});
    await writeFile(file, "test");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(directory, {recursive: true, force: true});
  });

  it("uses a bounded direct Discord upload, includes duration in budgets and preserves the original message", async () => {
    const record = input("discord", {metadata: {discordAttachmentId: "upload"}});
    const message = await prepareInputMedia(record, "gpt", signal, context);
    if (message?.role !== "user" || typeof message.content === "string") throw Error("missing user clip");
    expect(readAudioContent(message.content[1])).toMatchObject(clip.audio);
    expect(message.content[1]).toMatchObject({text: expect.stringContaining("startSeconds=120")});
    expect(estimateVisibleMessageTokens(message, () => 1)).toBe(1202);
    expect(record.message.content).toBe("attached");
    expect(decoder.prepareMediaClip).toHaveBeenCalledWith(expect.any(String), {signal, audioOnly: true});
  });

  it("keeps mismatched sources, other agents, embeds, unknown senders and gateway or mail files out of automatic input", async () => {
    for (const record of [
      input("gateway"), input("email"), input("discord", {source: "telegram"}),
      input("discord", {metadata: {discordMediaKind: "embed"}}),
      input("telegram", {metadata: {telegramMediaKind: "sticker"}}),
      input("discord", {connectorKey: "wrong"}), input("discord", {sizeBytes: 3}),
      {...input("discord"), identityId: undefined},
    ]) {
      expect(await prepareInputMedia(record, model, signal, context)).toBeUndefined();
    }
    const outside = path.join(directory, "outside.ogg");
    await writeFile(outside, "test");
    await rm(file);
    await symlink(outside, file);
    await prepareInputMedia(input("discord"), model, signal, context);
    expect(decoder.prepareMediaClip).not.toHaveBeenCalled();
  });

  it("keeps file references and rejects unsupported tool calls before decoding on pinned models", async () => {
    const pinned = "openai-codex/gpt-6.1-sol";
    expect(await prepareInputMedia(input("discord"), pinned, signal, context)).toBeUndefined();
    const run = new RunContext({agent: new Agent(), model: pinned, turn: 1, maxTurns: 1, messages: [], context});
    await expect(new MediaTool().run({path: file}, run)).rejects.toThrow("openai-codex/gpt-6.3-astra");
    expect(decoder.prepareMediaClip).not.toHaveBeenCalled();
  });

  it("preserves the input on decode failure without leaking errors and propagates aborts", async () => {
    vi.mocked(decoder.prepareMediaClip).mockRejectedValue(new Error("decoder details"));
    const result = await prepareInputMedia(input("discord"), model, signal, context);
    expect(result?.content).toMatchObject([{text: "attached"}, {text: expect.stringContaining("could not be attached")}]);
    expect(JSON.stringify(result)).not.toContain("decoder details");
    await expect(prepareInputMedia(input("discord"), model, AbortSignal.abort(), context)).rejects.toMatchObject({name: "AbortError"});
  });
});
