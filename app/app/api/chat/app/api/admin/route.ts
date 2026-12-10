import { auth, clerkClient } from "@clerk/nextjs/server";
import { timingSafeEqual } from "crypto";

function passwordOk(req: Request) {
  const expected = process.env.ADMIN_PASSWORD;
  const given = req.headers.get("x-admin-password") ?? "";
  if (!expected || given.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

async function guard(req: Request) {
  const { userId } = await auth();
  if (!userId) return new Response("ログインが必要です", { status: 401 });
  if (!passwordOk(req)) return new Response("パスワードが違います", { status: 403 });
  return null;
}

export async function GET(req: Request) {
  const denied = await guard(req);
  if (denied) return denied;
  const client = await clerkClient();
  const { data } = await client.users.getUserList({ limit: 100, orderBy: "-created_at" });
  const users = data.map((u) => {
    const m = u.privateMetadata as { plan?: string; limit?: number; usage?: { date: string; count: number } };
    return {
      id: u.id,
      email: u.emailAddresses[0]?.emailAddress ?? "(なし)",
      plan: m.plan ?? "free",
      limit: m.limit ?? null,
      usedToday: m.usage?.count ?? 0,
    };
  });
  return Response.json({ users });
}

export async function POST(req: Request) {
  const denied = await guard(req);
  if (denied) return denied;
  const { id, plan, limit } = await req.json();
  if (plan !== "free" && plan !== "paid") return new Response("不正なプラン", { status: 400 });
  const client = await clerkClient();
  await client.users.updateUserMetadata(id, {
    privateMetadata: { plan, limit: limit === "" || limit == null ? null : Number(limit) },
  });
  return Response.json({ ok: true });
}
