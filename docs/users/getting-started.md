# Getting Started

This is the shortest sane path from zero to a working Panda setup.

If you are new, follow the steps in order.
Do not freestyle the pairing model. That is how you end up confused at 2am.

## Before You Start

You need:

- a working Postgres connection
- provider credentials for the model you want to use
  - API-key providers use env vars such as `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`
  - `openai-codex` can use Codex OAuth via `codex login`, `CODEX_HOME`, or `OPENAI_OAUTH_TOKEN`
- Docker only if you want the built-in browser tool

Useful background docs:

- [Postgres](./postgres.md)
- [Browser](./browser.md)
- [Remote Bash](./remote-bash.md)
- [Sessions](./sessions.md)

### OpenAI models

The `gpt` alias and OpenAI provider defaults use `gpt-6.3-astra` for daily work.
Use `gpt-6.1-terra` for speed and `gpt-6.1-sol` for routine work. Select them as
`openai-codex/<model>` with Codex OAuth or `openai/<model>` with `OPENAI_API_KEY`.
The account must have access; explicit session and environment overrides remain authoritative.

All three support text, images, and function tools. Panda omits temperature and
maps omitted or `minimal` thinking to `low`; other supported levels pass through.
Panda supplies catalog entries while retaining the compatible pi-ai 0.80 runtime.

