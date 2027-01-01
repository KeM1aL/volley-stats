import { normalizeMangoQuery, prepareQuery, type RxCollection, type RxDocumentData } from "rxdb";

/**
 * The rows of a collection as they are stored. `collection.find()` answers from RxDB's query cache, which learns of
 * another tab's writes a moment later; it can't return removed rows (`deleted`) either.
 */
export async function storedRows<T>(
  collection: RxCollection<T>,
  selector: Partial<Record<keyof T, string | { $in: string[] }>>,
  { deleted = false }: { deleted?: boolean } = {}
): Promise<RxDocumentData<T>[]> {
  const schema = collection.schema.jsonSchema;
  // `_deleted` leads every index RxDB builds: without it in the selector, the whole table would be read.
  const query = normalizeMangoQuery(schema, { selector: { ...selector, _deleted: { $eq: deleted } } as any });
  return (await collection.storageInstance.query(prepareQuery(schema, query))).documents;
}
