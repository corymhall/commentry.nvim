import type { ThreadCatalog, ThreadHistory } from "./workspace.ts";

const historyLimit = 16;

// One cache for the bound project and identity in this Pi session. It never
// persists messages or acknowledges that the user has read them.
export class ThreadCache {
  private current?: ThreadCatalog;
  private deadline = Infinity;
  private readonly histories = new Map<string, ThreadHistory>();

  get catalog() {
    return this.current;
  }

  history(id?: string) {
    return id === undefined ? undefined : this.histories.get(id);
  }

  versions(): Record<string, number> {
    return Object.fromEntries(
      Array.from(this.histories, ([id, history]) => [
        id,
        history.content ?? history.cursor,
      ]),
    );
  }

  remember(history: ThreadHistory) {
    const previous = this.histories.get(history.id);
    if (
      previous &&
      (previous.content ?? previous.cursor) >=
        (history.content ?? history.cursor)
    )
      return;
    this.histories.delete(history.id);
    this.histories.set(history.id, history);
    if (this.histories.size > historyLimit)
      this.histories.delete(this.histories.keys().next().value!);
  }

  update(catalog: ThreadCatalog, received = performance.now()) {
    if (this.current && catalog.cursor < this.current.cursor) return;
    this.current = catalog;
    this.deadline = Infinity;
    for (const thread of catalog.items) {
      const remaining = thread.delivery_expires_in_ms;
      if (typeof remaining === "number" && remaining >= 0)
        this.deadline = Math.min(this.deadline, received + remaining);
    }
  }

  advance(cursor: number | undefined) {
    if (this.current && cursor !== undefined && cursor > this.current.cursor)
      this.current = { ...this.current, cursor };
  }

  after(force: boolean, now = performance.now()) {
    // A lease can expire without an entry in the change feed.
    return force || now >= this.deadline ? undefined : this.current?.cursor;
  }
}
