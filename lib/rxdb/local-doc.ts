import type { LocalDatabase } from "./collections";

/**
 * Changes a local document of the database, shared by every tab, made of `empty` when it doesn't exist yet. Nothing is
 * written when `change` returns what it was given: every write wakes what watches the document.
 */
export async function modifyLocal<T extends object>(db: LocalDatabase, id: string, empty: T, change: (data: T) => T): Promise<void> {
  let doc = await db.getLocal<T>(id);
  if (!doc) {
    try {
      // insertLocal, not upsertLocal: upsert overwrites a document another tab just created.
      await db.insertLocal<T>(id, change(empty));
      return;
    } catch (err) {
      if ((err as { status?: number })?.status !== 409) throw err;
      doc = await db.getLocal<T>(id);
      if (!doc) throw err;
    }
  }
  const current = doc.toJSON().data as T;
  if (change(current) === current) return;
  await doc.incrementalModify((data: T) => change({ ...data }));
}
