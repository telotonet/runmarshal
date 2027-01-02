// What this browser remembers. When it forbids the page to keep anything, it is remembered until the page is closed.

function keeper(storage: () => Storage, prefix = '') {
  const memory = new Map<string, string>()
  return {
    /** Whether anything is kept under a name that begins so. */
    any(start: string): boolean {
      start = prefix + start
      try { return Object.keys(storage()).some(key => key.startsWith(start)) } catch { return [...memory.keys()].some(key => key.startsWith(start)) }
    },
    get(key: string): string | null {
      key = prefix + key
      if (memory.has(key)) return memory.get(key)!
      try { return storage().getItem(key) } catch { return null }
    },
    set(key: string, value: string): void {
      key = prefix + key
      try { storage().setItem(key, value); memory.delete(key) } catch { memory.set(key, value) }
    },
    drop(key: string): void {
      key = prefix + key
      memory.delete(key)
      try { storage().removeItem(key) } catch { /* nothing is kept there */ }
    },
  }
}

export const tab = keeper(() => sessionStorage)
/** The owner has come in once, and every next tab of this browser opens by itself. */
export const door = keeper(() => localStorage)
export let kept = keeper(() => localStorage), keptHere = tab

// Drafts, positions and preferences for other machines stay in this tab, under their own names.
export function useMachine(id: string): void {
  kept = keeper(() => sessionStorage, id + ':prefs:')
  keptHere = keeper(() => sessionStorage, id + ':tab:')
}
