import { watch } from "node:fs"
import { mkdir, readdir, readFile, rename, unlink } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import { notifyChanged } from "./notify.ts"
import { add, findItem, resolve } from "./store.ts"

const DIR = join(
  process.env.PASEO_HOME ?? join(homedir(), ".paseo"),
  "inbox",
  "incoming"
)

const requestSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("add"),
    title: z.string().min(1).max(200),
    body: z.string().max(20_000).default(""),
    source: z.string().max(80).optional(),
    links: z
      .array(z.object({ label: z.string(), url: z.string().url() }))
      .max(10)
      .default([]),
    dedupeKey: z.string().max(200).optional(),
    notify: z.enum(["push", "silent"]).optional(),
  }),
  z
    .object({
      op: z.literal("resolve"),
      id: z.string().optional(),
      dedupeKey: z.string().optional(),
      note: z.string().max(1000).optional(),
    })
    .refine((r) => r.id || r.dedupeKey, "Pass an id or a dedupeKey"),
])

async function handle(path: string) {
  const request = requestSchema.parse(JSON.parse(await readFile(path, "utf8")))
  if (request.op === "add") {
    const { item, previous } = await add({
      title: request.title,
      body: request.body,
      source: request.source ?? null,
      links: request.links,
      actions: [],
      draft: null,
      dedupeKey: request.dedupeKey ?? null,
      agentId: "",
      agentTitle: null,
      workspaceId: null,
      cwd: null,
    })
    void notifyChanged(item, previous, request.notify)
    return
  }
  const found = await findItem(request)
  if (found?.status !== "open") {
    console.warn(`[inbox] no open item for ${request.id ?? request.dedupeKey}`)
    return
  }
  await resolve(found.id, "done", {
    kind: "agent",
    actionId: null,
    label: null,
    text: request.note ?? null,
  })
}

let running = false
let again = false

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
        const path = join(DIR, file)
        try {
          await handle(path)
          await unlink(path)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue
          console.error(`[inbox] bad incoming file ${file}`, error)
          await mkdir(join(DIR, "failed"), { recursive: true })
          await rename(path, join(DIR, "failed", file)).catch((moveError) =>
            console.error(`[inbox] could not move ${file}`, moveError)
          )
        }
      }
    } while (again)
  } catch (error) {
    console.error("[inbox] incoming scan failed", error)
  } finally {
    running = false
  }
}

/** Watches the drop folder so scripts can add and resolve items. */
export function startIncoming() {
  let closed = false
  let watcher: ReturnType<typeof watch> | undefined
  mkdir(DIR, { recursive: true })
    .then(() => {
      if (closed) return
      watcher = watch(DIR, () => void scan())
      watcher.on("error", (error) =>
        console.error("[inbox] incoming watcher failed", error)
      )
      return scan()
    })
    .catch((error) => console.error("[inbox] could not watch", DIR, error))
  return () => {
    closed = true
    watcher?.close()
  }
}
