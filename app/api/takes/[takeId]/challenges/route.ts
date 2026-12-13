import { NextRequest, NextResponse } from "next/server";
import { currentAccountId } from "@/lib/session";
import { createChallenge, getSnapshot, getTake, listChallenges } from "@/lib/repo";
import { validateChallengeInput } from "@/lib/challenge-evidence";
import { notifyChallengeCreated } from "@/lib/notifications";

export const dynamic = "force-dynamic";

/**
 * A challenge is a one-level objection attached to a Take. It is a comment with
 * a specific job: disagree with the reasoning, and say why — optionally backed
 * by up to 6 structured evidence references (`evidenceRefs`, #17).
 *
 * It is deliberately *not* a fork. A fork is a separate Take with its own
 * author, baseline, horizon and evaluation. A challenge leaves the original
 * Take untouched, which is exactly what makes the record comparable.
 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ takeId: string }> }) {
  const { takeId } = await ctx.params;

  const take = await getTake(takeId);
  if (!take) return NextResponse.json({ error: "unknown take" }, { status: 404 });

  const raw = req.headers.get("content-type") ?? "";
  let payload: unknown;
  if (raw.includes("application/json")) {
    try {
      payload = await req.json();
    } catch {
      return NextResponse.json({ error: "invalid json" }, { status: 400 });
    }
  } else {
    try {
      const form = await req.formData();
      const v = form.get("body");
      const rawRefs = form.get("evidenceRefs");
      let evidenceRefs: unknown = [];
      if (typeof rawRefs === "string" && rawRefs.trim().length > 0) {
        try {
          evidenceRefs = JSON.parse(rawRefs);
        } catch {
          return NextResponse.json({ error: "invalid evidenceRefs json" }, { status: 400 });
        }
      }
      payload = { body: typeof v === "string" ? v : null, evidenceRefs };
    } catch {
      return NextResponse.json({ error: "invalid form body" }, { status: 400 });
    }
  }

  const checked = await validateChallengeInput({
    payload,
    lookupSnapshot: (id) => getSnapshot(id),
  });
  if (!checked.ok) {
    return NextResponse.json(
      { error: checked.error, code: checked.code },
      { status: 400 },
    );
  }

  const accountId = await currentAccountId();
  if (!accountId) {
    return NextResponse.json({ error: "sign in with a Solana wallet first" }, { status: 401 });
  }

  const id = await createChallenge({
    takeId,
    authorType: "human",
    authorId: accountId,
    body: checked.body,
    evidenceRefs: checked.evidenceRefs,
  });

  // The challenge is committed; telling the author is best effort and can never
  // turn their challenge into a failure.
  await notifyChallengeCreated({
    take: { id: take.id, author_type: take.author_type, author_id: take.author_id },
    challengeId: id,
    actorAccountId: accountId,
  });

  if (raw.includes("application/json")) {
    return NextResponse.json(
      { ok: true, challengeId: id, takeId, evidenceRefs: checked.evidenceRefs },
      { status: 201 },
    );
  }
  return NextResponse.redirect(new URL(`/take/${takeId}`, req.url), { status: 303 });
}

export async function GET(_req: NextRequest, ctx: { params: Promise<{ takeId: string }> }) {
  const { takeId } = await ctx.params;
  const [take, challenges] = await Promise.all([getTake(takeId), listChallenges(takeId)]);
  return NextResponse.json({
    challenges,
    take: take
      ? {
          id: take.id,
          title: take.title,
          stance: take.stance,
          author_type: take.author_type,
          author_id: take.author_id,
          author_name: take.author_name,
          agent_name: take.agent_name,
        }
      : null,
  });
}
