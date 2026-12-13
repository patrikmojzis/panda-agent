import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";

import {afterEach, describe, expect, it, vi} from "vitest";
import {createAssistantMessageEventStream, type AssistantMessage, type AssistantMessageEvent, type AssistantMessageEventStream} from "@earendil-works/pi-ai";

import {
    Agent,
    BackgroundJobWaitTool,
    BashTool,
    Hook,
    type LlmRuntime,
    type LlmRuntimeRequest,
    ProviderRuntimeError,
    type RunContext,
    RunPipeline,
    StreamingFailedError,
    stringToUserMessage,
    Thread,
    type ThreadRunEvent,
    type ThreadStreamEvent,
    Tool,
    type ToolResultPayload,
    z,
} from "../src/index.js";
import {runThreadStep, type ThreadStepResult} from "../src/kernel/agent/thread.js";
import {BackgroundToolJobService} from "../src/domain/threads/runtime/tool-job-service.js";
import {TestThreadRuntimeStore} from "./helpers/test-runtime-store.js";

const PROVIDER_CREDENTIAL_SENTINEL = "sk-retry247credential987654321";
const PROVIDER_REQUEST_ID_SENTINEL = "req-retry247request987654321";
const PROVIDER_PAYLOAD_SENTINEL = "RETRY247_PROVIDER_PAYLOAD_SENTINEL";
const RAW_CAUSE_SENTINEL = "RETRY247_RAW_CAUSE_SENTINEL";

class EchoTool extends Tool<typeof EchoTool.schema> {
  name = "echo";
  description = "Echo a message";
  static schema = z.object({
    message: z.string(),
  });
  schema = EchoTool.schema;

  async handle(
    args: z.output<typeof EchoTool.schema>,
    run: RunContext,
  ): Promise<{ echoed: string; turn: number }> {
    return {
      echoed: args.message,
      turn: run.turn,
    };
  }
}

class CountingTool extends Tool<typeof CountingTool.schema> {
  name = "counting";
  description = "Count side effects";
  static schema = z.object({});
  schema = CountingTool.schema;

  constructor(private readonly sideEffect: () => void) {
    super();
  }

  async handle(): Promise<{ counted: true }> {
    this.sideEffect();
    return { counted: true };
  }
}

class ProgressTool extends Tool<typeof ProgressTool.schema> {
  name = "progress";
  description = "Emit tool progress";
  static schema = z.object({
    message: z.string(),
  });
  schema = ProgressTool.schema;

  async handle(
    args: z.output<typeof ProgressTool.schema>,
    run: RunContext,
  ): Promise<{ done: string }> {
    run.emitToolProgress({
      phase: "started",
      message: args.message,
    });

    run.emitToolProgress({
      phase: "finished",
      message: args.message,
    });

    return {
      done: args.message,
    };
  }
}

class ToolCallIdTool extends Tool<typeof ToolCallIdTool.schema> {
  name = "tool-call-id";
  description = "Return the current tool call id";
  static schema = z.object({});
  schema = ToolCallIdTool.schema;

  async handle(
    _args: z.output<typeof ToolCallIdTool.schema>,
    run: RunContext,
  ): Promise<{toolCallId: string | null}> {
    return {toolCallId: run.toolCallId ?? null};
  }
}

class AdjustThinkingTool extends Tool<typeof AdjustThinkingTool.schema> {
  name = "adjust-thinking";
  description = "Adjust the live thinking level";
  static schema = z.object({
    level: z.enum(["off", "low", "medium", "high", "xhigh"]),
  });
  schema = AdjustThinkingTool.schema;

  async handle(
    args: z.output<typeof AdjustThinkingTool.schema>,
    run: RunContext,
  ): Promise<{ applied: string | null }> {
    run.setThinking(args.level === "off" ? undefined : args.level);
    return {
      applied: run.getThinking() ?? null,
    };
  }
}

class RichOutputTool extends Tool<typeof RichOutputTool.schema> {
  name = "rich-output";
  description = "Return text and image content";
  static schema = z.object({
    caption: z.string(),
  });
  schema = RichOutputTool.schema;

  async handle(
    args: z.output<typeof RichOutputTool.schema>,
    _run: RunContext,
  ): Promise<ToolResultPayload> {
    return {
      content: [
        { type: "text", text: args.caption },
        { type: "image", data: "ZmFrZS1pbWFnZQ==", mimeType: "image/png" },
      ],
      details: {
        kind: "preview",
      },
    };
  }
}

class RecordingHook extends Hook {
  constructor(private readonly events: string[]) {
    super();
  }

  override async onStart(): Promise<void> {
    this.events.push("start");
  }

  override async onEnd(): Promise<void> {
    this.events.push("end");
  }
}

class RecordingPipeline extends RunPipeline {
  constructor(private readonly events: string[]) {
    super();
  }

  override async preflight(): Promise<void> {
    this.events.push("preflight");
  }

  override async postflight(): Promise<void> {
    this.events.push("postflight");
  }
}

function createAssistantMessage(
  content: AssistantMessage["content"],
  overrides: Partial<AssistantMessage> = {},
): AssistantMessage {
  const stopReason = content.some((block) => block.type === "toolCall") ? "toolUse" : "stop";

  return {
    role: "assistant",
    content,
    api: "openai-responses",
    model: "openai/gpt-5.1",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: Date.now(),
    ...overrides,
  };
}

function createMockRuntime(...responses: AssistantMessage[]): LlmRuntime {
  return {
    complete: vi.fn().mockImplementation(async () => {
      const response = responses.shift();
      if (!response) {
        throw new Error("No more mock responses queued");
      }

      return response as AssistantMessage;
    }),
    stream: vi.fn(() => {
      throw new Error("Streaming was not expected in this test");
    }),
  };
}

function message(text: string): AssistantMessage {
  return createAssistantMessage([{ type: "text", text }]);
}

