import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import type { PluginHandlerContext } from "@getpaseo/plugin/server"
import { z } from "zod"
import type { InboxItem } from "../shared/inbox"
import { dismiss, markEdited, press } from "./requests.ts"
import { findItem, list, watch } from "./store.ts"

/**
 * Publishes the Inbox on a hidden workspace ("the carrier") so a client
 * connected to several hosts can read every host's Inbox from workspace
 * metadata, and answer it by writing a press key back. See the README section
 * "Read and answer from another client" for the contract.
 */

export const STATE_KEY = "paseo-inbox.v1"
export const PRESS_PREFIX = "paseo-inbox.press."

const MAX_ITEMS = 50
const MAX_BODY = 4000
const MAX_HISTORY = 20
const HISTORY_DAYS = 14
const MAX_RESOLUTION_TEXT = 160
const MAX_APPLIED = 200

type PaseoApi = PluginHandlerContext["paseo"]
type Metadata = Parameters<
  ReturnType<PaseoApi["workspaces"]["ref"]>["setMetadata"]
>[0]
type Json = Metadata[string]

const home = () => process.env.PASEO_HOME ?? join(homedir(), ".paseo")
export const carrierDirectory = () => join(home(), "inbox")
const carrierFile = () => join(carrierDirectory(), "carrier.json")

function clip(text: string, max: number) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

export interface PublishedItem {
  id: string
  revision: number
  title: string
  body: string
  source: string | null
  createdAt: string
  links: { label: string; url: string }[]
  actions: { id: string; label: string }[]
  draft: string | null
  agentId: string
  agentTitle: string | null
}

export interface PublishedHistory {
  id: string
  title: string
  source: string | null
  status: "done" | "dismissed"
  at: string
  resolution: {
    kind: "action" | "edit" | "dismissed" | "agent"
    label: string | null
    text: string | null
  } | null
}

export interface PublishedState {
  updatedAt: string
  items: PublishedItem[]
  history: PublishedHistory[]
}

/** The `paseo-inbox.v1` value: open items and recent history, newest first. */
export function publishedState(
  all: InboxItem[],
  now = new Date()
): PublishedState {
  const items = all
    .filter((item) => item.status === "open")
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, MAX_ITEMS)
    .map((item) => ({
      id: item.id,
      revision: item.revision,
      title: item.title,
      body: clip(item.body, MAX_BODY),
      source: item.source,
      createdAt: item.createdAt,
      links: item.links.map(({ label, url }) => ({ label, url })),
      actions: item.actions.map(({ id, label }) => ({ id, label })),
      draft: item.draft,
      agentId: item.agentId,
      agentTitle: item.agentTitle,
    }))
  const since = new Date(
    now.getTime() - HISTORY_DAYS * 24 * 60 * 60 * 1000
  ).toISOString()
  const history = all
    .flatMap((item) =>
      item.status === "open"
        ? []
        : [{ item, status: item.status, at: item.resolution?.at ?? item.updatedAt }]
    )
    .filter(({ at }) => at >= since)
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, MAX_HISTORY)
    .map(({ item, status, at }) => ({
      id: item.id,
      title: item.title,
      source: item.source,
      status,
      at,
      resolution: item.resolution && {
        kind: item.resolution.kind,
        label: item.resolution.label,
        text:
          item.resolution.text === null
            ? null
            : clip(item.resolution.text, MAX_RESOLUTION_TEXT),
      },
    }))
  return { updatedAt: now.toISOString(), items, history }
}

const pressSchema = z
  .object({
    itemId: z.string().min(1),
    actionId: z.string().min(1).optional(),
    revision: z.number().int().optional(),
    dismiss: z.literal(true).optional(),
    edited: z.literal(true).optional(),
  })
  .refine(
    (press) =>
      [press.actionId !== undefined, press.dismiss, press.edited].filter(
        Boolean
      ).length === 1,
    "A press needs exactly one of actionId, dismiss or edited"
  )
export type Press = z.infer<typeof pressSchema>

/**
 * Applies one press like the requests/ drop box does. Returns the item when a
 * button message must be delivered to the agent.
 */
export async function applyPress(value: unknown): Promise<InboxItem | null> {
  const request = pressSchema.parse(value)
  if (request.actionId !== undefined) {
    return press(request.itemId, request.actionId, request.revision)
  }
  const found = await findItem({ id: request.itemId })
  if (found?.status !== "open") throw new Error("No open item")
  if (request.revision !== undefined && found.revision !== request.revision) {
    throw new Error("This item changed since you opened it")
  }
  if (request.dismiss) await dismiss(request.itemId)
  else await markEdited(request.itemId)
  return null
}

