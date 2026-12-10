#!/bin/bash
# このファイルを1回実行すると、全ファイルが作られます: bash setup.sh
set -e
mkdir -p "$(dirname 'package.json')"
cat > 'package.json' << 'END_OF_FILE_XYZ'
{
  "name": "ai-chat",
  "private": true,
  "scripts": { "dev": "next dev", "build": "next build", "start": "next start" },
  "dependencies": {
    "@anthropic-ai/sdk": "^0.40.0",
    "@clerk/nextjs": "^6.0.0",
    "next": "^15.0.0",
    "react": "^19.0.0",
    "react-dom": "^19.0.0"
  },
  "devDependencies": {
    "@types/node": "^22.0.0",
    "@types/react": "^19.0.0",
    "typescript": "^5.0.0"
  }
}
END_OF_FILE_XYZ
mkdir -p "$(dirname 'tsconfig.json')"
cat > 'tsconfig.json' << 'END_OF_FILE_XYZ'
{
  "compilerOptions": {
    "target": "ES2022", "lib": ["dom", "esnext"], "jsx": "preserve",
    "module": "esnext", "moduleResolution": "bundler", "strict": true,
    "skipLibCheck": true, "noEmit": true, "esModuleInterop": true,
    "allowJs": true, "isolatedModules": true, "incremental": true,
    "baseUrl": ".", "paths": { "@/*": ["./*"] }, "plugins": [{ "name": "next" }]
  },
  "include": ["next-env.d.ts", "**/*.ts", "**/*.tsx"],
  "exclude": ["node_modules"]
}
END_OF_FILE_XYZ
mkdir -p "$(dirname '.gitignore')"
cat > '.gitignore' << 'END_OF_FILE_XYZ'
node_modules
.next
.env.local
END_OF_FILE_XYZ
mkdir -p "$(dirname '.env.example')"
cat > '.env.example' << 'END_OF_FILE_XYZ'
# コピーして .env.local を作り、値を入れる（.env.local は絶対にコミットしない）
ANTHROPIC_API_KEY=
NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=
CLERK_SECRET_KEY=
ADMIN_PASSWORD=
END_OF_FILE_XYZ
mkdir -p "$(dirname 'middleware.ts')"
cat > 'middleware.ts' << 'END_OF_FILE_XYZ'
import { clerkMiddleware, createRouteMatcher } from "@clerk/nextjs/server";

const isPublic = createRouteMatcher(["/sign-in(.*)", "/sign-up(.*)"]);

export default clerkMiddleware(async (auth, req) => {
  if (!isPublic(req)) await auth.protect(); // 未ログインはログイン画面へ
});

export const config = {
  matcher: ["/((?!_next|.*\\..*).*)", "/(api|trpc)(.*)"],
};
END_OF_FILE_XYZ
mkdir -p "$(dirname 'lib/limits.ts')"
cat > 'lib/limits.ts' << 'END_OF_FILE_XYZ'
import { clerkClient } from "@clerk/nextjs/server";

// プランごとの1日の上限（管理画面でユーザー個別に上書きもできます）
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
END_OF_FILE_XYZ
mkdir -p "$(dirname 'app/layout.tsx')"
cat > 'app/layout.tsx' << 'END_OF_FILE_XYZ'
import { ClerkProvider } from "@clerk/nextjs";
import type { ReactNode } from "react";

export const metadata = { title: "AIチャット" };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <ClerkProvider>
      <html lang="ja">
        <body style={{ margin: 0, fontFamily: "system-ui, sans-serif" }}>
          {children}
        </body>
      </html>
    </ClerkProvider>
  );
}
END_OF_FILE_XYZ
mkdir -p "$(dirname 'app/page.tsx')"
cat > 'app/page.tsx' << 'END_OF_FILE_XYZ'
"use client";
import { useState, useRef, useEffect } from "react";
import { UserButton } from "@clerk/nextjs";

type Msg = { role: "user" | "assistant"; content: string };

