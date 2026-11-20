import {afterEach, describe, expect, it, vi} from "vitest";

import {
  Agent,
  assertProviderName,
  ConfigurationError,
  parseProviderName,
  resolveModelSelector,
  resolveProviderApiKey,
  Thread,
} from "../src/index.js";
import {resolveProviderModel} from "../src/integrations/providers/shared/model.js";
import {resolveDefaultAgentModelSelector} from "../src/panda/defaults.js";

describe("model selector", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("parses supported provider names", () => {
    expect(parseProviderName(" openai-codex ")).toBe("openai-codex");
    expect(parseProviderName(" kimi-coding ")).toBe("kimi-coding");
    expect(parseProviderName(" zai ")).toBe("zai");
    expect(parseProviderName("open-ai")).toBeNull();
  });

  it("throws a configuration error for unsupported providers", () => {
    expect(() => assertProviderName("open-ai")).toThrowError(ConfigurationError);
    expect(() => assertProviderName("open-ai")).toThrowError(
      'Unsupported provider "open-ai". Expected one of `openai`, `openai-codex`, `anthropic`, `anthropic-oauth`, `kimi-coding`, `zai`.',
    );
  });

  it("resolves canonical selectors and aliases", () => {
    expect(resolveModelSelector(" openai-codex/gpt-5.4 ")).toEqual({
      canonical: "openai-codex/gpt-5.4",
      providerName: "openai-codex",
      modelId: "gpt-5.4",
    });

    expect(resolveModelSelector("gpt")).toEqual({
      canonical: "openai-codex/gpt-6.2-astra",
      providerName: "openai-codex",
      modelId: "gpt-6.2-astra",
    });

    expect(resolveModelSelector("opus")).toEqual({
      canonical: "anthropic-oauth/claude-opus-4-7",
      providerName: "anthropic-oauth",
      modelId: "claude-opus-4-7",
    });
  });

  it("rejects bare raw model ids that are not aliases", () => {
    expect(() => resolveModelSelector("gpt-5.4")).toThrowError(ConfigurationError);
    expect(() => resolveModelSelector("gpt-5.4")).toThrowError(
      'Unknown model alias "gpt-5.4". Use a canonical selector like `provider/model` or one of `gpt`, `opus`.',
    );
  });

  it("fails fast instead of falling back to OpenAI", () => {
    expect(() => resolveModelSelector("open-ai/gpt-5.1")).toThrowError(ConfigurationError);
    expect(() => new Thread({
      agent: new Agent({
        name: "core",
        instructions: "Be helpful",
      }),
      model: "gpt-5.1",
    })).toThrowError(ConfigurationError);
  });

  it("resolves the default selector from DEFAULT_MODEL and auth heuristics", () => {
    expect(resolveDefaultAgentModelSelector({
      DEFAULT_MODEL: "gpt",
    })).toBe("openai-codex/gpt-6.2-astra");

    expect(resolveDefaultAgentModelSelector({
      ANTHROPIC_AUTH_TOKEN: "anthropic-oauth-token",
      ANTHROPIC_MODEL: "claude-sonnet-4-7",
    })).toBe("anthropic-oauth/claude-sonnet-4-7");

    expect(resolveDefaultAgentModelSelector({
      OPENAI_OAUTH_TOKEN: "codex-oauth-token",
    })).toBe("openai-codex/gpt-6.2-astra");

    expect(resolveDefaultAgentModelSelector({
      OPENAI_API_KEY: "openai-api-key",
    })).toBe("openai/gpt-6.2-astra");

    expect(resolveDefaultAgentModelSelector({
      ANTHROPIC_API_KEY: "anthropic-api-key",
      ANTHROPIC_MODEL: "claude-haiku-4-5",
      CODEX_HOME: "/tmp/panda-empty-codex-home",
    })).toBe("anthropic/claude-haiku-4-5");

    expect(resolveDefaultAgentModelSelector({
      KIMI_API_KEY: "kimi-api-key",
      KIMI_MODEL: "k3",
      CODEX_HOME: "/tmp/panda-empty-codex-home",
    })).toBe("kimi-coding/k3");

    expect(resolveDefaultAgentModelSelector({
      ZAI_API_KEY: "zai-api-key",
      ZAI_MODEL: "glm-5.2",
      CODEX_HOME: "/tmp/panda-empty-codex-home",
    })).toBe("zai/glm-5.2");
  });

  it("resolves Kimi Code membership auth", () => {
    expect(resolveProviderApiKey("kimi-coding", {KIMI_API_KEY: " kimi-api-key "})).toBe(
      "kimi-api-key",
    );
    expect(resolveProviderApiKey("kimi-coding", {})).toBeUndefined();
  });

  it("resolves Z.AI coding-plan auth", () => {
    expect(resolveProviderApiKey("zai", {ZAI_API_KEY: " zai-api-key "})).toBe("zai-api-key");
    expect(resolveProviderApiKey("zai", {})).toBeUndefined();
  });

  it("uses the environment default when a thread has no explicit model", () => {
    vi.stubEnv("DEFAULT_MODEL", "anthropic-oauth/claude-opus-4-7");

    const thread = new Thread({
      agent: new Agent({
        name: "core",
        instructions: "Be helpful",
      }),
    });

    expect(thread.model).toBe("anthropic-oauth/claude-opus-4-7");
  });

  it("honours an explicit model when the unused environment default is invalid", () => {
    vi.stubEnv("DEFAULT_MODEL", "invalid-unused-default");

    const thread = new Thread({
      agent: new Agent({name: "core", instructions: "Be helpful"}),
      model: "openai/gpt-5.4",
    });

    expect(thread.model).toBe("openai/gpt-5.4");
  });

  it.each([
    ["openai-codex", "gpt-5.6-luna"],
    ["openai-codex", "gpt-5.6-sol"],
    ["openai-codex", "gpt-5.6-terra"],
    ["openai", "gpt-5.6-luna"],
    ["openai", "gpt-5.6-sol"],
    ["openai", "gpt-5.6-terra"],
  ] as const)("resolves the pi-ai GPT-5.6 catalog model %s/%s", (providerName, modelId) => {
    expect(resolveModelSelector(`${providerName}/${modelId}`)).toEqual({
      canonical: `${providerName}/${modelId}`,
      providerName,
      modelId,
    });
    expect(resolveProviderModel(providerName, modelId)).toMatchObject({
      id: modelId,
      provider: providerName,
    });
  });

  it.each(["gpt-6.1-sol", "gpt-6.1-terra"] as const)("resolves current model %s for both OpenAI transports", modelId => {
    expect(resolveProviderModel("openai", modelId)).toMatchObject({id: modelId, api: "openai-responses", contextWindow: 1_050_000});
    expect(resolveProviderModel("openai-codex", modelId)).toMatchObject({id: modelId, api: "openai-codex-responses", contextWindow: 500_000});
  });

  it("resolves the pi-ai Kimi Code K3 catalog model", () => {
    expect(resolveModelSelector("kimi-coding/k3")).toEqual({
      canonical: "kimi-coding/k3",
      providerName: "kimi-coding",
      modelId: "k3",
    });
    expect(resolveProviderModel("kimi-coding", "k3")).toMatchObject({
      id: "k3",
      provider: "kimi-coding",
      api: "anthropic-messages",
      baseUrl: "https://api.kimi.com/coding",
      contextWindow: 1_048_576,
    });
  });

  it("resolves the pi-ai Z.AI GLM-5.2 catalog model", () => {
    expect(resolveModelSelector("zai/glm-5.2")).toEqual({
      canonical: "zai/glm-5.2",
      providerName: "zai",
      modelId: "glm-5.2",
    });
    expect(resolveProviderModel("zai", "glm-5.2")).toMatchObject({
      id: "glm-5.2",
      provider: "zai",
      api: "openai-completions",
      baseUrl: "https://api.z.ai/api/coding/paas/v4",
      contextWindow: 1_000_000,
      maxTokens: 131_072,
    });
  });

  it("throws a configuration error for unknown model ids", () => {
    expect(() => resolveProviderModel("openai", "constructor")).toThrowError(ConfigurationError);
    expect(() => resolveProviderModel("openai", "gpt-not-real")).toThrowError(ConfigurationError);
    expect(() => resolveProviderModel("openai", "gpt-not-real")).toThrowError(
      'Unknown model "gpt-not-real" for provider "openai".',
    );
  });

  it.each([
    ["openai", "openai-responses", "https://api.openai.com/v1", 1_050_000],
    ["openai-codex", "openai-codex-responses", "https://chatgpt.com/backend-api", 272_000],
  ] as const)("resolves Astra through %s", (providerName, api, baseUrl, contextWindow) => {
    const selector = resolveModelSelector(`${providerName}/gpt-6.2-astra`);
    expect(resolveProviderModel(selector.providerName, selector.modelId)).toMatchObject({
      id: "gpt-6.2-astra",
      provider: providerName,
      api,
      baseUrl,
      reasoning: true,
      input: ["text", "image"],
      contextWindow,
      maxTokens: 128_000,
    });
  });

  it.each(["anthropic", "anthropic-oauth", "kimi-coding", "zai"] as const)(
    "does not enable Astra for %s",
    (providerName) => {
      expect(() => resolveProviderModel(providerName, "gpt-6.2-astra")).toThrowError(ConfigurationError);
    },
  );
});
