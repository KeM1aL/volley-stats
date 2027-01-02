import { SupabaseClient } from '@supabase/supabase-js';
import { RxCollection, RxJsonSchema, RxDocumentData, WithDeleted } from 'rxdb';

export const POSTGRES_INSERT_CONFLICT_CODE = "23505";

/**
 * Whether requests go out with the person's session: without one supabase-js sends the anon key, and another tab may have
 * changed it for someone else's.
 */
export async function hasSession(client: SupabaseClient<any>, userId?: string | null): Promise<boolean> {
    // Clients without `auth` (test fakes) count as signed in.
    if (!client.auth) return true;
    const { data } = await client.auth.getSession();
    return !!data.session && (!userId || (data.session.user?.id ?? userId) === userId);
}

/** How many times in a row a small read is asked again at once. */
const READS_AGAIN = 2;

/**
 * A small read that failed is asked again at once: with a bad connection, a row waiting for several answers would
 * otherwise wait for the next retry each time one of them gets lost. `isFinal`: an answer, not a failure to get one.
 */
export async function insist<T>(read: () => Promise<T>, isFinal: (error: unknown) => boolean = () => false): Promise<T> {
    for (let left = READS_AGAIN; ; left--) {
        try {
            return await read();
        } catch (error) {
            if (left === 0 || isFinal(error)) throw error;
        }
    }
}

export function addDocEqualityToQuery<RxDocType>(
    jsonSchema: RxJsonSchema<RxDocumentData<RxDocType>>,
    deletedField: string,
    modifiedField: string,
    doc: WithDeleted<RxDocType>,
    query: any
) {
    const ignoreKeys = new Set([
        modifiedField,
        deletedField,
        '_meta',
        '_attachments',
        '_rev',
        'created_at'
    ]);

    for (const key of Object.keys(doc)) {
        if (
            ignoreKeys.has(key)
        ) {
            continue;
        }

        const v = (doc as any)[key];
        const type = typeof v;

        if (type === "string" || type === "number") {
            query = query.eq(key, v);
        } else if (type === "boolean" || v === null) {
            query = query.is(key, v);
        } else if (type === 'undefined') {
            query = query.is(key, null);
        }
        // Objects and arrays (lineups, player lists) can't be compared in a PostgREST filter:
        // they are left out of the equality check, on purpose.
    }

    const schemaProps: Record<string, any> = jsonSchema.properties;
    for (const key of Object.keys(schemaProps)) {
        if (
            ignoreKeys.has(key) ||
            Object.hasOwn(doc, key)
        ) {
            continue;
        }
        query = query.is(key, null);
    }

    query = query.eq(deletedField, doc._deleted);
    if (schemaProps[modifiedField]) {
        query = query.eq(modifiedField, (doc as any)[modifiedField]);
    }


    return query;
}

/** The local schema refuses null in this field: an old row without it has null on the server, and is stored without it. */
const refusesNull = (property: unknown): boolean => {
  const type = (property as { type?: string | readonly string[] } | undefined)?.type;
  return type !== undefined && !(typeof type === "string" ? type === "null" : type.includes("null"));
};

/**
 * Keeps only the fields the local RxDB schema defines (plus `_deleted`).
 * RxDB rejects documents with unknown fields, so a column added on the server
 * (or a server-only column such as `_modified`) must never reach the local
 * database.
 */
export function pickSchemaFields<T extends Record<string, unknown>>(
  row: T,
  schemaProperties: Record<string, unknown>
): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(row)) {
    if (row[key] === null && refusesNull(schemaProperties[key])) continue;
    if (key === "_deleted" || Object.hasOwn(schemaProperties, key)) out[key] = row[key];
  }
  return out as Partial<T>;
}

/** A server row in the shape the replications store. */
export function toLocalRow(collection: RxCollection<any>, row: Record<string, unknown>): WithDeleted<any> {
  const properties = collection.schema.jsonSchema.properties as Record<string, unknown>;
  return { ...pickSchemaFields(row, properties), _deleted: !!row._deleted } as WithDeleted<any>;
}
