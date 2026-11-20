import {getModels} from "@earendil-works/pi-ai/compat";
import type {Api, Model} from "@earendil-works/pi-ai";

import {ConfigurationError} from "../../../kernel/agent/exceptions.js";
import {getProviderConfig, type ProviderName} from "./provider.js";

// Catalog fallback for pi-ai 0.80; prefer upstream entries when available.
// API contracts: https://developers.openai.com/api/docs/models
// Codex windows follow openai/codex's codex-rs/models-manager/models.json.
const OPENAI_MODEL_FALLBACKS = {
  "gpt-6.2-astra": {name: "GPT-6.2 Astra", codexWindow: 272_000, input: 8, output: 40, cacheRead: 0.4},
  "gpt-6-astra": {name: "GPT-6 Astra", codexWindow: 272_000, input: 10, output: 50, cacheRead: 1},
  "gpt-6.1-sol": {name: "GPT-6.1 Sol", codexWindow: 500_000, input: 2, output: 10, cacheRead: 0.1},
  "gpt-6.1-terra": {name: "GPT-6.1 Terra", codexWindow: 500_000, input: 1, output: 5, cacheRead: 0.05},
} as const;

export function resolveProviderModel(providerName: ProviderName, modelId: string): Model<Api> {
  const config = getProviderConfig(providerName);

  const model = getModels(config.runtimeProvider).find((candidate) => candidate.id === modelId);
  if (model) {
    return model;
  }

  const fallback = Object.hasOwn(OPENAI_MODEL_FALLBACKS, modelId)
    ? OPENAI_MODEL_FALLBACKS[modelId as keyof typeof OPENAI_MODEL_FALLBACKS]
    : undefined;
  if (fallback && (providerName === "openai" || providerName === "openai-codex")) {
    const codex = providerName === "openai-codex";
    return {
      id: modelId,
      name: fallback.name,
      provider: providerName,
      api: codex ? "openai-codex-responses" : "openai-responses",
      baseUrl: codex ? "https://chatgpt.com/backend-api" : "https://api.openai.com/v1",
      reasoning: true,
      thinkingLevelMap: {off: modelId === "gpt-6.1-terra" ? "none" : null, minimal: null, xhigh: "xhigh", max: "max"},
      input: ["text", "image"],
      contextWindow: codex ? fallback.codexWindow : 1_050_000,
      maxTokens: 128_000,
      cost: {
        input: fallback.input,
        output: fallback.output,
        cacheRead: fallback.cacheRead,
        cacheWrite: fallback.input * 1.25,
        tiers: [{
          inputTokensAbove: 272_000,
          input: fallback.input * 2,
          output: fallback.output * 1.5,
          cacheRead: fallback.cacheRead * 2,
          cacheWrite: fallback.input * 2.5,
        }],
      },
    };
  }

  throw new ConfigurationError(
    `Unknown model ${JSON.stringify(modelId)} for provider ${JSON.stringify(providerName)}.`,
  );
}
