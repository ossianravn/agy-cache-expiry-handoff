# agy-cache-expiry-handoff

An [Antigravity](https://antigravity.google) plugin that tracks your prompt cache warmth and hit rate, alerts you before it expires, guards against accidental cold sends, and writes `HANDOFF.md` so a fresh session can pick up where you left off.

Built as the Antigravity counterpart to [cc-cache-expiry-handoff](https://github.com/ossianravn/cc-cache-expiry-handoff).

## What it does

- **Side panel (`aux_pane`) and full-page multi-session view (`global`)** via an MCP App:
  - Live ticking countdown / idle progress bar, cached vs. fresh token count, hit percentage, model family, and activity log.
  - One-click **Run `/handoff`**, **New session** (starts a fresh continuation thread), **Pause / Resume**, and **Allow cold send** buttons.
  - Full-page view under **Plugins** in the left sidebar lists all recent Antigravity conversations side by side.
- **Model-aware cache tracking** (reads live `PLANNER_RESPONSE` token usage from Antigravity's `transcript.jsonl` + lifecycle hooks):
  - **Claude models in Antigravity**: tracks fixed TTL (defaults to 5 min and automatically upgrades to 1 hour if a cache hit survives past 5 minutes, or set explicitly to `5 min` / `1 hour`).
  - **Gemini models in Antigravity**: Gemini uses best-effort **implicit context caching** (no fixed server TTL, no cache-write surcharge). The plugin tracks live hit rates, longest observed hit gaps, and evictions, using a configurable advisory idle window (`15 min` default).
- **Native OS notifications** on Windows (WinRT toast), macOS, and Linux when a session enters the lead window or expires.
- **Two-step cold-send guard** (`After expiry: Ask first`): a `PreInvocation` hook blocks the first non-slash message sent into an expired session above your token threshold, explains the rewrite cost, and lets a resend within 60 seconds (or **Allow cold send** in the panel) go through.
- **Bundled `/handoff` and `/cache-expiry` skills**.
- **Optional background Sidecar** (`sidecars/monitor/sidecar.json`): when enabled, runs continuously with `agentapi` on `PATH` so **Action: Hand off** automatically runs `/handoff` in an idle session even when the side panel is closed.

## Differences from Claude Code's `cc-cache-expiry-handoff`

Antigravity's plugin APIs differ from Claude Code mods in three places:

1. **No composer bar above the prompt box**: Antigravity Desktop does not expose an `AbovePrompt` UI slot. Use the pinnable **Cache Expiry** side-panel tab (or the full-page **Plugins** view) instead.
2. **No silent Keep-warm ping**: Antigravity does not expose a silent prefix-fork call like Claude Code's `$.model.fork()`. A synthetic message would add visible turns to chat, and Gemini implicit caching does not guarantee retention on keep-alive pings, so the plugin intentionally focuses on **Notify** and **Hand off**.
3. **Two-step cold-send guard**: Antigravity's `PreInvocation` hook cannot pop a two-button modal dialog (`Send anyway` / `Don't send`). Instead, it blocks the first cold send with a clear notice and opens a 60-second resend window.

## Install

Because the bundled `dist/` artifacts are committed to this repository, no local build step is required.

**From GitHub via Antigravity CLI:**

```bash
agy plugin install https://github.com/ossianravn/agy-cache-expiry-handoff
```

**From a local checkout:**

```bash
agy plugin install C:\CodexApp\agy-cache-expiry-handoff
```

After installing, open Antigravity Desktop and either:

- Type `/cache-expiry` in any conversation,
- Click **Overview** → **Plugins** → **Cache Expiry** (or the side panel **`+`** menu) to open and pin the side panel, or
- Open **Plugins** → **Cache Expiry** in the left sidebar for the full-page multi-session view.

## Optional: enable unattended background `/handoff` (Sidecar)

Out of the box, the plugin's MCP server + hooks already track every conversation, run the cold-send guard, and send Windows/OS notifications.

To also let **Action: Hand off** automatically send `/handoff` into idle conversations while you are away (even with the side panel closed), enable the bundled sidecar (`cache-expiry-handoff/monitor`) in Antigravity's sidecar settings or `~/.gemini/config/config.json`:

```json
{
  "sidecars": {
    "cache-expiry-handoff/monitor": {
      "enabled": true
    }
  }
}
```

When the sidecar is active, the side panel shows **Background sidecar: active**, and the MCP server automatically yields alert/handoff triggers to the sidecar so notifications never double-fire.

## Commands

| Command | What it does |
| --- | --- |
| `/cache-expiry` | Opens the Cache Expiry side panel for the current conversation |
| `/cache-expiry status` | Prints cache warmth, hit rate, and mode in chat |
| `/cache-expiry handoff` | Runs the `/handoff` skill now |
| `/cache-expiry pause` / `resume` | Pauses or resumes alerts and guard for this session |
| `/cache-expiry allow` | Allows cold sends through the guard for the next 5 minutes |
| `/cache-expiry mode notify\|handoff` | Switches the before-expiry action |
| `/handoff` | Writes or updates `HANDOFF.md` at the project root |

## Settings

- **Before it expires**:
  - **Action**: `Notify` or `Hand off`
  - **When**: `2 min`, `3 min`, `5 min`, or `10 min` before expiry
  - **Skip below**: `Off`, `10k`, `20k`, `50k`, or `100k` tokens
- **Handoff** (when Action is `Hand off`):
  - **Skill**: slash command to invoke (default `handoff`)
  - **Afterwards**: `Keep session` or `New session`
  - **Instructions**: arguments appended after `/<skill>`
- **Cache**:
  - **Lifetime**: `Auto`, `5 min`, `15 min`, or `1 hour`
  - **After expiry**: `Just send` or `Ask first` (two-step `PreInvocation` guard)
  - **System alerts**: native OS toast notifications (with a **Test** button)
  - **Inline banner**: user-only markdown note injected on return after expiry (hidden from the model)

## Companion data export

State is stored in `~/.gemini/antigravity/cache-expiry-handoff/state.json`. If you create `~/.gemini/antigravity/cache-expiry-handoff/sessions/`, the plugin also writes one live JSON snapshot per conversation (`<conversationId>.json`) for external status bars or companions.

## Development

```bash
npm install
npm run check   # typecheck + esbuild bundle + unit tests + agy plugin validate --strict
```

To iterate on the UI HTML without restarting the MCP server, point `CACHE_EXPIRY_APP_HTML` at `dist/app.html` and reopen the side-panel tab.
