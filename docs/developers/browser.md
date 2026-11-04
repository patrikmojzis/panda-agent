# Browser

This is Panda's heavyweight web lane.

The important architectural call now is simple:

- `panda-core` does not own Docker or Chromium anymore
- `browser-runner` is the isolated browser process boundary
- the browser tool in core is an HTTP client

That keeps provider creds, DB creds, and connector secrets out of the browser container.

## File Map

Core-side files:

- `src/panda/tools/browser-tool.ts`
- `src/integrations/browser/client.ts`
- `src/integrations/browser/protocol.ts`

Runner-side files:

- `src/integrations/browser/runner.ts`
- `src/integrations/browser/session-service.ts`

Shared browser logic still lives in:

- `src/integrations/browser/artifacts.ts`
- `src/integrations/browser/snapshot.ts`
- `src/integrations/browser/snapshot-changes.ts`
- `src/integrations/browser/output.ts`
- `src/integrations/browser/action-types.ts`
- `src/integrations/browser/device-profiles.ts`
- `src/integrations/browser/navigation-policy.ts`
- `src/integrations/web/safe-web-target.ts`

## Responsibility Split

- `browser-tool.ts`: public tool interface, formatting, redaction
- `action-schema.ts`: shared action validation used by both tool and runner
- `client.ts`: authenticated HTTP client, response parsing, artifact copy into core media paths
- `runner.ts`: HTTP server, bearer-token auth, request validation, response shaping
- `session-service.ts`: Chromium launch, session reuse, storage-state persistence, SSRF checks, snapshot/evaluate/screenshot/pdf behavior
- `artifacts.ts`: runner-side screenshot/PDF file writes and artifact result metadata
- `snapshot-changes.ts`: pure compact-snapshot diffing and JSON detail shaping after actions

Browser integration code should depend on `BrowserRuntimeContext` from
`src/integrations/browser/shared.ts`, not on Panda's app-level
`DefaultAgentSessionContext`. The browser seam needs only agent/session/thread
ids plus optional execution-environment metadata.

Changed actions (`navigate`, `click`, `type`, `press`, `select`, and `wait`)
must finish through the shared changed-action snapshot seam in
`BrowserSessionService`. That keeps the final URL safety check tied to the
snapshot and change metadata for every state-changing browser action.

Snapshot and evaluate code injected into Playwright should stay as named,
serializable page functions in `session-service.ts`; do not hide the page-side
contract behind `unknown as string` casts.

## Runtime Shape

The browser tool is still only exposed through the dedicated `browser` subagent lane.

The difference is transport:

1. browser subagent calls `browser`
2. `browser-tool` validates the action
3. `BrowserRunnerClient` sends `POST /action` to `browser-runner`
4. `BrowserSessionService` executes inside the runner
5. screenshot/PDF bytes come back over HTTP
6. core writes the final artifact into its own media storage and returns the usual tool result

The public tool schema now includes a small `deviceProfile` enum for safe
desktop/mobile/tablet QA without arbitrary viewport or browser flag control.

## Session Model

- scope by `sessionId` when present
- otherwise fall back to `threadId`
- otherwise fall back to ephemeral per-call sessions
- device profiles are isolated from each other
- one active page per session
- popups switch to the newest page automatically
- idle TTL: 10 minutes by default
- max session age: 60 minutes by default
- `close()` kills the session immediately

Persistent session state lives under `BROWSER_RUNNER_DATA_DIR`, keyed by agent, session/thread, and device profile.

Final screenshots and PDFs still live under Panda's normal core media paths.

That split matters:

- runner state is for browser continuity
- core media paths are for artifact replay, TUI display, and user-facing outputs

Model-facing image previews are bounded to 30,000 32×32 patches and 65,535 pixels
per side. `view_media` and artifact replay resize oversized images in memory,
preserving the original file, artifact path, and source dimensions. The attached
notice reports preview dimensions; crop the original for fine detail or map
preview coordinates back to it. This avoids the
[image input rejection limit](https://developers.openai.com/api/docs/guides/images-vision#image-input-requirements)
used by models whose automatic image detail preserves original resolution.

If OpenAI still rejects an image for exceeding its patch limit, the run retries
with images from that rejected request replaced by an explicit model-facing
error. This lets the agent crop or resize the source and continue. Rejected
images remain withheld across steps of the run; source files and the stored
transcript stay intact. Recovery is bounded and does not retry after streamed
model output has already been exposed.

## Device Profiles

Supported profiles:

- `desktop`: current default Chromium context
- `desktop-wide`: 1440x900 desktop viewport
- `mobile-compact`: Playwright `Galaxy S24`
- `mobile`: Playwright `Pixel 7`
- `tablet`: Playwright `iPad (gen 11)`

Missing `deviceProfile` means `desktop`.

The runner keys contexts as `session:<sessionId>:device:<deviceProfile>` when
`sessionId` is available. That lets one shared `browser-runner` serve desktop
and mobile QA in parallel without viewport bleed.

## Protocol

Runner endpoints:

- `GET /health`
- `POST /action`

`POST /action` requires:

- `Authorization: Bearer <BROWSER_RUNNER_SHARED_SECRET>`

Request body:

- `agentKey`
- `sessionId`
- `threadId`
- validated browser `action`

Response body is typed, not raw tool payload:

- `{ ok, text, details, artifact? }`

`artifact` is used only for screenshot/PDF outputs and contains base64 bytes plus the runner-side path.

Core rewrites the final metadata to its own artifact path before returning the tool result.

## Chromium Ownership

`BrowserSessionService` launches Chromium directly inside the runner container with Playwright.

No nested Docker.
No Playwright sidecar container.
No seccomp-profile dependency in `panda-core` itself.

That killed the old `spawn docker ENOENT` class of failure for dockerized core.

The runner deployment still needs the normal Chromium hardening:

- run as non-root `pwuser`
- use the Playwright seccomp profile from `assets/playwright-seccomp-profile.json`
- keep `--ipc=host` or an equivalent larger shared-memory setup

## Safety Model

The browser reuses the shared guarded-target checks from `web.fetch`.

It still blocks:

- non-HTTP(S)
- embedded credentials
- loopback/private/link-local/metadata-ish targets
- `.local` hosts

Checks happen:

- before initial navigation
- after navigation settles on the final URL
- in a Playwright route handler for subrequests

That is SSRF protection, not full browsing isolation.

## Docker Shape

The repo now has three stack image targets:

- `--target app` for `panda-core`, channel workers, and gateway
- `--target bash-runner` for per-agent bash servers (`runner` remains a compatibility target)
- `--target browser-runner` for the dedicated browser image

The default/final image still points at the runner target so standalone
`panda:latest bash-server` is preferred; `panda:latest runner` keeps working for compatibility.

The compose example now keeps browser-runner state on a separate host path by default instead of nesting it under the core-mounted `~/.panda` tree.

Per-agent bash runners are no longer hardcoded in that compose file. The stack wrapper generates them from `PANDA_AGENTS` into `.generated/docker-compose.remote-bash.external-db.runners.yml`.

The compose example in [examples/docker-compose.remote-bash.external-db.yml](../../examples/docker-compose.remote-bash.external-db.yml) is the source of truth for the current deployment shape.

## Testing

Fast checks:

- `pnpm typecheck`
- `pnpm exec vitest run tests/browser-tool.test.ts tests/browser-runner.test.ts`

Live checks worth doing before shipping:

- host core + dockerized browser-runner
- dockerized core + dockerized browser-runner + external Postgres
- combined stack with remote bash runner still alive

Browser code without a live smoke is still fake confidence, just with better branding.
