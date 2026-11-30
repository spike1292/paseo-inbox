import assert from "node:assert/strict"
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"

const root = await mkdtemp(join(tmpdir(), "inbox-incoming-"))
process.env.PASEO_HOME = root
const dir = join(root, "inbox", "incoming")
const failed = join(dir, "failed")
await mkdir(dir, { recursive: true })
const { startIncoming } = await import("../server/incoming.ts")
const { list } = await import("../server/store.ts")

after(() => rm(root, { recursive: true, force: true }))

async function put(name: string, content: unknown) {
  const text = typeof content === "string" ? content : JSON.stringify(content)
  await writeFile(join(dir, `${name}.tmp`), text)
  await rename(join(dir, `${name}.tmp`), join(dir, `${name}.json`))
}

async function scanOnce() {
  const incoming = startIncoming()
  await incoming.scanned
  incoming.stop()
}

const pending = async () => (await readdir(dir)).filter((f) => f !== "failed")

test("add files an item with no agent", async () => {
  await put("001", { op: "add", title: "First", dedupeKey: "k1" })
  await scanOnce()
  const [item] = await list()
  assert.equal(item.title, "First")
  assert.equal(item.agentId, "")
  assert.equal(item.agentTitle, null)
  assert.deepEqual(item.actions, [])
  assert.deepEqual(await pending(), [])
})

test("add with the same dedupeKey refreshes the open item", async () => {
  await put("002", { op: "add", title: "Refreshed", dedupeKey: "k1" })
  await scanOnce()
  const items = await list()
  assert.equal(items.length, 1)
  assert.equal(items[0].title, "Refreshed")
  assert.equal(items[0].revision, 1)
})

test("resolve by dedupeKey closes the item", async () => {
  await put("003", { op: "resolve", dedupeKey: "k1", note: "Done" })
  await scanOnce()
  const [item] = await list()
  assert.equal(item.status, "done")
  assert.equal(item.resolution?.text, "Done")
})

test("a bad file moves to failed/", async () => {
  await put("004", "not json")
  await put("005", { op: "add" })
  await scanOnce()
  assert.deepEqual((await readdir(failed)).sort(), ["004.json", "005.json"])
  assert.equal(await readFile(join(failed, "004.json"), "utf8"), "not json")
  assert.deepEqual(await pending(), [])
  assert.equal((await list()).length, 1)
})

test("a symlinked request is not followed", async () => {
  const target = join(root, "outside.json")
  await writeFile(target, JSON.stringify({ op: "add", title: "Sneaky" }))
  await symlink(target, join(dir, "006.json"))
  await scanOnce()
  assert.equal((await list()).length, 1)
  assert.ok((await lstat(join(failed, "006.json"))).isSymbolicLink())
  assert.ok((await lstat(target)).isFile())
})

test("a symlinked failed/ is refused", async () => {
  const elsewhere = join(root, "elsewhere")
  await mkdir(elsewhere)
  await rm(failed, { recursive: true })
  await symlink(elsewhere, failed)
  await put("007", "not json")
  await scanOnce()
  assert.deepEqual(await readdir(elsewhere), [])
  assert.equal((await pending()).length, 1)
  await rm(failed)
})

test("the watcher picks up a new file", async () => {
  const incoming = startIncoming()
  try {
    await incoming.scanned
    await put("008", { op: "add", title: "Watched" })
    for (let i = 0; i < 300; i++) {
      if ((await list()).some((item) => item.title === "Watched")) return
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.fail("the watcher did not handle 008.json")
  } finally {
    incoming.stop()
  }
})
