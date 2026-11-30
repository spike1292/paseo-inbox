import assert from "node:assert/strict"
import {
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"

const root = await mkdtemp(join(tmpdir(), "inbox-incoming-"))
process.env.PASEO_HOME = root
const dir = join(root, "inbox", "incoming")
const { startIncoming } = await import("../server/incoming.ts")
const { list } = await import("../server/store.ts")

let stop: () => void
before(() => {
  stop = startIncoming()
})
after(async () => {
  stop()
  await rm(root, { recursive: true, force: true })
})

async function until(check: () => Promise<boolean>) {
  for (let i = 0; i < 200; i++) {
    if (await check().catch(() => false)) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error("timed out")
}

async function submit(name: string, content: string) {
  await until(async () => (await readdir(dir)) !== undefined)
  await writeFile(join(dir, `${name}.tmp`), content)
  await rename(join(dir, `${name}.tmp`), join(dir, `${name}.json`))
}

async function drop(name: string, request: unknown) {
  await submit(name, JSON.stringify(request))
  await until(async () => !(await readdir(dir)).includes(`${name}.json`))
}

test("add files an item with no agent", async () => {
  await drop("001", { op: "add", title: "First", dedupeKey: "k1" })
  const [item] = await list()
  assert.equal(item.title, "First")
  assert.equal(item.agentId, "")
  assert.equal(item.agentTitle, null)
  assert.deepEqual(item.actions, [])
})

test("add with the same dedupeKey refreshes the open item", async () => {
  await drop("002", {
    op: "add",
    title: "Refreshed",
    dedupeKey: "k1",
    notify: "silent",
  })
  const items = await list()
  assert.equal(items.length, 1)
  assert.equal(items[0].title, "Refreshed")
  assert.equal(items[0].revision, 1)
})

test("resolve by dedupeKey closes the item", async () => {
  await drop("003", { op: "resolve", dedupeKey: "k1", note: "Done" })
  const [item] = await list()
  assert.equal(item.status, "done")
  assert.equal(item.resolution?.text, "Done")
})

test("a bad file moves to failed/", async () => {
  await submit("004", "not json")
  await submit("005", JSON.stringify({ op: "add" }))
  const failed = join(dir, "failed")
  await until(async () => (await readdir(failed)).length === 2)
  assert.equal(await readFile(join(failed, "004.json"), "utf8"), "not json")
  assert.deepEqual(
    (await readdir(dir)).filter((f) => f.endsWith(".json")),
    []
  )
  assert.equal((await list()).length, 1)
})
