import type { QueryResultRow } from "pg";
import { query as dbQuery } from "./db";
import { MAX_TAKE_EVENT_LINKS } from "./take-input";
import type {
  EventLinkRelationship,
  LinkedTokenEvent,
  TakeEventLinkInput,
  TokenEvent,
} from "./types";

/**
 * Take-to-event links (ARCHITECTURE §3 `take_event_links`; D-012; PRODUCT §8; #18).
 *
 * One event may inform many Takes, and one Take may reference up to 8 events.
 * Every linked event must exist in `token_events` and belong to the SAME token
 * as the Take — cross-token links are refused so fact→interpretation edges stay
 * honest.
 */

export interface EventLinksQueryable {
  query<T extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[] }>;
}

const defaultQueryable: EventLinksQueryable = {
  async query<T extends QueryResultRow = QueryResultRow>(sql: string, params: unknown[] = []) {
    return { rows: await dbQuery<T>(sql, params) };
  },
};

function inPlaceholders(count: number, start = 1): string {
  return Array.from({ length: count }, (_, i) => `$${start + i}`).join(", ");
}

function toIsoOrNull(v: Date | string | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  return v;
}

function toIsoRequired(v: Date | string): string {
  return v instanceof Date ? v.toISOString() : v;
}

export async function getEventsByIds(
  ids: string[],
  db: EventLinksQueryable = defaultQueryable,
): Promise<TokenEvent[]> {
  if (ids.length === 0) return [];
  const ph = inPlaceholders(ids.length);
  const res = await db.query<TokenEvent>(
    `SELECT * FROM token_events WHERE id IN (${ph})`,
    ids,
  );
  return res.rows.map((e) => ({
    ...e,
    occurred_at: toIsoOrNull(e.occurred_at as unknown as Date | string | null),
    published_at: toIsoOrNull(e.published_at as unknown as Date | string | null),
    retrieved_at: toIsoRequired(e.retrieved_at as unknown as Date | string),
    is_demo: Boolean(e.is_demo),
  }));
}

export type ValidateEventLinksResult =
  | { ok: true; links: TakeEventLinkInput[] }
  | {
      ok: false;
      status: 400 | 404;
      code:
        | "too_many_event_links"
        | "duplicate_event_link"
        | "event_not_found"
        | "cross_token_event_link";
      error: string;
    };

/**
 * Validate `eventLinks` for a Take being created on `tokenId`.
 *
 * Checks cap (<= 8), uniqueness per Take, existence in `token_events`, and
 * same-token ownership.
 */
export async function validateTakeEventLinks(args: {
  tokenId: string;
  eventLinks: TakeEventLinkInput[];
  db?: EventLinksQueryable;
}): Promise<ValidateEventLinksResult> {
  const links = args.eventLinks;
  if (links.length === 0) return { ok: true, links: [] };

  if (links.length > MAX_TAKE_EVENT_LINKS) {
    return {
      ok: false,
      status: 400,
      code: "too_many_event_links",
      error: `at most ${MAX_TAKE_EVENT_LINKS} linked events are allowed per Take`,
    };
  }

  const seen = new Set<string>();
  const ids: string[] = [];
  for (const link of links) {
    if (seen.has(link.eventId)) {
      return {
        ok: false,
        status: 400,
        code: "duplicate_event_link",
        error: `event '${link.eventId}' is linked more than once on the same Take`,
      };
    }
    seen.add(link.eventId);
    ids.push(link.eventId);
  }

  const found = await getEventsByIds(ids, args.db ?? defaultQueryable);
  const byId = new Map(found.map((e) => [e.id, e]));

  for (const link of links) {
    const event = byId.get(link.eventId);
    if (!event) {
      return {
        ok: false,
        status: 404,
        code: "event_not_found",
        error: `event '${link.eventId}' was not found`,
      };
    }
    if (event.token_id !== args.tokenId) {
      return {
        ok: false,
        status: 400,
        code: "cross_token_event_link",
        error: `event '${link.eventId}' belongs to a different token and cannot be linked to this Take`,
      };
    }
  }

  return { ok: true, links };
}

interface LinkedEventRow extends TokenEvent {
  link_take_id: string;
  link_relationship: EventLinkRelationship;
  link_created_at: Date | string;
}

/**
 * Batch-load linked events (with relationship and full event provenance) for a
 * list of Take ids. Works identically in PostgreSQL and pg-mem.
 */
export async function listLinkedEventsForTakes(
  takeIds: string[],
  db: EventLinksQueryable = defaultQueryable,
): Promise<Map<string, LinkedTokenEvent[]>> {
  const out = new Map<string, LinkedTokenEvent[]>();
  if (takeIds.length === 0) return out;
  const ph = inPlaceholders(takeIds.length);
  const res = await db.query<LinkedEventRow>(
    `SELECT e.*,
            l.take_id AS link_take_id,
            l.relationship AS link_relationship,
            l.created_at AS link_created_at
       FROM take_event_links l
       JOIN token_events e ON e.id = l.event_id
      WHERE l.take_id IN (${ph})
      ORDER BY l.created_at ASC, e.id ASC`,
    takeIds,
  );

  for (const row of res.rows) {
    const event: TokenEvent = {
      id: row.id,
      token_id: row.token_id,
      event_type: row.event_type,
      title: row.title,
      summary: row.summary,
      source_provider: row.source_provider,
      source_ref: row.source_ref,
      source_url: row.source_url,
      occurred_at: toIsoOrNull(row.occurred_at as unknown as Date | string | null),
      published_at: toIsoOrNull(row.published_at as unknown as Date | string | null),
      retrieved_at: toIsoRequired(row.retrieved_at as unknown as Date | string),
      payload_json: row.payload_json,
      is_demo: Boolean(row.is_demo),
    };
    const list = out.get(row.link_take_id) ?? [];
    list.push({
      event,
      relationship: row.link_relationship,
      linkedAt: toIsoRequired(row.link_created_at),
    });
    out.set(row.link_take_id, list);
  }

  return out;
}

export async function listLinkedEventsForTake(
  takeId: string,
  db: EventLinksQueryable = defaultQueryable,
): Promise<LinkedTokenEvent[]> {
  const map = await listLinkedEventsForTakes([takeId], db);
  return map.get(takeId) ?? [];
}
