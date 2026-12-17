import type {
  AgentToolDefinition,
  PluginHandlerContext,
  PluginServerContext,
} from "@getpaseo/plugin/server"
import { startCarrier } from "./server/carrier"
import { startIncoming } from "./server/incoming"
import {
  dismiss,
  markEdited as edited,
  press,
  startRequests,
} from "./server/requests"
import { enqueue, enqueueLater, resumeQueued } from "./server/delivery"
import { type Notifications, setNotifications } from "./server/notify"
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
  // The SDK (0.21.3) hands the plugin a Paseo handle only inside hooks,
  // handlers, tools and provider calls; it has no start-up hook. So the
  // carrier starts on the first of those after a start (see the README).
  const connect = (paseo: PluginHandlerContext["paseo"]) => {
    void resumeQueued(paseo)
    void carrier.attach(paseo)
  }
  const withConnect = <T extends AgentToolDefinition>(tool: T): T => ({
    ...tool,
    execute: (input, context) => {
      connect(context.paseo)
      return tool.execute(input, context)
    },
  })
  const tools = [inboxAdd, inboxList, inboxResolve].map(withConnect)
  const onEvent = async (_event: unknown, { paseo }: PluginHandlerContext) =>
    connect(paseo)
  const removeEvents = [
    server.addHook("agent.turn.before", onEvent),
    server.addHook("agent.turn.after", onEvent),
    server.addHook("agent.create.after", onEvent),
  ]
  setNotifications(
    (server as { notifications?: Notifications }).notifications
  )
  const removeHook = server.addHook(
    "agent.open.before",
    async ({ request }, { paseo }) => {
      connect(paseo)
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
  server.handle(watchInbox, (_input, { push, signal, paseo }) => {
    connect(paseo)
    const stop = watch((items) => void push({ items }))
    signal.addEventListener("abort", () => stop())
    void list().then((items) => push({ items }))
  })

  server.handle(runAction, async ({ id, actionId, revision }, { paseo }) => {
    connect(paseo)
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
    for (const remove of removeEvents) remove()
    setNotifications(undefined)
  }
}
