import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"
import type { InboxItem } from "../shared/inbox.ts"

const root = await mkdtemp(join(tmpdir(), "inbox-carrier-"))
process.env.PASEO_HOME = root
const {
  MAX_STATE_BYTES,
  PRESS_PREFIX,
  STATE_KEY,
  msUntilHistoryExpires,
  publishedState,
  startCarrier,
} = await import("../server/carrier.ts")
const { add, findItem, update } = await import("../server/store.ts")
type CarrierPort = import("../server/carrier.ts").CarrierPort

after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))

const DAY = 24 * 60 * 60 * 1000
const now = new Date("2026-12-17T12:00:00.000Z")
const ago = (ms: number) => new Date(now.getTime() - ms).toISOString()
const tick = (ms = 0) => new Promise((done) => setTimeout(done, ms))

function item(n: number, patch: Partial<InboxItem> = {}): InboxItem {
  return {
    id: `i${n}`,
    createdAt: ago(n * 60_000),
    updatedAt: ago(n * 60_000),
    status: "open",
    title: `Item ${n}`,
    body: "",
    source: null,
    links: [{ label: "PR", url: "https://example.com" }],
    actions: [{ id: "a1", label: "Yes", message: "Secret message" }],
    draft: null,
    dedupeKey: null,
    agentId: "agent-1",
    agentTitle: "Agent",
    workspaceId: "ws",
    cwd: "/tmp",
    resolution: null,
    deliveryError: null,
    revision: 2,
    pressKeys: [],
    ...patch,
  }
}

function closed(
  n: number,
  atMs: number,
  kind: "action" | "agent" = "action",
  text: string | null = null
) {
  return item(n, {
    status: "done",
    resolution: {
      kind,
      at: ago(atMs),
      actionId: kind === "action" ? "a1" : null,
      label: kind === "action" ? "Yes" : null,
      text,
      delivery: kind === "action" ? "sent" : null,
      deliveredAt: kind === "action" ? ago(atMs) : null,
    },
  })
}

test("published items: open only, newest first, max 50, no message text", () => {
  const all = [
    closed(0, 1000),
    ...Array.from({ length: 60 }, (_, n) => item(n + 1)).reverse(),
  ]
  const long = all.find((i) => i.id === "i3")!
  long.body = "x".repeat(5000)
  const state = publishedState(all, now)
  assert.equal(state.updatedAt, now.toISOString())
  assert.equal(state.items.length, 50)
  assert.deepEqual(
    state.items.slice(0, 3).map((i) => i.id),
    ["i1", "i2", "i3"]
  )
  assert.ok(state.items.every((i) => i.body.length <= 4000))
  assert.equal(state.items.find((i) => i.id === "i3")?.body.length, 4000)
  assert.deepEqual(Object.keys(state.items[0]).sort(), [
    "actions",
    "agentId",
    "agentTitle",
    "body",
    "createdAt",
    "draft",
    "id",
    "links",
    "revision",
    "source",
    "title",
  ])
  assert.deepEqual(state.items[0].actions, [{ id: "a1", label: "Yes" }])
  assert.equal(JSON.stringify(state).includes("Secret message"), false)
})

test("published items: links, draft and the whole value are capped", () => {
  const big = item(1, {
    links: Array.from({ length: 30 }, (_, n) => ({
      label: "l".repeat(1000),
      url: n === 0 ? `https://example.com/${"u".repeat(5000)}` : "https://x.y",
    })),
    draft: "d".repeat(10_000),
  })
  const [published] = publishedState([big], now).items
  assert.equal(published.links.length, 10)
  assert.ok(published.links.every((l) => l.label.length <= 200))
  assert.equal(published.links[0].url, "", "an over-long URL is left out")
  assert.equal(published.links[1].url, "https://x.y")
  assert.equal(published.draft?.length, 4000)

  const many = Array.from({ length: 50 }, (_, n) =>
    item(n + 1, {
      body: "b".repeat(4000),
      draft: "d".repeat(4000),
      links: Array.from({ length: 10 }, () => ({
        label: "l".repeat(200),
        url: `https://example.com/${"u".repeat(2000)}`,
      })),
    })
  )
  const state = publishedState(many, now)
  assert.ok(Buffer.byteLength(JSON.stringify(state)) <= MAX_STATE_BYTES)
  assert.ok(state.items.length > 0 && state.items.length < 50)
  assert.equal(state.items[0].id, "i1", "the oldest items are dropped first")
})

