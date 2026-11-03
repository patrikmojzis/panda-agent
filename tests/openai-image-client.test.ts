import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {describe, expect, it, vi} from "vitest";

import {OpenAIImageClient, resolveOpenAIImageAuth, type GenerateOpenAIImageRequest} from "../src/integrations/providers/openai-image/client.js";

const ONE_PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO6p6WQAAAAASUVORK5CYII=";
const request: GenerateOpenAIImageRequest = {
  prompt: "A blue ceramic mug on a white background",
  model: "gpt-image-2",
  size: "auto",
  quality: "low",
  outputFormat: "png",
  background: "auto",
  moderation: "auto",
  count: 1,
};
const oauthEnv = {OPENAI_OAUTH_TOKEN: "codex-test-token", CODEX_HOME: "/tmp/panda-missing-codex-home"};
const apiEnv = {OPENAI_API_KEY: "sk-test", PANDA_IMAGE_ALLOW_OPENAI_API_KEY: "true", CODEX_HOME: "/tmp/panda-missing-codex-home"};
const imageResponse = () => Response.json({created: 1793740000, data: [{b64_json: ONE_PIXEL_PNG_BASE64}]});

describe("OpenAI image client", () => {
  it("prefers Codex OAuth and gates OPENAI_API_KEY fallback", () => {
    expect(resolveOpenAIImageAuth({...apiEnv, ...oauthEnv})).toMatchObject({kind: "codex-oauth", token: "codex-test-token"});
    expect(() => resolveOpenAIImageAuth({...apiEnv, PANDA_IMAGE_ALLOW_OPENAI_API_KEY: "false"})).toThrow(/PANDA_IMAGE_ALLOW_OPENAI_API_KEY/);
    expect(resolveOpenAIImageAuth(apiEnv)).toMatchObject({kind: "openai-api-key", token: "sk-test"});
  });

  it("generates through the direct Codex Images JSON contract without a parent model", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(Response.json({
      created: 1793740000,
      data: [{b64_json: ONE_PIXEL_PNG_BASE64}, {b64_json: ONE_PIXEL_PNG_BASE64}],
    }));
    const client = new OpenAIImageClient({env: oauthEnv, fetchImpl});
    const result = await client.generate({...request, count: 2});
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://chatgpt.com/backend-api/codex/images/generations");
    expect(JSON.parse(String(init.body))).toEqual({
      model: "gpt-image-2", prompt: request.prompt, n: 2, size: "auto", quality: "low", background: "auto",
    });
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer codex-test-token");
    expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
    expect(new Headers(init.headers).get("x-codex-image-turn-id")).toMatch(/^[0-9a-f-]{36}$/);
    expect(result).toEqual({provider: "openai", authKind: "codex-oauth", model: "gpt-image-2", images: [1, 2].map((i) => ({
      buffer: Buffer.from(ONE_PIXEL_PNG_BASE64, "base64"), mimeType: "image/png", fileName: `image-${i}.png`,
    }))});
  });

  it("edits through JSON data URL references with the selected cached OAuth account", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "image-auth-"));
    try {
      await fs.writeFile(path.join(tempDir, "auth.json"), JSON.stringify({
        auth_mode: "chatgpt", tokens: {access_token: "cached-test-token", account_id: "test-account"},
      }));
      const fetchImpl = vi.fn().mockResolvedValue(imageResponse());
      const client = new OpenAIImageClient({env: {CODEX_HOME: tempDir}, fetchImpl});
      await client.generate({...request, background: "transparent", images: [{
        buffer: Buffer.from(ONE_PIXEL_PNG_BASE64, "base64"), mimeType: "image/png", fileName: "reference.png",
      }]});
      const [url, init] = fetchImpl.mock.calls[0]!;
      expect(url).toBe("https://chatgpt.com/backend-api/codex/images/edits");
      expect(JSON.parse(String(init.body))).toEqual({
        model: "gpt-image-2", prompt: request.prompt, n: 1, size: "auto", quality: "low", background: "transparent",
        images: [{image_url: `data:image/png;base64,${ONE_PIXEL_PNG_BASE64}`}],
      });
      expect(new Headers(init.headers).get("ChatGPT-Account-Id")).toBe("test-account");
      expect(new Headers(init.headers).get("Authorization")).toBe("Bearer cached-test-token");
    } finally {
      await fs.rm(tempDir, {recursive: true, force: true});
    }
  });

  it("uses account claims from the selected env token", async () => {
    const token = `test.${Buffer.from(JSON.stringify({"https://api.openai.com/auth": {chatgpt_account_id: "env-account"}})).toString("base64url")}.test`;
    const fetchImpl = vi.fn().mockResolvedValue(imageResponse());
    await new OpenAIImageClient({env: {...oauthEnv, OPENAI_OAUTH_TOKEN: token}, fetchImpl}).generate(request);
    expect(new Headers(fetchImpl.mock.calls[0]![1].headers).get("ChatGPT-Account-Id")).toBe("env-account");
  });

  it.each([
    {outputFormat: "webp"}, {outputFormat: "jpeg"}, {outputCompression: 80}, {moderation: "low"},
  ] as Partial<GenerateOpenAIImageRequest>[])("rejects unsupported Codex controls before sending a request (%j)", async (options) => {
    const fetchImpl = vi.fn();
    await expect(new OpenAIImageClient({env: oauthEnv, fetchImpl}).generate({...request, ...options})).rejects.toThrow(/Codex OAuth images require/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("preserves full controls in API-key generation", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(Response.json({data: [{b64_json: ONE_PIXEL_PNG_BASE64, revised_prompt: "a mug"}]}));
    const result = await new OpenAIImageClient({env: apiEnv, fetchImpl}).generate({
      ...request, outputFormat: "webp", outputCompression: 80, moderation: "low",
    });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://api.openai.com/v1/images/generations");
    expect(JSON.parse(String(init.body))).toEqual({
      model: "gpt-image-2", prompt: request.prompt, n: 1, size: "auto", quality: "low", background: "auto",
      output_format: "webp", output_compression: 80, moderation: "low",
    });
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer sk-test");
    expect(result).toMatchObject({authKind: "openai-api-key", images: [{mimeType: "image/webp", revisedPrompt: "a mug"}]});
  });

  it("preserves multipart API-key edits", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(imageResponse());
    await new OpenAIImageClient({env: apiEnv, fetchImpl}).generate({...request, images: [{
      buffer: Buffer.from(ONE_PIXEL_PNG_BASE64, "base64"), mimeType: "image/png", fileName: "reference.png",
    }]});
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://api.openai.com/v1/images/edits");
    const form = init.body as FormData;
    expect(form.get("model")).toBe("gpt-image-2");
    expect(form.get("n")).toBe("1");
    expect(form.get("output_format")).toBe("png");
    const file = form.get("image[]") as File;
    expect(file.name).toBe("reference.png");
    expect(Buffer.from(await file.arrayBuffer())).toEqual(Buffer.from(ONE_PIXEL_PNG_BASE64, "base64"));
    expect(new Headers(init.headers).has("Content-Type")).toBe(false);
  });

  it.each([
    "{not-json}", JSON.stringify({created: 1}), JSON.stringify({created: 1, data: []}),
    JSON.stringify({created: 1, data: [{b64_json: 123}]}), JSON.stringify({created: 1, data: [{url: "https://example.test/image.png"}]}),
    JSON.stringify({data: [{b64_json: ONE_PIXEL_PNG_BASE64}]}),
  ])("rejects malformed Codex JSON responses (%#)", async (body) => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(body));
    await expect(new OpenAIImageClient({env: oauthEnv, fetchImpl}).generate(request)).rejects.toThrow(/malformed response/);
  });

  it.each([oauthEnv, apiEnv])("rejects invalid base64 image payloads (%#)", async (env) => {
    const fetchImpl = vi.fn().mockResolvedValue(Response.json({created: 1, data: [{b64_json: "not base64!"}]}));
    await expect(new OpenAIImageClient({env, fetchImpl}).generate(request)).rejects.toThrow(/invalid image payload/);
  });

  it("rejects malformed API-key responses", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(Response.json({data: [{b64_json: 123}]}));
    await expect(new OpenAIImageClient({env: apiEnv, fetchImpl}).generate(request)).rejects.toThrow(/malformed response/);
  });

  it("reports HTTP errors without falling back to API billing", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(Response.json({error: {message: "quota exhausted"}}, {status: 429}));
    await expect(new OpenAIImageClient({env: {...apiEnv, ...oauthEnv}, fetchImpl}).generate(request)).rejects.toThrow(/429.*quota exhausted/);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("bounds the Codex response body", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(new ReadableStream({start(controller) {
      controller.enqueue(new Uint8Array(64 * 1024 * 1024 + 1));
      controller.close();
    }})));
    await expect(new OpenAIImageClient({env: oauthEnv, fetchImpl}).generate(request)).rejects.toThrow(/exceeded size limit/);
  });

  it.each(["cancel", "timeout"])("preserves %s while receiving image bytes", async (mode) => {
    const abort = new AbortController();
    const fetchImpl = vi.fn((_url: string, init: RequestInit) => Promise.resolve(new Response(new ReadableStream({start(controller) {
      init.signal!.addEventListener("abort", () => controller.error(new Error("aborted")), {once: true});
      if (mode === "cancel") queueMicrotask(() => abort.abort());
    }}))));
    const client = new OpenAIImageClient({env: oauthEnv, fetchImpl: fetchImpl as typeof fetch, timeoutMs: 10});
    await expect(client.generate({...request, signal: abort.signal})).rejects.toThrow(mode === "cancel" ? "image.generate was aborted." : "image.generate timed out after 10ms.");
  });
});
