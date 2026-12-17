import type { PluginServerContext } from "@getpaseo/plugin/server"
import { startIncoming } from "./server/incoming"
import { dismiss, press, startRequests } from "./server/requests"
import { enqueue, resumeQueued } from "./server/delivery"
import { type Notifications, setNotifications } from "./server/notify"
import { list, remove, resolve, update, watch } from "./server/store"
import {
  INBOX_INSTRUCTIONS,
  inboxAdd,
  inboxList,
  inboxResolve,
} from "./server/tools"
import {
  deleteItem,
  dismissItem,
  markEdited,
  reopenItem,
  runAction,
  watchInbox,
} from "./shared/inbox"

export default function contribute(server: PluginServerContext) {
  const incoming = startIncoming()
  const requests = startRequests()
  setNotifications(
    (server as { notifications?: Notifications }).notifications
  )
  const removeHook = server.addHook(
    "agent.open.before",
    async ({ request }, { paseo }) => {
      void resumeQueued(paseo)
      if (request.background) return request
      return {
        ...request,
        appendSystemPrompt: [
          ...(request.appendSystemPrompt ?? []),
          INBOX_INSTRUCTIONS,
        ],
        tools: [...request.tools, inboxAdd, inboxList, inboxResolve],
      }
    }
  )

  // Not async: a subscription closes when its handler's promise settles, so
  // this must return void and stay open until the subscriber aborts.
  server.handle(watchInbox, (_input, { push, signal, paseo }) => {
    void resumeQueued(paseo)
    const stop = watch((items) => void push({ items }))
    signal.addEventListener("abort", () => stop())
    void list().then((items) => push({ items }))
  })

  server.handle(runAction, async ({ id, actionId, revision }, { paseo }) => {
    const resolved = await press(id, actionId, revision)
    enqueue(paseo, resolved)
    return { item: resolved }
  })

  server.handle(markEdited, async ({ id }) => ({
    item: await resolve(id, "done", {
      kind: "edit",
      actionId: null,
      label: "Replied in chat",
      text: null,
    }),
  }))

  server.handle(dismissItem, async ({ id }) => ({ item: await dismiss(id) }))

  server.handle(reopenItem, async ({ id }) => ({
    item: await update(id, (item) => ({
      ...item,
      status: "open",
      resolution: null,
      deliveryError: null,
    })),
  }))

  server.handle(deleteItem, async ({ id }) => {
    await remove(id)
    return { ok: true as const }
  })

  return () => {
    incoming.stop()
    requests.stop()
    removeHook()
    setNotifications(undefined)
  }
}
