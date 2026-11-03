# Image generation

`panda image generate` starts a background job and saves generated images as
Panda artifacts. Discover its current flags with `panda image generate --help`.
Reference images use the same command and are resolved through Panda's authorized
file resolver; up to five PNG, JPEG, or WebP inputs are accepted, at most 15 MB each.

Panda prefers Codex ChatGPT OAuth from `OPENAI_OAUTH_TOKEN` or the mounted Codex
`auth.json`. It sends standalone JSON requests to
`https://chatgpt.com/backend-api/codex/images/generations` or `images/edits`.
Edits use `images: [{image_url: "data:..."}]`. Authentication includes the bearer
token and the account ID from the same credential when available. No parent text
model or Responses tool wrapper is involved; `--model` selects the image model
(default `gpt-image-2`).

The OAuth contract supports prompt, reference images, image model, count, size,
quality, and background. Its default static output is PNG and default moderation
is automatic. Panda rejects JPEG/WebP output, compression, and low moderation for
OAuth before making a network request. Those controls remain available with
OpenAI API-key authentication. `PANDA_IMAGE_CODEX_RESPONSES_MODEL` has been removed.

API-key authentication requires both `OPENAI_API_KEY` and
`PANDA_IMAGE_ALLOW_OPENAI_API_KEY=true`, with no selected Codex OAuth credential.
This route still uses `https://api.openai.com/v1/images/generations` (JSON) and
`images/edits` (multipart uploads). An OAuth failure never silently switches to
API billing.

Both routes retain job cancellation and a seven-minute request timeout. OAuth
results must contain `created` and nonempty `data[].b64_json`; malformed JSON,
invalid base64, and responses above 64 MiB fail the job instead of creating a
successful empty result. Generated images retain their artifact paths for later
inspection and delivery.

The OAuth contract was checked against official
[Codex source at 3abe09d0](https://github.com/openai/codex/tree/3abe09d017c0f68df363bcbd19d49fa0278c3588):
[request and response types](https://github.com/openai/codex/blob/3abe09d017c0f68df363bcbd19d49fa0278c3588/codex-rs/codex-api/src/images.rs),
[Images endpoint](https://github.com/openai/codex/blob/3abe09d017c0f68df363bcbd19d49fa0278c3588/codex-rs/codex-api/src/endpoint/images.rs),
[provider routing](https://github.com/openai/codex/blob/3abe09d017c0f68df363bcbd19d49fa0278c3588/codex-rs/model-provider-info/src/lib.rs),
and [auth headers](https://github.com/openai/codex/blob/3abe09d017c0f68df363bcbd19d49fa0278c3588/codex-rs/model-provider/src/bearer_auth_provider.rs).
This verifies the wire contract, not account entitlement or live generation.
