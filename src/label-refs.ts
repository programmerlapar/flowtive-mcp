import type { Label } from "./types.js"

interface LabelStore {
  listLabels(projectIdOrKey?: string): Promise<Label[]>
}

/**
 * Resolves MCP label IDs or names within an optional project scope.
 * `undefined` means leave labels unchanged, while an explicit empty array clears them.
 */
export async function resolveLabelReferences(
  store: LabelStore,
  refs?: string[],
  projectIdOrKey?: string
): Promise<string[] | undefined> {
  if (refs === undefined) return undefined
  if (refs.length === 0) return []

  const labels = await store.listLabels(projectIdOrKey)
  const byIdOrName = new Map<string, string>()
  for (const label of labels) {
    byIdOrName.set(label.id, label.id)
    byIdOrName.set(label.name.toLowerCase(), label.id)
  }

  const ids: string[] = []
  for (const ref of refs) {
    const id = byIdOrName.get(ref) || byIdOrName.get(ref.toLowerCase())
    if (!id) {
      throw new Error(`Label not found: ${ref}`)
    }
    if (!ids.includes(id)) {
      ids.push(id)
    }
  }

  return ids
}
