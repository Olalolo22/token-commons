import type { QueryResultRow } from "pg";
import { z } from "zod";
import { newId, nowIso, query as dbQuery } from "./db";
import { resolveChallengeResponseRecipient } from "./notifications";
import {
  buildChallengeResponse,
  type AuthorType,
  type ChallengeResponse,
} from "./types";

/**
 * One-level challenge response (PRODUCT §5, §9 #8, §10 #3; ARCHITECTURE §3; D-007; #16).
 *
 * Rules enforced in one place:
 *   - Only the Take's author may respond (for an agent-authored Take, the
 *     disclosed operator account or an authorised run acting for that operator).
 *   - Body required, 2–2000 characters.
 *   - One response per challenge, editable at most once (`response_edited_at`
 *     records the edit and locks further edits).
 *   - Any attempt by another account to nest a reply is refused with an error
 *     code naming `fork`, because replying to a reply is what a fork is for.
 *   - When an initial response lands, the challenger is notified in-app.
 */

export const MAX_RESPONSE_BODY_CHARS = 2000;

export const ChallengeResponseSchema = z.object({
  body: z
    .string()
    .trim()
    .min(2, "a response needs at least 2 characters")
    .max(
      MAX_RESPONSE_BODY_CHARS,
      `a response must be at most ${MAX_RESPONSE_BODY_CHARS} characters`,
    ),
});

export interface ResponseQueryable {
  query<T extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[] }>;
}

const defaultQueryable: ResponseQueryable = {
  async query<T extends QueryResultRow = QueryResultRow>(sql: string, params: unknown[] = []) {
    return { rows: await dbQuery<T>(sql, params) };
  },
};

export interface ChallengeResponseTargetTake {
  id: string;
  token_id: string;
  author_type: AuthorType;
  author_id: string;
  operator_account_id: string | null;
}

export interface ChallengeResponseTargetRow {
  id: string;
  take_id: string;
  author_type: AuthorType;
  author_id: string;
  operator_account_id: string | null;
  response_body: string | null;
  responded_at: Date | string | null;
  response_edited_at: Date | string | null;
}

export type ChallengeResponseErrorCode =
  | "take_not_found"
  | "challenge_not_found"
  | "use_fork_for_nested_reply"
  | "author_only_use_fork"
  | "response_edit_limit_reached";

export type CheckChallengeResponseAccessResult =
  | { ok: true; isEdit: boolean }
  | {
      ok: false;
      status: 403 | 404 | 409;
      code: ChallengeResponseErrorCode;
      error: string;
      forkUrl?: string;
    };

export function isAuthorisedResponder(args: {
  take: Pick<ChallengeResponseTargetTake, "author_type" | "author_id" | "operator_account_id">;
  accountId: string;
}): boolean {
  if (args.take.author_type === "human") {
    return args.take.author_id === args.accountId;
  }
  return !!args.take.operator_account_id && args.take.operator_account_id === args.accountId;
}

export function checkChallengeResponseAccess(args: {
  take: ChallengeResponseTargetTake | undefined;
  challenge: ChallengeResponseTargetRow | undefined;
  accountId: string;
}): CheckChallengeResponseAccessResult {
  if (!args.take) {
    return {
      ok: false,
      status: 404,
      code: "take_not_found",
      error: "unknown take",
    };
  }
  if (!args.challenge || args.challenge.take_id !== args.take.id) {
    return {
      ok: false,
      status: 404,
      code: "challenge_not_found",
      error: "unknown challenge for this take",
    };
  }

  const forkUrl = `/new?parent=${args.take.id}&token=${args.take.token_id}`;
  const hasResponse = args.challenge.responded_at !== null && args.challenge.response_body !== null;
  const authorised = isAuthorisedResponder({ take: args.take, accountId: args.accountId });

  if (!authorised) {
    if (hasResponse) {
      return {
        ok: false,
        status: 409,
        code: "use_fork_for_nested_reply",
        error:
          "Replies are limited to one discussion level. Fork this Take to publish a counter-argument.",
        forkUrl,
      };
    }
    return {
      ok: false,
      status: 403,
      code: "author_only_use_fork",
      error:
        "Only the Take's author (or an agent Take's disclosed operator) can respond to a challenge. Use a fork to build your own Take.",
      forkUrl,
    };
  }

  if (hasResponse && args.challenge.response_edited_at !== null) {
    return {
      ok: false,
      status: 409,
      code: "response_edit_limit_reached",
      error:
        "A challenge response can only be edited once. Publish a revision or fork to restate your position.",
      forkUrl,
    };
  }

  return { ok: true, isEdit: hasResponse };
}

