import { NextRequest, NextResponse } from "next/server";
import { evaluateTake } from "@/lib/evaluate";
import { getTake } from "@/lib/repo";

export const dynamic = "force-dynamic";

/**
 * Run a Take's declared outcome evaluation.
 *
 * The verdict logic lives in `lib/evaluate.ts` — this handler only resolves the
 * take, runs it, and answers in the shape the caller asked for. It deliberately
 * does not decide anything itself: no threshold, no comparison, no policy.
 *
 * Accepts either a JSON body ({ takeId }) or a form post (takeId), because the
 * Take page submits a plain <form> and agents will call it with JSON.
 */
export async function POST(req: NextRequest) {
  const contentType = req.headers.get("content-type") ?? "";
  const wantsJson = contentType.includes("application/json");

  let takeId: string | null = null;
  if (wantsJson) {
    try {
      const body = (await req.json()) as { takeId?: unknown };
      takeId = typeof body?.takeId === "string" ? body.takeId : null;
    } catch {
      return NextResponse.json({ error: "invalid json" }, { status: 400 });
    }
  } else {
    try {
      const form = await req.formData();
      const raw = form.get("takeId");
      takeId = typeof raw === "string" ? raw : null;
    } catch {
      return NextResponse.json({ error: "invalid form body" }, { status: 400 });
    }
  }

  if (!takeId) return NextResponse.json({ error: "takeId is required" }, { status: 400 });

  const take = await getTake(takeId);
  if (!take) return NextResponse.json({ error: "unknown take" }, { status: 404 });

  const summary = await evaluateTake(takeId);

  // A forecast that does not compile into a predicate (no threshold, or a
  // `between` with a missing or inverted bound) is a rejected request, not a
  // scored outcome: nothing was compared, so answer 422 with the reason.
  if (summary.rejected) {
    return NextResponse.json({ ok: false, ...summary }, { status: 422 });
  }

  if (wantsJson) return NextResponse.json({ ok: true, ...summary });

  return NextResponse.redirect(new URL(`/take/${takeId}`, req.url), { status: 303 });
}
