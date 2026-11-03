import {randomUUID} from "node:crypto";

import {resolveOpenAICodexOauthCredentials} from "../shared/auth.js";
import {readResponseError} from "../../../lib/http.js";
import {isRecord} from "../../../lib/records.js";
import {trimToNull} from "../../../lib/strings.js";

export type OpenAIImageAuthKind = "codex-oauth" | "openai-api-key";
export type OpenAIImageOutputFormat = "png" | "jpeg" | "webp";
export type OpenAIImageQuality = "low" | "medium" | "high" | "auto";
export type OpenAIImageBackground = "transparent" | "opaque" | "auto";
export type OpenAIImageModeration = "low" | "auto";

export interface OpenAIImageInputImage {
  buffer: Buffer;
  mimeType: string;
  fileName: string;
}

export interface GenerateOpenAIImageRequest {
  prompt: string;
  images?: readonly OpenAIImageInputImage[];
  model: string;
  size: string;
  quality: OpenAIImageQuality;
  outputFormat: OpenAIImageOutputFormat;
  background: OpenAIImageBackground;
  moderation: OpenAIImageModeration;
  count: number;
  outputCompression?: number;
  signal?: AbortSignal;
}

export interface GeneratedOpenAIImage {
  buffer: Buffer;
  mimeType: string;
  fileName: string;
  revisedPrompt?: string;
}

export interface GenerateOpenAIImageResult {
  provider: "openai";
  authKind: OpenAIImageAuthKind;
  model: string;
  images: readonly GeneratedOpenAIImage[];
}

export interface OpenAIImageClientOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const OPENAI_IMAGE_BASE_URL = "https://api.openai.com/v1";
const OPENAI_CODEX_IMAGE_BASE_URL = "https://chatgpt.com/backend-api/codex";
const DEFAULT_TIMEOUT_MS = 420_000;
const MAX_ERROR_CHARS = 4_000;
const MAX_IMAGE_RESPONSE_BYTES = 64 * 1024 * 1024;
const MAX_IMAGE_BASE64_CHARS = 64 * 1024 * 1024;

type OpenAIImageAuth =
  | { kind: "codex-oauth"; token: string; accountId?: string }
  | { kind: "openai-api-key"; token: string };

type OpenAIImageApiResponse = {
  data?: Array<{
    b64_json?: string;
    url?: string;
    revised_prompt?: string;
  }>;
};

function malformedOpenAIImageApiResponse(): Error {
  return new Error("OpenAI image generation returned malformed response.");
}

function isEnabledEnv(value: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test(value?.trim() ?? "");
}

function isOpenAIImageApiKeyFallbackAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return isEnabledEnv(env.PANDA_IMAGE_ALLOW_OPENAI_API_KEY);
}

export function resolveOpenAIImageAuth(env: NodeJS.ProcessEnv = process.env): OpenAIImageAuth {
  const credentials = resolveOpenAICodexOauthCredentials({env});
  if (credentials) {
    return {kind: "codex-oauth", ...credentials};
  }

  const apiKey = trimToNull(env.OPENAI_API_KEY);
  if (apiKey && isOpenAIImageApiKeyFallbackAllowed(env)) {
    return {kind: "openai-api-key", token: apiKey};
  }

  if (apiKey) {
    throw new Error(
      "Missing OpenAI Codex OAuth token. OPENAI_API_KEY fallback requires PANDA_IMAGE_ALLOW_OPENAI_API_KEY=true.",
    );
  }

  throw new Error("Missing OpenAI Codex OAuth token. Run `codex login` or set OPENAI_OAUTH_TOKEN.");
}

export function resolveOpenAIImageMime(outputFormat: OpenAIImageOutputFormat): {
  mimeType: string;
  extension: string;
} {
  switch (outputFormat) {
    case "jpeg":
      return {mimeType: "image/jpeg", extension: "jpg"};
    case "webp":
      return {mimeType: "image/webp", extension: "webp"};
    case "png":
      return {mimeType: "image/png", extension: "png"};
  }
}

function appendImageOptions(target: Record<string, unknown> | FormData, request: GenerateOpenAIImageRequest): void {
  const entries: Record<string, unknown> = {
    quality: request.quality,
    output_format: request.outputFormat,
    background: request.background,
    moderation: request.moderation,
    ...(request.outputCompression !== undefined ? {output_compression: request.outputCompression} : {}),
  };

  for (const [key, value] of Object.entries(entries)) {
    if (target instanceof FormData) {
      target.set(key, String(value));
    } else {
      target[key] = value;
    }
  }
}

function toUploadBytes(buffer: Buffer): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(buffer.byteLength);
  bytes.set(buffer);
  return bytes;
}

