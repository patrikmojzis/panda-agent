# Production maintenance investigation — 2026-11-03

Read-only snapshot of panda-mini at revision `7430749e`, covering the preceding
14 days. Queries used the running deployment's debug read-only role with a
15-second statement timeout and a one-second lock timeout. The old local
read-only URL no longer resolved. No conversation bodies, credentials, or
production database dumps were retained in this report.

## Context failure

The current Panda lane had 345 failed runs reporting an unreducible context
window. Its durable prompts contained 274,854 characters of heartbeat guidance,
130,122 characters of memory, and 97,595 characters of brief. Other agents also
had oversized prompts (largest observed memory: 306,401 characters).

Hourly heartbeat inputs repeated approximately 276,630 characters. Latest
compaction diagnostics reported `tail_over_operating_window`: the six preserved
recent inputs required 413,437 estimated tokens against a 200,000 operating
window. The active transcript had 1,216 records, approximately 19.94 million
estimated tokens, and a 77.31-million-character compaction input. This is a
persistent prompt-growth and compaction-policy failure, not evidence of an
OpenAI outage. Transcript compaction cannot shrink separately injected prompts.

Tasks 2 and 3 address bounded prompt writes/projection and oversized-history
recovery. Original persisted prompt and transcript data must remain available;
rendering or summarization limits are not permission to delete that data.

## Other failures

- Model attempts: 10,193 completed, three transport-network failures, four
  provider-server failures, and one other provider failure.
- Other failed runs: 19 `fetch failed` errors across Luna, Clawd, and Nova, and
  one Clawd provider-internal error. Run and attempt counts cover different
  seams and cannot be treated as the same denominator.
- Human deliveries: 1,274 sent, one Telegram `sendMessage` network failure.
- Transient channel actions: 805 sent, four Telegram `sendChatAction` network
  failures.
- Runtime requests: 393 completed; no failed or pending requests in this window.
- No pending delivery/action rows in the inspected window; deployed containers
  were running, with all configured healthchecks healthy.

The remaining failures are sparse network/provider errors, not a demonstrated
new application defect. Existing retry/classification behavior was inspected;
no speculative transport rewrite or automatic resend of an old message was
made. This bounded review does not establish that every historical tool or
shell command succeeded.

## Model and dependency rollout

The production daily-driver setting already selects `openai-codex/gpt-6-astra`.
The gateway guard still explicitly selects `openai-codex/gpt-5.6-terra` and needs
the named configuration update to `openai-codex/gpt-6.1-terra` during deployment.
Default changes alone do not override persisted or environment configuration.

Compatible dependency updates remove the audited critical/high advisories.
The pi-ai 1.x upgrade is deferred: it changes provider/transcript shapes and
fails compilation at existing call sites. New model metadata is supplied by a
narrow compatibility entry instead. Remaining audit findings and final
validation are reported with the delivered commits; registry advisories can
change after this dated snapshot.

## Browser runtime issue found during deployment

On panda-mini (OrbStack 2.2.5 / runc 1.5.2 / ARM64), the browser container
failed before Node started: `libpathrs` segfaulted while initializing procfs,
followed by a missing network-namespace bind mount. Core and channel services
were started independently and remained healthy.

An isolated browser-image `/bin/true` reproduced the crash with the project
seccomp profile. Allowing only `faccessat2` made it exit successfully; adding
only `close_range` or `openat2` did not. `faccessat2` checks file access and is
already permitted by the current Moby default policy. The fix adds only that
syscall next to `faccessat`; default denial, non-root execution and Chromium
sandboxing remain enabled. No unconfined production workaround was used.

Starting the full Node runtime then exposed a second policy compatibility issue:
libc's thread creation uses `clone3` and needs `ENOSYS` to fall back to `clone`.
The profile now returns errno 38 for `clone3`, matching the
[Moby default policy](https://github.com/moby/profiles/blob/main/seccomp/default.json).
It does not permit `clone3`. An isolated real Node threadpool call verified the
fallback; `/bin/true` alone had not exercised it.
