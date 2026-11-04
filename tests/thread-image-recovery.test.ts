import {describe, expect, it, vi} from "vitest";
import {createAssistantMessageEventStream, type AssistantMessage, type Message} from "@earendil-works/pi-ai";
import {Agent, Thread, type LlmRuntimeRequest} from "../src/index.js";
import {IMAGE_PATCH_LIMIT_NOTICE} from "../src/prompts/runtime/image-input-error.js";

const patchError = "Codex error: The image you provided requires 40005 patches after processing, exceeding the limit of 30000. Please resize the image and try again.";
function response(error?: string): AssistantMessage {
  return {
    role: "assistant", content: error ? [] : [{type: "text", text: "I could not inspect the image; please crop it."}],
    api: "openai-codex-responses", provider: "openai-codex", model: "gpt-6-astra",
    usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}},
    stopReason: error ? "error" : "stop", ...(error ? {errorMessage: error} : {}), timestamp: 0,
  };
}
const image = {type: "image" as const, data: "b3JpZ2luYWw=", mimeType: "image/png"};
function userImage(): Message {
  return {role: "user", content: [{type: "text", text: "Inspect this"}, image], timestamp: 0};
}
function streamOf(result: AssistantMessage, partial: "empty" | "text" | undefined = undefined) {
  const stream = createAssistantMessageEventStream();
  if (partial) stream.push({type: "start", partial: {...response(), content: []}});
  if (partial === "text") stream.push({type: "text_delta", contentIndex: 0, delta: "I could not inspect", partial: response()});
  if (result.stopReason === "error") stream.push({type: "error", reason: "error", error: result});
  else stream.push({type: "done", reason: "stop", message: result});
  stream.end();
  return stream;
}