async function assertOk(response: Response, label: string): Promise<void> {
  if (response.ok) {
    return;
  }

  const detail = await readResponseError(response, MAX_ERROR_CHARS).catch(() => "");
  throw new Error(`${label} (${response.status}): ${detail || response.statusText}`);
}

function toDataUrl(image: OpenAIImageInputImage): string {
  return `data:${image.mimeType};base64,${image.buffer.toString("base64")}`;
}

async function readResponseBodyText(response: Response): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > MAX_IMAGE_RESPONSE_BYTES) {
      throw new Error("OpenAI image generation response exceeded size limit.");
    }
    return text;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let byteLength = 0;

  try {
    while (true) {
      const {value, done} = await reader.read();
      if (value) {
        byteLength += value.byteLength;
        if (byteLength > MAX_IMAGE_RESPONSE_BYTES) {
          await reader.cancel();
          throw new Error("OpenAI image generation response exceeded size limit.");
        }
        chunks.push(decoder.decode(value, {stream: !done}));
      }
      if (done) {
        const tail = decoder.decode();
        if (tail) {
          chunks.push(tail);
        }
        return chunks.join("");
      }
    }
  } finally {
    reader.releaseLock();
  }
}

async function readImageResponse(response: Response): Promise<unknown> {
  const text = await readResponseBodyText(response);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw malformedOpenAIImageApiResponse();
  }
}

function readOptionalStringField(
  source: Record<string, unknown>,
  key: string,
  malformed: () => Error,
): string | undefined {
  const value = source[key];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw malformed();
  }
  return value;
}

function decodeImagePayload(payload: string, label: string): Buffer {
  if (payload.length > MAX_IMAGE_BASE64_CHARS) {
    throw new Error(`${label} result exceeded size limit.`);
  }

  const compact = payload.replace(/\s/g, "");
  const buffer = Buffer.from(compact, "base64");
  const normalizedInput = compact.replace(/=+$/, "");
  const normalizedOutput = buffer.toString("base64").replace(/=+$/, "");
  if (!compact || compact.length % 4 === 1 || normalizedInput !== normalizedOutput) {
    throw new Error(`${label} returned invalid image payload.`);
  }

  return buffer;
}

async function fetchImageUrl(params: {
  url: string;
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
  fallbackMimeType: string;
}): Promise<{
  buffer: Buffer;
  mimeType: string;
}> {
  const response = await params.fetchImpl(params.url, {signal: params.signal});
  await assertOk(response, "OpenAI image URL fetch failed");
  const arrayBuffer = await response.arrayBuffer();
  return {
    buffer: Buffer.from(arrayBuffer),
    mimeType: trimToNull(response.headers.get("content-type")) ?? params.fallbackMimeType,
  };
}

async function parseOpenAIImageApiResponse(params: {
  payload: unknown;
  outputFormat: OpenAIImageOutputFormat;
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
}): Promise<readonly GeneratedOpenAIImage[]> {
  const payload = parseOpenAIImageApiPayload(params.payload);
  const output = resolveOpenAIImageMime(params.outputFormat);
  const images: GeneratedOpenAIImage[] = [];

  for (const [index, entry] of (payload.data ?? []).entries()) {
    if (entry.b64_json) {
      images.push({
        buffer: decodeImagePayload(entry.b64_json, "OpenAI image generation"),
        mimeType: output.mimeType,
        fileName: `image-${index + 1}.${output.extension}`,
        ...(entry.revised_prompt ? {revisedPrompt: entry.revised_prompt} : {}),
      });
      continue;
    }

    if (entry.url) {
      const fetched = await fetchImageUrl({
        url: entry.url,
        fetchImpl: params.fetchImpl,
        signal: params.signal,
        fallbackMimeType: output.mimeType,
      });
      images.push({
        buffer: fetched.buffer,
        mimeType: fetched.mimeType,
        fileName: `image-${index + 1}.${output.extension}`,
        ...(entry.revised_prompt ? {revisedPrompt: entry.revised_prompt} : {}),
      });
    }
  }

  return images;
}

function parseOpenAIImageApiPayload(payload: unknown): OpenAIImageApiResponse {
  if (!isRecord(payload)) {
    throw malformedOpenAIImageApiResponse();
  }

  const data = payload.data;
  if (data === undefined || data === null) {
    return {};
  }
  if (!Array.isArray(data)) {
    throw malformedOpenAIImageApiResponse();
  }

  return {
    data: data.map((entry) => {
      if (!isRecord(entry)) {
        throw malformedOpenAIImageApiResponse();
      }

      const b64Json = readOptionalStringField(entry, "b64_json", malformedOpenAIImageApiResponse);
      const url = readOptionalStringField(entry, "url", malformedOpenAIImageApiResponse);
      const revisedPrompt = readOptionalStringField(entry, "revised_prompt", malformedOpenAIImageApiResponse);
      return {
        ...(b64Json !== undefined ? {b64_json: b64Json} : {}),
        ...(url !== undefined ? {url} : {}),
        ...(revisedPrompt !== undefined ? {revised_prompt: revisedPrompt} : {}),
      };
    }),
  };
}

