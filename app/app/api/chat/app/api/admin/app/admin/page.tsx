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
