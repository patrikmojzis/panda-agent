import {completeSimple, streamSimple} from "@earendil-works/pi-ai/compat";
import {cleanupSessionResources, type SimpleStreamOptions} from "@earendil-works/pi-ai";

import type {LlmRuntime, LlmRuntimeRequest} from "../../../kernel/agent/runtime.js";
import {resolveProviderApiKey} from "./auth.js";
import {prepareCodexAudio, supportsCodexAudio} from "./codex-audio.js";
import {resolveProviderModel} from "./model.js";
import {IMAGE_UNAVAILABLE_NOTICE} from "../../../prompts/runtime/image-unavailable.js";

const DEFAULT_MODEL_TIMEOUT_MS = 600_000;

function prepareProviderRequest(request: LlmRuntimeRequest) {
  const options = buildRuntimeOptions(request);
  const context = {
    ...request.context,
    messages: request.context.messages.map(message => {
      if (message.role === "assistant" || typeof message.content === "string") return message;
      const content = message.content.map(part => {
        if (part.type !== "image") return part;
        const data = part.data.replace(/\s/g, "");
        const unpaddedLength = data.replace(/=+$/, "").length;
        if (unpaddedLength >= 2 && unpaddedLength % 4 !== 1 && /^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
          return part;
        }
        return {type: "text" as const, text: IMAGE_UNAVAILABLE_NOTICE};
      });
      return {...message, content};
    }),
  };
  return supportsCodexAudio(request.providerName, request.modelId)
    ? prepareCodexAudio(context, options)
    : {context, options};
}

function resolveModelTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MODEL_TIMEOUT_MS?.trim();
  if (!raw) {
    return DEFAULT_MODEL_TIMEOUT_MS;
  }

  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error("MODEL_TIMEOUT_MS must be a positive integer.");
  }

  return parsed;
}

function buildRuntimeOptions(request: LlmRuntimeRequest): SimpleStreamOptions {
  const apiKey = resolveProviderApiKey(request.providerName);
  const runtimeOptions: SimpleStreamOptions = {};

  if (request.signal) {
    runtimeOptions.signal = request.signal;
  }

  if (request.temperature !== undefined) {
    runtimeOptions.temperature = request.temperature;
  }

  if (request.thinking) {
    runtimeOptions.reasoning = request.thinking;
  }

  if (["gpt-6.3-astra", "gpt-6-astra", "gpt-6.1-sol", "gpt-6.1-terra"].includes(request.modelId)
    && (request.providerName === "openai" || request.providerName === "openai-codex")) {
    // Use a supported reasoning floor and omit sampling controls for GPT-6 reasoning calls.
    delete runtimeOptions.temperature;
    runtimeOptions.reasoning = !request.thinking || request.thinking === "minimal" ? "low" : request.thinking;
  }

  if (request.promptCacheKey) {
    runtimeOptions.sessionId = request.promptCacheKey;
  }

  if (apiKey) {
    runtimeOptions.apiKey = apiKey;
  }

  return runtimeOptions;
}

export class PiAiRuntime implements LlmRuntime {
  async complete(request: LlmRuntimeRequest) {
    const model = resolveProviderModel(request.providerName, request.modelId);
    const timeoutMs = resolveModelTimeoutMs();
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const {context, options} = prepareProviderRequest(request);
    options.signal = request.signal ? AbortSignal.any([request.signal, timeoutSignal]) : timeoutSignal;

    let response;
    try {
      response = await completeSimple(model, context, options);
    } catch (error) {
      if (timeoutSignal.aborted && request.signal?.aborted !== true) {
        throw new Error(`Provider request timed out after ${timeoutMs}ms`, {cause: error});
      }
      throw error;
    }
    if (timeoutSignal.aborted && request.signal?.aborted !== true) {
      throw new Error(`Provider request timed out after ${timeoutMs}ms`);
    }
    return response;
  }

  stream(request: LlmRuntimeRequest) {
    const model = resolveProviderModel(request.providerName, request.modelId);
    const {context, options} = prepareProviderRequest(request);
    return streamSimple(model, context, options);
  }
}

/** Close provider transport caches after all model calls have settled. */
export function closePiAiRuntimeResources(): void {
  cleanupSessionResources();
}
