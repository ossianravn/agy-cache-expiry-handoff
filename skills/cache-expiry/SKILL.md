---
name: cache-expiry
description: >-
  Open the Cache Expiry Handoff panel, check current prompt cache warmth and
  hit rate, pause or resume alerts, allow a cold send, or change before-expiry
  mode. Use when the user runs /cache-expiry or asks about prompt cache status.
---

# Cache Expiry

Control and inspect the **Cache Expiry Handoff** plugin using the bundled
`cache-expiry-handoff_cache` MCP server tools.

## Routing

Inspect any arguments the user passed after `/cache-expiry` (or their natural
language request):

- **No arguments, `settings`, or `open`**:
  Call `open_panel` on `cache-expiry-handoff_cache` (pass the current
  conversation ID if known, otherwise `{}`). This opens the **Cache Expiry**
  side panel and returns a plain-text status summary. Report the summary briefly
  and remind the user they can also pin the side panel tab or open **Cache
  Expiry** full-page from **Plugins** in the left sidebar.
- **`status`**:
  Call `status` with `{"action": "status"}` and report the returned summary
  concisely.
- **`pause`**:
  Call `status` with `{"action": "pause"}` and confirm cache actions are paused
  for this session.
- **`resume`**:
  Call `status` with `{"action": "resume"}` and confirm cache actions are
  resumed.
- **`allow` or `allow-cold`**:
  Call `status` with `{"action": "allow_cold"}` so the `PreInvocation`
  cold-send guard lets messages through for the next 5 minutes.
- **`mode notify` or `mode handoff`**:
  Call `status` with `{"action": "set_mode", "mode": "<notify|handoff>"}` and
  confirm the updated mode.
- **`handoff`**:
  Activate and follow the bundled `/handoff` skill immediately to write or
  update `HANDOFF.md`.

Always pass `conversationId` when available (for example, from your environment
or current context) so the panel focuses this exact conversation.
