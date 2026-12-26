# Changelog

## Unreleased

## 0.0.47 - 2026-12-26

### Changed

- Require Pi `>=1.12.0 <1.13.0`.

## 0.0.46 - 2026-12-25

### Added

- Add `video_view` on `openai-codex` models. It shows the model timestamped frames of a local MP4 or WebM video, and lets GPT-6.3 Astra hear the audio. The tool uploads the video to OpenAI, whose hosted video service decodes it. It is on by default; the `videoView` setting and `PI_OPENAI_CODEX_COMPAT_VIDEO_VIEW` turn it off. See [`video_view`](https://github.com/2h2d-co/pi-openai-codex-compat#video_view).
- Add `transparent_background` to `image_gen.imagegen`.

### Changed

- Generate and edit images on the OpenAI API with `gpt-image-2.6-sunburst` instead of `gpt-image-2`. The token prices are the same, but the newer model can pick a higher quality and use more tokens: in one comparison an image cost about $0.04 instead of $0.007. The Codex endpoint picks its own image model, so nothing changes with a ChatGPT login.

## 0.0.45 - 2026-12-22

### Changed

- Require Pi `>=1.11.0 <1.12.0`.

## 0.0.44 - 2026-12-12

### Added

- Support `gpt-6.3-astra` on both routes. The `responsesLite` setting covers it, as the Codex model catalog marks it for Responses Lite. Fast works on both routes. Ultrafast does not: the Codex model catalog lists only Fast for it, and the OpenAI API rejects Ultrafast for it, so its Ultrafast requests run and are priced at Standard with a warning.

### Changed

- Require Pi `>=1.10.0 <1.11.0`.
- Request the Codex model catalog as Codex CLI 0.177.3. The catalog lists GPT-6.3 Astra only for clients newer than 0.177.0.

## 0.0.43 - 2026-12-11

### Changed

- Require Pi `>=1.9.1 <1.10.0`.

## 0.0.42 - 2026-12-10

### Changed

- Require Pi `>=1.9.0 <1.10.0`.

## 0.0.41 - 2026-12-05

### Added

- Serve Pi's `openai` provider with an OpenAI API key. The models that OpenAI Codex also serves, such as `openai/gpt-6.2-sol` and `openai/gpt-6.2-astra`, now use this package's WebSocket transport with prewarming and `previous_response_id` continuation, native compaction, command tools, `apply_patch`, `image_gen.imagegen`, `web.run`, hosted web search, and the Fast and Ultrafast speeds through `api.openai.com`. Pi's own adapter keeps every other `openai` model and Sign in with ChatGPT. Responses Lite stays a Codex option. See [OpenAI API](https://github.com/2h2d-co/pi-openai-codex-compat#openai-api).

## 0.0.40 - 2026-12-05

### Changed

- Require Pi `>=1.8.0 <1.9.0`.

### Fixed

- In `/codex-settings`, typing a shifted character such as an uppercase letter or `:` while the settings list has focus now starts a search. Terminals without the Kitty keyboard protocol, such as xterm, tmux, the VS Code terminal, GNOME Terminal, and Apple Terminal, send these keys as xterm `modifyOtherKeys` sequences, which the menu ignored.

## 0.0.39 - 2026-11-28

### Fixed

- Hold a prompt sent while Pi is still starting the session until this extension has set up the session. Pi accepts a prompt while it runs the extensions' `session_start` handlers one after another, for example while another extension is slow to start. Until this extension's handlers had run, Pi's own Codex provider sent the request with `web.run` and `image_gen.imagegen` as plain functions, whatever the settings said, and Codex refused it with an invalid `input[N].tools[M].name`. A user message that another extension sends at startup failed the same way, and a session on another provider, such as Anthropic, declared the same tools in its first request. Compaction that starts in that window now waits too, so it uses the settings applied to the session. Reported by [@jwiegley](https://github.com/jwiegley) in [#75](https://github.com/2h2d-co/pi-openai-codex-compat/issues/75).

## 0.0.38 - 2026-11-28

### Changed

- Require Pi `>=1.7.0 <1.8.0`.

## 0.0.37 - 2026-11-27

### Changed

- Require Pi `>=1.6.1 <1.7.0`.

### Fixed

- Send no turn id to Codex. Codex answered a burst of turns that carried one, such as ten in 25 seconds, with HTTP 429 `turn_rate_limit_exceeded` ("Codex is at capacity") and a retry delay of up to nine minutes, so the turns failed. Official Codex sends a turn id, and Pi's built-in Codex provider does not. Without it, Codex also returns tool calls that Pi's session messages hold exactly, so the session no longer stores a separate copy of each one.
- Send the session's first thinking level as `reasoning.effort` on GPT-6, GPT-6.1, and GPT-6.2, and a `configuration_update` item only where the level changes, as Pi 1.6.1 does. Requests sent `medium` and carried every level in `configuration_update` items, which Codex applies only partly above medium, so high and xhigh reasoned less. A level change still keeps the prompt cache.
- Replay tool calls with `status: "completed"`, as Codex returns them. When the WebSocket connection had closed and the whole history was sent again, it no longer matched the history Codex kept, and GPT-6.2 dropped the reasoning that followed a tool call.
- Show Pi's reasoning-drop notice when Codex removes reasoning items from the input, as Pi's built-in Codex provider does.
- Show the end of a command output line over 50KB that blank lines follow, instead of only the blank lines. The truncation notice now names that line and its full size. It reported a final over-long line that ended with a newline as 0B.

## 0.0.36 - 2026-11-23

### Fixed

- Keep a session usable on Codex after another model returned a tool call whose name Codex rejects, such as a whole shell command. Every later request failed with an invalid `input[N].name`, and retrying resent the same history. Such a name, longer than 128 characters or with characters other than letters, digits, `_`, `.`, and `-`, is now replayed as `invalid_tool_name_<hash>`, still paired with its result. Reported by [@jwiegley](https://github.com/jwiegley) in [#66](https://github.com/2h2d-co/pi-openai-codex-compat/issues/66), who also proposed the fix.

## 0.0.35 - 2026-11-23

### Added

- Add the `speedByModel` setting, which gives individual models their own speed and replaces the default `speed` for them. Only the JSON configuration files set it. For example, `"speed": "fast"` with `"speedByModel": { "gpt-6.2-sol": "ultrafast" }` requests Ultrafast on GPT-6.2 Sol and Fast on every other model.

### Changed

- Send Fast and Ultrafast only on models whose tiers in the account's Codex model catalog include them, as the Codex CLI does. Ultrafast now reaches every model the plan includes it for, such as GPT-6.2 Astra, GPT-6 Astra, and GPT-6.1 Sol on Pro $500, instead of only GPT-6.2 Sol. A request for a tier the plan lacks runs and is priced at Standard, and a warning names the model once per session. Codex silently served such requests at Standard while Pi reported the faster tier's cost. The extension keeps each account's catalog in `openai-codex-compat-model-catalog.json` in the Pi agent directory.
- Rename the `/codex-settings` **Speed** row to **Default speed**. It edits only `speed`, and its description names the selected model's `speedByModel` entry and says when the plan lacks the model's speed. The footer shows the tier that requests to the selected model use.

## 0.0.34 - 2026-11-23

### Added

- Add the Ultrafast speed. With `speed` set to `ultrafast`, `gpt-6.2-sol` requests use Codex's Ultrafast service tier, and other models use Standard, as in the Codex CLI. Pi's cost totals price Ultrafast at OpenAI's rate: 3 times the Standard rate for GPT-6.2 through February 28, 2027, Pacific time, and 6 times from March 1, 2027. Ultrafast needs a ChatGPT plan that includes it for GPT-6.2 Sol, such as Pro $200.

### Changed

- Replace the `fastMode` setting with `speed`: `standard`, `fast`, or `ultrafast`. The environment variable `PI_OPENAI_CODEX_COMPAT_SPEED` replaces `PI_OPENAI_CODEX_COMPAT_FAST_MODE`. Saved `fastMode` values in configuration files and sessions are ignored, so set `"speed": "fast"` to keep Fast.

## 0.0.33 - 2026-11-20

### Added

- Support `gpt-6.2-sol` and `gpt-6.2-astra` in Responses Lite.

### Changed

- Require Pi `>=1.6.0 <1.7.0`.
- Send the system prompt as the first developer message in `input` instead of top-level `instructions`, as Pi 1.6.0 and official Codex do. GPT-6.2 places `instructions` after the input, so the system prompt missed the prompt cache on every turn. Existing sessions miss the cache once after the upgrade.
- On models with mid-conversation effort, such as GPT-6 and GPT-6.2, send thinking-level changes as `configuration_update` input items and keep `reasoning.effort` fixed, as Pi 1.6.0 does. Changing the thinking level no longer invalidates the prompt cache. Thinking level off is sent as effort `none`.

## 0.0.32 - 2026-11-10

### Changed

- Require Pi `>=1.5.2 <1.6.0`.

## 0.0.31 - 2026-11-10

### Changed

- Require Pi `>=1.5.1 <1.6.0`.

## 0.0.30 - 2026-11-04

### Added

- Use the Responses Lite envelope for `gpt-6.1-terra`, which Pi 1.5.0 adds to `openai-codex`, when
  `responsesLite` is enabled.

### Changed

- Require Pi `>=1.5.0 <1.6.0`.

## 0.0.29 - 2026-10-22

### Added

- Publish why native compaction was cancelled on the shared `pi.events` channel
  `compaction:cancelled` as `{ source: "pi-openai-codex-compat", reason }`. Pi reports only
  "Compaction cancelled", so extensions that request compaction, such as pi-compact-assistant,
  can now tell the model why. The reason names only the HTTP status, error code, WebSocket close
  code, or an invalid response, never provider error text.

## 0.0.28 - 2026-10-22

### Changed

- Require Pi `>=1.4.0 <1.5.0`.

### Fixed

- Keep the configured Codex tools after `/tree` navigation. Pi 1.4.0 activates extension tools
  that the destination branch never declared, so navigation could enable image generation and
  `web.run` when they were disabled, and add `shell_command` beside `exec_command`.
- Send Pi's `(no tool output)` placeholder for whitespace-only tool output, as Pi 1.4.0 does.
  Providers can reject whitespace-only tool content, such as a bare line break.

## 0.0.27 - 2026-10-21

### Fixed

- Keep `exec_command` and `write_stdin` in a resumed Codex session. Pi restores the tools a
  session declared, which no longer include the `bash` tool these replaced, so a resumed session
  lost its shell. This happened on restart and when switching to the session in a running Pi.
- Retry a WebSocket request when Codex answers with a wrapped HTTP error that the HTTP
  transport would retry, such as status 429 "Codex is at capacity, please try again later". The
  retry waits for the delay the error's headers request, as the official Codex client does. Before,
  the request failed at once, and Pi does not retry this message. Usage limits still fail at once.

## 0.0.26 - 2026-10-17

### Changed

- Require Pi `>=1.3.0 <1.4.0`.

## 0.0.25 - 2026-10-15

### Changed

- Require Pi `>=1.2.0 <1.3.0`.

### Added

- The `/ps` recent-output popup scrolls with the mouse wheel. Before, Pi 1.2.0 scrolled the
  transcript behind the popup instead.

## 0.0.24 - 2026-10-14

### Fixed

- Keep each request-local system message after its own anchor message when
  several messages share a role and millisecond. It previously followed the
  last of those messages.

## 0.0.23 - 2026-10-12

### Fixed

- Send system messages that other extensions add to a single request, such as
  context-threshold instructions from `pi-compact-assistant`, to Codex as
  developer messages at their position. Codex requests are built from the
  stored session, so these messages were previously dropped.

## 0.0.22 - 2026-10-08

### Fixed

- Create command-output temporary files with owner-only permissions and refuse
  to overwrite existing files or follow symlinks. Failed creation leaves
  existing files intact.
- Preserve explicit `originator` and `User-Agent` overrides without changing
  the default Pi identity.
- Honor Pi's horizontal output padding setting in Codex tool calls and results.
- Do not restart output-limit recovery after the user cancels the Pi run.

### Changed

- Require Pi `>=1.1.0 <1.2.0`. Restart Pi after upgrading its runtime.

## 0.0.21 - 2026-10-02

### Fixed

- Keep `exec_command` errors inside the tool box when a provider failure,
  cancellation, or execution error supplies no result metadata.

## 0.0.20 - 2026-10-02

### Fixed

- Omit incompatible response-item IDs when replaying grammar-tool calls that came
  from another provider or were recorded as function calls.
  Call/result pairing and valid same-model item IDs remain unchanged.

### Changed

- Require Pi `>=1.0.0 <1.1.0`. Restart Pi after upgrading its runtime.

## 0.0.19 - 2026-10-01

### Removed

- The `reasoningMode` setting, its `PI_OPENAI_CODEX_COMPAT_REASONING_MODE` override,
  and the `pro` footer label. The Codex endpoint rejects `reasoning.mode`, so the
  extension now always omits it. Stale `reasoningMode` values in configuration
  files are ignored.

### Fixed

- Declare the same tools in native compaction requests as in turn requests while
  Pi codemode is active. Compaction rebuilt the declarations from Pi's tool
  registry, which lacks codemode's rewritten descriptions and still lists the
  tools codemode `only` mode hides, so every compaction request missed the
  prompt cache. Turn requests now save the tools they send in the session
  whenever those tools change, and compaction declares the saved tools, also
  after a resume or a branch switch.
- Resume sessions whose saved `/codex-settings` values include a setting this
  version removed or no longer accepts, such as `reasoningMode`. Those fields are
  skipped instead of failing the whole record at session start.
- Refuse to load on Pi runtimes older than 0.99.1. The load-time check accepted
  any runtime since Pi 0.87 and reported the requirement as Pi 0.99.x. It now
  requires Pi 0.99 host APIs and a reported Pi version of at least 0.99.1.

### Added

- Forward every Codex stream event of a turn to Pi's `provider_stream_event` hook
  as the server sent it, including metadata, error events, and terminal aliases,
  so debugging extensions see Codex traffic. Pi reports a failing handler and
  continues the turn.
- Annotate the command tools, `apply_patch`, `image_gen.imagegen`, and `web.run`
  with read-only, destructive, and open-world hints for permission extensions.
  `web.run` is the only read-only tool.

## 0.0.18 - 2026-09-30

### Fixed

- Keep Pi 0.99 running in the terminal UI. Pi 0.99's footer reads session
  methods the Codex footer did not provide, so Pi exited on its first render.

### Added

- Opt-in Responses Lite for GPT-6.1 Sol. GPT-6.1 Sol uses standard reasoning
  mode even when `pro` is configured.

### Changed

- Require Pi `>=0.99.1 <0.100.0`. Restart Pi after upgrading it.

## 0.0.17 - 2026-09-25

### Fixed

- Separate menu sections with blank rows, using compact spacing on short terminals.
- Align setting names on the left and values in a stable column on the right.
  Render the search placeholder in muted gray instead of ordinary input text.
  Keep Save and Discard hints visible in narrow terminals.
- Align settings with the Anthropic menu: Enter changes values, Ctrl+S saves and
  applies drafts, and Escape discards unapplied drafts without changing active tools.
- Save only changed overrides, preserve inheritance and external edits, and
  report conflicting saves without overwriting them.
- Block command-tool switches while persistent command sessions remain instead
  of terminating them while browsing settings.

### Added

- Apply to session without changing configuration files. Reopening settings shows
  active session values, including after reload, restart, or resume.
  Ctrl+S can save session-only changes later.
- Custom percentage editing, configuration-source and model-applicability labels,
  inherited-value resets, and consistent keyboard, focus, and mouse support.

## 0.0.16 - 2026-09-23

### Added

- Opt-in Responses Lite for GPT-6 Sol and Luna on Pi 0.87.1.

## 0.0.15 - 2026-09-23

### Fixed

- Preserve earlier message omissions and replacements during overflow-recovery
  compaction. Recover only the latest attempt Pi omitted for recovery, keeping
  its committed progress without reviving unrelated content. Stored native
  responses no longer override later assistant-message replacements.
- Rebuild the compaction request's tool declarations when a tool's parameter
  schema changes under an unchanged name and description, instead of reusing a
  stale schema from the previous turn.

## 0.0.14 - 2026-09-22

### Changed

- Require Pi `>=0.87.0 <0.88.0` and use Pi 0.87.0 as the development and
  packaged-CLI integration baseline. The load-time host check now also
  requires Pi 0.87's session projection API.
- Honour Pi 0.87 `context_edit` entries when building request history from
  the branch, so omitted or replaced messages match what Pi's own adapters
  send.
- Preserve mid-conversation prompt updates when filtering compaction summaries.
- Skip percentage compaction when nothing has been sampled yet. Pi 0.87
  estimates the prompt and tool declarations before the first response, so a
  low threshold could trigger an empty compaction request.
- Send Pi's leading system message as the prompt and later system messages as
  inline developer items, exactly as Pi AI's Codex adapter does. Previously
  every system message was replayed into one `instructions` string, so any
  prompt-section change rewrote the stable prefix. Models without
  mid-conversation system-message support still receive one collapsed prompt.
- Keep every developer and system message in the native compaction checkpoint,
  in place and outside the 64k retained-context budget, so prompt updates
  survive compaction. Only user messages are charged to the budget.

### Fixed

- Keep the conversation in overflow-recovery compaction on Pi 0.87. Pi now
  records the failed attempt's omission as a session entry whose parent is
  that attempt; removing the attempt from the branch copy broke the entry
  chain and the compaction request contained only the recovered prefix.
- Hold a system message that lands between a tool call and its results until
  after those results in replayed history, matching Pi AI.
- Send the branch's leading system message as compaction `instructions`
  instead of Pi's fully replayed prompt, so Pi-driven compaction shares the
  turn requests' prompt prefix.
- Reuse the last turn's exact tool declarations for `/compact` and threshold
  compaction while they still describe the active tools. Rebuilding them from
  the tool registry lost Pi's strict schemas for built-in tools, so every
  Pi-driven compaction request missed the turn requests' prompt-cache prefix.

## 0.0.13 - 2026-09-21

### Fixed

- Declare the complete current tool set in the top-level `tools` field on
  every request and never inside `input`, as the official Codex client does.
  Tools added mid-session were replayed as inline `additional_tools` items;
  the Codex backend then often treated other tools as unavailable, and after a
  percentage-triggered compaction the inline declarations were gone entirely,
  so the model reported that it had no callable tools. A mid-session tool
  change now costs one prompt-cache miss instead.

### Changed

- Use Pi 0.86.1 as the development and packaged-CLI integration baseline. The
  supported range stays `>=0.86.0 <0.87.0`.

## 0.0.12 - 2026-09-20

### Fixed

- Send Pi's strict-sampling tools (`read`, `bash`, `edit`, `write`) with the strict
  JSON-schema subset Codex requires. On Pi 0.86 every request that declared a
  built-in tool failed with an `Invalid schema for function` error.

## 0.0.11 - 2026-09-20

### Fixed

- Report missing Pi transcript APIs when loading the extension instead of
  failing on the first request.

## 0.0.10 - 2026-09-20

### Added

- Add the `pi-apply-patch parse` command-line entry point, which parses a
  Codex patch document from a file or standard input and prints its
  operations as JSON without touching the filesystem.
- Support `gpt-6-astra` for opt-in Responses Lite requests and `pro` reasoning
  mode, without changing either setting's default.

- Add configurable Codex `exec_command` + `write_stdin` and `shell_command`
  command surfaces, defaulting to persistent unified exec and replacing only
  an active Pi `bash` tool. Command output follows Pi's 2,000-line/50-KiB tail
  limit with complete truncated output in temporary files, while PTY sessions
  use pinned `node-pty` prebuilds.
- Show the current Pi session ID on the compatibility footer's first line.
- Add default-off, failure-only `apply_patch` diagnostics capture with
  pre-execution text snapshots and binary metadata for every instruction in a
  failed patch, runtime and filesystem identity metadata, nested error causes,
  patch outcomes, and Pi/provider trace identifiers linked from tool-result
  details.

### Fixed

- Preserve current instructions, dynamic tools, native compaction, and resumed
  history with Pi 0.86's system-message transcript. Refresh tool declarations
  when compaction replaces history and keep forced prompts authoritative.
- Match Pi 0.86's reasoning Off mapping and persist transport diagnostics as
  strict JSON. Include standalone usage entries in footer totals.
- Show effective unified-exec yield durations beside accent-colored command
  tool titles, include explicit working directories, emphasize commands on
  their own separated rows, separate `apply_patch` results, and mute command
  output and protocol metadata. Show yielded `exec_command` session IDs on
  their title line, and identify `write_stdin` polls in the title and with the
  original command, working directory, and session ID without repeating that
  context for writes.
- Stream live `exec_command`, `write_stdin`, and `shell_command` output in the
  TUI while each tool call is running instead of hiding updates until it exits
  or yields.
- Remove trailing line endings from debug `apply_patch` result previews so they
  do not add an empty output row before the intended bottom padding.
- Remove trailing command-output line endings from TUI previews so the intended
  bottom padding matches the top padding instead of rendering an extra blank
  output row.
- Normalize CRLF and standalone carriage returns in command TUI previews so
  command output cannot corrupt the rendered tool surface.
- Cache footer session names, context and cumulative usage, and rendered lines by
  session and display state, and cache immutable web, image, and debug-aware
  `apply_patch` child renderers so animation-only frames avoid repeated history
  and formatting work.
- Omit Code Mode-only command output schemas from normal Responses tool
  declarations, matching official direct function calling and preventing plain
  text command results from being rejected as non-JSON.
- Cache completed command previews, `apply_patch` diffs, and extension-owned
  Codex tool surfaces, deriving collapsed command tails without splitting full
  output on every TUI frame so long tool-heavy sessions remain responsive.
- Give the `/codex-settings` search field explicit focus that follows typed
  input into search and Up/Down back to the result list, allowing Space to
  change a filtered setting and applying accent color to the result cursor and
  selected item only while that list has focus, with concise focus and action
  labels.
- Preserve regular-file permission modes across sequential `apply_patch`
  replacements and state-changing moves, including files created by earlier
  instructions in the same patch.
- Resolve descendants through symlink parents established by earlier
  instructions, keeping subsequent aliased operations in one virtual
  filesystem state.
- Resolve relative symlink targets from the canonical source or moved
  destination directory when a parent path is itself a symlink.
- Verify the complete final byte buffer after `apply_patch` adds and text
  updates, so requested bytes appearing in a duplicate or unrelated region
  cannot satisfy the result postcondition.
- Classify repeated identical `apply_patch` adds from source-ordered virtual
  content and exact spelling, avoiding redundant replacements after earlier
  adds or moves while preserving case, Unicode, and symlink-parent identity.
- Use actual or planned directory-entry spelling when proving dead
  `apply_patch` operations and classifying same-entry moves on case-insensitive
  or Unicode-normalizing filesystems.
- Validate supplied identity and context chunks before `apply_patch` moves while preserving chunkless opaque moves and successful symlink and hard-link topology.
- Remove formatter-tolerant `apply_patch` matching permanently and rely exclusively on the official Codex-compatible exact, trailing-trim, full-trim, and Unicode matcher.
- Treat streamed Codex misalignment-policy violations as terminal without retrying and preserve the provider's error message.
- Preserve unexpected parser, matcher, and asynchronous transport failures instead of replacing or detaching them.
- Recover expired 60-minute Codex WebSockets in the provider response loop, retaining committed items, discarding provisional output, and waiting for Pi to record completed tool outputs before continuing.
- Validate complete apply-patch result details against schema-derived contracts before rendering, including integer metadata and nested instruction relationships.
- Distinguish an unavailable Pi compaction append capability from a missing percentage-compaction retention boundary.
- Validate supported Responses input, completed-output, content, and tool-definition variants with closed schema-derived unions, failing closed on unknown or malformed item types while preserving additional fields on known variants.
- Process a final Codex SSE event when the stream ends without a trailing blank
  line, matching Pi 0.85's parser recovery.

### Changed

- Require Pi `>=0.86.0 <0.87.0` and use Pi 0.86.0 as the development baseline.
- Describe `shell_command`, `exec_command`, and `write_stdin` in Pi's tool list,
  guidelines, and detailed tool contracts using the actual resolved default
  shell. Document command working-directory and `PI_*` context behavior,
  explain unified process output and session-ID transitions, advertise only
  available platform-appropriate shell override values, and bind execution to
  the same advertised default shell for the extension lifecycle.
- Align all command tools' retained input-field descriptions, successful
  nonzero/timeout semantics, and unified child environment (except `CODEX_CI`),
  while preserving Pi's complete-output truncation files and retaining
  initially cancelled processes with a model-visible session ID. Add a `/ps`
  background-terminal browser
  with live scrollable recent output, confirmed `Ctrl+X` termination for one
  session, and confirmed `Ctrl+S` termination for all sessions. Match Codex's
  zero-value timing inputs, hidden `shell_command.timeout` alias, PowerShell
  arguments, post-PTY-write reaction delay, and graceful one-shot
  cancellation. Intercept top-level `apply_patch` shell heredocs before process
  creation, match Codex's protected and interaction-safe process pruning,
  count invalid UTF-8 output tokens from raw bytes, and align command argument,
  session, stdin, and spawn-error prefixes. Resolve default and model-requested
  shells with Codex's type-first discovery and fallback policy, recognize
  shell-text `apply_patch` calls with Codex's exact Tree-sitter query and argv
  routing, and aggregate classic `shell_command` output as stdout followed by
  stderr while retaining Pi's complete-output files.
- Replace the multi-line startup configuration dump with a concise package and
  settings-command notice, and simplify the fallback settings-save error.
- Read dynamic tool declarations from Pi 0.86 system messages, preferring
  message-anchored additional tools on capable Codex models. Use tool-search
  pairs on other capable models and the complete top-level tool set when
  additions are unsupported or tools are removed or redefined.
- Simplify `apply_patch` for its queued single-writer operating model: retain
  Pi's mutation queue, remove the extension-local alias queue and
  preflight-to-execution drift machinery, use direct writes for in-place text
  updates, and preserve source-ordered no-change checkpoints without
  filesystem revalidation.
- Adopt the shared 2h2d Oxlint policy and exact supported Oxlint and Oxfmt versions.
- Run isolated test files across four workers, bypass unasserted wall-clock response-retry waits in integration coverage, and assert the retry-delay calculation directly.

## 0.0.9 - 2026-08-16

### Fixed

- Preserve deferred incomplete and failed Codex response handling across linked tool execution without requiring session affinity or Pi agent-turn hooks.
- Preserve provider items committed before a later context-overflow subrequest, compact the validated prefix, and retry automatically from the native checkpoint.
- Split successful Codex follow-up sampling at percentage-compaction boundaries so Pi records the committed prefix, native checkpoint, and continued response in chronological order without synthetic model input.

## 0.0.8 - 2026-08-16

### Fixed

- Match Codex tool-call commit semantics by trusting only `response.output_item.done`, ignoring terminal output snapshots and terminal-only calls, executing the completed subset of mixed batches, and preserving completed calls across incomplete or failed response handling.

## 0.0.7 - 2026-08-16

### Added

- Add a default-off `applyPatchDebug` setting, environment override, and `/codex-settings` control that labels calls `apply_patch (debug)` and shows exact model-facing feedback without a redundant renderer-only heading in collapsed completed results while preserving normal diffs when expanded.
- Persist content-free provider response decisions for nontrivial continuations and record the compaction reason and retry intent in native checkpoint details.

### Changed

- Omit Pi's auto-compaction state from the compatibility footer until extensions can observe its live value.
- Evaluate grammar-valid `apply_patch` operations against a sequential virtual filesystem, accepting harmless no-ops and provably dead updates while rejecting conflicts before writes.
- Recover uniquely determined `apply_patch` edits after whitespace-only formatter line reflow using the official `web-tree-sitter` runtime and packaged `@2h2d/tree-sitter-wasms` grammars for JavaScript, JSX, TypeScript, TSX, Python, Go, Java, and Scala, including typed Markdown code fences and formatter-aligned tables; require exact old-side punctuation and apply requested replacement lines without reinterpretation.
- Move regular files and symlink entries opaquely for move-only `apply_patch` hunks, preserving arbitrary binary bytes and rendering path-only move history.
- Preserve the aggregate `apply_patch` changed-file summary and, when any instruction is not applied or an applied instruction has feedback, list every concise source-ordered result under `Patch instruction results:` as `N. [STATUS] operation` in model and TUI feedback while omitting the redundant ledger for ordinary all-applied patches.
- Label combined operations `Update & Move`, require verified previous and resulting entry types for replacement feedback, describe regular-file-over-regular-file replacements as remaining regular files, report raw symlink targets in straightforward move results, distinguish byte-identical update outcomes from identical adds, and use explicit metadata, partial-move, and post-failure content wording.
- Add direct retry guidance to every formatter-matcher failure, including clearer wording when more than 256 possible applications are found.

### Fixed

- Return complete function and custom tool calls to Pi before provider-owned continuation, recover incomplete call batches without execution, and retry failed call-bearing responses without replaying calls that have no tool output.
- Preserve each matched source region's local line endings when strict `apply_patch` matching edits CRLF or mixed-line-ending files.
- Model native renames and cross-filesystem copy-and-unlink moves with distinct hard-link topology, and account for earlier planned unlinks when proving later edits dead.
- Record symlink deletion as a path-only entry operation so history and rendering never claim that the link target's bytes were deleted.
- Serialize same-process `apply_patch` calls across case, Unicode, symlink-parent, and hard-link aliases while retaining Pi's ordinary path queues.
- Render semantic no-change and skipped results in simplified technical English, without instruction limits, detached proof sections, or repeated patch text.
- Attribute completed filesystem effects, deterministic post-failure path states, matcher evidence, and errors to the instruction that produced them.
- Preserve confirmed partial-move effects in changed-file summaries when later inspection is unavailable, without rendering the partial operation as a completed rename.
- Report parent-directory and temporary-entry failure effects without a false no-change summary.
- Report patch-level errors once and distinguish cancelled or stopped execution, `apply_patch` setup failures, rejected requests, and patch-format failures.
- Keep unreadable previous content and diff availability out of model feedback.
- Execute the move strategy proven during validation, with an injectable filesystem boundary covering native rename, cross-filesystem replacement, Windows overwrite fallback, and partial-failure inspection.
- Retry Tree-sitter parser and grammar initialization after transient failures, and cover cancellation across queue, matching, pre-mutation, and committed-prefix phases.
- Reject FIFOs, Unix sockets, directories, and available character or block devices during side-effect-free preflight.
- Avoid dereferencing symlink targets while queuing entry-only operations and no-op updates, including cyclic links.
- Replay later add/delete entry state when proving stale hard-link updates dead.
- Preserve cancellation raised during Tree-sitter work and classify pure-move filesystems from the source entry rather than its parent.
- Re-resolve relative symlink targets from their destination after native or cross-filesystem pure moves.
- Deduplicate byte-identical line and structural matcher candidates before applying candidate and mapping limits.

### Security

- Require npm releases to match a locally built SHA-256 recorded in an SSH-signed release commit before trusted publishing can stage the package.
- Require code-owner review for release policy, protect `main` and `v*` refs, and gate npm OIDC behind a reviewed tag-only environment.

## 0.0.6 - 2026-08-10

### Added

- Add `npm run pack:dry` to inspect the npm package contents before release.

### Changed

- Require Pi 0.84.x, use Pi 0.84.1 as the development integration baseline, and preserve Pi 0.84 header removals across Codex tools and native compaction.

### Fixed

- Support Pi 0.84's subscription-aware default footer without crashing during startup.

## 0.0.5 - 2026-08-07

### Fixed

- Avoid repeating the extension name in Pi's startup display.

## 0.0.4 - 2026-08-07

### Added

- Persist and send the official Codex installation/window request identity used for backend affinity, advancing the window after successful compaction.
- Persist structured Codex transport-recovery diagnostics on assistant messages for rejected or locally bypassed WebSocket continuations and WebSocket-to-SSE recovery, including request modes, cache-affinity preservation, and exact response ids.
- Prewarm only the static instruction/tool prefix with Responses v2 `generate: false`, generate the dynamic conversation from its continuation, and persist whether prewarm established continuation state.
- Send Pi-derived Codex session, thread, turn, and request-kind metadata through `client_metadata` and compatible request headers, with one turn id shared across each Pi agent run.
- Capture server-issued Codex turn state once per agent run, replay it across WebSocket retries, SSE requests, and WebSocket-to-SSE fallback, and include the exact value in transport diagnostics.
- Persist cache diagnostics with exact session, account, cache, turn, response, and routing-state identifiers alongside transport selection, full/delta request sizes, static-prefix fingerprints, and reported cache read/write usage.
- Record the exact baseline and current history items when local WebSocket continuation validation rejects a changed prefix.
- Persist hidden thread markers for finalized `/tree` branches, send branch-specific Codex thread/fork/window lineage while retaining the root prompt-cache identity, and reset WebSocket continuation state when switching threads.
- Add a default-off `responsesLite` setting, environment override, and `/codex-settings` control for switching supported GPT-5.6 models between ordinary Responses and Responses Lite.
- Use Codex's Responses Lite input envelope, metadata, request header, tool grouping, and all-turn reasoning context for GPT-5.6 Sol, Terra, and Luna.

### Changed

- Align Responses Lite with current Codex default-tool namespaces, HTTP/WebSocket metadata placement, prewarm identity, and per-request WebSocket timing metadata.
- Align ordinary function declarations with Codex's explicit `strict: false` and ignore Pi's generic temperature option because Codex Responses has no temperature request field.
- Send the official thread-scoped `x-client-request-id` on Responses HTTP/SSE requests and require all prompt-cache affinity identifiers to match before diagnostics report alignment.
- Continue provider-owned sampling when `response.completed.end_turn` is false, and resample retryable `response.failed` and `response.incomplete` events from the completed output history already received.
- Send official nested Responses Compaction v2 metadata, classifying manual, threshold, provider-boundary, and overflow compaction by trigger, reason, phase, implementation, and strategy.
- Align first-party Codex Responses, WebSocket, and compaction requests with the official model-and-tier routing hint.
- Match official Codex request continuity more closely by always serializing the ordinary `tools` array, omitting the legacy SSE beta header, ignoring response-only stream options and internal item metadata during WebSocket delta comparison, retaining healthy session sockets, and applying jittered retry backoff.
- Resample retryable SSE HTTP failures and dropped streams up to five times before model-visible output while preserving cache and account identity; fail closed after visible output.
- Retry retryable WebSocket failures on up to five fresh connections before selecting sticky SSE when no model-visible output has been emitted.
- Treat WebSocket response metadata as non-visible during retry decisions and send the Responses Lite HTTP marker only on SSE while retaining its WebSocket body metadata.

### Fixed

- Preserve completed native output items, discard only unfinished attempt content, and accumulate usage across provider-owned response resampling.
- Normalize missing, empty, and `functions` namespaces for Responses Lite function and custom calls, preserve the server's flat default calls in continuation history, and reject invalid default-namespace members before sending.
- Omit `reasoning.mode` for the default GPT-5.6 standard mode and send the field only when pro mode is selected.
- Continue interrupted Codex tasks automatically after an exact output-token-limit response, including after successful Pi threshold compaction, without treating incomplete WebSocket responses as completed continuation state.
- Render delete-and-recreate replacements and repeated in-place `apply_patch` operations as one logical file with a recomputed initial-to-final diff instead of counting the path multiple times.

## 0.0.3 - 2026-08-04

### Added

- Expose Pi AI-compatible Codex WebSocket debug statistics, reset helpers, and force-close control for connection reuse, continuation deltas, failures, and SSE fallback.

### Changed

- Rely on Pi's compaction indicator instead of adding a temporary third footer status line during percentage-triggered compaction.
- Adapt the `image_gen.imagegen` descriptions and prompt metadata to Pi while retaining the server-reserved schema.
- Normalize local image paths before reading them and enforce image-count bounds and edit-selector exclusivity in the executor.
- Add a concise `web.run` prompt snippet and four high-signal system-prompt guidelines derived from its official description.
- Clarify the `apply_patch` prompt snippet, format its system-prompt guidance consistently, and omit the redundant Python file-I/O reminder.
- Disable standalone `web.run` and hosted web search by default; both remain available through settings or environment overrides.

### Fixed

- Report WebSocket close codes and reasons instead of `[object CloseEvent]`, and preserve an underlying WebSocket error when a close event follows it.
- Scope sticky Codex WebSockets to the authenticated account so changing accounts cannot reuse a connection authorized for another account.
- Recover once from expired WebSocket continuations and connection-limit responses while preserving structured Codex API and protocol errors.
- Finish SSE requests as soon as a terminal response arrives, even if the response body remains open, and reject pre-aborted cached-WebSocket requests before sending.
- Apply `cacheRetention: "none"` consistently to ordinary and compaction payloads and clamp cache-affinity headers to the backend's 64-character limit.
- Keep SSE fallback sticky after midstream WebSocket failures and use the fallback for later requests regardless of the preferred WebSocket mode.
- Validate transport timeouts, allow zero to disable the WebSocket connect timeout, report SSE header timeouts clearly, and honor bounded `Retry-After` guidance.
- Surface concise structured Codex HTTP errors, fail closed on malformed WebSocket events, and retain WebSocket-to-SSE recovery diagnostics on assistant messages.
- Distinguish output-token truncation from other incomplete Codex responses and preserve the provider's incomplete reason.
- Match Pi AI's Codex stream lifecycle by delaying `start` until transport readiness, cleaning parser scratch state on failure, and normalizing structured or non-Error failures.
- Honor every non-undefined payload replacement and reject missing `streamSimple` authentication synchronously, matching Pi AI.
- Match Pi AI's configured SSE retry behavior for callback, body-read, and otherwise non-terminal response-acquisition failures.
- Use Pi AI's time-ordered UUIDv7 identifiers for WebSocket requests without session affinity.
- Stop at terminal WebSocket events and honor aborts while requests wait for session transport ownership or finish streaming.
- Ignore type-less Codex events before transport start and retain WebSocket continuation IDs supplied by `response.created`.
- Validate Codex authentication before request hooks, template capture, or native compaction work.
- Apply service-tier pricing to unsuccessful terminal responses and match Pi AI when total-token usage is absent.
- Match Pi AI's final-answer phase state, reasoning-part separators, and suppression of empty final tool-call deltas.
- Retry generic Codex usage-limit responses according to Pi AI's configured SSE retry policy.
- Require Pi AI's order-sensitive request and history equality before sending cached WebSocket deltas.
- Cache the exact canonical or native assistant representation replayed by the next turn so harmless response key ordering cannot disable WebSocket continuation.
- Send full WebSocket context when a payload hook supplies string-valued Responses input instead of incorrectly continuing with an empty delta.
- Treat an empty Codex session identifier as absent and generate a stable UUIDv7 WebSocket request identifier.
- Preserve Pi AI's exact Codex HTTP error bodies and fallback wording without local trimming or truncation.
- Keep native Codex history keyed by the complete Pi session identifier even when cache retention is disabled or the backend cache key is shortened.
- Represent overlong Codex cache identifiers with collision-resistant 64-character SHA-256 hex values instead of truncating them.
- Prevent SSE reader cleanup failures from masking the original Codex stream error.
- Reject malformed Codex credentials whose account identifier is empty.
- Snapshot cached WebSocket continuation requests through their JSON wire representation so payload-hook values omitted by JSON serialization cannot break completed responses.
- Match Pi AI's metadata for non-Error WebSocket failures and its fallback wording for unavailable transports and terminal responses without provider details.
- Discard WebSockets and continuation state when downstream response parsing or terminal validation fails, report parser diagnostics, and retry a fresh WebSocket on later requests without activating sticky SSE fallback.
- Reuse one JSON serialization for SSE requests, align outbound WebSocket close reasons, and match Pi AI's closed grammar-input error wording.

## 0.0.2 - 2026-08-03

### Added

- Add transient `PI_OPENAI_CODEX_COMPAT_*` environment overrides for every compatibility setting, including common boolean aliases, explicit `off`/`default` percentage-compaction values, and an unambiguous `WEB_SEARCH_MODE` name.

### Changed

- Make `Enter` save and close `/codex-settings`, make `Escape` discard unsaved changes and close, and retain `Ctrl+S` as save without closing.

## 0.0.1 - 2026-08-03

### Added

- Add native OpenAI Codex remote compaction.
- Add an extension-managed `openai-codex` provider runtime that shares transport state between ordinary responses and remote compaction while preserving otherwise lossy native Responses items in Pi sessions.
- Add a grammar-constrained Codex `apply_patch` tool.
- Add independently configurable `image_gen.imagegen` and `web.run` tools, enabled by default and transported as native Responses API namespaces.
- Add Codex Images generation/edit execution with generated PNG persistence under the Pi agent directory.
- Add standalone `alpha/search` execution with structured result persistence in Pi tool-result details.
- Add configurable hosted web search, text verbosity, reasoning summaries, and GPT-5.6 standard/pro reasoning mode.
- Add configurable image tool-result detail with `auto` as the default.
- Add a dedicated `/codex-settings` pane backed by `openai-codex-compat.json`, including controls for the extension's additional tools.
- Add dedicated collapsible renderers for `web.run` and `image_gen.imagegen`, including structured web source cards and image artifact metadata.
- Add a shared configurable background surface for extension-owned Codex tools.

### Changed

- Match the complete server-reserved `web.run` description and command schema, including finance, weather, sports, and time operations.
- Document the package's configurable defaults, architectural differences, known gaps, and unsupported runtime/tool families relative to Codex CLI `0.146.0`.
- Match the server-reserved `image_gen.imagegen` description and JSON Schema so Codex accepts the tool declaration.
- Apply fast mode as a priority-tier request modification on the selected `openai-codex` provider.
- Make `/codex-settings` changes session-local by default and persist them only on `Ctrl+S`.
- Print effective settings once at session start and move non-default fast, pro, verbosity, and reasoning-summary indicators onto the second footer line.
- Keep unsampled user input outside provider-bound compaction and preserve native grammar-tool history across Codex checkpoints.
- Match Codex middle truncation markers and UTF-8 byte-boundary behavior for the oldest retained message.
- Persist percentage-triggered compaction as usage-bearing Pi compaction entries and continue the intercepted request from the installed opaque checkpoint.
- Replay sparse native response overrides by response id on the active Pi session branch instead of duplicating round-trippable assistant output.
- Reject model switches while the active branch contains a native Codex checkpoint, and scope extension-owned tools to selected `openai-codex` models.
- Prefer standalone `web.run` over hosted `web_search` when enabled, while retaining the configured cached, indexed, or live access mode.
- Serialize, replay, defer, compact, and parse the extension-owned dotted tool allowlist with native Responses namespace/member identities.
- Avoid persisting synthetic missing-tool-result items when checking whether completed assistant tool calls need native response overrides.
- Construct checkpoint history with a focused, attributed copy of Pi AI's relevant OpenAI Responses serialization methods.
- Use `apply_patch` in place of Pi's active `edit` and `write` tools, restoring only the tools suppressed by the setting when it is disabled.
- Match Codex `apply_patch` parsing, fuzzy context matching, unrestricted path resolution, symlink behavior, add/move overwrite semantics, model-facing results, structured committed-delta history, and diff-oriented TUI rendering.
- Render `apply_patch` as a dedicated tool call with a persistent tool header instead of a thinking block.
- Start `apply_patch` wall-time measurement after preflight verification, immediately before mutation execution, matching Codex's timer scope.
- Render `apply_patch` results with Codex-style per-file summaries, line-number gutters, move paths, syntax highlighting, and full-width added/removed line backgrounds without changing model-facing tool output.
- Render `apply_patch` on a transparent self-managed shell so its Codex diff highlights do not blend into Pi's successful-tool background.
- Render `apply_patch` paths relative to the working directory, home-abbreviated with `~` when applicable, and absolute otherwise.
- Collapse `apply_patch` rendering to aggregate and per-file change summaries by default, with full hunks available through Pi's `Ctrl+O` tool expansion.
- Preserve added and removed line highlighting when display diffs contain padded multi-digit line numbers, including moved-file hunks.
- Fail closed to a compact error state when Pi supplies generic or malformed tool-result details instead of crashing the TUI.
- Place the complete `apply_patch` tool call on a subtle theme-derived neutral surface while preserving stronger added and removed line backgrounds.
- Add Pi-style horizontal and vertical padding around the `apply_patch` surface while keeping its title and result visually continuous.
- Render `apply_patch`, `image_gen.imagegen`, and `web.run` on the same theme-derived surface, configurable as `subtle`, Pi `status` colors, or `none`.
- Collapse `web.run` to operation and source summaries by default while exposing detailed action views through `Ctrl+O`.
- Add polished action-specific `web.run` summaries and expanded cards for image search, page navigation, find, reference-only PDF screenshots, finance, weather, sports, and time, including concise display domains, forward-compatible structured-field rendering, and empty/error states.
- Show up to 250 characters of image-generation prompts in collapsed tool-call summaries.

### Fixed

- Serialize `web.run` with Codex's post-normalization Responses schema, omitting generated `format` and `minimum` annotations that cause reserved-tool declaration rejection.
- Return successful `web.run` model output as Codex's single `input_text` content-item array while retaining structured search results only in session metadata.

### Removed

- Remove the separate `/codex-compat` status command.

## 0.0.1-alpha.0

- Initial alpha release.