function failingStream(
  error: Error,
  events: readonly AssistantMessageEvent[] = [],
): AssistantMessageEventStream {
  return {
    async *[Symbol.asyncIterator]() {
      for (const event of events) {
        yield event;
      }
      throw error;
    },
    result: async () => {
      throw error;
    },
  } as AssistantMessageEventStream;
}

function completedStream(response: AssistantMessage): AssistantMessageEventStream {
  return {
    async *[Symbol.asyncIterator]() {},
    result: async () => response,
  } as AssistantMessageEventStream;
}

function createSuccessfulRuntime(...responses: AssistantMessage[]): LlmRuntime {
  const nextResponse = () => {
    const response = responses.shift();
    if (!response) throw new Error("No more mock responses queued");
    return response;
  };
  return {
    complete: vi.fn(async () => nextResponse()),
    stream: vi.fn(() => {
      const response = nextResponse();
      const stream = createAssistantMessageEventStream();
      stream.push({type: "done", reason: response.stopReason === "toolUse" ? "toolUse" : "stop", message: response});
      return stream;
    }),
  };
}

function terminalErrorStream(errorMessage: string): AssistantMessageEventStream {
  const response = createAssistantMessage([], {stopReason: "error", errorMessage});
  const stream = createAssistantMessageEventStream();
  stream.push({type: "error", reason: "error", error: response});
  return stream;
}

