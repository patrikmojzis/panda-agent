import {createHash} from "node:crypto";
import type {IncomingMessage} from "node:http";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {Readable} from "node:stream";

import {describe, expect, it, vi} from "vitest";

import {readGatewayAttachmentUploadHeaders, streamGatewayAttachmentUploadRequest} from "../src/integrations/gateway/attachment-request.js";
import {DEFAULT_GATEWAY_ATTACHMENT_ALLOWED_MIME_TYPES} from "../src/integrations/gateway/http-config.js";
import {inspectMediaClip} from "../src/lib/media-clip.js";

vi.mock("../src/lib/media-clip.js", () => ({inspectMediaClip: vi.fn()}));

async function readGatewayAttachmentUploadRequest(input: Parameters<typeof readGatewayAttachmentUploadHeaders>[0]) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "gateway-stream-"));
  try {
    const headers = readGatewayAttachmentUploadHeaders(input);
    const localPath = path.join(directory, "upload");
    const result = await streamGatewayAttachmentUploadRequest({...input, headers, localPath, expiresAt: Date.now() + 10_000});
    return {...result, bytes: await readFile(localPath)};
  } finally { await rm(directory, {recursive: true, force: true}); }
}

const ALLOWED_MIME_TYPES = ["text/plain", "application/json", "image/png", "image/jpeg"];

function createRequest(body: string | Buffer, headers: IncomingMessage["headers"] = {}): IncomingMessage {
  return Object.assign(Readable.from([body]), {
    headers,
  }) as IncomingMessage;
}

