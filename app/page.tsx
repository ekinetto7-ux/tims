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