function eventKind(event: ThreadRunEvent | ThreadStreamEvent): string {
  return "type" in event ? event.type : event.role;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Thread", () => {
  it("contextualizes terminated provider responses while preserving streaming failure compatibility", async () => {
    const terminated = createAssistantMessage([], {
      stopReason: "error",
      errorMessage: "terminated",
    });
    const runtime = createMockRuntime(terminated, terminated, terminated);

    const thread = new Thread({
      agent: new Agent({
        name: "core",
        instructions: "Reply briefly",
      }),
      model: "openai/gpt-4o-mini",
      messages: [stringToUserMessage("hi")],
      runtime,
    });

    let caught: unknown;
    try {
      for await (const _output of thread.run()) {
        // Exhaust the generator.
      }
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ProviderRuntimeError);
    expect(caught).toBeInstanceOf(StreamingFailedError);
    const error = caught as ProviderRuntimeError;
    expect(error.providerName).toBe("openai");
    expect(error.modelId).toBe("gpt-4o-mini");
    expect(error.stopReason).toBe("error");
    expect(error.failureKind).toBe("provider_transport_terminated");
    expect(error.providerMessage).toBeUndefined();
    expect(error.message).toContain("provider=openai");
    expect(error.message).toContain("model=gpt-4o-mini");
    expect(error.message).toContain("failureKind=provider_transport_terminated");
    expect(error.message).not.toContain("detail=");
  });

  it("wraps transport-like runtime throws with provider diagnostics", async () => {
    const runtime: LlmRuntime = {
      complete: vi.fn().mockRejectedValue(new Error("fetch failed")),
      stream: vi.fn(() => {
        throw new Error("Streaming was not expected in this test");
      }),
    };

    const thread = new Thread({
      agent: new Agent({
        name: "core",
        instructions: "Reply briefly",
      }),
      model: "openai/gpt-4o-mini",
      messages: [stringToUserMessage("hi")],
      runtime,
    });

    await expect(async () => {
      for await (const _output of thread.run()) {
        // Exhaust the generator.
      }
    }).rejects.toMatchObject({
      providerName: "openai",
      modelId: "gpt-4o-mini",
      failureKind: "provider_transport_network",
      providerMessage: undefined,
    });
  });

  it("classifies OpenAI/Codex server errors as retryable provider failures", async () => {
    const failure = Object.assign(new Error("OpenAI request failed"), {
      status: 501,
      requestID: "req_server_123",
      error: {
        message: "The server had an error while processing your request.",
        type: "server_error",
        code: "server_error",
      },
    });
    const runtime: LlmRuntime = {
      complete: vi.fn().mockRejectedValue(failure),
      stream: vi.fn(() => {
        throw new Error("Streaming was not expected in this test");
      }),
    };

    const thread = new Thread({
      agent: new Agent({
        name: "core",
        instructions: "Reply briefly",
      }),
      model: "openai-codex/gpt-5.4",
      messages: [stringToUserMessage("hi")],
      runtime,
    });

    let caught: unknown;
    try {
      for await (const _output of thread.run()) {
        // Exhaust the generator.
      }
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ProviderRuntimeError);
    const error = caught as ProviderRuntimeError;
    expect(error).toMatchObject({
      providerName: "openai-codex",
      modelId: "gpt-5.4",
      failureKind: "provider_server_error",
      retryable: true,
      status: 501,
    });
    expect(error.requestId).toBeUndefined();
    expect(error.providerMessage).toBeUndefined();
    expect(error.cause).toBeUndefined();
    expect(error.message).toContain("failureKind=provider_server_error");
    expect(error.message).toContain("retryable=true");
    expect(error.message).toContain("status=501");
    expect(error.message).not.toContain("req_server_123");
    expect(error.message).not.toContain("detail=");
  });

  it.each([
    [
      "OpenAI/Codex",
      "openai-codex/gpt-5.6-sol",
      "openai-codex",
      "gpt-5.6-sol",
      "Your input exceeds the context window of this model. Please adjust your input and try again.",
    ],
    [
      "Anthropic",
      "anthropic/claude-opus-4-7",
      "anthropic",
      "claude-opus-4-7",
      "prompt is too long: 213462 tokens > 200000 maximum",
    ],
  ])("classifies %s context overflow without transient retries", async (
    _label,
    model,
    providerName,
    modelId,
    errorMessage,
  ) => {
    const complete = vi.fn().mockResolvedValue(createAssistantMessage([], {
      stopReason: "error",
      errorMessage,
    }));
    const thread = new Thread({
      agent: new Agent({name: "overflow", instructions: "Reply briefly"}),
      model,
      messages: [stringToUserMessage("hi")],
      runtime: {
        complete,
        stream: vi.fn(() => { throw new Error("stream not expected"); }),
      },
    });

    await expect(thread.runToCompletion()).rejects.toMatchObject({
      providerName,
      modelId,
      failureKind: "provider_context_overflow",
      retryable: false,
    });
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("fails closed for installed terminal assistant diagnostics after retry exhaustion", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const providerError = JSON.stringify({
      error: {
        message: `The server had an error. Bearer ${PROVIDER_CREDENTIAL_SENTINEL} requestId=${PROVIDER_REQUEST_ID_SENTINEL} payload={${PROVIDER_PAYLOAD_SENTINEL}}`,
        type: "server_error",
        code: "server_error",
      },
      status: 503,
      request_id: PROVIDER_REQUEST_ID_SENTINEL,
      debug: {payload: PROVIDER_PAYLOAD_SENTINEL},
    });
    const complete = vi.fn(async () => terminalErrorStream(providerError).result());
    const thread = new Thread({
      agent: new Agent({name: "core", instructions: "Reply briefly"}),
      model: "openai-codex/gpt-5.4",
      messages: [stringToUserMessage("hi")],
      runtime: {
        complete,
        stream: vi.fn(() => { throw new Error("Streaming was not expected in this test"); }),
      },
    });

    const outcome = thread.runToCompletion().then(
      (value) => ({value}),
      (error: unknown) => ({error}),
    );
    await vi.advanceTimersByTimeAsync(1_500);
    const result = await outcome;

    expect(result.error).toBeInstanceOf(ProviderRuntimeError);
    const error = result.error as ProviderRuntimeError;
    expect(complete).toHaveBeenCalledTimes(3);
    expect(error).toMatchObject({
      providerName: "openai-codex",
      modelId: "gpt-5.4",
      failureKind: "provider_server_error",
      status: 503,
      retryable: true,
    });
    expect(error.requestId).toBeUndefined();
    expect(error.providerMessage).toBeUndefined();
    expect(error.cause).toBeUndefined();
    expect(error.message).toContain("attempts=3; maxAttempts=3; retryExhausted=true");
    for (const sentinel of [
      PROVIDER_CREDENTIAL_SENTINEL,
      PROVIDER_REQUEST_ID_SENTINEL,
      PROVIDER_PAYLOAD_SENTINEL,
    ]) expect(JSON.stringify(error)).not.toContain(sentinel);
    expect(error.message).not.toContain("detail=");
  });

  it("omits provider prose from exhausted public diagnostics", async () => {
    const verboseFailure = createAssistantMessage([], {
      stopReason: "error",
      errorMessage: `fetch failed Bearer abcdefghijklmnopqrstuvwxyz987654321 apiKey=sk-abcdefghijklmnopqrstuvwxyz987654321 ${"x".repeat(1_000)}`,
    });
    const runtime = createMockRuntime(verboseFailure, verboseFailure, verboseFailure);

    const thread = new Thread({
      agent: new Agent({
        name: "core",
        instructions: "Reply briefly",
      }),
      model: "openai/gpt-4o-mini",
      messages: [stringToUserMessage("hi")],
      runtime,
    });

    let caught: unknown;
    try {
      for await (const _output of thread.run()) {
        // Exhaust the generator.
      }
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ProviderRuntimeError);
    const error = caught as ProviderRuntimeError;
    expect(error.failureKind).toBe("provider_transport_network");
    expect(error.providerMessage).toBeUndefined();
    expect(error.requestId).toBeUndefined();
    expect(error.message).not.toContain("abcdefghijklmnopqrstuvwxyz987654321");
    expect(error.message).not.toContain("detail=");
    expect(error.message.length).toBeLessThan(500);
  });

  it.each([
    ["WebSocket connection closed unexpectedly", "provider_transport_network"],
    ["Provider stream terminated", "provider_transport_terminated"],
    ["Provider request timed out", "provider_timeout"],
    ["The model is overloaded, try again later", "provider_server_error"],
    ["You can retry your request", "provider_server_error"],
  ])("retries transient provider failures before exposing an assistant result: %s", async (detail, failureKind) => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failure = new Error(detail);
    const requestObjects: LlmRuntimeRequest[] = [];
    const complete = vi.fn(async (request: LlmRuntimeRequest) => {
      requestObjects.push(request);
      if (requestObjects.length === 1) {
        throw failure;
      }
      return message("recovered");
    });
    const thread = new Thread({
      agent: new Agent({name: "retry", instructions: "Reply briefly"}),
      model: "openai/gpt-4o-mini",
      messages: [stringToUserMessage("hi")],
      runtime: {
        complete,
        stream: vi.fn(() => { throw new Error("stream not expected"); }),
      },
      context: {runId: "run-retry", threadId: "thread-retry"},
    });

    const outcome = thread.runToCompletion().then(
      (value) => ({value}),
      (error: unknown) => ({error}),
    );
    await vi.advanceTimersByTimeAsync(500);

    await expect(outcome).resolves.toEqual({value: expect.objectContaining({role: "assistant"})});
    expect(complete).toHaveBeenCalledTimes(2);
    expect(requestObjects[1]).toBe(requestObjects[0]);
    expect(warning).toHaveBeenCalledWith(
      "Retrying transient provider model call.",
      expect.objectContaining({
        failureKind,
        attempt: 2,
        maxAttempts: 3,
        delayMs: 500,
        runId: "run-retry",
        threadId: "thread-retry",
      }),
    );
  });

  it("retries every structured 5xx status", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    for (const status of [500, 505, 599]) {
      const failure = Object.assign(new Error("provider rejected request"), {status});
      const complete = vi.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce(message("ok"));
      const thread = new Thread({
        agent: new Agent({name: "retry-5xx", instructions: "Reply briefly"}),
        model: "openai/gpt-4o-mini",
        messages: [stringToUserMessage("hi")],
        runtime: {complete, stream: vi.fn(() => { throw new Error("stream not expected"); })},
      });

      const outcome = thread.runToCompletion().then(
        (value) => ({value}),
        (error: unknown) => ({error}),
      );
      await vi.advanceTimersByTimeAsync(500);
      expect(await outcome).toEqual({value: expect.objectContaining({role: "assistant"})});
      expect(complete).toHaveBeenCalledTimes(2);
    }
  });

  it.each([
    ["400", Object.assign(new Error("try again later"), {status: 400})],
    ["408", Object.assign(new Error("request timed out"), {status: 408})],
    ["429", Object.assign(new Error("try again later"), {status: 429})],
    ["499", Object.assign(new Error("server error"), {status: 499})],
    ["raw 408", new Error("HTTP 408 request timeout")],
    ["rate limit", new Error("rate limit exceeded, try again later")],
    ["retryable ProviderRuntimeError with 4xx", new ProviderRuntimeError("retryable", {
      providerName: "openai",
      modelId: "gpt-4o-mini",
      status: 429,
      failureKind: "provider_server_error",
      retryable: true,
    })],
    ["auth", new Error("authentication failed: invalid api key")],
    ["permission", new Error("permission denied")],
    ["invalid input", new Error("invalid request argument")],
    ["context", new Error("context window token limit exceeded")],
    ["abort", Object.assign(new Error("The operation was aborted"), {name: "AbortError"})],
    ["structured abort with transient prose", new ProviderRuntimeError("socket closed", {
      providerName: "openai",
      modelId: "gpt-4o-mini",
      failureKind: "provider_abort",
      providerMessage: "socket closed",
      retryable: false,
    })],
    ["Unicode", new Error("unsupported Unicode escape sequence")],
    ["environment", new Error("execution environment container exited")],
  ])("does not retry denied provider failures: %s", async (_label, failure) => {
    const complete = vi.fn().mockRejectedValue(failure);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const thread = new Thread({
      agent: new Agent({name: "no-retry", instructions: "Reply briefly"}),
      model: "openai/gpt-4o-mini",
      messages: [stringToUserMessage("hi")],
      runtime: {complete, stream: vi.fn(() => { throw new Error("stream not expected"); })},
    });

    await expect(thread.runToCompletion()).rejects.toThrow();
    expect(complete).toHaveBeenCalledTimes(1);
    expect(warning).not.toHaveBeenCalledWith(
      "Retrying transient provider model call.",
      expect.anything(),
    );
  });

  it.each([
    [0, 500, 1_000],
    [0.999_999, 999, 1_999],
  ])("bounds equal-jitter backoff and exhaustion metadata with random=%s", async (random, firstDelay, secondDelay) => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(random);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failure = new Error(`fetch failed ${RAW_CAUSE_SENTINEL}`);
    const requests: LlmRuntimeRequest[] = [];
    const callTimes: number[] = [];
    const complete = vi.fn(async (request: LlmRuntimeRequest) => {
      requests.push(request);
      callTimes.push(Date.now());
      throw failure;
    });
    const events: string[] = [];
    const thread = new Thread({
      agent: new Agent({name: "bounded-retry", instructions: "Reply briefly"}),
      model: "openai/gpt-4o-mini",
      messages: [stringToUserMessage("hi")],
      runtime: {complete, stream: vi.fn(() => { throw new Error("stream not expected"); })},
      hooks: [new RecordingHook(events)],
      runPipelines: [new RecordingPipeline(events)],
    });

    const outcome = thread.runToCompletion().then(
      (value) => ({value}),
      (error: unknown) => ({error}),
    );
    await vi.advanceTimersByTimeAsync(firstDelay - 1);
    expect(complete).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(complete).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(secondDelay - 1);
    expect(complete).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);

    const result = await outcome;
    expect(result.error).toBeInstanceOf(ProviderRuntimeError);
    expect((result.error as Error).message).toContain("attempts=3; maxAttempts=3; retryExhausted=true");
    expect((result.error as Error & {cause?: unknown}).cause).toBeUndefined();
    expect((result.error as Error).message).not.toContain(RAW_CAUSE_SENTINEL);
    expect(complete).toHaveBeenCalledTimes(3);
    expect(callTimes.map((time) => time - callTimes[0]!)).toEqual([
      0,
      firstDelay,
      firstDelay + secondDelay,
    ]);
    expect(requests[1]).toBe(requests[0]);
    expect(requests[2]).toBe(requests[0]);
    expect(events).toEqual(["preflight", "start"]);
    expect(warning).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(warning.mock.calls)).not.toContain("fetch failed");
  });

  it("aborts a pending retry delay without launching another provider call", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const controller = new AbortController();
    const complete = vi.fn().mockRejectedValue(new Error("fetch failed"));
    const thread = new Thread({
      agent: new Agent({name: "abort-retry", instructions: "Reply briefly"}),
      model: "openai/gpt-4o-mini",
      messages: [stringToUserMessage("hi")],
      runtime: {complete, stream: vi.fn(() => { throw new Error("stream not expected"); })},
      signal: controller.signal,
    });

    const outcome = thread.runToCompletion().then(
      (value) => ({value}),
      (error: unknown) => ({error}),
    );
    await vi.advanceTimersByTimeAsync(100);
    const abortReason = new Error("caller cancelled");
    controller.abort(abortReason);

    expect((await outcome).error).toBe(abortReason);
    await vi.runAllTimersAsync();
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("retries only the model call after a completed tool side effect", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const sideEffect = vi.fn();
    const requests: LlmRuntimeRequest[] = [];
    const complete = vi.fn(async (request: LlmRuntimeRequest) => {
      requests.push(request);
      if (requests.length === 1) {
        return createAssistantMessage([{
          type: "toolCall",
          id: "call_count",
          name: "counting",
          arguments: {},
        }]);
      }
      if (requests.length === 2) {
        throw new Error("socket closed");
      }
      return message("done");
    });
    const events: string[] = [];
    const thread = new Thread({
      agent: new Agent({
        name: "tool-retry",
        instructions: "Use tools",
        tools: [new CountingTool(sideEffect)],
      }),
      model: "openai/gpt-4o-mini",
      messages: [stringToUserMessage("count")],
      runtime: {complete, stream: vi.fn(() => { throw new Error("stream not expected"); })},
      hooks: [new RecordingHook(events)],
      runPipelines: [new RecordingPipeline(events)],
    });

    const outcome = thread.runToCompletion().then(
      (value) => ({value}),
      (error: unknown) => ({error}),
    );
    await vi.advanceTimersByTimeAsync(500);

    expect((await outcome).error).toBeUndefined();
    expect(sideEffect).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(3);
    expect(requests[2]).toBe(requests[1]);
    expect(requests[1]?.context.messages).toEqual(requests[2]?.context.messages);
    expect(requests[1]?.context.messages.filter((entry) => entry.role === "toolResult")).toHaveLength(1);
    expect(thread.messages.filter((entry) => entry.role === "assistant")).toHaveLength(2);
    expect(thread.messages.filter((entry) => entry.role === "toolResult")).toHaveLength(1);
    expect(events).toEqual([
      "preflight", "start", "end", "postflight",
      "preflight", "start", "end", "postflight",
    ]);
  });

  it("retries a zero-yield stream failure but fails closed after a yielded tool call", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const partial = createAssistantMessage([{
      type: "toolCall",
      id: "partial_call",
      name: "counting",
      arguments: {},
    }]);
    const sideEffect = vi.fn();
    const initialFailure = createAssistantMessageEventStream();
    initialFailure.push({
      type: "error",
      reason: "error",
      error: {...message(""), stopReason: "error", errorMessage: "fetch failed"},
    });
    const partialFailure = createAssistantMessageEventStream();
    const failed: AssistantMessage = {...partial, stopReason: "error", errorMessage: "socket closed data:audio/mpeg;base64,Y2xpcA=="};
    partialFailure.push({
      type: "toolcall_end",
      contentIndex: 0,
      toolCall: partial.content[0] as Extract<AssistantMessage["content"][number], {type: "toolCall"}>,
      partial: failed,
    });
    partialFailure.push({
      type: "error",
      reason: "error",
      error: failed,
    });
    const stream = vi.fn()
      .mockReturnValueOnce(initialFailure)
      .mockReturnValueOnce(completedStream(message("recovered")))
      .mockReturnValueOnce(partialFailure);
    const thread = new Thread({
      agent: new Agent({
        name: "stream-retry",
        instructions: "Use tools",
        tools: [new CountingTool(sideEffect)],
      }),
      model: "openai/gpt-4o-mini",
      messages: [stringToUserMessage("stream")],
      runtime: {complete: vi.fn(), stream},
    });

    const firstEvents: ThreadRunEvent[] = [];
    const firstRun = (async () => {
      for await (const event of thread.stream()) {
        firstEvents.push(event as ThreadRunEvent);
      }
    })().then(
      () => ({ok: true}),
      (error: unknown) => ({error}),
    );
    await vi.advanceTimersByTimeAsync(500);
    expect(await firstRun).toEqual({ok: true});
    expect(stream).toHaveBeenCalledTimes(2);
    expect(firstEvents.some((event) => event.type === "error")).toBe(false);

    thread.addMessage(stringToUserMessage("stream again"));
    const secondEvents: ThreadRunEvent[] = [];
    await expect(async () => {
      for await (const event of thread.stream()) {
        secondEvents.push(event as ThreadRunEvent);
      }
    }).rejects.toMatchObject({failureKind: "provider_transport_network"});
    expect(secondEvents.map((event) => event.type)).toEqual(["toolcall_end", "error"]);
    expect(secondEvents[1]).toMatchObject({error: {errorMessage: "socket closed [redacted:data-uri]"}});
    expect(JSON.stringify(secondEvents)).not.toContain("Y2xpcA==");
    expect(stream).toHaveBeenCalledTimes(3);
    expect(sideEffect).not.toHaveBeenCalled();
  });

  it.each(["run", "stream"] as const)("%s runs recursive tool calls and hook/pipeline callbacks", async (mode) => {
    const events: string[] = [];
    const runtime = createSuccessfulRuntime(
      createAssistantMessage([
        {
          type: "toolCall",
          id: "call_1",
          name: "echo",
          arguments: { message: "hi" },
        },
      ]),
      message("done"),
    );

    const thread = new Thread({
      agent: new Agent({
        name: "core",
        instructions: "Use tools when needed",
        tools: [new EchoTool()],
      }),
      model: "openai/gpt-4o-mini",
      messages: [stringToUserMessage("call the tool")],
      runtime,
      hooks: [new RecordingHook(events)],
      runPipelines: [new RecordingPipeline(events)],
      checkpoint: ({phase}) => { events.push(phase); },
    });

    const outputs: Array<ThreadRunEvent | ThreadStreamEvent> = [];
    for await (const output of thread[mode]()) {
      outputs.push(output);
    }

    expect(outputs.map(eventKind)).toEqual([
      mode === "run" ? "assistant" : "done",
      "toolResult",
      mode === "run" ? "assistant" : "done",
    ]);
    expect(outputs[1]).toMatchObject({
      role: "toolResult",
      toolName: "echo",
      details: {
        echoed: "hi",
        turn: 1,
      },
    });
    expect(events).toEqual([
      "preflight",
      "start",
      "end",
      "postflight",
      "after_assistant",
      "after_tool_result",
      "preflight",
      "start",
      "end",
      "postflight",
    ]);
  });

  describe.each(["run", "stream"] as const)("%s checkpoint boundaries", (mode) => {
    it.each((["after_assistant", "after_tool_result"] as const).flatMap((phase) => [
      {phase, cancelPendingToolCalls: undefined, reason: undefined},
      {phase, cancelPendingToolCalls: true, reason: "Stop at this checkpoint."},
      {phase, cancelPendingToolCalls: false, reason: "Keep pending calls."},
    ]))("preserves $phase interruption with cancellation=$cancelPendingToolCalls", async ({phase, cancelPendingToolCalls, reason}) => {
      const input = stringToUserMessage("run both tools");
      const response = createAssistantMessage(["first", "second"].map((id) => ({
        type: "toolCall", id, name: "counting", arguments: {},
      })));
      const sideEffect = vi.fn();
      const thread = new Thread({
        agent: new Agent({tools: [new CountingTool(sideEffect)]}),
        model: "openai/gpt-4o-mini",
        messages: [input],
        runtime: createSuccessfulRuntime(response),
        checkpoint: (checkpoint) => {
          expect(checkpoint.runContext.messages).toEqual(thread.messages);
          if (checkpoint.phase === phase) return {action: "interrupt", cancelPendingToolCalls, reason};
        },
      });

      const results = [];
      for await (const event of thread[mode]()) {
        if ("role" in event && event.role === "toolResult") results.push(event);
      }

      const executed = phase === "after_tool_result" ? 1 : 0;
      expect(sideEffect).toHaveBeenCalledTimes(executed);
      expect(results).toHaveLength(cancelPendingToolCalls === false ? executed : 2);
      if (executed) expect(results[0]).toMatchObject({toolCallId: "first", isError: false, details: {counted: true}});
      for (const [index, result] of results.slice(executed).entries()) {
        expect(result).toMatchObject({
          toolCallId: executed + index === 0 ? "first" : "second",
          isError: true,
          content: [{type: "text", text: reason ?? "Tool call cancelled before execution."}],
          details: reason ? {cancelled: true, reason} : {cancelled: true},
        });
      }
      expect(thread.messages).toEqual([input, response, ...results]);
      expect(thread.turnCount).toBe(1);
    });

    it.each(["assistant", "tool_result", "cancelled_result"] as const)("stops at the yielded %s when its iterator is closed", async (boundary) => {
      const input = stringToUserMessage("adjust thinking then count");
      const response = createAssistantMessage([
        {type: "toolCall", id: "first", name: "adjust-thinking", arguments: {level: "high"}},
        {type: "toolCall", id: "second", name: "counting", arguments: {}},
      ]);
      const events: string[] = [];
      const sideEffect = vi.fn();
      const thread = new Thread({
        agent: new Agent({tools: [new AdjustThinkingTool(), new CountingTool(sideEffect)]}),
        model: "openai/gpt-4o-mini",
        messages: [input],
        thinking: "low",
        runtime: createSuccessfulRuntime(response),
        hooks: [new RecordingHook(events)],
        runPipelines: [new RecordingPipeline(events)],
        checkpoint: ({phase, runContext}) => {
          events.push(phase);
          if (boundary === "cancelled_result") {
            runContext.setThinking("high");
            return {action: "interrupt", reason: "Stop tools."};
          }
        },
      });
      const iterator = thread[mode]();
      const assistantEvent = await iterator.next();
      expect(assistantEvent.done).toBe(false);
      expect(thread.messages).toEqual([input]);
      const yieldedResult = boundary === "assistant" ? undefined : (await iterator.next()).value;
      if (boundary !== "assistant") {
        expect(yieldedResult).toMatchObject({role: "toolResult", toolCallId: "first", isError: boundary === "cancelled_result"});
        expect(thread.thinking).toBe("high");
      }

      await iterator.return(undefined);

      expect(thread.thinking).toBe("low");
      expect(sideEffect).not.toHaveBeenCalled();
      expect(thread.messages).toEqual(boundary === "assistant" ? [input] : [input, response, yieldedResult]);
      expect(events).toEqual(boundary === "assistant"
        ? ["preflight", "start"]
        : ["preflight", "start", "end", "postflight", "after_assistant"]);
    });
  });

  it("exposes the provider tool call id only on the per-tool run context", async () => {
    const thread = new Thread({
      agent: new Agent({
        name: "tool-call-context-agent",
        instructions: "Read the current tool call id.",
        tools: [new ToolCallIdTool()],
      }),
      model: "openai/gpt-4o-mini",
      messages: [stringToUserMessage("read it")],
      runtime: createMockRuntime(
        createAssistantMessage([{
          type: "toolCall",
          id: "call_lineage_260",
          name: "tool-call-id",
          arguments: {},
        }]),
        message("done"),
      ),
    });

    const outputs: ThreadRunEvent[] = [];
    for await (const output of thread.run()) {
      outputs.push(output);
    }

    expect(outputs[1]).toMatchObject({
      role: "toolResult",
      details: {toolCallId: "call_lineage_260"},
    });
  });

  it("can start background bash, do more work, then wait on it", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "panda-thread-bg-"));
    try {
      const store = new TestThreadRuntimeStore();
      await store.createThread({
        id: "thread-bg",
        sessionId: "session-thread-bg",
      });
      const service = new BackgroundToolJobService({
        store,
        owner: {source: "test", connectorKey: "thread-test", holderId: "thread-test-owner"},
      });
      let turn = 0;
      const runtime: LlmRuntime = {
        complete: vi.fn().mockImplementation(async () => {
          turn += 1;
          if (turn === 1) {
            return createAssistantMessage([
              {
                type: "toolCall",
                id: "call_bg",
                name: "bash",
                arguments: {
                  command: "sleep 0.2 && printf hello",
                  background: true,
                },
              },
            ]);
          }

          if (turn === 2) {
            return createAssistantMessage([
              {
                type: "toolCall",
                id: "call_echo",
                name: "echo",
                arguments: { message: "other work" },
              },
            ]);
          }

          if (turn === 3) {
            const jobId = (await store.listToolJobs("thread-bg"))[0]?.id ?? "";

            return createAssistantMessage([
              {
                type: "toolCall",
                id: "call_wait",
                name: "background_job_wait",
                arguments: {
                  jobId,
                  timeoutMs: 1_000,
                },
              },
            ]);
          }

          return message("done");
        }),
        stream: vi.fn(() => {
          throw new Error("Streaming was not expected in this test");
        }),
      };

      const thread = new Thread({
        agent: new Agent({
          name: "bg-thread-agent",
          instructions: "Use the tools.",
          tools: [
            new BashTool({
              outputDirectory: path.join(workspace, "tool-results"),
              jobService: service,
            }),
            new BackgroundJobWaitTool({ service }),
            new EchoTool(),
          ],
        }),
        messages: [stringToUserMessage("do the job")],
        runtime,
        context: {
          threadId: "thread-bg",
          cwd: workspace,
          shell: {
            cwd: workspace,
            env: {},
          },
        },
      });

      const outputs: ThreadRunEvent[] = [];
      for await (const output of thread.run()) {
        outputs.push(output);
      }

      expect(outputs.map(eventKind)).toEqual([
        "assistant",
        "toolResult",
        "assistant",
        "toolResult",
        "assistant",
        "toolResult",
        "assistant",
      ]);
      expect(outputs[1]).toMatchObject({
        role: "toolResult",
        toolName: "bash",
        details: {
          status: "running",
        },
      });
      expect(outputs[3]).toMatchObject({
        role: "toolResult",
        toolName: "echo",
        details: {
          echoed: "other work",
        },
      });
      expect(outputs[5]).toMatchObject({
        role: "toolResult",
        toolName: "background_job_wait",
        details: {
          status: "completed",
          stdout: "hello",
        },
      });
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("propagates reset-driven background job discovery and cancellation failures", async () => {
    const listFailure = new BackgroundToolJobService({
      store: {
        createToolJob: vi.fn(),
        getToolJob: vi.fn(),
        listToolJobs: vi.fn(async () => { throw new Error("job ledger unavailable"); }),
        updateToolJob: vi.fn(),
      } as never,
    });
    await expect(listFailure.cancelThreadJobs("thread-reset"))
      .rejects.toThrow("job ledger unavailable");

    const store = new TestThreadRuntimeStore();
    await store.createThread({id: "thread-reset-cancel", sessionId: "session-reset-cancel"});
    const cancelFailure = new BackgroundToolJobService({
      store,
      owner: {source: "test", connectorKey: "reset", holderId: "owner"},
    });
    await cancelFailure.start({
      threadId: "thread-reset-cancel",
      kind: "bash",
      summary: "external job",
      start: async () => ({
        done: new Promise(() => {}),
        cancel: async () => { throw new Error("runner cancel unavailable"); },
      }),
    });
    await expect(cancelFailure.cancelThreadJobs("thread-reset-cancel"))
      .rejects.toThrow("runner cancel unavailable");
  });

  it("parses structured output with zod", async () => {
    const runtime = createMockRuntime(message(JSON.stringify({ answer: "42" })));

    const thread = new Thread({
      agent: new Agent({
        name: "structured",
        instructions: "Return JSON",
        outputSchema: z.object({
          answer: z.string(),
        }),
      }),
      model: "openai/gpt-4o-mini",
      messages: [stringToUserMessage("What is the answer?")],
      runtime,
    });

    await expect(thread.runToCompletion()).resolves.toEqual({ answer: "42" });
  });

  it("parses structured output split across assistant text blocks", async () => {
    const runtime = createMockRuntime(createAssistantMessage([
      { type: "text", text: "\n { \"answer\"" },
      { type: "text", text: ": \"42\" } \n" },
    ]));

    const thread = new Thread({
      agent: new Agent({
        name: "structured",
        instructions: "Return JSON",
        outputSchema: z.object({
          answer: z.string(),
        }),
      }),
      model: "openai/gpt-4o-mini",
      messages: [stringToUserMessage("What is the answer?")],
      runtime,
    });

    await expect(thread.runToCompletion()).resolves.toEqual({ answer: "42" });
  });

  it("uses thread execution settings for runtime requests", async () => {
    const complete = vi.fn().mockResolvedValue(message("done"));
    const runtime: LlmRuntime = {
      complete,
      stream: vi.fn(() => {
        throw new Error("Streaming was not expected in this test");
      }),
    };

    const thread = new Thread({
      agent: new Agent({
        name: "runtime-config",
        instructions: "Be helpful",
      }),
      model: "openai/gpt-4o-mini",
      temperature: 0.25,
      thinking: "medium",
      messages: [stringToUserMessage("hello")],
      runtime,
    });

    await thread.runToCompletion();

    expect(complete).toHaveBeenCalledWith(expect.objectContaining({
      modelId: "gpt-4o-mini",
      providerName: "openai",
      temperature: 0.25,
      thinking: "medium",
    }));
  });

  it("uses updated thinking on the next request after a tool changes it", async () => {
    const requests: LlmRuntimeRequest[] = [];
    const runtime: LlmRuntime = {
      complete: vi.fn().mockImplementation(async (request: LlmRuntimeRequest) => {
        requests.push(request);
        if (requests.length === 1) {
          return createAssistantMessage([
            {
              type: "toolCall",
              id: "call_1",
              name: "adjust-thinking",
              arguments: { level: "high" },
            },
          ]);
        }

        return message("done");
      }),
      stream: vi.fn(() => {
        throw new Error("Streaming was not expected in this test");
      }),
    };

    const thread = new Thread({
      agent: new Agent({
        name: "adaptive-thinking-agent",
        instructions: "Adjust thinking when needed.",
        tools: [new AdjustThinkingTool()],
      }),
      model: "openai/gpt-4o-mini",
      thinking: "low",
      messages: [stringToUserMessage("hello")],
      runtime,
    });

    await thread.runToCompletion();

    expect(requests.map((request) => request.thinking ?? null)).toEqual(["low", "high"]);
  });

  it("clears live thinking on the next request after a tool turns it off", async () => {
    const requests: LlmRuntimeRequest[] = [];
    const runtime: LlmRuntime = {
      complete: vi.fn().mockImplementation(async (request: LlmRuntimeRequest) => {
        requests.push(request);
        if (requests.length === 1) {
          return createAssistantMessage([
            {
              type: "toolCall",
              id: "call_1",
              name: "adjust-thinking",
              arguments: { level: "off" },
            },
          ]);
        }

        return message("done");
      }),
      stream: vi.fn(() => {
        throw new Error("Streaming was not expected in this test");
      }),
    };

    const thread = new Thread({
      agent: new Agent({
        name: "adaptive-thinking-agent",
        instructions: "Adjust thinking when needed.",
        tools: [new AdjustThinkingTool()],
      }),
      model: "openai/gpt-4o-mini",
      thinking: "medium",
      messages: [stringToUserMessage("hello")],
      runtime,
    });

    await thread.runToCompletion();

    expect(requests.map((request) => request.thinking ?? null)).toEqual(["medium", null]);
  });

  it("resets ephemeral thinking before the next top-level run on a reused thread", async () => {
    const requests: LlmRuntimeRequest[] = [];
    const runtime: LlmRuntime = {
      complete: vi.fn().mockImplementation(async (request: LlmRuntimeRequest) => {
        requests.push(request);
        if (requests.length === 1) {
          return createAssistantMessage([
            {
              type: "toolCall",
              id: "call_1",
              name: "adjust-thinking",
              arguments: { level: "high" },
            },
          ]);
        }

        return message("done");
      }),
      stream: vi.fn(() => {
        throw new Error("Streaming was not expected in this test");
      }),
    };

    const thread = new Thread({
      agent: new Agent({
        name: "adaptive-thinking-agent",
        instructions: "Adjust thinking when needed.",
        tools: [new AdjustThinkingTool()],
      }),
      model: "openai/gpt-4o-mini",
      thinking: "low",
      messages: [stringToUserMessage("hello")],
      runtime,
    });

    await thread.runToCompletion();
    thread.addMessage(stringToUserMessage("hello again"));
    await thread.runToCompletion();

    expect(requests.map((request) => request.thinking ?? null)).toEqual(["low", "high", "low"]);
  });

  it("returns resume state from runStep so a later boundary can continue with live thinking", async () => {
    const requests: Array<{ thinking?: string }> = [];
    const runtime: LlmRuntime = {
      complete: vi.fn().mockImplementation(async (request: { thinking?: string }) => {
        requests.push(request);
        if (requests.length === 1) {
          return createAssistantMessage([
            {
              type: "toolCall",
              id: "call_1",
              name: "adjust-thinking",
              arguments: { level: "high" },
            },
          ]);
        }

        return message("done");
      }),
      stream: vi.fn(() => {
        throw new Error("Streaming was not expected in this test");
      }),
    };

    const firstThread = new Thread({
      agent: new Agent({
        name: "adaptive-thinking-agent",
        instructions: "Adjust thinking when needed.",
        tools: [new AdjustThinkingTool()],
      }),
      model: "openai/gpt-4o-mini",
      thinking: "low",
      messages: [stringToUserMessage("hello")],
      runtime,
    });

    const firstStep = runThreadStep(firstThread);
    let stepResult!: ThreadStepResult;
    while (true) {
      const next = await firstStep.next();
      if (next.done) {
        stepResult = next.value;
        break;
      }
    }

    expect(stepResult).toMatchObject({
      needsAnotherTurn: true,
      resumeState: {
        turnCount: 1,
        thinking: "high",
      },
    });

    const resumedThread = new Thread({
      agent: new Agent({
        name: "adaptive-thinking-agent",
        instructions: "Adjust thinking when needed.",
        tools: [new AdjustThinkingTool()],
      }),
      model: "openai/gpt-4o-mini",
      thinking: "low",
      messages: firstThread.messages,
      runtime,
      resumeState: stepResult.resumeState,
    });

    await resumedThread.runToCompletion();

    expect(requests.map((request) => request.thinking ?? null)).toEqual(["low", "high"]);
  });

  it.each(["run", "stream"] as const)("%s emits tool progress events before the final tool result", async (mode) => {
    const runtime = createSuccessfulRuntime(
      createAssistantMessage([
        {
          type: "toolCall",
          id: "call_1",
          name: "progress",
          arguments: { message: "working" },
        },
      ]),
      message("done"),
    );

    const thread = new Thread({
      agent: new Agent({
        name: "progress-agent",
        instructions: "Use the progress tool",
        tools: [new ProgressTool()],
      }),
      model: "openai/gpt-4o-mini",
      messages: [stringToUserMessage("show progress")],
      runtime,
    });

    const outputs: Array<ThreadRunEvent | ThreadStreamEvent> = [];
    for await (const output of thread[mode]()) {
      outputs.push(output);
    }

    expect(outputs.map(eventKind)).toEqual([
      mode === "run" ? "assistant" : "done",
      "tool_progress",
      "tool_progress",
      "toolResult",
      mode === "run" ? "assistant" : "done",
    ]);
    expect(outputs[1]).toMatchObject({
      type: "tool_progress",
      toolName: "progress",
    });
  });

  it("preserves rich tool result content for follow-up model turns", async () => {
    const runtime = createMockRuntime(
      createAssistantMessage([
        {
          type: "toolCall",
          id: "call_1",
          name: "rich-output",
          arguments: { caption: "Image attached" },
        },
      ]),
      message("done"),
    );

    const thread = new Thread({
      agent: new Agent({
        name: "rich-output-agent",
        instructions: "Use the tool",
        tools: [new RichOutputTool()],
      }),
      model: "openai/gpt-4o-mini",
      messages: [stringToUserMessage("show me the image")],
      runtime,
    });

    const outputs: ThreadRunEvent[] = [];
    for await (const output of thread.run()) {
      outputs.push(output);
    }

    expect(outputs[1]).toMatchObject({
      role: "toolResult",
      toolName: "rich-output",
      content: [
        { type: "text", text: "Image attached" },
        { type: "image", data: "ZmFrZS1pbWFnZQ==", mimeType: "image/png" },
      ],
      details: {
        kind: "preview",
      },
    });
  });
});
