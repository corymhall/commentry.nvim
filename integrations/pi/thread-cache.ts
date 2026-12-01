import type { ThreadCatalog, ThreadHistory } from "./workspace.ts";

const historyLimit = 16;

// In-memory cache for the bound checkout in this Pi session. Never persists
// messages or acknowledges that the user has read them.
export class ThreadCache {
  private current?: ThreadCatalog;
  private readonly histories = new Map<string, ThreadHistory>();

  get catalog() {
    return this.current;
  }

  history(id?: string) {
    return id === undefined ? undefined : this.histories.get(id);
  }

  versions(): Record<string, number> {
    return Object.fromEntries(
      Array.from(this.histories, ([id, history]) => [id, history.content]),
    );
  }

  remember(history: ThreadHistory) {
    const previous = this.histories.get(history.id);
    if (
      previous &&
      (previous.content > history.content ||
        (previous.content === history.content &&
          previous.cursor >= history.cursor))
    ) {
      return;
    }
    this.histories.delete(history.id);
    this.histories.set(history.id, history);
    if (this.histories.size > historyLimit) {
      this.histories.delete(this.histories.keys().next().value!);
    }
  }

  update(catalog: ThreadCatalog) {
    if (this.current && catalog.cursor < this.current.cursor) return;
    this.current = catalog;
  }

  advance(cursor: number | undefined) {
    if (this.current && cursor !== undefined && cursor > this.current.cursor) {
      this.current = { ...this.current, cursor };
    }
  }

  after(force: boolean) {
    return force ? undefined : this.current?.cursor;
  }
}
