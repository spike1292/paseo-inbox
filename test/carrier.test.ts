import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"
import type { InboxItem } from "../shared/inbox.ts"

const root = await mkdtemp(join(tmpdir(), "inbox-carrier-"))
process.env.PASEO_HOME = root
const { PRESS_PREFIX, STATE_KEY, publishedState, startCarrier } = await import(
  "../server/carrier.ts"
)
const { add, findItem, update } = await import("../server/store.ts")
type CarrierPort = import("../server/carrier.ts").CarrierPort

after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))

const DAY = 24 * 60 * 60 * 1000
const now = new Date("2026-12-17T12:00:00.000Z")
const ago = (ms: number) => new Date(now.getTime() - ms).toISOString()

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
    ...patch,
  }
}

function closed(n: number, atMs: number, text: string | null = null) {
  return item(n, {
    status: "done",
    resolution: {
      kind: "action",
      at: ago(atMs),
      actionId: "a1",
      label: "Yes",
      text,
      delivery: "sent",
      deliveredAt: ago(atMs),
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

test("published history: last 20 closed in 14 days, newest first, text clipped", () => {
  const all = [
    closed(1, 15 * DAY),
    ...Array.from({ length: 25 }, (_, n) => closed(n + 2, (n + 1) * 60_000)),
    item(99, {
      status: "dismissed",
      resolution: {
        kind: "dismissed",
        at: ago(1000),
        actionId: null,
        label: null,
        text: "y".repeat(500),
        delivery: null,
        deliveredAt: null,
      },
    }),
  ]
  const { history } = publishedState(all, now)
  assert.equal(history.length, 20)
  assert.equal(history[0].id, "i99")
  assert.equal(history[0].status, "dismissed")
  assert.equal(history[0].resolution?.kind, "dismissed")
  assert.equal(history[0].resolution?.text?.length, 160)
  assert.equal(history[1].id, "i2")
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
  assert.deepEqual(Object.keys(history[1].resolution ?? {}).sort(), [
    "kind",
    "label",
    "text",
  ])
})

/** An in-memory host with one or more workspaces. */
function fakeHost() {
  const workspaces = new Map<string, Record<string, unknown>>()
  let created = 0
  let failClears = 0
  const port: CarrierPort = {
    async read(id) {
      return (workspaces.get(id) as never) ?? null
    },
    async create(_directory, metadata) {
      const id = `ws-${++created}`
      workspaces.set(id, { ...metadata })
      return id
    },
    async setMetadata(id, patch) {
      const current = workspaces.get(id)
      if (!current) throw new Error("gone")
      for (const [key, value] of Object.entries(patch)) {
        if (value === null) {
          if (failClears > 0) {
            failClears--
            throw new Error("clear failed")
          }
          delete current[key]
        } else current[key] = value
      }
    },
  }
  return {
    port,
    workspaces,
    get created() {
      return created
    },
    failNextClear() {
      failClears++
    },
  }
}

const newItem = async (title: string) =>
  (
    await add({
      title,
      body: "",
      source: null,
      links: [],
      actions: [{ label: "Yes", message: "Approved." }],
      draft: null,
      dedupeKey: null,
      agentId: "agent-1",
      agentTitle: null,
      workspaceId: null,
      cwd: null,
    })
  ).item

const host = fakeHost()
const delivered: InboxItem[] = []
let carrier = startCarrier({
  publishDelayMs: 10,
  pollMs: 60_000,
  deliver: (i) => delivered.push(i),
})
await carrier.attachPort(host.port)

const state = () =>
  host.workspaces.get(carrier.workspaceId ?? "")?.[STATE_KEY] as {
    items: { id: string; revision: number }[]
  }

async function pressKey(key: string, value: unknown) {
  host.workspaces.get(carrier.workspaceId ?? "")![key] = value
  await carrier.check()
}

const pressKeys = () =>
  Object.keys(host.workspaces.get(carrier.workspaceId ?? "") ?? {}).filter(
    (key) => key.startsWith(PRESS_PREFIX)
  )

test("creates one carrier, remembers it, and publishes", async () => {
  assert.equal(host.created, 1)
  assert.equal(carrier.workspaceId, "ws-1")
  const file = JSON.parse(await readFile(join(root, "inbox", "carrier.json"), "utf8"))
  assert.equal(file.workspaceId, "ws-1")
  assert.deepEqual(state().items, [])
  const added = await newItem("Published?")
  await new Promise((done) => setTimeout(done, 50))
  assert.equal(state().items[0].id, added.id)
})

test("an action press resolves, delivers and clears the key", async () => {
  const added = await newItem("Ship it?")
  await pressKey(`${PRESS_PREFIX}one`, {
    itemId: added.id,
    actionId: "a1",
    revision: added.revision,
  })
  const found = await findItem({ id: added.id })
  assert.equal(found?.status, "done")
  assert.equal(found?.resolution?.kind, "action")
  assert.equal(found?.resolution?.delivery, "queued")
  assert.equal(delivered.at(-1)?.id, added.id)
  assert.deepEqual(pressKeys(), [])
})

test("a dismiss press dismisses", async () => {
  const added = await newItem("Dismiss me")
  await pressKey(`${PRESS_PREFIX}two`, { itemId: added.id, dismiss: true })
  assert.equal((await findItem({ id: added.id }))?.status, "dismissed")
  assert.deepEqual(pressKeys(), [])
})

test("an edited press resolves as replied in chat", async () => {
  const added = await newItem("Edit me")
  await pressKey(`${PRESS_PREFIX}three`, { itemId: added.id, edited: true })
  const found = await findItem({ id: added.id })
  assert.equal(found?.status, "done")
  assert.equal(found?.resolution?.kind, "edit")
  assert.equal(found?.resolution?.label, "Replied in chat")
  assert.deepEqual(pressKeys(), [])
})

test("stale, unknown and bad presses are cleared without applying", async () => {
  const added = await newItem("Stale")
  const before = delivered.length
  await pressKey(`${PRESS_PREFIX}a-stale`, {
    itemId: added.id,
    actionId: "a1",
    revision: added.revision + 5,
  })
  await pressKey(`${PRESS_PREFIX}b-unknown`, { itemId: "nope", actionId: "a1" })
  await pressKey(`${PRESS_PREFIX}c-unknown-dismiss`, {
    itemId: "nope",
    dismiss: true,
  })
  await pressKey(`${PRESS_PREFIX}d-junk`, "not a press")
  await pressKey(`${PRESS_PREFIX}e-two-kinds`, {
    itemId: added.id,
    actionId: "a1",
    dismiss: true,
  })
  assert.equal((await findItem({ id: added.id }))?.status, "open")
  assert.equal(delivered.length, before)
  assert.deepEqual(pressKeys(), [])
})

test("a press applies once, also across a restart", async () => {
  const added = await newItem("Once")
  host.failNextClear()
  await pressKey(`${PRESS_PREFIX}once`, { itemId: added.id, actionId: "a1" })
  assert.equal((await findItem({ id: added.id }))?.status, "done")
  assert.deepEqual(pressKeys(), [`${PRESS_PREFIX}once`])
  // Reopen it, so a second application would succeed if it happened.
  await update(added.id, (i) => ({ ...i, status: "open", resolution: null }))
  const before = delivered.length

  carrier.stop()
  carrier = startCarrier({
    publishDelayMs: 10,
    pollMs: 60_000,
    deliver: (i) => delivered.push(i),
  })
  await carrier.attachPort(host.port)
  assert.equal(host.created, 1, "reuses the remembered carrier")
  assert.equal(carrier.workspaceId, "ws-1")
  assert.equal((await findItem({ id: added.id }))?.status, "open")
  assert.equal(delivered.length, before)
  assert.deepEqual(pressKeys(), [])
})

test("a missing carrier is replaced", async () => {
  host.workspaces.delete("ws-1")
  await carrier.check()
  assert.equal(carrier.workspaceId, "ws-2")
  assert.equal(host.created, 2)
  assert.ok(state())
  carrier.stop()
})

test("a host without metadata logs and carries on", async () => {
  const errors: unknown[] = []
  const original = console.error
  console.error = (...args: unknown[]) => void errors.push(args)
  try {
    const port: CarrierPort = {
      read: async () => null,
      create: async () => {
        throw new Error("Update the host to use metadata.")
      },
      setMetadata: async () => {
        throw new Error("Update the host to use metadata.")
      },
    }
    const other = startCarrier({ publishDelayMs: 10 })
    await other.attachPort(port)
    await other.attachPort(port)
    await newItem("Still works")
    assert.equal(other.workspaceId, null)
    assert.equal(errors.length, 1)
    other.stop()
  } finally {
    console.error = original
  }
})
