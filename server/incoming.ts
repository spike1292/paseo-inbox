import { randomUUID } from "node:crypto"
import { constants, existsSync, watch } from "node:fs"
import { lstat, mkdir, open, readdir, rename, unlink } from "node:fs/promises"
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

async function read(path: string) {
  if (!(await lstat(path)).isFile()) throw new Error("not a regular file")
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    return await file.readFile("utf8")
  } finally {
    await file.close()
  }
}

async function handle(path: string) {
  const request = requestSchema.parse(JSON.parse(await read(path)))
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

/** Renames a claimed file in place to <name>.failed, never overwriting one. */
async function quarantine(claimed: string, file: string) {
  const target = join(DIR, `${file}.failed`)
  await rename(
    claimed,
    existsSync(target) ? join(DIR, `${file}.${randomUUID()}.failed`) : target
  )
}

/** Fails any file a crash left half-handled; it may already have been applied. */
async function failLeftovers() {
  for (const name of await readdir(DIR)) {
    const match = /^(.+\.json)\.[0-9a-f-]{36}\.processing$/.exec(name)
    if (!match) continue
    console.error(`[inbox] ${name} was left by a crash; not retrying it`)
    await quarantine(join(DIR, name), match[1]).catch((error) =>
      console.error(`[inbox] could not rename ${name}`, error)
    )
  }
}

/** Watches the drop folder so scripts can add and resolve items. */
export function startIncoming() {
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
          const claimed = join(DIR, `${file}.${randomUUID()}.processing`)
          try {
            await rename(join(DIR, file), claimed)
          } catch {
            continue
          }
          try {
            await handle(claimed)
            await unlink(claimed)
          } catch (error) {
            console.error(`[inbox] bad incoming file ${file}`, error)
            await quarantine(claimed, file).catch((moveError) =>
              console.error(`[inbox] left ${claimed} in place`, moveError)
            )
          }
        }
      } while (again && !stopped)
    } catch (error) {
      console.error("[inbox] incoming scan failed", error)
    } finally {
      running = false
    }
  }

  const scanned = mkdir(DIR, { recursive: true })
    .then(failLeftovers)
    .then(() => {
      if (stopped) return
      watcher = watch(DIR, () => void scan())
      watcher.on("error", (error) =>
        console.error("[inbox] incoming watcher failed", error)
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