describe("Thread image input recovery", () => {
  it.each(["complete", "stream"] as const)("continues %s with an agent-visible image error and preserves source history", async mode => {
    const requests: LlmRuntimeRequest[] = [];
    const results = [response(patchError), response()];
    const original = userImage();
    const toolResult: Message = {role: "toolResult", toolCallId: "view", toolName: "view_media", content: [image], isError: false, timestamp: 0};
    const toolCall = {...response(), content: [{type: "toolCall" as const, id: "view", name: "view_media", arguments: {path: "/image.png"}}], stopReason: "toolUse" as const};
    const thread = new Thread({
      agent: new Agent({name: "image-recovery", instructions: "Inspect images"}), model: "openai-codex/gpt-6-astra",
      messages: [original, toolCall, toolResult],
      runtime: {
        complete: async request => {requests.push(request); return results.shift()!;},
        stream: request => {requests.push(request); return streamOf(results.shift()!);},
      },
    });
    if (mode === "complete") await expect(thread.runToCompletion()).resolves.toMatchObject({stopReason: "stop"});
    else {const events = []; for await (const event of thread.stream()) events.push(event); expect(events.some(event => "type" in event && event.type === "error")).toBe(false);}
    expect(requests).toHaveLength(2);
    expect(requests[0]!.context.messages[0]).toEqual(original);
    expect(requests[1]!.context.messages[0]).toMatchObject({content: [{type: "text", text: "Inspect this"}, {type: "text", text: IMAGE_PATCH_LIMIT_NOTICE}]});
    expect(requests[1]!.context.messages[2]).toMatchObject({toolCallId: "view", isError: true, content: [{type: "text", text: IMAGE_PATCH_LIMIT_NOTICE}]});
    expect(thread.messages[0]).toEqual(original);
    expect(thread.messages[2]).toEqual(toolResult);
  });

  it("keeps rejected images suppressed on later turns while accepting a new resized image", async () => {
    const requests: LlmRuntimeRequest[] = [];
    const complete = vi.fn(async (request: LlmRuntimeRequest) => {requests.push(request);return requests.length === 1 ? response(patchError) : response();});
    const thread = new Thread({agent: new Agent({name: "test", instructions: "Inspect"}), model: "openai-codex/gpt-6-astra", messages: [userImage()], runtime: {complete, stream: () => {throw new Error("unused");}}});
    await thread.runToCompletion();
    const resized = {...image, data: "cmVzaXplZA=="};
    thread.addMessage({role: "user", content: [resized], timestamp: 1});
    await thread.runToCompletion();
    const parts = requests[2]!.context.messages.flatMap(message => typeof message.content === "string" ? [] : message.content);
    expect(parts.filter(part => part.type === "image")).toEqual([resized]);
    expect(parts).toContainEqual({type: "text", text: IMAGE_PATCH_LIMIT_NOTICE});
  });

  it.each(["400 Bad request: invalid tool schema", "401 Unauthorized", "Your input exceeds the context window"])("does not hide unrelated provider failures: %s", async detail => {
    const complete = vi.fn(async () => response(detail));
    const thread = new Thread({agent: new Agent({name: "test", instructions: "Inspect"}), model: "openai-codex/gpt-6-astra", messages: [userImage()], runtime: {complete, stream: () => {throw new Error("unused");}}});
    await expect(thread.runToCompletion()).rejects.toThrow();
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("does not loop when the provider repeats the rejection after images are removed", async () => {
    const complete = vi.fn(async () => response(patchError));
    const thread = new Thread({agent: new Agent({name: "test", instructions: "Inspect"}), model: "openai-codex/gpt-6-astra", messages: [userImage()], runtime: {complete, stream: () => {throw new Error("unused");}}});
    await expect(thread.runToCompletion()).rejects.toThrow("40005 patches");
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it("does not restart a stream after output was exposed", async () => {
    const stream = vi.fn(() => streamOf(response(patchError), "text"));
    const thread = new Thread({agent: new Agent({name: "test", instructions: "Inspect"}), model: "openai-codex/gpt-6-astra", messages: [userImage()], runtime: {complete: async () => response(), stream}});
    await expect((async () => {for await (const _ of thread.stream()) { /* Drain public stream. */ }})()).rejects.toThrow("40005 patches");
    expect(stream).toHaveBeenCalledTimes(1);
  });

  it("recovers a patch rejection after an empty stream start without leaking the failed start", async () => {
    const results = [response(patchError), response()];
    const stream = vi.fn(() => streamOf(results.shift()!, "empty"));
    const thread = new Thread({agent: new Agent({name: "test", instructions: "Inspect"}), model: "openai-codex/gpt-6-astra", messages: [userImage()], runtime: {complete: async () => response(), stream}});
    const events = [];
    for await (const event of thread.stream()) events.push(event);
    expect(stream).toHaveBeenCalledTimes(2);
    expect(events.filter(event => "type" in event && event.type === "start")).toHaveLength(1);
    expect(events.some(event => "type" in event && event.type === "error")).toBe(false);
  });

  it("recovers a thrown patch rejection", async () => {
    const complete = vi.fn().mockRejectedValueOnce(new Error(patchError)).mockResolvedValueOnce(response());
    const thread = new Thread({agent: new Agent({name: "test", instructions: "Inspect"}), model: "openai-codex/gpt-6-astra", messages: [userImage()], runtime: {complete, stream: () => {throw new Error("unused");}}});
    await expect(thread.runToCompletion()).resolves.toMatchObject({stopReason: "stop"});
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it("does not retry patch rejection after cancellation", async () => {
    const controller = new AbortController();
    const complete = vi.fn(async () => {controller.abort(); throw new Error(patchError);});
    const thread = new Thread({agent: new Agent({name: "test", instructions: "Inspect"}), model: "openai-codex/gpt-6-astra", messages: [userImage()], signal: controller.signal, runtime: {complete, stream: () => {throw new Error("unused");}}});
    await expect(thread.runToCompletion()).rejects.toThrow();
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("does not retry an image patch error when the request has no images", async () => {
    const complete = vi.fn(async () => response(patchError));
    const thread = new Thread({agent: new Agent({name: "test", instructions: "Inspect"}), model: "openai-codex/gpt-6-astra", messages: [{role: "user", content: "Hello", timestamp: 0}], runtime: {complete, stream: () => {throw new Error("unused");}}});
    await expect(thread.runToCompletion()).rejects.toThrow("40005 patches");
    expect(complete).toHaveBeenCalledTimes(1);
  });
});