test("published history: last 20 in 14 days, newest first, only agent text", () => {
  const all = [
    closed(1, 15 * DAY),
    ...Array.from({ length: 25 }, (_, n) =>
      closed(n + 2, (n + 1) * 60_000, "action", "[Inbox: x]\n\nSecret message")
    ),
    closed(99, 1000, "agent", "y".repeat(500)),
  ]
  const state = publishedState(all, now)
  const { history } = state
  assert.equal(history.length, 20)
  assert.equal(history[0].id, "i99")
  assert.equal(history[0].resolution?.kind, "agent")
  assert.equal(history[0].resolution?.text?.length, 160)
  assert.equal(history[1].id, "i2")
  assert.equal(history[1].resolution?.label, "Yes")
  assert.equal(history[1].resolution?.text, null)
  assert.equal(JSON.stringify(state).includes("Secret message"), false)
  assert.ok(history.every((h, i) => i === 0 || h.at <= history[i - 1].at))
  assert.ok(!history.some((h) => h.id === "i1"))
  assert.deepEqual(Object.keys(history[1]).sort(), [
    "at",
    "id",
    "resolution",
    "source",
    "status",
    "title",
  ])
  // The oldest published entry (i20, 19 minutes old) ages out first.
  assert.equal(
    msUntilHistoryExpires(state, now.getTime()),
    14 * DAY - 19 * 60_000
  )
  assert.equal(msUntilHistoryExpires(publishedState([], now)), null)
})

/**
 * An in-memory host. Reads return copies, like a real daemon round trip, and
 * a test can delay reads, fail clears, and fire workspace updates.
 */
function fakeHost() {
  const workspaces = new Map<string, Record<string, unknown>>()
  const watchers = new Map<string, Set<() => void>>()
  let created = 0
  let reads = 0
  const failClears = new Set<string>()
  let gate: Promise<void> | null = null
  const port: CarrierPort = {
    async read(id) {
      reads++
      if (gate) await gate
      const found = workspaces.get(id)
      return found ? structuredClone(found as never) : null
    },
    async find() {
      return [...workspaces.entries()]
        .filter(([, metadata]) => metadata[STATE_KEY] != null)
        .map(([id]) => id)
        .sort()
    },
    async create(_directory, metadata) {
      await tick()
      const id = `ws-${++created}`
      workspaces.set(id, structuredClone(metadata))
      return id
    },
    async setMetadata(id, patch) {
      const current = workspaces.get(id)
      if (!current) throw new Error("gone")
      for (const [key, value] of Object.entries(structuredClone(patch))) {
        if (value === null) {
          if (failClears.delete(key)) throw new Error("clear failed")
          delete current[key]
        } else current[key] = value
      }
    },
    watch(id, onUpdate) {
      const set = watchers.get(id) ?? new Set()
      watchers.set(id, set)
      set.add(onUpdate)
      return () => set.delete(onUpdate)
    },
  }
  return {
    port,
    workspaces,
    get created() {
      return created
    },
    get reads() {
      return reads
    },
    /** The next clear of this press key fails. */
    failNextClear(key: string) {
      failClears.add(`${PRESS_PREFIX}${key}`)
    },
    /** Holds every read until the returned function is called. */
    holdReads() {
      let release!: () => void
      gate = new Promise((done) => (release = done))
      return () => {
        gate = null
        release()
      }
    },
    emit(id: string) {
      for (const onUpdate of watchers.get(id) ?? []) onUpdate()
    },
    watcherCount(id: string) {
      return watchers.get(id)?.size ?? 0
    },
  }
}

