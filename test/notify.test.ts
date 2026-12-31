import assert from "node:assert/strict"
import { test } from "node:test"
import type {
  PluginNotificationSendInput,
  PluginNotifications,
} from "@getpaseo/plugin/server"
import type { InboxItem } from "../shared/inbox"
import { notifyItem, pushReason } from "../server/notify.ts"

const item = {
  id: "abc12345",
  title: "Send follow-up to Jane?",
  body: "Draft below\nmore",
  agentId: "agent-1",
  agentTitle: "Outreach",
  revision: 0,
  actions: [{ id: "a1", label: "Yes", message: "Send it" }],
} as InboxItem

const fake = (send: (n: PluginNotificationSendInput) => unknown) =>
  ({ send }) as PluginNotifications

test("a new item sends one notification", async () => {
  const sent: unknown[] = []
  await notifyItem(fake(async (n) => void sent.push(n)), item, undefined)
  assert.deepEqual(sent, [
    {
      title: "Send follow-up to Jane?",
      body: "Outreach",
      key: "inbox:abc12345:0",
      open: { type: "agent", agentId: "agent-1" },
    },
  ])
})

test("body falls back to the first body line, then the title", async () => {
  const sent: { body: string }[] = []
  const sender = fake(async (n) => void sent.push(n))
  await notifyItem(sender, { ...item, agentTitle: null }, undefined)
  await notifyItem(sender, { ...item, agentTitle: null, body: "" }, undefined)
  assert.deepEqual(
    sent.map((n) => n.body),
    ["Draft below", "Send follow-up to Jane?"]
  )
})

test("a dedupe update with the same question sends nothing", async () => {
  let calls = 0
  await notifyItem(fake(async () => void calls++), item, item)
  assert.equal(calls, 0)
})

test("no notifications on the server is a no-op", async () => {
  await notifyItem(undefined, item, undefined)
})

test("a rejected or throwing send never throws", async () => {
  await notifyItem(
    fake(async () => Promise.reject(new Error("rate_limited"))),
    item,
    undefined
  )
  await notifyItem(
    fake(() => {
      throw new Error("boom")
    }),
    item,
    undefined
  )
})

const next = (change: Partial<InboxItem>) =>
  ({ ...item, revision: 1, ...change }) as InboxItem

test("pushReason: new item pushes", () => {
  assert.equal(pushReason(undefined, item, undefined), true)
})

test("pushReason: same title and actions does not push", () => {
  assert.equal(pushReason(item, next({}), undefined), false)
})

test("pushReason: new title pushes", () => {
  assert.equal(pushReason(item, next({ title: "Other?" }), "push"), true)
})

test("pushReason: changed action label or message pushes", () => {
  const act = (label: string, message: string) => [{ id: "a1", label, message }]
  assert.equal(pushReason(item, next({ actions: act("No", "Send it") }), undefined), true)
  assert.equal(pushReason(item, next({ actions: act("Yes", "Skip it") }), undefined), true)
  assert.equal(pushReason(item, next({ actions: [] }), undefined), true)
})

test("pushReason: body, links, draft and source changes do not push", () => {
  const change = next({
    body: "new body",
    links: [{ label: "x", url: "https://x.test" }],
    draft: "d",
    source: "s",
  })
  assert.equal(pushReason(item, change, undefined), false)
})

test("pushReason: silent never pushes", () => {
  assert.equal(pushReason(undefined, item, "silent"), false)
  assert.equal(pushReason(item, next({ title: "Other?" }), "silent"), false)
})

test("the key includes the revision", async () => {
  const sent: { key?: string }[] = []
  await notifyItem(
    fake(async (n) => void sent.push(n)),
    next({ title: "Other?", revision: 3 }),
    item,
    undefined
  )
  assert.equal(sent[0].key, "inbox:abc12345:3")
})

test("silent sends nothing", async () => {
  let calls = 0
  await notifyItem(fake(async () => void calls++), item, undefined, "silent")
  assert.equal(calls, 0)
})

test("an item without an agent sends no open target", async () => {
  const sent: object[] = []
  await notifyItem(
    fake(async (n) => void sent.push(n)),
    { ...item, agentId: "" },
    undefined
  )
  assert.equal("open" in sent[0], false)
})