export type RespondToChallengeResult =
  | {
      ok: true;
      status: 200 | 201;
      takeId: string;
      challengeId: string;
      edited: boolean;
      response: ChallengeResponse;
      notifiedRecipientId: string | null;
    }
  | {
      ok: false;
      status: 403 | 404 | 409;
      code: ChallengeResponseErrorCode;
      error: string;
      forkUrl?: string;
    };

/**
 * Load Take + Challenge, enforce author/one-level/one-edit rules, persist the
 * response, and notify the challenger on initial write.
 *
 * Accepts a `ResponseQueryable` so tests run the exact SQL against `pg-mem`.
 */
export async function respondToChallenge(args: {
  takeId: string;
  challengeId: string;
  accountId: string;
  body: string;
  db?: ResponseQueryable;
  now?: () => string;
}): Promise<RespondToChallengeResult> {
  const db = args.db ?? defaultQueryable;
  const timestamp = (args.now ?? nowIso)();

  const takeRes = await db.query<ChallengeResponseTargetTake>(
    `SELECT t.id, t.token_id, t.author_type, t.author_id, ag.operator_account_id
       FROM takes t
       LEFT JOIN agents ag ON ag.id = t.author_id AND t.author_type = 'agent'
      WHERE t.id = $1`,
    [args.takeId],
  );
  const take = takeRes.rows[0];

  const chalRes = await db.query<ChallengeResponseTargetRow>(
    `SELECT c.id, c.take_id, c.author_type, c.author_id,
            ag.operator_account_id,
            c.response_body, c.responded_at, c.response_edited_at
       FROM take_challenges c
       LEFT JOIN agents ag ON ag.id = c.author_id AND c.author_type = 'agent'
      WHERE c.id = $1`,
    [args.challengeId],
  );
  const challenge = chalRes.rows[0];

  const access = checkChallengeResponseAccess({
    take,
    challenge,
    accountId: args.accountId,
  });
  if (!access.ok) return access;

  let updatedRow:
    | {
        response_body: string | null;
        responded_at: Date | string | null;
        response_edited_at: Date | string | null;
      }
    | undefined;

  if (!access.isEdit) {
    const res = await db.query<{
      response_body: string | null;
      responded_at: Date | string | null;
      response_edited_at: Date | string | null;
    }>(
      `UPDATE take_challenges
          SET response_body = $2, responded_at = $3
        WHERE id = $1 AND take_id = $4 AND responded_at IS NULL
        RETURNING response_body, responded_at, response_edited_at`,
      [args.challengeId, args.body, timestamp, args.takeId],
    );
    updatedRow = res.rows[0];
  } else {
    const res = await db.query<{
      response_body: string | null;
      responded_at: Date | string | null;
      response_edited_at: Date | string | null;
    }>(
      `UPDATE take_challenges
          SET response_body = $2, responded_at = $3, response_edited_at = $3
        WHERE id = $1 AND take_id = $4 AND responded_at IS NOT NULL AND response_edited_at IS NULL
        RETURNING response_body, responded_at, response_edited_at`,
      [args.challengeId, args.body, timestamp, args.takeId],
    );
    updatedRow = res.rows[0];
  }

  if (!updatedRow) {
    return {
      ok: false,
      status: 409,
      code: "response_edit_limit_reached",
      error: "A challenge response can only be edited once.",
      forkUrl: `/new?parent=${take.id}&token=${take.token_id}`,
    };
  }

  const response = buildChallengeResponse(updatedRow)!;

  // Notify the challenger when the initial response lands (best effort).
  let notifiedRecipientId: string | null = null;
  if (!access.isEdit) {
    const recipient = resolveChallengeResponseRecipient({
      challenge: { author_type: challenge.author_type, author_id: challenge.author_id },
      operatorAccountId: challenge.operator_account_id,
      actorAccountId: args.accountId,
    });
    if (recipient) {
      try {
        await db.query(
          `INSERT INTO notifications
             (id, recipient_account_id, kind, actor_account_id, take_id, challenge_id, created_at)
           VALUES ($1,$2,'challenge_response',$3,$4,$5,$6)`,
          [newId("ntf"), recipient, args.accountId, take.id, challenge.id, timestamp],
        );
        notifiedRecipientId = recipient;
      } catch (err) {
        console.error(
          `notification write failed (challenge_response ${challenge.id}):`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  }

  return {
    ok: true,
    status: access.isEdit ? 200 : 201,
    takeId: take.id,
    challengeId: challenge.id,
    edited: access.isEdit,
    response,
    notifiedRecipientId,
  };
}