const newItem = async (title: string, dedupeKey: string | null = null) =>
  (
    await add({
      title,
      body: "",
      source: null,
      links: [],
      actions: [
        { label: "Yes", message: "Approved." },
        { label: "No", message: "Rejected." },
      ],
      draft: null,
      dedupeKey,
      agentId: "agent-1",
      agentTitle: null,
      workspaceId: null,
      cwd: null,
    })
  ).item

const host = fakeHost()
const delivered: InboxItem[] = []
const options = {
  publishDelayMs: 10,
  pollMs: 60_000,
  retryMs: 20,
  deliver: (i: InboxItem) => void delivered.push(i),
}
let carrier = startCarrier(options)
await carrier.attachPort(host.port)

const carrierMetadata = () => host.workspaces.get(carrier.workspaceId ?? "")!

const state = () =>
  carrierMetadata()[STATE_KEY] as {
    items: { id: string; revision: number }[]
  }

function writePress(key: string, value: unknown) {
  carrierMetadata()[`${PRESS_PREFIX}${key}`] = structuredClone(value)
}

async function pressKey(key: string, value: unknown) {
  writePress(key, value)
  await carrier.check()
}

const pressKeys = () =>
  Object.keys(host.workspaces.get(carrier.workspaceId ?? "") ?? {}).filter(
    (key) => key.startsWith(PRESS_PREFIX)
  )

const statusOf = async (id: string) => (await findItem({ id }))?.status

test("creates one carrier, remembers it, publishes and watches it", async () => {
  assert.equal(host.created, 1)
  assert.equal(carrier.workspaceId, "ws-1")
  const file = JSON.parse(
    await readFile(join(root, "inbox", "carrier.json"), "utf8")
  )
  assert.deepEqual(file, { workspaceId: "ws-1" })
  assert.deepEqual(state().items, [])
  assert.equal(host.watcherCount("ws-1"), 1)
  const added = await newItem("Published?")
  await tick(50)
  assert.equal(state().items[0].id, added.id)
})

test("an action press resolves, records its key, delivers and clears", async () => {
  const added = await newItem("Ship it?")
  await pressKey("one", { itemId: added.id, actionId: "a1", revision: added.revision })
  const found = await findItem({ id: added.id })
  assert.equal(found?.status, "done")
  assert.equal(found?.resolution?.kind, "action")
  assert.equal(found?.resolution?.delivery, "queued")
  assert.deepEqual(found?.pressKeys, [`${PRESS_PREFIX}one`])
  assert.equal(delivered.at(-1)?.id, added.id)
  assert.deepEqual(pressKeys(), [])
})

test("a dismiss press and an edited press need and check the revision", async () => {
  const a = await newItem("Dismiss me")
  await pressKey("two", { itemId: a.id, dismiss: true, revision: a.revision })
  assert.equal(await statusOf(a.id), "dismissed")
  const b = await newItem("Edit me")
  await pressKey("three", { itemId: b.id, edited: true, revision: b.revision })
  const found = await findItem({ id: b.id })
  assert.equal(found?.status, "done")
  assert.equal(found?.resolution?.label, "Replied in chat")
  assert.deepEqual(pressKeys(), [])
})

test("a press without a revision is refused and cleared", async () => {
  const added = await newItem("No revision")
  const before = delivered.length
  await pressKey("nr-action", { itemId: added.id, actionId: "a1" })
  await pressKey("nr-dismiss", { itemId: added.id, dismiss: true })
  await pressKey("nr-edited", { itemId: added.id, edited: true })
  assert.equal(await statusOf(added.id), "open")
  assert.equal(delivered.length, before)
  assert.deepEqual(pressKeys(), [])
})

test("a press for an older revision of a refreshed item is refused", async () => {
  const first = await newItem("Deploy v1?", "deploy")
  const refreshed = await newItem("Deploy v2?", "deploy")
  assert.equal(refreshed.id, first.id)
  const before = delivered.length
  await pressKey("old-action", { itemId: first.id, actionId: "a1", revision: first.revision })
  await pressKey("old-dismiss", { itemId: first.id, dismiss: true, revision: first.revision })
  await pressKey("old-edited", { itemId: first.id, edited: true, revision: first.revision })
  assert.equal(await statusOf(first.id), "open")
  assert.equal(delivered.length, before)
  assert.deepEqual(pressKeys(), [])
})

