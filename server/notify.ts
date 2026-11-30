import type { InboxItem } from "../shared/inbox"

// Typed locally: `server.notifications` only exists on Paseo 0.18+.
export interface Notifications {
  send(notification: {
    title: string
    body: string
    key: string
    open?: { type: "agent"; agentId: string }
  }): unknown
}

let notifications: Notifications | undefined

export function setNotifications(next: Notifications | undefined) {
  notifications = next
}

export type NotifyMode = "push" | "silent"

/** Push for a new item, or when a refresh changes the title or the buttons. */
export function pushReason(
  previous: InboxItem | undefined,
  item: InboxItem,
  notify: NotifyMode | undefined
) {
  if (notify === "silent") return false
  if (!previous) return true
  return (
    previous.title !== item.title ||
    JSON.stringify(previous.actions.map((a) => [a.label, a.message])) !==
      JSON.stringify(item.actions.map((a) => [a.label, a.message]))
  )
}

export async function notifyItem(
  sender: Notifications | undefined,
  item: InboxItem,
  previous: InboxItem | undefined,
  notify?: NotifyMode
) {
  if (!sender || !pushReason(previous, item, notify)) return
  const body =
    item.agentTitle?.trim() ||
    item.body.split("\n").find((line) => line.trim())?.trim() ||
    item.title
  try {
    await sender.send({
      title: item.title,
      body,
      key: `inbox:${item.id}:${item.revision}`,
      ...(item.agentId && { open: { type: "agent", agentId: item.agentId } }),
    })
  } catch (error) {
    console.warn("[inbox] push notification failed", error)
  }
}

export function notifyChanged(
  item: InboxItem,
  previous: InboxItem | undefined,
  notify?: NotifyMode
) {
  return notifyItem(notifications, item, previous, notify)
}
