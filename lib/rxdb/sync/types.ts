import type { SupabaseClient } from "@supabase/supabase-js";
import type { RxCollection, WithDeleted } from "rxdb";
import type { ClassifiedError } from "./errors";

/** Tables replicated per match; pushes and pending changes only concern these. */
export const MATCH_COLLECTIONS = ["matches", "sets", "player_stats", "score_points", "events"] as const;
export type MatchCollectionName = (typeof MATCH_COLLECTIONS)[number];

/** Tables that are only pulled (edited online through the API layer). */
export const REFERENCE_COLLECTIONS = [
  "championships",
  "seasons",
  "match_formats",
  "clubs",
  "teams",
  "club_members",
  "team_members",
] as const;
export type ReferenceCollectionName = (typeof REFERENCE_COLLECTIONS)[number];

/** Pull checkpoint: the server-only `_modified` column, then the id. */
export type SupabaseCheckpoint = { id: string; modified: string };

/** What the sync layer needs to know about the signed-in user. */
export interface SyncUser {
  id: string;
  teamIds: string[];
  clubIds: string[];
}

/** What the push handler does with one row before sending it. */
export type GateDecision =
  | { kind: "send" }
  | { kind: "wait"; reason: "claim" | "parents" }
  | { kind: "reject"; error: ClassifiedError };

export interface PushGate {
  check(doc: WithDeleted<any>): Promise<GateDecision>;
  /** Called with the rows of a batch before the first one is checked. */
  follow?(docs: WithDeleted<any>[]): Promise<RowFollower>;
}

/**
 * Whether a row that was allowed to leave still has to, asked last of all before each request that writes it: an answer
 * may have been slow, or the tab asleep. "given-up": this version isn't this device's any more, a person chose so,
 * or the server refused it and a person is to choose.
 * "copy": nothing of it is unsent, it is the server's own (its download was cut).
 * "wait": the replication was stopped, or nothing tells yet.
 */
export type RowFollower = (doc: WithDeleted<any>) => Promise<"send" | "copy" | "wait" | "given-up">;

export interface PushReporter {
  rejected(doc: WithDeleted<any>, error: ClassifiedError, opts: { neverUploaded: boolean }): Promise<void>;
  /** This version was refused for good, or given up: the server doesn't have it, whatever `sent$` says of it next. */
  notSent?(doc: WithDeleted<any>): void;
  /** The server refused a row because another device scores the match. The row waits, and is sent again if it doesn't. */
  otherScorer(): Promise<void>;
  /** The server couldn't be reached, or there is no session to reach it with: nobody can tell who scores the match. */
  unreachable(): Promise<void>;
  /** Called for failures that count towards MAX_TEMPORARY_ATTEMPTS; returns the attempts so far. */
  temporaryFailure(doc: WithDeleted<any>, error: ClassifiedError): Promise<number>;
  neverUploaded(docId: string): Promise<boolean>;
  /**
   * Whether this device created the row and the server never accepted it (a pending or rejected insert).
   * Otherwise an insert is a copy an older version left on the device (the upgrade's rescue).
   */
  createdHere(docId: string): Promise<boolean>;
}

export interface SupabaseReplicationOptions {
  replicationIdentifier: string;
  collection: RxCollection<any>;
  client: SupabaseClient<any>;
  tableName: string;
  /** Sent as x-device-id on every request (match tables). */
  deviceId?: string;
  /** Whose rows are pushed: never with another account's session. */
  userId?: string;
  live?: boolean;
  retryTime?: number;
  waitForLeadership?: boolean;
  autoStart?: boolean;
  /** Run in the tab that replicates, once it is the one, just before the replication starts. */
  beforeStart?(): Promise<void>;
  pull?: {
    batchSize?: number;
    queryBuilder?: (query: any) => any;
    /** Called with rows read and not stored yet: a throw keeps them out, and they are read again after `retryTime`. */
    gate?: (rows: Record<string, any>[]) => Promise<void>;
    /** Which of these rows the server refused a version of, for good: they only change through the person. */
    refused?: (ids: string[]) => Promise<Set<string>>;
  };
  push?: {
    batchSize?: number;
    modifier?: (doc: WithDeleted<any>) => WithDeleted<any> | null;
    gate?: PushGate;
    reporter?: PushReporter;
  };
}