test("a dismiss racing a local press never overwrites it", async () => {
  const added = await newItem("Race")
  const { press } = await import("../server/requests.ts")
  writePress("race-dismiss", { itemId: added.id, dismiss: true, revision: added.revision })
  // Both start before either write lands; the store serializes them.
  await Promise.all([press(added.id, "a1", added.revision), carrier.check()])
  const found = await findItem({ id: added.id })
  assert.equal(found?.status, "done")
  assert.equal(found?.resolution?.kind, "action")
  assert.deepEqual(pressKeys(), [])
})

test("unknown and malformed presses are cleared without applying", async () => {
  const added = await newItem("Junk")
  const before = delivered.length
  await pressKey("b-unknown", { itemId: "nope", actionId: "a1", revision: 0 })
  await pressKey("c-junk", "not a press")
  await pressKey("d-two-kinds", {
    itemId: added.id,
    actionId: "a1",
    dismiss: true,
    revision: added.revision,
  })
  await pressKey("e-no-action", { itemId: added.id, actionId: "a9", revision: added.revision })
  assert.equal(await statusOf(added.id), "open")
  assert.equal(delivered.length, before)
  assert.deepEqual(pressKeys(), [])
})

test("watch updates and polls coalesce into one pass at a time", async () => {
  const added = await newItem("Coalesce")
  const before = delivered.length
  writePress("co", { itemId: added.id, actionId: "a1", revision: added.revision })
  const release = host.holdReads()
  const readsBefore = host.reads
  const runs = [carrier.check()]
  for (let n = 0; n < 20; n++) {
    host.emit("ws-1")
    runs.push(carrier.check())
  }
  await tick()
  release()
  await Promise.all(runs)
  assert.equal(delivered.length, before + 1, "delivered once")
  assert.ok(host.reads - readsBefore <= 2, `read ${host.reads - readsBefore} times`)
  assert.deepEqual(pressKeys(), [])
})

test("a failed store write keeps the press pending and retries it", async () => {
  const added = await newItem("Retry me")
  const before = delivered.length
  const file = join(root, "inbox", "items.json")
  const saved = await readFile(file, "utf8")
  // A non-empty directory in the file's place makes the rename fail.
  await rm(file)
  await mkdir(join(file, "blocker"), { recursive: true })
  const errors: unknown[] = []
  const original = console.error
  console.error = (...args: unknown[]) => void errors.push(args)
  try {
    await pressKey("retry", { itemId: added.id, actionId: "a1", revision: added.revision })
  } finally {
    console.error = original
  }
  assert.equal(await statusOf(added.id), "open", "memory still matches disk")
  assert.equal(delivered.length, before)
  assert.deepEqual(pressKeys(), [`${PRESS_PREFIX}retry`])
  assert.ok(errors.length > 0)

  await rm(file, { recursive: true })
  await writeFile(file, saved)
  await tick(100) // the retry timer fires after 20 ms
  assert.equal(await statusOf(added.id), "done")
  assert.equal(delivered.length, before + 1)
  assert.deepEqual(pressKeys(), [])
})

test("an uncleared press never applies twice, also across a restart", async () => {
  const added = await newItem("Once")
  host.failNextClear("once")
  await pressKey("once", { itemId: added.id, actionId: "a1", revision: added.revision })
  assert.equal(await statusOf(added.id), "done")
  assert.deepEqual(pressKeys(), [`${PRESS_PREFIX}once`])
  const before = delivered.length

  // Delivery failed and reopened it: a second application could succeed.
  await update(added.id, (i) => ({ ...i, status: "open", resolution: null }))
  // Many other keys in between must not evict the receipt.
  for (let n = 0; n < 250; n++) writePress(`junk-${n}`, "junk")
  host.failNextClear("once")
  await carrier.check()
  assert.equal(await statusOf(added.id), "open")
  assert.equal(delivered.length, before)
  assert.deepEqual(pressKeys(), [`${PRESS_PREFIX}once`])

  carrier.stop()
  carrier = startCarrier(options)
  await carrier.attachPort(host.port)
  assert.equal(host.created, 1, "reuses the remembered carrier")
  assert.equal(carrier.workspaceId, "ws-1")
  assert.equal(await statusOf(added.id), "open")
  assert.equal(delivered.length, before)
  assert.deepEqual(pressKeys(), [])
})

