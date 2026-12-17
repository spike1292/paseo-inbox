import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import type { PluginHandlerContext } from "@getpaseo/plugin/server"
import { z } from "zod"
import type { InboxItem } from "../shared/inbox"
import { checkOpen, dismissed, edited, pressed, Refused } from "./requests.ts"
import { list, NoSuchItem, update, watch } from "./store.ts"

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
const MAX_TITLE = 200
const MAX_DRAFT = 4000
const MAX_LINKS = 10
const MAX_LINK_LABEL = 200
const MAX_LINK_URL = 2048
const MAX_ACTIONS = 4
const MAX_ACTION_LABEL = 40
const MAX_SOURCE = 80
const MAX_HISTORY = 20
const HISTORY_DAYS = 14
const HISTORY_MS = HISTORY_DAYS * 24 * 60 * 60 * 1000
const MAX_RESOLUTION_TEXT = 160
/** The serialized `paseo-inbox.v1` value stays under this many bytes. */
export const MAX_STATE_BYTES = 256 * 1024
/** Press keys remembered per item; the revision check covers older ones. */
const MAX_PRESS_KEYS = 20
const RETRY_MIN_MS = 1000
const RETRY_MAX_MS = 60_000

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

const clipOrNull = (text: string | null, max: number) =>
  text === null ? null : clip(text, max)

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
    /** Only the agent's own closing note; null for every other kind. */
    text: string | null
  } | null
}

export interface PublishedState {
  updatedAt: string
  items: PublishedItem[]
  history: PublishedHistory[]
}

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))

/**
 * The `paseo-inbox.v1` value: open items and recent history, newest first.
 * Every field is capped, and the oldest items, then the oldest history, are
 * dropped until the whole value fits in MAX_STATE_BYTES.
 */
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
      title: clip(item.title, MAX_TITLE),
      body: clip(item.body, MAX_BODY),
      source: clipOrNull(item.source, MAX_SOURCE),
      createdAt: item.createdAt,
      links: item.links.slice(0, MAX_LINKS).map(({ label, url }) => ({
        label: clip(label, MAX_LINK_LABEL),
        // A cut URL would point somewhere else; leave it out instead.
        url: url.length > MAX_LINK_URL ? "" : url,
      })),
      actions: item.actions
        .slice(0, MAX_ACTIONS)
        .map(({ id, label }) => ({ id, label: clip(label, MAX_ACTION_LABEL) })),
      draft: clipOrNull(item.draft, MAX_DRAFT),
      agentId: item.agentId,
      agentTitle: clipOrNull(item.agentTitle, MAX_TITLE),
    }))
  const since = new Date(now.getTime() - HISTORY_MS).toISOString()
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
      title: clip(item.title, MAX_TITLE),
      source: clipOrNull(item.source, MAX_SOURCE),
      status,
      at,
      resolution: item.resolution && {
        kind: item.resolution.kind,
        label: clipOrNull(item.resolution.label, MAX_ACTION_LABEL),
        // A button's message stays on this host; only an agent's note is shown.
        text:
          item.resolution.kind === "agent"
            ? clipOrNull(item.resolution.text, MAX_RESOLUTION_TEXT)
            : null,
      },
    }))
  const state = { updatedAt: now.toISOString(), items, history }
  let size = bytes(state)
  if (size <= MAX_STATE_BYTES) return state
  // Each array entry costs its JSON plus a comma.
  while (size > MAX_STATE_BYTES && items.length > 0) {
    size -= bytes(items.pop()) + 1
  }
  while (size > MAX_STATE_BYTES && history.length > 0) {
    size -= bytes(history.pop()) + 1
  }
  return state
}

/** Milliseconds until the oldest published history entry passes 14 days. */
export function msUntilHistoryExpires(state: PublishedState, now = Date.now()) {
  const oldest = state.history.at(-1)
  if (!oldest) return null
  return Math.max(0, Date.parse(oldest.at) + HISTORY_MS - now)
}

