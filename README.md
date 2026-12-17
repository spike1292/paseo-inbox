# Paseo Inbox

A Paseo plugin that gives your agents an inbox for things they need from you. Agents file action items with buttons; pressing one sends its message back to the same agent, Edit opens the agent's chat with a suggested reply, and History keeps a record of every decision.

See [OVERVIEW.md](OVERVIEW.md) for how it works.

## Install

```bash
paseo plugin add seeARMS/paseo-inbox
```

Or straight from GitHub:

```bash
paseo plugin add git:seeARMS/paseo-inbox
```

Requires Paseo 0.17.0-beta.1 or later.

## Using it from prompts and schedules

Agents get `inbox_add`, `inbox_list` and `inbox_resolve` automatically. To control what gets filed, name them in a schedule prompt, for example:

> For each draft, call `inbox_add` with title "Send follow-up to <name>?", dedupeKey "followup:<lead id>", the draft in the body, and two actions: "Send it" (message: "Approved: send the follow-up to <name> exactly as written: …") and "Skip".

A button press arrives in the agent's chat as a message starting with `[Inbox: <title>]`.

A new item sends a push notification on Paseo 0.18+ (nothing on older versions). A refresh with the same `dedupeKey` pushes again only when the title or the buttons change. Pass `notify: "silent"` to `inbox_add` for no push. Mute it under Settings → Notifications.

## File items from a script

A script without an agent can add and resolve items. Write one JSON request to a `.tmp` file in `$PASEO_HOME/inbox/incoming/` (default `~/.paseo/inbox/incoming/`), then rename it to `.json`. The plugin handles files in name order and deletes each one. A bad request is renamed to `<name>.json.failed` in the same folder and is not tried again.

```bash
INBOX="${PASEO_HOME:-$HOME/.paseo}/inbox/incoming"
mkdir -p "$INBOX"

echo '{"op":"add","title":"Review the weekly report","body":"It is ready.","dedupeKey":"report:weekly"}' > "$INBOX/001.tmp"
mv "$INBOX/001.tmp" "$INBOX/001.json"

echo '{"op":"resolve","dedupeKey":"report:weekly","note":"Reviewed."}' > "$INBOX/002.tmp"
mv "$INBOX/002.tmp" "$INBOX/002.json"
```

`add` takes the same fields as `inbox_add` except `actions` and `draft` (`title`, `body`, `links`, `source`, `dedupeKey`, `notify`). `resolve` takes `id` or `dedupeKey`, and an optional `note`.

## Press a button from another plugin

Another plugin (or a script) can press an item's button. Write one press per file to a `.tmp` name in `$PASEO_HOME/inbox/requests/` (default `~/.paseo/inbox/requests/`), then rename it to end in `.json`. The plugin applies it exactly like a press in the Inbox screen: the item resolves and the button's message is queued for the agent. Then it deletes the file. A bad or stale file (unknown item, unknown action, item no longer open, changed revision) is logged and deleted.

```json
{"itemId": "<item id>", "actionId": "<action id>"}
{"itemId": "<item id>", "actionId": "<action id>", "revision": 3}
{"itemId": "<item id>", "dismiss": true}
```

The first presses the action. The second also refuses the press when the item's `revision` changed since you read it. The third dismisses the item without an answer. Item ids, action ids and revisions are in `$PASEO_HOME/inbox/items.json`.

## Read and answer from another client

A plugin client can only call its own host's plugin RPC, but every client sees every host's workspaces and their metadata. So the plugin also publishes the Inbox on a hidden workspace, the carrier, and takes button presses written there. A client connected to several hosts can then merge their Inboxes.

**Carrier.** One workspace per host: `background: true` (hidden from the UI), title "Inbox", directory `$PASEO_HOME/inbox` (default `~/.paseo/inbox`). Its id is kept in `$PASEO_HOME/inbox/carrier.json`. If that workspace is gone or archived, the plugin creates a new one; otherwise it reuses it. The SDK gives a plugin server a Paseo handle only inside a hook, handler or tool call, so the carrier is created (and starts publishing) on the first agent turn, agent open, Inbox screen visit or Inbox tool call after the plugin starts.

**Published state.** After every change, debounced by 500 ms, and once on start, the carrier's metadata key `paseo-inbox.v1` is set to:

```json
{
  "updatedAt": "2026-12-17T12:00:00.000Z",
  "items": [{"id": "…", "revision": 3, "title": "…", "body": "…", "source": null, "createdAt": "…",
             "links": [{"label": "…", "url": "…"}], "actions": [{"id": "a1", "label": "Approve"}],
             "draft": null, "agentId": "…", "agentTitle": "…"}],
  "history": [{"id": "…", "title": "…", "source": null, "status": "done", "at": "…",
               "resolution": {"kind": "action", "label": "Approve", "text": "…"}}]
}
```

- `items`: open items, newest first, at most 50. `body` is cut at 4000 characters. Actions carry no message text.
- `history`: the last 20 done or dismissed items of the last 14 days, newest first. `resolution.kind` is `action`, `edit`, `dismissed` or `agent`; `text` is cut at 160 characters.

A failed write is logged and retried on the next change.

**Presses.** To answer, write one top-level key per press on the carrier, `paseo-inbox.press.<random id>`:

```json
{"itemId": "<id>", "actionId": "<action id>", "revision": 3}
{"itemId": "<id>", "dismiss": true}
{"itemId": "<id>", "edited": true}
```

The first presses a button (`revision` is optional; when given, a press on a changed item is refused). The second dismisses. The third closes the item as "Replied in chat", like the screen's Edit, for when you answered in the agent's chat. The plugin watches the carrier through the workspace update stream and also reads it every 5 seconds, applies each press like the `requests/` drop box, then sets the key to `null`. A bad or stale press is logged and cleared. Applied press keys are recorded in `carrier.json`, so a press applies once, also across a restart.

The carrier needs a host with entity metadata (`entityMetadata`). On an older host the plugin logs this once and works as before without it.

## Development

```bash
npm install
npm run typecheck
paseo plugin install "$PWD"
paseo plugin reload paseo-inbox
```

`npm test` needs Node 22.18 or newer (it runs the `.ts` tests directly with Node's type stripping).

## License

MIT
