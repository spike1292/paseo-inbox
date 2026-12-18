import assert from "node:assert/strict"
import { test } from "node:test"
import { inboxAddError } from "../server/inbox-add-validation.ts"

test("inboxAddError requires an action, link, or silent notification", () => {
  assert.match(inboxAddError({ actions: [], links: [] })!, /Add 1-3 actions/)
  assert.equal(inboxAddError({ actions: [{ }], links: [] }), null)
  assert.equal(inboxAddError({ actions: [], links: [{ }] }), null)
  assert.equal(inboxAddError({ actions: [], links: [], notify: "silent" }), null)
})