test("overlapping checks replace a missing carrier once", async () => {
  host.workspaces.delete("ws-1")
  await Promise.all([carrier.check(), carrier.check(), carrier.check()])
  assert.equal(carrier.workspaceId, "ws-2")
  assert.equal(host.created, 2)
  assert.equal(host.watcherCount("ws-1"), 0)
  assert.equal(host.watcherCount("ws-2"), 1)
  assert.ok(state())
})

test("a restart finds a carrier it created but never recorded", async () => {
  carrier.stop()
  await rm(join(root, "inbox", "carrier.json"))
  carrier = startCarrier(options)
  await carrier.attachPort(host.port)
  assert.equal(carrier.workspaceId, "ws-2")
  assert.equal(host.created, 2)
})

test("a duplicate carrier is retired after its presses are taken", async () => {
  carrier.stop()
  const added = await newItem("On the duplicate")
  host.workspaces.set("ws-0", {
    [STATE_KEY]: { items: [], history: [], updatedAt: now.toISOString() },
  })
  // Today wrote this press to the carrier that is about to be retired.
  host.workspaces.get("ws-2")![`${PRESS_PREFIX}dup`] = {
    itemId: added.id,
    dismiss: true,
    revision: added.revision,
  }
  await rm(join(root, "inbox", "carrier.json"))
  carrier = startCarrier(options)
  await carrier.attachPort(host.port)
  assert.equal(carrier.workspaceId, "ws-0", "the lowest id wins")
  assert.equal(host.workspaces.get("ws-2")?.[STATE_KEY], undefined)
  assert.deepEqual(Object.keys(host.workspaces.get("ws-2") ?? {}), [])
  assert.equal(await statusOf(added.id), "dismissed")
  assert.deepEqual(pressKeys(), [])
  carrier.stop()
})

test("a host without metadata logs and carries on", async () => {
  const errors: unknown[] = []
  const original = console.error
  console.error = (...args: unknown[]) => void errors.push(args)
  try {
    const port: CarrierPort = {
      read: async () => null,
      find: async () => [],
      create: async () => {
        throw new Error("Update the host to use metadata.")
      },
      setMetadata: async () => {
        throw new Error("Update the host to use metadata.")
      },
    }
    await rm(join(root, "inbox", "carrier.json"), { force: true })
    const other = startCarrier({ publishDelayMs: 10 })
    await other.attachPort(port)
    await other.attachPort(port)
    await other.check()
    await newItem("Still works")
    assert.equal(other.workspaceId, null)
    assert.equal(errors.length, 1)
    other.stop()
  } finally {
    console.error = original
  }
})

test("the Paseo adapter finds only live background carriers", async () => {
  const { paseoPort } = await import("../server/carrier.ts")
  let asked: unknown
  const entry = (id: string, patch: object) => ({
    id,
    background: true,
    archivingAt: null,
    metadata: { [STATE_KEY]: {} },
    ...patch,
  })
  const paseo = {
    workspaces: {
      list: async (request: unknown) => {
        asked = request
        return {
          entries: [
            entry("b", {}),
            entry("a", {}),
            entry("shown", { background: false }),
            entry("archiving", { archivingAt: now.toISOString() }),
            entry("other", { metadata: {} }),
          ],
        }
      },
    },
  }
  const port = paseoPort(paseo as never)
  assert.deepEqual(await port.find("/inbox"), ["a", "b"])
  assert.deepEqual(asked, {
    includeBackground: true,
    filter: { cwd: "/inbox", includeBackground: true },
  })
})