const pressSchema = z
  .object({
    itemId: z.string().min(1),
    actionId: z.string().min(1).optional(),
    revision: z.number({ error: "A press needs the revision it showed" }).int(),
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

class AlreadyApplied extends Error {}

export interface PressResult {
  /** False when this key was applied before (a replay); nothing changed. */
  applied: boolean
  /** The item whose button message must be delivered, for an action press. */
  deliver: InboxItem | null
}

/**
 * Applies one carrier press. The open, revision and already-applied checks
 * run inside the store's serialized write, and the press key is recorded on
 * the item in that same write. Throws Refused for a bad, stale or unknown
 * press; any other error (such as a failed write) means "try again".
 */
export async function applyPress(
  key: string,
  value: unknown
): Promise<PressResult> {
  const parsed = pressSchema.safeParse(value)
  if (!parsed.success) {
    throw new Refused(parsed.error.issues.map((i) => i.message).join("; "))
  }
  const request = parsed.data
  try {
    const item = await update(request.itemId, (current) => {
      if (current.pressKeys.includes(key)) throw new AlreadyApplied()
      let next: InboxItem
      if (request.actionId !== undefined) {
        next = pressed(current, request.actionId, request.revision)
      } else {
        checkOpen(current, request.revision)
        next = request.dismiss ? dismissed(current) : edited(current)
      }
      return {
        ...next,
        pressKeys: [...current.pressKeys, key].slice(-MAX_PRESS_KEYS),
      }
    })
    return {
      applied: true,
      deliver: request.actionId !== undefined ? item : null,
    }
  } catch (error) {
    if (error instanceof AlreadyApplied) return { applied: false, deliver: null }
    if (error instanceof NoSuchItem) throw new Refused(error.message)
    throw error
  }
}

/** The few workspace calls the carrier needs; a fake stands in for tests. */
export interface CarrierPort {
  /** The workspace's metadata, or null when it no longer exists or was archived. */
  read(workspaceId: string): Promise<Record<string, Json> | null>
  /**
   * Ids of live background workspaces in `directory` that carry STATE_KEY,
   * sorted, so a restart finds a carrier it created but never recorded.
   */
  find(directory: string): Promise<string[]>
  create(directory: string, metadata: Metadata): Promise<string>
  setMetadata(workspaceId: string, patch: Metadata): Promise<void>
  /** Calls back on workspace updates; returns a stop function. Optional. */
  watch?(workspaceId: string, onUpdate: () => void): () => void
}

export function paseoPort(paseo: PaseoApi): CarrierPort {
  return {
    async read(workspaceId) {
      const workspace = await paseo.workspaces.ref(workspaceId).refresh()
      if (!workspace || workspace.archivingAt) return null
      return workspace.metadata ?? {}
    },
    async find(directory) {
      const { entries } = await paseo.workspaces.list({
        includeBackground: true,
        filter: { cwd: directory, includeBackground: true },
      })
      return entries
        .filter(
          (workspace) =>
            workspace.background &&
            !workspace.archivingAt &&
            workspace.metadata?.[STATE_KEY] != null
        )
        .map((workspace) => workspace.id)
        .sort()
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
    watch(workspaceId, onUpdate) {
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
          onUpdate()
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

async function readCarrierId(): Promise<string | null> {
  try {
    const raw = JSON.parse(await readFile(carrierFile(), "utf8"))
    return typeof raw.workspaceId === "string" ? raw.workspaceId : null
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error("[inbox] could not read", carrierFile(), error)
    }
    return null
  }
}

async function writeCarrierId(workspaceId: string) {
  await mkdir(carrierDirectory(), { recursive: true })
  const tmp = `${carrierFile()}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(tmp, JSON.stringify({ workspaceId }, null, 2))
    await rename(tmp, carrierFile())
  } catch (error) {
    await unlink(tmp).catch(() => {})
    throw error
  }
}

const UNSUPPORTED = /update the host to use (metadata|background workspaces)/i

export interface CarrierOptions {
  publishDelayMs?: number
  pollMs?: number
  /** First retry delay for a press that failed for a retryable reason. */
  retryMs?: number
  /** Delivers a pressed button's message to its agent. */
  deliver?: (item: InboxItem) => void
}

export function startCarrier(options: CarrierOptions = {}) {
  const publishDelayMs = options.publishDelayMs ?? 500
  const pollMs = options.pollMs ?? 5000
  const retryMinMs = options.retryMs ?? RETRY_MIN_MS
  let port: CarrierPort | null = null
  let ready: Promise<void> | null = null
  let workspaceId: string | null = null
  let disabled = false
  let stopped = false
  let publishTimer: ReturnType<typeof setTimeout> | undefined
  let expiryTimer: ReturnType<typeof setTimeout> | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let retryAt = Infinity
  let poll: ReturnType<typeof setInterval> | undefined
  let stopWatch: (() => void) | undefined
  /** Serializes carrier lookup, replacement and subscription changes. */
  let lock: Promise<unknown> = Promise.resolve()
  let draining: Promise<void> | null = null
  let drainAgain = false
  /** Press keys whose apply failed for a retryable reason, with their backoff. */
  const retries = new Map<string, { attempts: number; at: number }>()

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
    clearTimeout(expiryTimer)
    clearTimeout(retryTimer)
    clearInterval(poll)
    stopWatch?.()
    stopWatch = undefined
  }

  function withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = lock.then(fn)
    lock = run.catch(() => undefined)
    return run
  }

  /** The recorded carrier if it is live, else a discovered one, else a new one. */
  async function locate(current: CarrierPort) {
    const recorded = await readCarrierId()
    if (recorded && (await current.read(recorded))) return recorded
    const [found, ...extra] = await current.find(carrierDirectory())
    let id = found
    if (id) {
      console.log(`[inbox] found carrier workspace ${id}`)
    } else {
      const state = publishedState(await list())
      id = await current.create(carrierDirectory(), {
        [STATE_KEY]: state as unknown as Json,
      })
      console.log(`[inbox] created carrier workspace ${id}`)
    }
    await writeCarrierId(id)
    for (const other of extra) await retire(current, other)
    return id
  }

  /**
   * A second carrier (left by a crash or an overlapping start): take its
   * presses, then remove its state key so neither clients nor a later
   * lookup treat it as a carrier.
   */
  async function retire(current: CarrierPort, other: string) {
    console.error(`[inbox] retiring duplicate carrier ${other}`)
    try {
      const metadata = await current.read(other)
      if (metadata) await handlePresses(current, other, metadata)
      await current.setMetadata(other, { [STATE_KEY]: null })
    } catch (error) {
      if (!unsupported(error)) {
        console.error(`[inbox] could not retire ${other}`, errorText(error))
      }
    }
  }

  /** Returns the live carrier id, replacing `gone` when it is the current one. */
  function ensure(current: CarrierPort, gone?: string) {
    return withLock(async () => {
      if (workspaceId && workspaceId !== gone) return workspaceId
      if (gone) console.error(`[inbox] carrier ${gone} is gone; looking again`)
      stopWatch?.()
      stopWatch = undefined
      workspaceId = null
      const id = await locate(current)
      if (stopped || disabled) return null
      workspaceId = id
      stopWatch = current.watch?.(id, () => void drain())
      await publish()
      return id
    })
  }

  async function publish() {
    const current = port
    const id = workspaceId
    if (!current || !id || disabled || stopped) return
    try {
      const state = publishedState(await list())
      await current.setMetadata(id, { [STATE_KEY]: state as unknown as Json })
      scheduleExpiry(state)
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

  /** Publishes again once the oldest history entry ages out, even when idle. */
  function scheduleExpiry(state: PublishedState) {
    clearTimeout(expiryTimer)
    const ms = msUntilHistoryExpires(state)
    if (ms === null || stopped || disabled) return
    expiryTimer = setTimeout(() => void publish(), ms + 1000)
    expiryTimer.unref?.()
  }

  function scheduleRetry(at: number) {
    if (at >= retryAt) return
    clearTimeout(retryTimer)
    retryAt = at
    retryTimer = setTimeout(() => {
      retryAt = Infinity
      void drain()
    }, Math.max(0, at - Date.now()))
    retryTimer.unref?.()
  }

  async function handlePresses(
    current: CarrierPort,
    id: string,
    metadata: Record<string, Json>
  ) {
    const keys = Object.keys(metadata)
      .filter((key) => key.startsWith(PRESS_PREFIX) && metadata[key] !== null)
      .sort()
    for (const key of keys) {
      if (stopped || disabled) return
      const retry = retries.get(key)
      if (retry && retry.at > Date.now()) continue
      try {
        const result = await applyPress(key, metadata[key])
        retries.delete(key)
        if (!result.applied) {
          console.log(`[inbox] carrier press ${key} was already applied`)
        }
        if (result.deliver) options.deliver?.(result.deliver)
      } catch (error) {
        if (!(error instanceof Refused)) {
          // Not the press's fault (a failed write, say): keep the key and retry.
          const attempts = (retry?.attempts ?? 0) + 1
          const delay = Math.min(
            retryMinMs * 2 ** (attempts - 1),
            RETRY_MAX_MS
          )
          retries.set(key, { attempts, at: Date.now() + delay })
          scheduleRetry(Date.now() + delay)
          console.error(
            `[inbox] carrier press ${key} failed; retrying in ${delay} ms:`,
            errorText(error)
          )
          continue
        }
        retries.delete(key)
        console.error(`[inbox] dropped carrier press ${key}:`, errorText(error))
      }
      // A failed clear leaves the key; the next pass sees it as already
      // applied (or refused again) and clears it without acting twice.
      await current.setMetadata(id, { [key]: null }).catch((error) => {
        if (!unsupported(error)) {
          console.error("[inbox] could not clear press", key, errorText(error))
        }
      })
    }
    if (id === workspaceId) {
      for (const key of retries.keys()) {
        if (!(key in metadata)) retries.delete(key)
      }
    }
  }

  /** One pass: read the carrier's current metadata and handle its presses. */
  async function drainOnce() {
    const current = port
    if (!current || disabled || stopped) return
    const id = workspaceId ?? (await ensure(current))
    if (!id) return
    const metadata = await current.read(id)
    if (metadata) {
      await handlePresses(current, id, metadata)
      return
    }
    // Archived or deleted while running: find or make another, then read it.
    if (await ensure(current, id)) drainAgain = true
  }

  /**
   * Watch updates and polls only ask for a drain; a drain already running
   * runs once more afterwards, so presses are read fresh and handled by one
   * pass at a time.
   */
  function drain(): Promise<void> {
    if (draining) {
      drainAgain = true
      return draining
    }
    draining = (async () => {
      try {
        let passes = 0
        do {
          drainAgain = false
          try {
            await drainOnce()
          } catch (error) {
            if (!unsupported(error)) {
              console.error("[inbox] could not read the carrier", errorText(error))
            }
          }
        } while (drainAgain && !stopped && !disabled && ++passes < 10)
      } finally {
        draining = null
      }
    })()
    return draining
  }

  async function init() {
    poll = setInterval(() => void drain(), pollMs)
    poll.unref?.()
    await drain()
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
        ready = init()
      }
      return ready
    },
    /** Reads the carrier now and handles any presses (also runs on a timer). */
    check: drain,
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