/** The few workspace calls the carrier needs; a fake stands in for tests. */
export interface CarrierPort {
  /** The workspace's metadata, or null when it no longer exists or was archived. */
  read(workspaceId: string): Promise<Record<string, Json> | null>
  create(directory: string, metadata: Metadata): Promise<string>
  setMetadata(workspaceId: string, patch: Metadata): Promise<void>
  /** Calls back on workspace updates; returns a stop function. Optional. */
  watch?(
    workspaceId: string,
    onMetadata: (metadata: Record<string, Json>) => void
  ): () => void
}

export function paseoPort(paseo: PaseoApi): CarrierPort {
  return {
    async read(workspaceId) {
      const workspace = await paseo.workspaces.ref(workspaceId).refresh()
      if (!workspace || workspace.archivingAt) return null
      return workspace.metadata ?? {}
    },
    async create(directory, metadata) {
      const handle = await paseo.workspaces.create({
        source: { kind: "directory", path: directory },
        background: true,
        title: "Inbox",
        metadata,
      })
      return handle.id
    },
    setMetadata: (workspaceId, patch) =>
      paseo.workspaces.ref(workspaceId).setMetadata(patch),
    watch(workspaceId, onMetadata) {
      // The daemon streams workspace updates to a session only while it holds
      // a list subscription; background workspaces need includeBackground.
      let released = false
      let subscription: { release(): Promise<void> } | undefined
      paseo.workspaces
        .list({
          filter: { idPrefix: workspaceId, includeBackground: true },
          subscribe: {},
        })
        .then((result) => {
          subscription = result.subscription
          if (released) void subscription.release().catch(() => {})
        })
        .catch((error) =>
          console.error("[inbox] carrier update stream failed", error)
        )
      const stop = paseo.workspaces.ref(workspaceId).subscribe((update) => {
        if (update.kind === "upsert" && update.workspace.id === workspaceId) {
          onMetadata(update.workspace.metadata ?? {})
        }
      })
      return () => {
        released = true
        stop()
        void subscription?.release().catch(() => {})
      }
    },
  }
}

interface CarrierFile {
  workspaceId: string | null
  /** Press keys already applied, so a press never applies twice. */
  applied: string[]
}

async function readCarrierFile(): Promise<CarrierFile> {
  try {
    const raw = JSON.parse(await readFile(carrierFile(), "utf8"))
    return {
      workspaceId: typeof raw.workspaceId === "string" ? raw.workspaceId : null,
      applied: Array.isArray(raw.applied)
        ? raw.applied.filter((key: unknown) => typeof key === "string")
        : [],
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error("[inbox] could not read", carrierFile(), error)
    }
    return { workspaceId: null, applied: [] }
  }
}

