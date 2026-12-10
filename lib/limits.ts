import { clerkClient } from "@clerk/nextjs/server";

export const PLAN_LIMITS = { free: 50, paid: 500 } as const;
export type Plan = keyof typeof PLAN_LIMITS;

type Meta = { plan?: Plan; limit?: number; usage?: { date: string; count: number } };

const today = () =>
  new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Tokyo" });

export async function checkAndCount(userId: string) {
  const client = await clerkClient();
  const user = await client.users.getUser(userId);
  const meta = user.privateMetadata as Meta;
  const plan = meta.plan ?? "free";
  const limit = meta.limit ?? PLAN_LIMITS[plan];
  const used = meta.usage?.date === today() ? meta.usage.count : 0;

  if (used >= limit) return { ok: false as const, limit };

  await client.users.updateUserMetadata(userId, {
    privateMetadata: { usage: { date: today(), count: used + 1 } },
  });
  return { ok: true as const, limit, remaining: limit - used - 1 };
}