function sha256Hex(bytes: string | Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

describe("gateway attachment upload requests", () => {
  const mp4 = Buffer.from("\x00\x00\x00\x14ftypisom", "latin1");
  const webm = Buffer.from("\x1a\x45\xdf\xa3\x42\x82\x84webm", "latin1");
  const ogg = Buffer.from("OggS");
  const movFormats = "mov,mp4,m4a,3gp,3g2,mj2";
  const webmFormats = "matroska,webm";

  function uploadClip(bytes: Buffer, mimeType: string) {
    return readGatewayAttachmentUploadRequest({
      allowedMimeTypes: DEFAULT_GATEWAY_ATTACHMENT_ALLOWED_MIME_TYPES,
      maxBytes: 1024,
      request: createRequest(bytes, {"content-type": mimeType, "idempotency-key": "clip"}),
    });
  }

  it.each([
    ["audio/m4a", mp4, movFormats, "audio/mp4"],
    ["audio/mp4", mp4, movFormats, "audio/mp4"],
    ["video/mp4", mp4, movFormats, "video/mp4"],
    ["audio/webm; codecs=opus", webm, webmFormats, "audio/webm"],
    ["video/webm", webm, webmFormats, "video/webm"],
    ["audio/ogg", ogg, "ogg", "audio/ogg"],
    ["audio/opus", ogg, "ogg", "audio/ogg"],
    ["audio/mpeg", Buffer.from("ID3"), "mp3", "audio/mpeg"],
    ["audio/wav", Buffer.from("RIFF0000WAVE"), "wav", "audio/wav"],
  ] as const)("accepts verified %s and records the detected media type", async (declared, bytes, formatName, sniffedMimeType) => {
    const kind = sniffedMimeType.startsWith("video") ? "video" : "audio";
    vi.mocked(inspectMediaClip).mockResolvedValueOnce({kind, totalSeconds: 1, hasAudio: true, formatName, audioCodec: "opus"});
    await expect(uploadClip(bytes, declared)).resolves.toMatchObject({
      bytes, mimeType: declared.split(";")[0], sniffedMimeType, sha256: sha256Hex(bytes),
    });
  });

  it.each([
    ["audio/m4a", mp4, movFormats, "video"],
    ["video/mp4", mp4, movFormats, "audio"],
    ["audio/webm", webm, webmFormats, "video"],
    ["video/webm", webm, webmFormats, "audio"],
    ["audio/ogg", ogg, "ogg", "video"],
    ["audio/opus", ogg, "ogg", "audio"],
    ["audio/mp4", mp4, "mp3", "audio"],
    ["video/mp4", Buffer.from("0000ftypqt  "), movFormats, "video"],
    ["video/mp4", Buffer.from("0000ftyp3gp6"), movFormats, "video"],
    ["video/webm", Buffer.from("\x1a\x45\xdf\xa3\x42\x82\x88matroska", "latin1"), webmFormats, "video"],
  ] as const)("rejects %s with mismatched tracks or container", async (declared, bytes, formatName, kind) => {
    vi.mocked(inspectMediaClip).mockResolvedValueOnce({kind, totalSeconds: 1, hasAudio: true, formatName});
    await expect(uploadClip(bytes, declared)).rejects.toMatchObject({statusCode: 415});
  });

  it("fails closed on malformed or disguised files and keeps probe details private", async () => {
    await expect(uploadClip(Buffer.from("plain text"), "video/mp4")).rejects.toMatchObject({statusCode: 415});
    await expect(uploadClip(mp4, "image/png")).rejects.toMatchObject({statusCode: 415});
    vi.mocked(inspectMediaClip).mockRejectedValueOnce(new Error("private diagnostic"));
    await expect(uploadClip(mp4, "video/mp4")).rejects.toMatchObject({
      statusCode: 415, message: "Invalid or unsupported media attachment.",
    });
    vi.mocked(inspectMediaClip).mockRejectedValueOnce(Object.assign(new Error("missing probe"), {code: "ENOENT"}));
    await expect(uploadClip(mp4, "video/mp4")).rejects.toMatchObject({statusCode: 503});
  });

  it("parses valid bounded raw uploads", async () => {
    const body = Buffer.from("hello attachment", "utf8");
    await expect(readGatewayAttachmentUploadRequest({
      allowedMimeTypes: ALLOWED_MIME_TYPES,
      maxBytes: 1024,
      request: createRequest(body, {
        "content-type": "text/plain; charset=utf-8",
        "idempotency-key": "upload-1",
        "x-content-sha256": sha256Hex(body),
        "x-filename": "note.txt",
      }),
    })).resolves.toMatchObject({
      bytes: body,
      filename: "note.txt",
      idempotencyKey: "upload-1",
      mimeType: "text/plain",
      sha256: sha256Hex(body),
      sizeBytes: body.length,
      sniffedMimeType: "text/plain",
    });
  });

  it("rejects missing idempotency, bad digest headers, unsafe filenames, and empty bodies", async () => {
    await expect(readGatewayAttachmentUploadRequest({
      allowedMimeTypes: ALLOWED_MIME_TYPES,
      maxBytes: 1024,
      request: createRequest("hello", {"content-type": "text/plain"}),
    })).rejects.toMatchObject({statusCode: 400, message: "Missing Idempotency-Key header."});

    await expect(readGatewayAttachmentUploadRequest({
      allowedMimeTypes: ALLOWED_MIME_TYPES,
      maxBytes: 1024,
      request: createRequest("hello", {
        "content-type": "text/plain",
        "idempotency-key": "upload-1",
        "x-content-sha256": "bad",
      }),
    })).rejects.toMatchObject({statusCode: 400, message: "X-Content-Sha256 must be 64 hex characters."});

    await expect(readGatewayAttachmentUploadRequest({
      allowedMimeTypes: ALLOWED_MIME_TYPES,
      maxBytes: 1024,
      request: createRequest("hello", {
        "content-type": "text/plain",
        "idempotency-key": "upload-1",
        "x-filename": "../secret.txt",
      }),
    })).rejects.toMatchObject({statusCode: 400});

    await expect(readGatewayAttachmentUploadRequest({
      allowedMimeTypes: ALLOWED_MIME_TYPES,
      maxBytes: 1024,
      request: createRequest("", {
        "content-type": "text/plain",
        "idempotency-key": "upload-1",
      }),
    })).rejects.toMatchObject({statusCode: 400, message: "Attachment body must not be empty."});
  });

  it("rejects unsupported, ambiguous, mismatched, and oversized uploads", async () => {
    await expect(readGatewayAttachmentUploadRequest({
      allowedMimeTypes: ALLOWED_MIME_TYPES,
      maxBytes: 1024,
      request: createRequest("hello", {
        "content-type": "application/octet-stream",
        "idempotency-key": "upload-1",
      }),
    })).rejects.toMatchObject({statusCode: 415});

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    await expect(readGatewayAttachmentUploadRequest({
      allowedMimeTypes: ALLOWED_MIME_TYPES,
      maxBytes: 1024,
      request: createRequest(pngBytes, {
        "content-type": "image/jpeg",
        "idempotency-key": "upload-1",
      }),
    })).rejects.toMatchObject({
      statusCode: 415,
      message: "Attachment Content-Type does not match the file signature.",
    });

    await expect(readGatewayAttachmentUploadRequest({
      allowedMimeTypes: ALLOWED_MIME_TYPES,
      maxBytes: 4,
      request: createRequest("hello", {
        "content-length": "5",
        "content-type": "text/plain",
        "idempotency-key": "upload-1",
      }),
    })).rejects.toMatchObject({statusCode: 413});
  });
  it("validates split signatures and UTF-8 across chunks without retaining the body", async () => {
    const bytes = Buffer.from("  {\"name\":\"café\"}");
    const request = Object.assign(Readable.from([...bytes].map((value) => Buffer.from([value]))), {
      headers: {"content-type": "application/json", "idempotency-key": "streamed"},
    }) as IncomingMessage;
    await expect(readGatewayAttachmentUploadRequest({allowedMimeTypes: ALLOWED_MIME_TYPES, maxBytes: 1024, request}))
      .resolves.toMatchObject({bytes, sha256: sha256Hex(bytes), sniffedMimeType: "application/json"});
  });

  it("rejects a chunked body once it exceeds the admitted bound", async () => {
    const request = Object.assign(Readable.from(["12", "34", "56"]), {
      headers: {"content-type": "text/plain", "idempotency-key": "large-chunked"},
    }) as IncomingMessage;
    await expect(readGatewayAttachmentUploadRequest({allowedMimeTypes: ALLOWED_MIME_TYPES, maxBytes: 4, request}))
      .rejects.toMatchObject({statusCode: 413});
  });

  it("ends stalled bodies at a finite deadline", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "gateway-timeout-"));
    const request = Object.assign(new Readable({read() {}}), {
      headers: {"content-type": "text/plain", "idempotency-key": "stalled"},
    }) as IncomingMessage;
    try {
      const headers = readGatewayAttachmentUploadHeaders({allowedMimeTypes: ALLOWED_MIME_TYPES, maxBytes: 1024, request});
      await expect(streamGatewayAttachmentUploadRequest({headers, localPath: path.join(directory, "upload"), maxBytes: 1024,
        expiresAt: Date.now() + 20, request})).rejects.toMatchObject({statusCode: 408});
      expect(request.destroyed).toBe(true);
    } finally { await rm(directory, {recursive: true, force: true}); }
  });

});
