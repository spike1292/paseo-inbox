import type { PluginServerContext } from "@getpaseo/plugin/server"
import { startCarrier } from "./server/carrier"
import { startIncoming } from "./server/incoming"
import {
  dismiss,
  markEdited as edited,
  press,
  startRequests,
} from "./server/requests"
import { enqueue, enqueueLater, resumeQueued } from "./server/delivery"
import { setNotifications } from "./server/notify"
import { list, remove, update, watch } from "./server/store"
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
  const carrier = startCarrier({ deliver: enqueueLater })
  // Not awaited: daemon startup waits for this entry.
  void resumeQueued(server.paseo)
  void carrier.attach(server.paseo)
  const tools = [inboxAdd, inboxList, inboxResolve]
  setNotifications(server.notifications)
  const removeHook = server.addHook(
    "agent.open.before",
    async ({ request }) => {
      if (request.background) return request
      return {
        ...request,
        appendSystemPrompt: [
          ...(request.appendSystemPrompt ?? []),
          INBOX_INSTRUCTIONS,
        ],
        tools: [...request.tools, ...tools],
      }
    }
  )

  // Not async: a subscription closes when its handler's promise settles, so
  // this must return void and stay open until the subscriber aborts.
  server.handle(watchInbox, (_input, { push, signal }) => {
    const stop = watch((items) => void push({ items }))
    signal.addEventListener("abort", () => stop())
    void list().then((items) => push({ items }))
  })

  server.handle(runAction, async ({ id, actionId, revision }, { paseo }) => {
    const resolved = await press(id, actionId, revision)
    enqueue(paseo, resolved)
    return { item: resolved }
  })

  server.handle(markEdited, async ({ id }) => ({ item: await edited(id) }))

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
    carrier.stop()
    removeHook()
    setNotifications(undefined)
  }
}
