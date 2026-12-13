import { execute, newId, nowIso, query, queryOne } from "./db";

/**
 * Notifications for challenges and forks (PRODUCT §9).
 *
 * These are the two events an author cannot see happen: someone objected to
 * their Take, or built a competing Take from it. The indication stays in the
 * product — no email, no push, no outbound webhook.
 *
 * Writing one is best effort. The challenge or fork is the record that matters,
 * so a failed insert is logged and dropped rather than failing the action.
 */

export type NotificationKind = "challenge" | "fork" | "challenge_response";

/** The fields of a Take that decide who, if anyone, should hear about it. */
export interface NotifiableAuthor {
  id: string;
  author_type: "human" | "agent";
  author_id: string;
}

export interface NotificationRow {
  id: string;
  recipient_account_id: string;
  kind: NotificationKind;
  actor_account_id: string | null;
  take_id: string;
  challenge_id: string | null;
  read_at: string | null;
  created_at: string;
}

export interface NotificationItem extends NotificationRow {
  take_title: string;
  token_symbol: string;
  token_network: string;
  token_address: string;
  actor_name: string | null;
}

/**
 * The recipient of a notification, or null when there is nobody to tell.
 *
 * A human-authored Take notifies its author. An agent-authored Take notifies
 * the operator disclosed as accountable for it (§11) — the agent itself holds no
 * account and no way to read. Nobody is notified about their own action.
 */
export function resolveNotificationRecipient(args: {
  take: Pick<NotifiableAuthor, "author_type" | "author_id">;
  operatorAccountId: string | null;
  actorAccountId: string;
}): string | null {
  const owner =
    args.take.author_type === "human" ? args.take.author_id : args.operatorAccountId;
  if (!owner) return null;
  if (owner === args.actorAccountId) return null;
  return owner;
}

/**
 * The recipient when a Take author responds to a challenge (#16): the
 * challenger (or the disclosed operator of an agent challenger), never the
 * actor themselves.
 */
export function resolveChallengeResponseRecipient(args: {
  challenge: Pick<NotifiableAuthor, "author_type" | "author_id">;
  operatorAccountId: string | null;
  actorAccountId: string;
}): string | null {
  const owner =
    args.challenge.author_type === "human" ? args.challenge.author_id : args.operatorAccountId;
  if (!owner) return null;
  if (owner === args.actorAccountId) return null;
  return owner;
}

async function recipientForTake(
  take: Pick<NotifiableAuthor, "author_type" | "author_id">,
  actorAccountId: string,
): Promise<string | null> {
  let operatorAccountId: string | null = null;
  if (take.author_type === "agent") {
    const row = await queryOne<{ operator_account_id: string | null }>(
      "SELECT operator_account_id FROM agents WHERE id = $1",
      [take.author_id],
    );
    operatorAccountId = row?.operator_account_id ?? null;
  }
  return resolveNotificationRecipient({ take, operatorAccountId, actorAccountId });
}

async function write(args: {
  kind: NotificationKind;
  take: NotifiableAuthor;
  actorAccountId: string;
  challengeId: string | null;
  recordId: string;
}): Promise<void> {
  try {
    const recipient = await recipientForTake(args.take, args.actorAccountId);
    if (!recipient) return;
    await execute(
      `INSERT INTO notifications
         (id, recipient_account_id, kind, actor_account_id, take_id, challenge_id, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        newId("ntf"),
        recipient,
        args.kind,
        args.actorAccountId,
        args.take.id,
        args.challengeId,
        nowIso(),
      ],
    );
  } catch (err) {
    console.error(
      `notification write failed (${args.kind} ${args.recordId}):`,
      err instanceof Error ? err.message : String(err),
    );
  }
}

/** A challenge on `take`. Call after the challenge row exists. */
export async function notifyChallengeCreated(args: {
  take: NotifiableAuthor;
  challengeId: string;
  actorAccountId: string;
}): Promise<void> {
  await write({
    kind: "challenge",
    take: args.take,
    actorAccountId: args.actorAccountId,
    challengeId: args.challengeId,
    recordId: args.challengeId,
  });
}

/**
 * A fork of `parentTake`. The notification points at the parent — the Take the
 * recipient owns — where the fork is listed among its descendants.
 */
export async function notifyForkCreated(args: {
  parentTake: NotifiableAuthor;
  forkTakeId: string;
  actorAccountId: string;
}): Promise<void> {
  await write({
    kind: "fork",
    take: args.parentTake,
    actorAccountId: args.actorAccountId,
    challengeId: null,
    recordId: args.forkTakeId,
  });
}

/**
 * The Take author answered a challenge (#16). Notifies the challenger (best
 * effort so a notification failure never rolls back the saved response).
 */
export async function notifyChallengeResponded(args: {
  takeId: string;
  challenge: NotifiableAuthor;
  actorAccountId: string;
}): Promise<void> {
  try {
    let operatorAccountId: string | null = null;
    if (args.challenge.author_type === "agent") {
      const row = await queryOne<{ operator_account_id: string | null }>(
        "SELECT operator_account_id FROM agents WHERE id = $1",
        [args.challenge.author_id],
      );
      operatorAccountId = row?.operator_account_id ?? null;
    }
    const recipient = resolveChallengeResponseRecipient({
      challenge: args.challenge,
      operatorAccountId,
      actorAccountId: args.actorAccountId,
    });
    if (!recipient) return;
    await execute(
      `INSERT INTO notifications
         (id, recipient_account_id, kind, actor_account_id, take_id, challenge_id, created_at)
       VALUES ($1,$2,'challenge_response',$3,$4,$5,$6)`,
      [newId("ntf"), recipient, args.actorAccountId, args.takeId, args.challenge.id, nowIso()],
    );
  } catch (err) {
    console.error(
      `notification write failed (challenge_response ${args.challenge.id}):`,
      err instanceof Error ? err.message : String(err),
    );
  }
}

/** Recent notifications for one account, newest first. */
export async function listNotificationsFor(
  accountId: string,
  limit = 50,
): Promise<NotificationItem[]> {
  return query<NotificationItem>(
    `SELECT n.*,
            t.title  AS take_title,
            tok.symbol  AS token_symbol,
            tok.network AS token_network,
            tok.address AS token_address,
            COALESCE(acc.display_name,
                     (SELECT left(w.wallet_address, 4) || '…' || right(w.wallet_address, 4)
                        FROM wallet_identities w
                       WHERE w.account_id = n.actor_account_id
                       ORDER BY w.verified_at ASC LIMIT 1)) AS actor_name
     FROM notifications n
     JOIN takes t   ON t.id = n.take_id
     JOIN tokens tok ON tok.id = t.token_id
     LEFT JOIN accounts acc ON acc.id = n.actor_account_id
     WHERE n.recipient_account_id = $1
     ORDER BY n.created_at DESC
     LIMIT $2`,
    [accountId, limit],
  );
}

export async function unreadNotificationCount(accountId: string): Promise<number> {
  const row = await queryOne<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM notifications
      WHERE recipient_account_id = $1 AND read_at IS NULL`,
    [accountId],
  );
  return Number(row?.n ?? "0");
}

/**
 * Mark one notification read. Scoped to the recipient, so another account's id
 * is indistinguishable from a missing one. Idempotent: re-marking is a no-op.
 */
export async function markNotificationRead(
  accountId: string,
  notificationId: string,
): Promise<boolean> {
  const changed = await execute(
    `UPDATE notifications
        SET read_at = COALESCE(read_at, now())
      WHERE id = $1 AND recipient_account_id = $2`,
    [notificationId, accountId],
  );
  return changed > 0;
}
