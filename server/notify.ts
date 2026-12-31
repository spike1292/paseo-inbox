import type { PluginNotifications } from "@getpaseo/plugin/server"
import type { InboxItem } from "../shared/inbox"

let notifications: PluginNotifications | undefined

export function setNotifications(next: PluginNotifications | undefined) {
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
  sender: PluginNotifications | undefined,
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
