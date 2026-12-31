import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"

const root = await mkdtemp(join(tmpdir(), "inbox-delivery-"))
process.env.PASEO_HOME = root
const { resumeQueued } = await import("../server/delivery.ts")
const { add, findItem, press } = {
  ...(await import("../server/store.ts")),
  ...(await import("../server/requests.ts")),
}

after(() => rm(root, { recursive: true, force: true }))

test("a resumed press waits for a provider that is still loading", async () => {
  const { item } = await add({
    title: "Ship it?",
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
  await press(item.id, "a1", item.revision)

  let sends = 0
  const agent = {
    refresh: async () => {},
    send: async () => {
      if (++sends === 1) {
        throw new Error("No client registered for provider 'late'")
      }
    },
  }
  await resumeQueued({ agents: { ref: () => agent } } as never)

  let delivery: string | null | undefined
  for (let i = 0; i < 50 && delivery !== "sent"; i++) {
    await new Promise((done) => setTimeout(done, 100))
    delivery = (await findItem({ id: item.id }))?.resolution?.delivery
  }
  assert.equal(delivery, "sent")
  assert.equal(sends, 2)
})
