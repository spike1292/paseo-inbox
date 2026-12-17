import assert from "node:assert/strict"
import { mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"

const root = await mkdtemp(join(tmpdir(), "inbox-requests-"))
process.env.PASEO_HOME = root
const dir = join(root, "inbox", "requests")
const { startRequests } = await import("../server/requests.ts")
const { add, findItem } = await import("../server/store.ts")

after(() => rm(root, { recursive: true, force: true }))

async function put(name: string, content: unknown) {
  const text = typeof content === "string" ? content : JSON.stringify(content)
  await writeFile(join(dir, `${name}.tmp`), text)
  await rename(join(dir, `${name}.tmp`), join(dir, `${name}.json`))
}

async function scanOnce() {
  const requests = startRequests()
  await requests.scanned
  requests.stop()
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

await scanOnce()

test("a press file resolves the item and queues it for delivery", async () => {
  const item = await newItem("Ship it?")
  const actionId = item.actions[0].id
  await put("press", { itemId: item.id, actionId })
  await scanOnce()
  const after = await findItem({ id: item.id })
  assert.equal(after?.status, "done")
  assert.equal(after?.resolution?.actionId, actionId)
  assert.equal(after?.resolution?.delivery, "queued")
  assert.equal(after?.resolution?.text, "[Inbox: Ship it?]\n\nApproved.")
  assert.deepEqual(await readdir(dir), [])
})

test("a dismiss file dismisses the item", async () => {
  const item = await newItem("Dismiss me")
  await put("dismiss", { itemId: item.id, dismiss: true })
  await scanOnce()
  assert.equal((await findItem({ id: item.id }))?.status, "dismissed")
  assert.deepEqual(await readdir(dir), [])
})

test("bad and stale files are deleted without throwing", async () => {
  const item = await newItem("Stale")
  const actionId = item.actions[0].id
  await put("a-junk", "{not json")
  await put("b-unknown-item", { itemId: "nope", actionId: "yes" })
  await put("c-unknown-action", { itemId: item.id, actionId: "nope" })
  await put("c2-stale-revision", { itemId: item.id, actionId, revision: 999 })
  await put("d-press", { itemId: item.id, actionId })
  await put("e-closed", { itemId: item.id, actionId })
  await put("f-closed-dismiss", { itemId: item.id, dismiss: true })
  await scanOnce()
  assert.deepEqual(await readdir(dir), [])
  const after = await findItem({ id: item.id })
  assert.equal(after?.status, "done")
  assert.equal(after?.resolution?.actionId, actionId)
})
