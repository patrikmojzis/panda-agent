import {afterEach, describe, expect, it, vi} from "vitest";

import {
  DEFAULT_MODEL_CONTEXT_POLICY,
  getCompactTriggerTokens,
  type ModelContextPolicyRule,
  resolveModelContextPolicy,
  resolveModelRuntimeBudget,
} from "../src/kernel/models/model-context-policy.js";

describe("model context policy", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("resolves an explicit model budget independently of the environment default", () => {
    vi.stubEnv("DEFAULT_MODEL", "invalid-unused-default");

    expect(resolveModelRuntimeBudget("openai/gpt-5.4")).toMatchObject({
      canonicalModel: "openai/gpt-5.4",
      operatingWindow: 272_000,
    });
  });

  it("rejects an empty model instead of selecting one implicitly", () => {
    vi.stubEnv("DEFAULT_MODEL", "openai-codex/gpt-6-astra");

    expect(() => resolveModelContextPolicy(" ")).toThrow("Model context policy requires a model selector.");
  });

  it("prefers exact matches over family prefixes", () => {
    const rules: readonly ModelContextPolicyRule[] = [
      {
        kind: "prefix",
        match: "gpt-5",
        hardWindow: 1_000,
        operatingWindow: 800,
        compactAtPercent: 70,
      },
      {
        kind: "exact",
        match: "gpt-5.4",
        hardWindow: 2_000,
        operatingWindow: 1_500,
        compactAtPercent: 90,
      },
    ];

    const resolved = resolveModelContextPolicy("openai/gpt-5.4", {rules});

    expect(resolved.matchKind).toBe("exact");
    expect(resolved.match).toBe("gpt-5.4");
    expect(resolved.hardWindow).toBe(2_000);
    expect(resolved.operatingWindow).toBe(1_500);
    expect(resolved.compactAtPercent).toBe(90);
  });

  it("falls back to family prefixes by model id regardless of provider", () => {
    const resolved = resolveModelContextPolicy("anthropic-oauth/claude-opus-4-7");

    expect(resolved.matchKind).toBe("prefix");
    expect(resolved.match).toBe("claude-opus-4");
    expect(resolved.modelId).toBe("claude-opus-4-7");
    expect(resolved.operatingWindow).toBe(200_000);
    expect(resolved.compactAtPercent).toBe(90);
  });

  it("uses the global fallback when no model policy matches", () => {
    const resolved = resolveModelContextPolicy("weird-provider/something-new");

    expect(resolved.matchKind).toBe("fallback");
    expect(resolved.hardWindow).toBe(DEFAULT_MODEL_CONTEXT_POLICY.hardWindow);
    expect(resolved.operatingWindow).toBe(DEFAULT_MODEL_CONTEXT_POLICY.operatingWindow);
    expect(resolved.compactAtPercent).toBe(DEFAULT_MODEL_CONTEXT_POLICY.compactAtPercent);
  });

  it("uses the GPT-5 family operating window for the active budget", () => {
    const resolved = resolveModelRuntimeBudget("openai/gpt-5.4");

    expect(resolved.operatingWindow).toBe(272_000);
    expect(resolved.compactTriggerTokens).toBe(getCompactTriggerTokens({
      operatingWindow: resolved.operatingWindow,
      compactAtPercent: resolved.compactAtPercent,
    }));
  });

  it("uses the larger GPT-5.6 budget only through the Codex provider", () => {
    const codex = resolveModelRuntimeBudget("openai-codex/gpt-5.6-sol");
    const api = resolveModelRuntimeBudget("openai/gpt-5.6-sol");

    expect(codex).toMatchObject({
      hardWindow: 372_000,
      operatingWindow: 340_000,
      compactTriggerTokens: 306_000,
      match: "gpt-5.6",
      matchKind: "prefix",
    });
    expect(api).toMatchObject({
      hardWindow: 1_050_000,
      operatingWindow: 272_000,
      compactTriggerTokens: 244_800,
      match: "gpt-5",
      matchKind: "prefix",
    });
  });

  it.each([
    ["openai-codex/gpt-6-astra", 272_000, 200_000],
    ["openai-codex/gpt-6.2-astra", 272_000, 200_000],
    ["openai-codex/gpt-6.1-sol", 500_000, 340_000],
    ["openai-codex/gpt-6.1-terra", 500_000, 340_000],
    ["openai/gpt-6-astra", 1_050_000, 272_000],
    ["openai/gpt-6.2-astra", 1_050_000, 272_000],
    ["openai/gpt-6.1-sol", 1_050_000, 272_000],
    ["openai/gpt-6.1-terra", 1_050_000, 272_000],
  ])("uses the provider-specific window for %s", (model, hardWindow, operatingWindow) => {
    expect(resolveModelRuntimeBudget(String(model))).toMatchObject({hardWindow, operatingWindow});
  });

  it("computes compact trigger tokens from the configured percentage", () => {
    expect(getCompactTriggerTokens({
      operatingWindow: 200_000,
      compactAtPercent: 85,
    })).toBe(170_000);
  });
});