export default function Home() {
  const [messages, setMessages] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const bottom = useRef<HTMLDivElement>(null);

  useEffect(() => { bottom.current?.scrollIntoView({ behavior: "smooth" }); }, [messages]);

  async function send() {
    const text = input.trim();
    if (!text || loading) return;
    const next: Msg[] = [...messages, { role: "user", content: text }];
    setMessages([...next, { role: "assistant", content: "" }]);
    setInput("");
    setLoading(true);

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: next }),
      });
      if (res.status === 429) {
        setMessages([...next, { role: "assistant", content: await res.text() }]);
        return;
      }
      if (!res.ok || !res.body) throw new Error(await res.text());

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let reply = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        reply += decoder.decode(value, { stream: true });
        setMessages([...next, { role: "assistant", content: reply }]);
      }
    } catch (e) {
      setMessages([...next, { role: "assistant", content: "エラーが発生しました。もう一度お試しください。" }]);
    } finally {
      setLoading(false);
    }
  }

  return (
    <main style={{ maxWidth: 720, margin: "0 auto", height: "100dvh", display: "flex", flexDirection: "column" }}>
      <header style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: 12, borderBottom: "1px solid #ddd" }}>
        <strong>AIチャット</strong>
        <UserButton />
      </header>

      <div style={{ flex: 1, overflowY: "auto", padding: 12 }}>
        {messages.length === 0 && <p style={{ color: "#888" }}>コード、文章、相談など何でも話しかけてください。</p>}
        {messages.map((m, i) => (
          <div key={i} style={{ display: "flex", justifyContent: m.role === "user" ? "flex-end" : "flex-start", margin: "8px 0" }}>
            <div style={{
              maxWidth: "85%", padding: "8px 12px", borderRadius: 12, whiteSpace: "pre-wrap",
              background: m.role === "user" ? "#2b5cff" : "#f0f0f0",
              color: m.role === "user" ? "#fff" : "#000",
            }}>{m.content || "…"}</div>
          </div>
        ))}
        <div ref={bottom} />
      </div>

      <div style={{ display: "flex", gap: 8, padding: 12, borderTop: "1px solid #ddd" }}>
        <textarea
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="メッセージを入力"
          rows={2}
          style={{ flex: 1, padding: 8, fontSize: 16, borderRadius: 8, border: "1px solid #ccc" }}
        />
        <button onClick={send} disabled={loading} style={{ padding: "0 16px", fontSize: 16, borderRadius: 8, border: 0, background: "#2b5cff", color: "#fff" }}>
          送信
        </button>
      </div>
    </main>
  );
}
END_OF_FILE_XYZ
mkdir -p "$(dirname 'app/sign-in/[[...sign-in]]/page.tsx')"
cat > 'app/sign-in/[[...sign-in]]/page.tsx' << 'END_OF_FILE_XYZ'
import { SignIn } from "@clerk/nextjs";
export default function Page() {
  return <div style={{ display: "grid", placeItems: "center", minHeight: "100vh" }}><SignIn /></div>;
}
END_OF_FILE_XYZ
mkdir -p "$(dirname 'app/sign-up/[[...sign-up]]/page.tsx')"
cat > 'app/sign-up/[[...sign-up]]/page.tsx' << 'END_OF_FILE_XYZ'
import { SignUp } from "@clerk/nextjs";
export default function Page() {
  return <div style={{ display: "grid", placeItems: "center", minHeight: "100vh" }}><SignUp /></div>;
}
END_OF_FILE_XYZ
mkdir -p "$(dirname 'app/api/chat/route.ts')"
cat > 'app/api/chat/route.ts' << 'END_OF_FILE_XYZ'
import Anthropic from "@anthropic-ai/sdk";
import { auth } from "@clerk/nextjs/server";
import { checkAndCount } from "@/lib/limits";

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const SYSTEM = `あなたは、コード作成・会話・文章作成が得意なAIアシスタントです。
- 日本語で、親しみやすく丁寧に答える
- コードは動くものを示し、要点を短く説明する
- 文章作成では、相手の目的と読み手に合わせて書く`;

