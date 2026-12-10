import Anthropic from "@anthropic-ai/sdk";
import { auth, clerkClient } from "@clerk/nextjs/server";

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// プランごとの1日の上限
const LIMITS: Record<string, number> = { free: 50, paid: 500 };

const today = () =>
  new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Tokyo" });

const SYSTEM = `あなたは、コード作成・会話・文章作成が得意なAIアシスタントです。
- 日本語で、親しみやすく丁寧に答える
- コードは動くものを示し、要点を短く説明する
- 文章作成では、相手の目的と読み手に合わせて書く`;

export async function POST(req: Request) {
  const { userId } = await auth();
  if (!userId) return new Response("ログインが必要です", { status: 401 });

  const clerk = await clerkClient();
  const user = await clerk.users.getUser(userId);
  const meta = user.privateMetadata as {
    plan?: string; limit?: number; usage?: { date: string; count: number };
  };
  const limit = meta.limit ?? LIMITS[meta.plan ?? "free"] ?? 50;
  const used = meta.usage?.date === today() ? meta.usage.count : 0;

  if (used >= limit) {
    return new Response(`本日の上限（${limit}回）に達しました。明日またご利用ください。`, { status: 429 });
  }
  await clerk.users.updateUserMetadata(userId, {
    privateMetadata: { usage: { date: today(), count: used + 1 } },
  });

  const { messages } = await req.json();

  const stream = client.messages.stream({
    model: "claude-sonnet-5-5",
    max_tokens: 2000,
    system: SYSTEM,
    messages,
  });

  const encoder = new TextEncoder();
  const body = new ReadableStream({
    async start(controller) {
      for await (const ev of stream) {
        if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") {
          controller.enqueue(encoder.encode(ev.delta.text));
        }
      }
      controller.close();
    },
  });

  return new Response(body, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
}
