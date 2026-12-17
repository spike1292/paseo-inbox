import { watch } from "node:fs"
import { mkdir, readdir, readFile, unlink } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import { enqueueLater } from "./delivery.ts"
import { findItem, resolve, update } from "./store.ts"

const DIR = join(
  process.env.PASEO_HOME ?? join(homedir(), ".paseo"),
  "inbox",
  "requests"
)

const requestSchema = z.union([
  z.object({
    itemId: z.string().min(1),
    actionId: z.string().min(1),
    revision: z.number().int().optional(),
  }),
  z.object({ itemId: z.string().min(1), dismiss: z.literal(true) }),
])

export function press(id: string, actionId: string, revision?: number) {
  return update(id, (item) => {
    if (item.status !== "open") throw new Error("This item is already closed")
    if (revision !== undefined && item.revision !== revision) {
      throw new Error(
        "This item changed since you opened it. Check the updated card and choose again."
      )
    }
    const action = item.actions.find((other) => other.id === actionId)
    if (!action) throw new Error("That action no longer exists")
    return {
      ...item,
      status: "done",
      deliveryError: null,
      resolution: {
        kind: "action",
        actionId,
        label: action.label,
        text: `[Inbox: ${item.title}]\n\n${action.message}`,
        // Sent by the per-agent delivery chain, as a steer that never interrupts.
        delivery: "queued",
        deliveredAt: null,
        at: new Date().toISOString(),
      },
    }
  })
}

export function dismiss(id: string) {
  return resolve(id, "dismissed", {
    kind: "dismissed",
    actionId: null,
    label: null,
    text: null,
  })
}

/** Closes an item after the person chose to reply in the chat instead. */
export function markEdited(id: string) {
  return resolve(id, "done", {
    kind: "edit",
    actionId: null,
    label: "Replied in chat",
    text: null,
  })
}

async function handle(path: string) {
  const text = await readFile(path, "utf8")
  await unlink(path)
  const request = requestSchema.parse(JSON.parse(text))
  if ("dismiss" in request) {
    const found = await findItem({ id: request.itemId })
    if (found?.status !== "open") throw new Error("No open item")
    await dismiss(request.itemId)
    return
  }
  enqueueLater(await press(request.itemId, request.actionId, request.revision))
}

export function startRequests() {
  let stopped = false
  let running = false
  let again = false
  let watcher: ReturnType<typeof watch> | undefined

  async function scan() {
    if (running) {
      again = true
      return
    }
    running = true
    try {
      do {
        again = false
        const files = (await readdir(DIR)).filter((f) => f.endsWith(".json"))
        for (const file of files.sort()) {
          if (stopped) return
          await handle(join(DIR, file)).catch((error) => {
            if (error?.code === "ENOENT") return
            console.error(`[inbox] dropped request ${file}`, error)
            return unlink(join(DIR, file)).catch(() => {})
          })
        }
      } while (again && !stopped)
    } catch (error) {
      console.error("[inbox] requests scan failed", error)
    } finally {
      running = false
    }
  }

  const scanned = mkdir(DIR, { recursive: true })
    .then(() => {
      if (stopped) return
      watcher = watch(DIR, () => void scan())
      watcher.on("error", (error) =>
        console.error("[inbox] requests watcher failed", error)
      )
      return scan()
    })
    .catch((error) => console.error("[inbox] could not watch", DIR, error))

  return {
    scanned,
    stop() {
      stopped = true
      watcher?.close()
    },
  }
}
