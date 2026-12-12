import {resolveModelSelector} from "./model-selector.js";
import {ConfigurationError} from "../agent/exceptions.js";

export interface ModelContextPolicy {
  hardWindow: number;
  operatingWindow: number;
  compactAtPercent: number;
}

export interface ModelContextPolicyRule extends ModelContextPolicy {
  kind: "exact" | "prefix";
  match: string;
  /** Restricts this rule to one provider while unscoped family rules stay portable. */
  providerName?: string;
}

export interface ResolvedModelContextPolicy extends ModelContextPolicy {
  canonicalModel: string;
  modelId: string;
  match?: string;
  matchKind: "exact" | "prefix" | "fallback";
}

export interface ResolvedModelRuntimeBudget extends ResolvedModelContextPolicy {
  compactTriggerTokens: number;
}

export const DEFAULT_MODEL_CONTEXT_POLICY: ModelContextPolicy = {
  hardWindow: 1_000_000,
  operatingWindow: 200_000,
  compactAtPercent: 90,
};

export const MODEL_CONTEXT_POLICY_RULES: readonly ModelContextPolicyRule[] = [
  ...["gpt-6-astra", "gpt-6.3-astra"].map((match): ModelContextPolicyRule => ({
    kind: "exact",
    match,
    providerName: "openai-codex",
    hardWindow: 272_000,
    operatingWindow: 200_000,
    compactAtPercent: 90,
  })),
  ...["gpt-6.1-sol", "gpt-6.1-terra"].map((match): ModelContextPolicyRule => ({
    kind: "exact",
    match,
    providerName: "openai-codex",
    hardWindow: 500_000,
    operatingWindow: 340_000,
    compactAtPercent: 90,
  })),
  {
    kind: "prefix",
    match: "gpt-6",
    providerName: "openai",
    hardWindow: 1_050_000,
    operatingWindow: 272_000,
    compactAtPercent: 90,
  },
  {
    kind: "prefix",
    match: "gpt-5.6",
    providerName: "openai-codex",
    hardWindow: 372_000,
    operatingWindow: 340_000,
    compactAtPercent: 90,
  },
  {
    kind: "prefix",
    match: "gpt-5",
    hardWindow: 1_050_000,
    operatingWindow: 272_000,
    compactAtPercent: 90,
  },
  {
    kind: "prefix",
    match: "claude-opus-4",
    hardWindow: 1_000_000,
    operatingWindow: 200_000,
    compactAtPercent: 90,
  },
  {
    kind: "prefix",
    match: "claude-sonnet-4",
    hardWindow: 1_000_000,
    operatingWindow: 200_000,
    compactAtPercent: 90,
  },
] as const;

function sanitizePositiveInteger(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }

  return Math.trunc(value);
}

function resolveModelIdentity(value: string): {canonicalModel: string; modelId: string; providerName?: string} {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed) {
    throw new ConfigurationError("Model context policy requires a model selector.");
  }

  try {
    const resolved = resolveModelSelector(trimmed);
    return {
      canonicalModel: resolved.canonical,
      modelId: resolved.modelId,
      providerName: resolved.providerName,
    };
  } catch {
    if (trimmed.includes("/")) {
      const separatorIndex = trimmed.indexOf("/");
      const modelId = trimmed.slice(separatorIndex + 1).trim();
      if (modelId) {
        return {
          canonicalModel: trimmed,
          modelId,
          providerName: trimmed.slice(0, separatorIndex).trim() || undefined,
        };
      }
    }

    return {
      canonicalModel: trimmed,
      modelId: trimmed,
    };
  }
}

export function getCompactTriggerTokens(options: Pick<ModelContextPolicy, "operatingWindow" | "compactAtPercent">): number {
  const operatingWindow = sanitizePositiveInteger(options.operatingWindow) ?? DEFAULT_MODEL_CONTEXT_POLICY.operatingWindow;
  const compactAtPercent = sanitizePositiveInteger(options.compactAtPercent) ?? DEFAULT_MODEL_CONTEXT_POLICY.compactAtPercent;
  return Math.max(1, Math.floor((operatingWindow * compactAtPercent) / 100));
}

export function resolveModelContextPolicy(
  model: string,
  options: {
    rules?: readonly ModelContextPolicyRule[];
    fallback?: ModelContextPolicy;
  } = {},
): ResolvedModelContextPolicy {
  const {canonicalModel, modelId, providerName} = resolveModelIdentity(model);
  const rules = options.rules ?? MODEL_CONTEXT_POLICY_RULES;
  const fallback = options.fallback ?? DEFAULT_MODEL_CONTEXT_POLICY;
  const match = rules.find((rule) => (
    rule.kind === "exact"
    && rule.match === modelId
    && (rule.providerName === undefined || rule.providerName === providerName)
  )) ?? rules.find((rule) => (
    rule.kind === "prefix"
    && modelId.startsWith(rule.match)
    && (rule.providerName === undefined || rule.providerName === providerName)
  ));
  const policy = match ?? fallback;

  return {
    canonicalModel,
    modelId,
    hardWindow: policy.hardWindow,
    operatingWindow: policy.operatingWindow,
    compactAtPercent: policy.compactAtPercent,
    ...(match ? {match: match.match} : {}),
    matchKind: match?.kind ?? "fallback",
  };
}

export function resolveModelRuntimeBudget(model: string): ResolvedModelRuntimeBudget {
  const policy = resolveModelContextPolicy(model);

  return {
    ...policy,
    compactTriggerTokens: getCompactTriggerTokens({
      operatingWindow: policy.operatingWindow,
      compactAtPercent: policy.compactAtPercent,
    }),
  };
}
