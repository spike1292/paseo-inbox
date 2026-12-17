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