Codex hard windows are 272k for Astra and 500k for Sol/Terra, with operating
windows of 200k and 340k respectively. API models use a 1.05M hard window and a
272k operating window. Panda uses the default Astra window from the
[Codex catalog](https://github.com/openai/codex/blob/main/codex-rs/models-manager/models.json).
See [Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra),
[Sol](https://developers.openai.com/api/docs/models/gpt-6.1-sol), and
[Terra](https://developers.openai.com/api/docs/models/gpt-6.1-terra).

### Voice notes and recordings

With `openai-codex/gpt-6.3-astra`, Panda sends audio through Codex OAuth.
Video uses up to eight sampled frames with timestamps and the original
soundtrack when present. Short visual events can fall between samples.
The Docker app includes FFmpeg and ffprobe. Local installs need both tools
on `PATH` with the `fd` protocol enabled.

For recognized Telegram, Discord and WhatsApp senders, Panda attaches the
first eligible recording from each of the two newest messages with clips in
the current run. The agent can open additional files with `view_media`,
including Gateway v2 uploads and email attachments fetched into its workspace.
The chat widget remains text-only. Other model selections keep file references
and existing tools. Panda does not automatically switch providers.

Each local file can be up to 32 MiB, subject to tighter channel upload limits.
A preview covers up to 120 seconds of audio or 30 seconds of video. Ask for
a later timestamp to inspect another section. Only file references and preview
metadata persist in the transcript. A subsequent run can reopen the file
while the original is available.

## The Model

Panda keeps these separate on purpose:

- `agent` = persona
- `identity` = person
- `session` = durable lane on that agent
- `thread` = replaceable backing history for a session

What that means in practice:

- `panda agent create luna` creates the agent and its `main` session
- `panda identity create alice` creates the person
- `panda agent pair luna alice` grants that person access to that agent
- chat opens sessions, not identity-owned home threads

The old `set-default-agent` and `switch-home-agent` flow is gone.
Good riddance.

## The Happy Path

Do this:

```bash
panda agent create luna
panda identity create alice
panda agent pair luna alice
panda run
panda chat --identity alice --agent luna
```

That is the normal local setup:

1. create the agent
2. create the identity
3. pair the identity to the agent
4. start the runtime
5. open chat on that agent's main session

## Step 1: Create An Agent

Create an agent:

```bash
panda agent create luna
```

Optional display name:

```bash
panda agent create luna --name "Luna"
```

What this does:

- creates the agent row
- seeds the default main-session brief prompt
- creates exactly one `main` session
- creates the initial thread backing that session

Useful checks:

```bash
panda agent list
panda session list luna
```

## Step 2: Create An Identity

Create an identity:

```bash
panda identity create alice
```

Optional display name:

```bash
panda identity create alice --name "Alice"
```

Useful check:

```bash
panda identity list
```

## Step 3: Pair The Identity To The Agent

Grant access:

```bash
panda agent pair luna alice
```

Check pairings:

```bash
panda agent pairings luna
```

Remove a pairing:

```bash
panda agent unpair luna alice
```

Important rule:

- only paired identities can talk to an agent

If an identity is not paired, TUI access and inbound channel access should fail.

## Step 4: Start The Runtime

Start the daemon:

```bash
panda run
```

With an explicit database URL:

```bash
panda run --db-url postgres://panda_app:app_pw@localhost:5432/panda
```

If chat says:

```text
panda run (primary) is offline.
```

then you forgot this step.

## Step 5: Open Chat

Open chat on a specific agent:

```bash
panda chat --identity alice --agent luna
```

Open a specific session directly:

```bash
panda chat --identity alice --session 2c8d0a1e-...
```

Important behavior:

- if the identity is paired to exactly one agent, Panda can infer the agent when you omit `--agent`
- if the identity is paired to multiple agents, `--agent` is required
- if you pass `--session`, Panda opens that session directly

That failure mode is deliberate.
Silent switching would be bullshit.

## Inspect What You Created

List agents:

```bash
panda agent list
```

List sessions for an agent:

```bash
panda session list luna
```

Inspect one session:

```bash
panda session inspect <sessionId>
```

That inspect output shows:

- agent key
- session kind
- current thread id
- thread model
- heartbeat status

## If The Identity Already Exists

If the identity already exists, you usually only need:

```bash
panda agent pair luna alice
panda chat --identity alice --agent luna
```

## Multiple Agents

One identity can pair with many agents:

```bash
panda agent pair work-bot alice
panda agent pair personal-bot alice
```

At that point, this is ambiguous and should fail:

```bash
panda chat --identity alice
```

Use this instead:

```bash
panda chat --identity alice --agent work-bot
```

## Sessions Matter

Every agent has:

- one `main` session
- optional `branch` sessions created later with `/new`

Remember the key rule:

- `/reset` keeps the same session and replaces its current thread

That is why channels, heartbeat, watches, and scheduled tasks bind to sessions instead of raw thread ids.

Read this next if you want the fuller mental model:

- [Sessions](./sessions.md)

## Channels

Channel pairing is not the same thing as agent pairing.

You still need both layers:

1. external actor -> identity
2. identity -> agent

Telegram stored-account example (Control is the preferred setup path; CLI token writes are for automation and store the token in the database, not runtime `.env`):

```bash
export CREDENTIALS_MASTER_KEY=...
printf '%s' "$BOT_TOKEN" | panda telegram account set main --bot-token-stdin --agent clawd
panda telegram account whoami main
panda telegram pair --account main --identity alice --actor 123456789
# Supervise every enabled stored Telegram account in production:
panda telegram run --all-enabled
```

Telegram connector keys remain the Telegram bot id. The account key (for example `main`) only selects the stored connector account. Use one account key per bot (`main`, `luna`, etc.); replacing an existing key requires `--replace` so another bot cannot silently overwrite it.

WhatsApp example:

```bash
export CREDENTIALS_MASTER_KEY=...
panda whatsapp account create main --agent clawd
panda whatsapp account link main --phone 421900000000
panda whatsapp account whoami main
panda whatsapp pair --account main --identity alice --actor 421911111111
panda whatsapp unpair --account main --actor 421911111111
panda whatsapp run --all-enabled
```

Channel workers handle I/O.
`panda run` still owns routing, sessions, and inference.

For WhatsApp, `account link --phone` links one agent-owned connector account.
`pair --account --identity --actor` authorizes an exact sender phone/JID for that account.

For a brand-new channel conversation:

- if the identity is paired to exactly one agent, Panda can auto-bind that conversation to the agent's main session
- if the identity is paired to multiple agents, bind the conversation explicitly

Explicit bind example:

```bash
panda session bind-conversation <sessionId> telegram main <externalConversationId>
```

## Common Mistakes

- creating an identity and forgetting to pair it to the agent
- starting `panda chat` before `panda run`
- assuming identity owns a home thread
- assuming channel pairing is enough without agent pairing
- omitting `--agent` after one identity has been paired to multiple agents

## Read Next

- [Sessions](./sessions.md) for the durable unit and session CLI
- [Identity](./identity.md) for the access model
- [Heartbeat](./heartbeat.md) for periodic wakes
- [Browser](./browser.md) for the Dockerized Chromium lane
- [Remote Bash](./remote-bash.md) for runner setups