export async function POST(req: Request) {
  const { userId } = await auth();
  if (!userId) return new Response("ログインが必要です", { status: 401 });

  const quota = await checkAndCount(userId);
  if (!quota.ok) {
    return new Response(`本日の上限（${quota.limit}回）に達しました。明日またご利用ください。`, { status: 429 });
  }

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
END_OF_FILE_XYZ
mkdir -p "$(dirname 'app/api/admin/route.ts')"
cat > 'app/api/admin/route.ts' << 'END_OF_FILE_XYZ'
import { auth, clerkClient } from "@clerk/nextjs/server";
import { timingSafeEqual } from "crypto";
import { PLAN_LIMITS } from "@/lib/limits";

// 管理者パスワードは環境変数 ADMIN_PASSWORD から読む（コードには書かない）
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
  return Response.json({ users, planLimits: PLAN_LIMITS });
}

export async function POST(req: Request) {
  const denied = await guard(req);
  if (denied) return denied;
  const { id, plan, limit } = await req.json();
  if (!(plan in PLAN_LIMITS)) return new Response("不正なプラン", { status: 400 });
  const client = await clerkClient();
  await client.users.updateUserMetadata(id, {
    privateMetadata: { plan, limit: limit === "" || limit == null ? null : Number(limit) },
  });
  return Response.json({ ok: true });
}
END_OF_FILE_XYZ
mkdir -p "$(dirname 'app/admin/page.tsx')"
cat > 'app/admin/page.tsx' << 'END_OF_FILE_XYZ'
"use client";
import { useState } from "react";

type U = { id: string; email: string; plan: string; limit: number | null; usedToday: number };

export default function Admin() {
  const [pw, setPw] = useState("");
  const [users, setUsers] = useState<U[] | null>(null);
  const [msg, setMsg] = useState("");

  const headers = { "x-admin-password": pw, "Content-Type": "application/json" };

  async function load() {
    const res = await fetch("/api/admin", { headers });
    if (!res.ok) { setMsg(await res.text()); return; }
    setMsg("");
    setUsers((await res.json()).users);
  }

  async function save(u: U) {
    const res = await fetch("/api/admin", { method: "POST", headers, body: JSON.stringify(u) });
    setMsg(res.ok ? "保存しました" : await res.text());
  }

  const edit = (id: string, patch: Partial<U>) =>
    setUsers((list) => list!.map((u) => (u.id === id ? { ...u, ...patch } : u)));

  if (!users) {
    return (
      <main style={{ maxWidth: 420, margin: "40px auto", padding: 16 }}>
        <h2>管理者モード</h2>
        <input type="password" value={pw} onChange={(e) => setPw(e.target.value)}
          placeholder="管理者パスワード" style={{ width: "100%", padding: 10, fontSize: 16 }} />
        <button onClick={load} style={{ marginTop: 12, padding: "10px 20px", fontSize: 16 }}>入る</button>
        {msg && <p style={{ color: "crimson" }}>{msg}</p>}
      </main>
    );
  }

  return (
    <main style={{ maxWidth: 800, margin: "0 auto", padding: 16 }}>
      <h2>ユーザー管理</h2>
      {msg && <p>{msg}</p>}
      {users.map((u) => (
        <div key={u.id} style={{ border: "1px solid #ddd", borderRadius: 8, padding: 12, margin: "10px 0" }}>
          <div><strong>{u.email}</strong></div>
          <div style={{ color: "#666", fontSize: 14 }}>今日の使用: {u.usedToday}回</div>
          <div style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
            <select value={u.plan} onChange={(e) => edit(u.id, { plan: e.target.value })} style={{ padding: 8, fontSize: 16 }}>
              <option value="free">無料</option>
              <option value="paid">有料</option>
            </select>
            <input type="number" placeholder="1日の上限(空=標準)" value={u.limit ?? ""}
              onChange={(e) => edit(u.id, { limit: e.target.value === "" ? null : Number(e.target.value) })}
              style={{ padding: 8, fontSize: 16, width: 170 }} />
            <button onClick={() => save(u)} style={{ padding: "8px 16px", fontSize: 16 }}>保存</button>
          </div>
        </div>
      ))}
    </main>
  );
}
END_OF_FILE_XYZ
echo "完了: 全ファイルを作成しました"
