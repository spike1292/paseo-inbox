export function inboxAddError(input: {
  actions: unknown[]
  links: unknown[]
  notify?: "push" | "silent"
}): string | null {
  return input.actions.length === 0 && input.links.length === 0 && input.notify !== "silent"
    ? 'Add 1-3 actions (or a link), or set notify: "silent" for an FYI item.'
    : null
}