export class OpenAIImageClient {
  private readonly env: NodeJS.ProcessEnv;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: OpenAIImageClientOptions = {}) {
    this.env = options.env ?? process.env;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async generate(request: GenerateOpenAIImageRequest): Promise<GenerateOpenAIImageResult> {
    const auth = resolveOpenAIImageAuth(this.env);
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = request.signal ? AbortSignal.any([request.signal, timeoutSignal]) : timeoutSignal;

    try {
      if (auth.kind === "codex-oauth") {
        return await this.generateViaCodex(request, auth, signal);
      }

      return await this.generateViaImagesApi(request, auth.token, signal);
    } catch (error) {
      if (request.signal?.aborted) {
        throw new Error("image.generate was aborted.");
      }
      if (timeoutSignal.aborted) {
        throw new Error(`image.generate timed out after ${this.timeoutMs}ms.`);
      }
      throw error;
    }
  }

  private async generateViaCodex(
    request: GenerateOpenAIImageRequest,
    auth: Extract<OpenAIImageAuth, {kind: "codex-oauth"}>,
    signal: AbortSignal,
  ): Promise<GenerateOpenAIImageResult> {
    // Codex's typed Images contract exposes PNG output and default moderation.
    if (request.outputFormat !== "png" || request.outputCompression !== undefined || request.moderation !== "auto") {
      throw new Error("Codex OAuth images require --format png, --moderation auto and no --compression; these controls require the OpenAI API-key route.");
    }
    const isEdit = (request.images?.length ?? 0) > 0;
    const response = await this.fetchImpl(`${OPENAI_CODEX_IMAGE_BASE_URL}/images/${isEdit ? "edits" : "generations"}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${auth.token}`,
        ...(auth.accountId ? {"ChatGPT-Account-Id": auth.accountId} : {}),
        "Content-Type": "application/json",
        "x-codex-image-turn-id": randomUUID(),
        originator: "panda",
      },
      body: JSON.stringify({
        model: request.model,
        prompt: request.prompt,
        n: request.count,
        size: request.size,
        quality: request.quality,
        background: request.background,
        ...(isEdit ? {images: (request.images ?? []).map((image) => ({image_url: toDataUrl(image)}))} : {}),
      }),
      signal,
    });
    await assertOk(response, isEdit ? "OpenAI Codex image edit failed" : "OpenAI Codex image generation failed");
    const payload = await readImageResponse(response);
    if (!isRecord(payload) || !Number.isSafeInteger(payload.created) || Number(payload.created) < 0
      || !Array.isArray(payload.data) || payload.data.length === 0
      || payload.data.some((entry) => !isRecord(entry) || typeof entry.b64_json !== "string" || !entry.b64_json)) {
      throw malformedOpenAIImageApiResponse();
    }
    const images = await parseOpenAIImageApiResponse({payload, outputFormat: "png", fetchImpl: this.fetchImpl, signal});
    return {provider: "openai", authKind: "codex-oauth", model: request.model, images};
  }

  private async generateViaImagesApi(
    request: GenerateOpenAIImageRequest,
    apiKey: string,
    signal: AbortSignal,
  ): Promise<GenerateOpenAIImageResult> {
    const isEdit = (request.images?.length ?? 0) > 0;
    const url = `${OPENAI_IMAGE_BASE_URL}/images/${isEdit ? "edits" : "generations"}`;
    let response: Response;

    if (isEdit) {
      const body = new FormData();
      body.set("model", request.model);
      body.set("prompt", request.prompt);
      body.set("n", String(request.count));
      body.set("size", request.size);
      appendImageOptions(body, request);

      for (const image of request.images ?? []) {
        body.append("image[]", new Blob([toUploadBytes(image.buffer)], {type: image.mimeType}), image.fileName);
      }

      response = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
        body,
        signal,
      });
    } else {
      const body: Record<string, unknown> = {
        model: request.model,
        prompt: request.prompt,
        n: request.count,
        size: request.size,
      };
      appendImageOptions(body, request);

      response = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal,
      });
    }

    await assertOk(response, isEdit ? "OpenAI image edit failed" : "OpenAI image generation failed");
    const payload = await readImageResponse(response);
    const images = await parseOpenAIImageApiResponse({
      payload,
      outputFormat: request.outputFormat,
      fetchImpl: this.fetchImpl,
      signal,
    });

    return {
      provider: "openai",
      authKind: "openai-api-key",
      model: request.model,
      images,
    };
  }
}
