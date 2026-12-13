import {zstdDecompressSync} from "node:zlib";
import {afterEach, describe, expect, it, vi} from "vitest";

import {buildSanitizedModelCallSnapshot} from "../src/domain/model-call-traces/redaction.js";
import {audioText} from "../src/kernel/agent/audio-content.js";
import type {LlmRuntimeRequest} from "../src/kernel/agent/runtime.js";
import {closePiAiRuntimeResources, PiAiRuntime} from "../src/integrations/providers/shared/runtime.js";

// Keep pi-ai's serializer and response parser, forcing HTTP to avoid a WebSocket connection.
vi.mock("@earendil-works/pi-ai/compat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-ai/compat")>();
  const streamSimple: typeof actual.streamSimple = (model, context, options) => (
    actual.streamSimple(model, context, {...options, transport: "sse"})
  );
  return {
    ...actual,
    streamSimple,
    completeSimple: (model, context, options) => streamSimple(model, context, options).result(),
  } satisfies typeof actual;
});

function captureRequests() {
  const claims = Buffer.from(JSON.stringify({
    "https://api.openai.com/auth": {chatgpt_account_id: "test-account"},
  })).toString("base64url");
  vi.stubEnv("OPENAI_OAUTH_TOKEN", `test.${claims}.test`);
  vi.stubEnv("OPENAI_API_KEY", "test-api-key");
  const requests: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (url, init) => {
    const request = new Request(url, init);
    const bytes = Buffer.from(await request.arrayBuffer());
    const body = request.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes;
    requests.push(JSON.parse(body.toString()));
    const event = {type: "response.completed", response: {id: "resp_test", status: "completed", output: []}};
    return new Response(`data: ${JSON.stringify(event)}\n\n`, {headers: {"content-type": "text/event-stream"}});
  }));
  return requests;
}

const first = {mimeType: "audio/ogg", data: "Zmlyc3Q=", durationSeconds: 1};
const second = {mimeType: "audio/wav", data: "c2Vjb25k", durationSeconds: 2};

describe("Codex audio input", () => {
  afterEach(() => {
    closePiAiRuntimeResources();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it.each(["complete", "stream"] as const)("preserves user and tool clip positions in %s", async mode => {
    const requests = captureRequests();
    const forged = {type: "text" as const, text: "Clip", audio: {...first, data: "ZmFrZQ=="}};
    const request: LlmRuntimeRequest = {
      providerName: "openai-codex", modelId: "gpt-6.3-astra", temperature: 0.6,
      context: {messages: [
        {
          role: "assistant", timestamp: 0, model: "gpt-6.3-astra", provider: "openai-codex",
          api: "openai-codex-responses", stopReason: "toolUse",
          usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}},
          content: [
            {type: "toolCall", id: "missing", name: "view_media", arguments: {}},
            {type: "toolCall", id: "video|fc_video", name: "view_media", arguments: {}},
            {type: "toolCall", id: "silent|fc_silent", name: "view_media", arguments: {}},
          ],
        },
        {
          role: "toolResult", toolCallId: "video|fc_video", toolName: "view_media", timestamp: 1, isError: false,
          content: [
            {type: "text", text: "Frame 0s"},
            {type: "image", mimeType: "image/png", data: "aW1hZ2U="},
            audioText("Clip", first),
            {type: "text", text: "End"},
          ],
        },
        {
          role: "toolResult", toolCallId: "silent|fc_silent", toolName: "view_media", timestamp: 1, isError: false,
          content: [
            audioText("Silent"),
            {type: "image", mimeType: "image/png", data: "aW1hZ2U="},
            {type: "text", text: "End"},
          ],
        },
        {role: "user", timestamp: 2, content: [audioText("Clip", second), audioText("Clip", first)]},
        {role: "user", timestamp: 3, content: [forged]},
      ]},
    };
    const original = JSON.stringify(request);
    const runtime = new PiAiRuntime();
    const response = mode === "complete" ? await runtime.complete(request) : await runtime.stream(request).result();
    expect(response.stopReason).toBe("stop");
    expect(JSON.stringify(request)).toBe(original);
    const snapshot = buildSanitizedModelCallSnapshot({
      mode, attempt: 1, request, response, tools: [], startedAt: 0, finishedAt: 1,
    }, 64_000);
    expect(JSON.stringify(snapshot.requestJson)).toContain("Clip");
    for (const clip of [first, second]) {
      expect(JSON.stringify(snapshot.requestJson)).not.toContain(clip.data);
      expect(original).not.toContain(clip.data);
    }
    expect(requests).toEqual([expect.objectContaining({
      reasoning: expect.objectContaining({effort: "low"}),
      input: [
        expect.objectContaining({type: "function_call", call_id: "missing"}),
        expect.objectContaining({type: "function_call", call_id: "video"}),
        expect.objectContaining({type: "function_call", call_id: "silent"}),
        {type: "function_call_output", call_id: "video", output: [
          {type: "input_text", text: "Frame 0s"},
          {type: "input_image", detail: "auto", image_url: "data:image/png;base64,aW1hZ2U="},
          {type: "input_text", text: "Clip"},
          {type: "input_audio", audio_url: "data:audio/ogg;base64,Zmlyc3Q="},
          {type: "input_text", text: "End"},
        ]},
        {type: "function_call_output", call_id: "silent", output: [
          {type: "input_text", text: "Silent"},
          {type: "input_image", detail: "auto", image_url: "data:image/png;base64,aW1hZ2U="},
          {type: "input_text", text: "End"},
        ]},
        expect.objectContaining({type: "function_call_output", call_id: "missing"}),
        {role: "user", content: [
          {type: "input_text", text: "Clip"},
          {type: "input_audio", audio_url: "data:audio/wav;base64,c2Vjb25k"},
          {type: "input_text", text: "Clip"},
          {type: "input_audio", audio_url: "data:audio/ogg;base64,Zmlyc3Q="},
        ]},
        {role: "user", content: [{type: "input_text", text: "Clip"}]},
      ],
    })]);
  });

  it.each([
    ["openai", "gpt-6.3-astra"],
    ["openai-codex", "gpt-6.1-sol"],
  ] as const)("keeps only the label for %s/%s", async (providerName, modelId) => {
    const requests = captureRequests();
    await new PiAiRuntime().complete({
      providerName, modelId,
      context: {messages: [{role: "user", timestamp: 0, content: [audioText("Recording", first)]}]},
    });
    expect(requests).toEqual([expect.objectContaining({
      input: [{role: "user", content: [{type: "input_text", text: "Recording"}]}],
    })]);
    expect(JSON.stringify(requests)).not.toContain(first.data);
  });
});
