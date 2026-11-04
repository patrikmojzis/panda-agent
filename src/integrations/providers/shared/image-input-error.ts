import {isRecord} from "../../../lib/records.js";

/** Recognizes the explicit image patch-limit rejection, never generic request failures. */
export function isImagePatchLimitRejection(providerName: string, error: unknown): boolean {
  if (providerName !== "openai" && providerName !== "openai-codex") return false;
  if (!isRecord(error) && !(error instanceof Error)) return false;
  const message = "providerMessage" in error && typeof error.providerMessage === "string"
    ? error.providerMessage
    : "message" in error && typeof error.message === "string" ? error.message : "";
  return /\bimage you provided requires \d+ patches after processing, exceeding the limit of \d+\b/i.test(message);
}
