export class AiNoteService {
  private static noteWriteLocks = new Map<string, Promise<void>>();

  public static async resolveParentItem(
    item: Zotero.Item,
  ): Promise<Zotero.Item | null> {
    const rawItem = item as any;
    if (rawItem.isAttachment?.() || rawItem.isNote?.()) {
      const parentId = rawItem.parentItemID || rawItem.parentID;
      return parentId
        ? ((await Zotero.Items.getAsync(parentId)) as Zotero.Item)
        : null;
    }
    return item;
  }

  public static async withNoteWriteLock<T>(
    parentItem: Zotero.Item,
    scope: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const key = `${parentItem.libraryID || 0}:${parentItem.id}:${scope}`;
    const previous = this.noteWriteLocks.get(key) || Promise.resolve();
    let releaseCurrent!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    const chained = previous.catch(() => undefined).then(() => current);
    this.noteWriteLocks.set(key, chained);

    await previous.catch(() => undefined);
    try {
      return await work();
    } finally {
      releaseCurrent();
      if (this.noteWriteLocks.get(key) === chained) {
        this.noteWriteLocks.delete(key);
      }
    }
  }
}

export default AiNoteService;