async function writeCarrierFile(file: CarrierFile) {
  await mkdir(carrierDirectory(), { recursive: true })
  const tmp = `${carrierFile()}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify(file, null, 2))
  await rename(tmp, carrierFile())
}

const UNSUPPORTED = /update the host to use (metadata|background workspaces)/i

export interface CarrierOptions {
  publishDelayMs?: number
  pollMs?: number
  /** Delivers a pressed button's message to its agent. */
  deliver?: (item: InboxItem) => void
}

export function startCarrier(options: CarrierOptions = {}) {
  const publishDelayMs = options.publishDelayMs ?? 500
  const pollMs = options.pollMs ?? 5000
  let port: CarrierPort | null = null
  let ready: Promise<void> | null = null
  let workspaceId: string | null = null
  let file: CarrierFile = { workspaceId: null, applied: [] }
  let disabled = false
  let stopped = false
  let publishTimer: ReturnType<typeof setTimeout> | undefined
  let poll: ReturnType<typeof setInterval> | undefined
  let stopWatch: (() => void) | undefined
  let pressing: Promise<void> = Promise.resolve()

  function unsupported(error: unknown) {
    if (!UNSUPPORTED.test(String((error as Error)?.message ?? error))) {
      return false
    }
    if (!disabled) {
      console.error(
        "[inbox] this host has no workspace metadata; Inbox stays local only",
        (error as Error)?.message
      )
    }
    disabled = true
    stopTimers()
    return true
  }

  function stopTimers() {
    clearTimeout(publishTimer)
    clearInterval(poll)
    stopWatch?.()
    stopWatch = undefined
  }

  async function ensureWorkspace(current: CarrierPort) {
    file = await readCarrierFile()
    if (file.workspaceId && (await current.read(file.workspaceId))) {
      return file.workspaceId
    }
    const state = publishedState(await list())
    const id = await current.create(carrierDirectory(), {
      [STATE_KEY]: state as unknown as Json,
    })
    file = { ...file, workspaceId: id }
    await writeCarrierFile(file)
    console.log(`[inbox] created carrier workspace ${id}`)
    return id
  }

  async function publish() {
    if (!port || !workspaceId || disabled || stopped) return
    try {
      const state = publishedState(await list())
      await port.setMetadata(workspaceId, {
        [STATE_KEY]: state as unknown as Json,
      })
    } catch (error) {
      if (!unsupported(error)) {
        console.error("[inbox] could not publish to the carrier", error)
      }
    }
  }

  function schedulePublish() {
    if (!workspaceId || disabled || stopped) return
    clearTimeout(publishTimer)
    publishTimer = setTimeout(() => void publish(), publishDelayMs)
  }

  async function handlePresses(metadata: Record<string, Json>) {
    if (!port || !workspaceId) return
    const keys = Object.keys(metadata)
      .filter((key) => key.startsWith(PRESS_PREFIX) && metadata[key] !== null)
      .sort()
    for (const key of keys) {
      if (stopped || disabled) return
      if (!file.applied.includes(key)) {
        try {
          const item = await applyPress(metadata[key])
          if (item) options.deliver?.(item)
        } catch (error) {
          console.error(`[inbox] dropped carrier press ${key}:`, errorText(error))
        }
        file = {
          ...file,
          applied: [...file.applied, key].slice(-MAX_APPLIED),
        }
        await writeCarrierFile(file).catch((error) =>
          console.error("[inbox] could not record press", key, error)
        )
      }
      await port.setMetadata(workspaceId, { [key]: null }).catch((error) => {
        if (!unsupported(error)) {
          console.error("[inbox] could not clear press", key, error)
        }
      })
    }
  }

  /** Presses are handled one batch at a time, in key order. */
  function onMetadata(metadata: Record<string, Json>) {
    const run = pressing.then(() => handlePresses(metadata))
    pressing = run.catch((error) =>
      console.error("[inbox] carrier presses failed", error)
    )
    return pressing
  }

  async function check() {
    if (!port || !workspaceId || disabled || stopped) return
    try {
      const metadata = await port.read(workspaceId)
      if (metadata) {
        await onMetadata(metadata)
        return
      }
      // Archived or deleted while running: make a new one.
      console.error(`[inbox] carrier ${workspaceId} is gone; creating a new one`)
      stopWatch?.()
      const current = port
      workspaceId = await ensureWorkspace(current)
      if (stopped) return
      stopWatch = current.watch?.(workspaceId, (next) => void onMetadata(next))
      await publish()
    } catch (error) {
      if (!unsupported(error)) {
        console.error("[inbox] could not read the carrier", errorText(error))
      }
    }
  }

  async function init(current: CarrierPort) {
    try {
      workspaceId = await ensureWorkspace(current)
    } catch (error) {
      if (!unsupported(error)) {
        console.error("[inbox] could not set up the carrier", error)
        ready = null // try again on the next attach
      }
      return
    }
    if (stopped) return
    stopWatch = current.watch?.(workspaceId, (metadata) => void onMetadata(metadata))
    poll = setInterval(() => void check(), pollMs)
    poll.unref?.()
    await publish()
    await check()
  }

  const unwatch = watch(() => schedulePublish())

  return {
    /** Starts the carrier the first time the plugin gets a Paseo handle. */
    attach(paseo: PaseoApi) {
      return this.attachPort(paseoPort(paseo))
    },
    attachPort(next: CarrierPort) {
      if (disabled || stopped) return Promise.resolve()
      if (!ready) {
        port = next
        ready = init(next)
      }
      return ready
    },
    /** Reads the carrier now and handles any presses (also runs on a timer). */
    check,
    /** Publishes now instead of after the debounce. */
    publish,
    get workspaceId() {
      return workspaceId
    },
    stop() {
      stopped = true
      unwatch()
      stopTimers()
    },
  }
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
