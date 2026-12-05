import crypto from "node:crypto";
import fs from "node:fs";
import nodemailer from "nodemailer";
import express from "express";
import Anthropic from "@anthropic-ai/sdk";

const app = express();
app.use(express.json({ limit: "1mb" }));
app.get("/", (_, res) => res.type("html").send(INDEX_HTML));

// ANTHROPIC_API_KEY は .env から読み込まれます
const client = new Anthropic();
const MODEL = process.env.MODEL || "claude-sonnet-5-5";

// ここを書き換えると、AIの性格と得意分野が変わります
const PROMPTS = {
  write: `あなたは日本語の文章づくりに特化した編集パートナーです。
進め方:
1. 依頼があいまいなら、最初に「用途・読む人・文字数・雰囲気」のうち足りないものだけを、1回につき最大2問で聞く。
2. 情報がそろったら本文を書く。冒頭に前置きは付けず、本文を先に出す。
3. 本文のあとに、直せる方向(もっと硬く/やわらかく/短く)を一行で提案する。
文章は平易な日本語で、具体的に、水増しせずに書く。修正依頼には全文を出し直す。`,

  site: `あなたはWebサイト制作に特化したデザイナー兼エンジニアです。
進め方:
1. 依頼があいまいなら、最初に「何のサイトか・誰に見せるか・載せたい内容」のうち足りないものだけを、最大2問で聞く。
2. 情報がそろったら、完成したサイトを「1つの自己完結したHTMLファイル」として、\`\`\`html で始まるコードブロック1つだけで出力する。CSSとJavaScriptはそのファイル内に書く。外部画像は使わず、図形・CSS・SVGで表現する。
3. コードブロックの前後には、変更点を2〜3文で書く。コードの解説は求められたときだけ。
4. スマホ表示に対応し、キーボード操作と十分な文字コントラストを守る。
5. 修正依頼のときは、変更を反映したHTML全体を出し直す。
文言は、使う人にとって分かりやすい言葉で、飾らず具体的に書く。`,
};

// ===== 認証・プラン・管理者 =====
const { ADMIN_PASSWORD, SESSION_SECRET } = process.env;
if (!ADMIN_PASSWORD || !SESSION_SECRET) {
  console.error(".env に ADMIN_PASSWORD と SESSION_SECRET を設定してください");
  process.exit(1);
}
const DB_FILE = "data/db.json";
const db = fs.existsSync(DB_FILE)
  ? JSON.parse(fs.readFileSync(DB_FILE, "utf8"))
  : {
      users: {}, usageDay: "", usage: {},
      settings: { signupOpen: true, maintenance: false },
      plans: {
        free: { name: "Free", dailyLimit: 10, maxTokens: 2000, modes: ["write"], model: "" },
        pro: { name: "Pro", dailyLimit: 100, maxTokens: 8000, modes: ["write", "site"], model: "" },
      },
    };
const save = () => { fs.mkdirSync("data", { recursive: true }); fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2)); };

db.convs ??= {};
const GUEST_PLAN = { name: "ゲスト", dailyLimit: 3, maxTokens: 1500, modes: ["write"], model: "" };
db.plans.guest ??= { ...GUEST_PLAN };
if (process.env.TRUST_PROXY) app.set("trust proxy", Number(process.env.TRUST_PROXY) || true); // リバースプロキシ配下のとき
const hmac = (v) => crypto.createHmac("sha256", SESSION_SECRET).update(v).digest("hex");
const eq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const digest = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const issue = (res, name, payload, hours) => {
  const v = `${payload}|${Date.now() + hours * 3600e3}`;
  res.cookie(name, `${v}|${hmac(v)}`, { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", maxAge: hours * 3600e3 });
};
const readCookie = (req, name) => {
  const m = (req.headers.cookie || "").split(/;\s*/).find((c) => c.startsWith(name + "="));
  if (!m) return null;
  const parts = decodeURIComponent(m.slice(name.length + 1)).split("|");
  const sig = parts.pop(), v = parts.join("|");
  return eq(sig, hmac(v)) && Number(parts[parts.length - 1]) > Date.now() ? parts[0] : null;
};
const hashPw = (pw, salt = crypto.randomBytes(16).toString("hex")) => `${salt}:${crypto.scryptSync(pw, salt, 32).toString("hex")}`;
const checkPw = (pw, stored) => eq(hashPw(pw, stored.split(":")[0]), stored);

const getUser = (id) => (Object.hasOwn(db.users, id) ? db.users[id] : null);
const planOf = (u) => db.plans[u.plan] ?? db.plans.free;
const used = (id) => {
  const d = new Date().toISOString().slice(0, 10); // 集計は UTC 日付
  if (db.usageDay !== d) { db.usageDay = d; db.usage = {}; }
  return db.usage[id] ?? 0;
};
const EMAIL = /^[^\s<>"'&|@]+@[^\s<>"'&|@]+\.[^\s<>"'&|@]+$/;

const fails = new Map(); // ログイン総当たり対策: IPごとに15分で5回まで
const tooMany = (ip) => (fails.get(ip) ?? []).filter((t) => Date.now() - t < 15 * 60e3).length >= 5;
const fail = (ip) => fails.set(ip, [...(fails.get(ip) ?? []), Date.now()]);

// ----- 本人確認メール -----
const mailer = process.env.SMTP_HOST
  ? nodemailer.createTransport({
      host: process.env.SMTP_HOST, port: Number(process.env.SMTP_PORT) || 587,
      auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
    })
  : null;
const verifyToken = (id) => {
  const v = `${id}|${Date.now() + 24 * 3600e3}`;
  return Buffer.from(`${v}|${hmac("verify|" + v)}`).toString("base64url");
};
const readVerify = (t) => {
  try {
    const parts = Buffer.from(String(t), "base64url").toString().split("|");
    const sig = parts.pop(), v = parts.join("|");
    return eq(sig, hmac("verify|" + v)) && Number(parts.at(-1)) > Date.now() ? parts[0] : null;
  } catch { return null; }
};
const sendVerify = async (id) => {
  const link = `${BASE}/verify?t=${verifyToken(id)}`;
  if (!mailer) return console.log(`[SMTP未設定] ${id} の確認リンク: ${link}`);
  await mailer.sendMail({
    from: process.env.MAIL_FROM || process.env.SMTP_USER, to: id, subject: "【ことば工房】メールアドレスの確認",
    text: `次のリンクを開くと登録が完了します(24時間有効)。\n\n${link}\n\n心当たりがない場合は、このメールを破棄してください。`,
  });
};
app.get("/verify", (req, res) => {
  const id = readVerify(req.query.t), u = id && getUser(id);
  if (!u) return res.redirect("/?login_error=" + encodeURIComponent("リンクが無効か期限切れです。ログイン画面で確認メールを再送してください。"));
  if (u.verified === false) { u.verified = true; save(); }
  issue(res, "kk_user", id, 24 * 30); res.redirect("/");
});
app.post("/api/resend", async (req, res) => {
  if (tooMany(req.ip)) return res.status(429).send("試行回数が多すぎます。15分後にお試しください。");
  fail(req.ip);
  const id = String(req.body?.email ?? "").toLowerCase(), u = getUser(id);
  try { if (u?.verified === false) await sendVerify(id); } catch {}
  res.send("確認メールを送りました。届かない場合は迷惑メールフォルダもご確認ください。"); // 登録有無は明かさない
});

app.post("/api/signup", async (req, res) => {
  const { email = "", password = "" } = req.body ?? {};
  if (tooMany(req.ip)) return res.status(429).send("試行回数が多すぎます。15分後にお試しください。");
  if (!db.settings.signupOpen) return res.status(403).send("現在、新規登録を受け付けていません。");
  if (!EMAIL.test(email) || String(password).length < 8) return res.status(400).send("メールアドレスと8文字以上のパスワードを入力してください。");
  const id = email.toLowerCase();
  if (getUser(id)) return res.status(409).send("このメールアドレスは登録済みです。");
  db.users[id] = { pass: hashPw(String(password)), plan: "free", suspended: false, verified: false, created: Date.now() };
  save(); fail(req.ip);
  try { await sendVerify(id); } catch { return res.status(502).send("確認メールを送れませんでした。「確認メールを再送」をお試しください。"); }
  res.status(201).send("確認メールを送りました。メールのリンクを開くと登録が完了します。");
});
app.post("/api/login", (req, res) => {
  const { email = "", password = "" } = req.body ?? {};
  if (tooMany(req.ip)) return res.status(429).send("試行回数が多すぎます。15分後にお試しください。");
  const id = String(email).toLowerCase(), u = getUser(id);
  if (!u || !u.pass || !checkPw(String(password), u.pass)) { fail(req.ip); return res.status(401).send("メールアドレスかパスワードが違います。"); }
  if (u.verified === false) return res.status(403).send("メールアドレスの確認が済んでいません。届いたメールのリンクを開いてください。");
  issue(res, "kk_user", id, 24 * 30); res.sendStatus(204);
});
app.post("/api/logout", (_, res) => { res.clearCookie("kk_user"); res.sendStatus(204); });

// ----- Google / LINE ログイン (OAuth 2.0 認可コードフロー) -----
const BASE = process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`;
const PROD = process.env.NODE_ENV === "production";
const getJson = async (url, token) => (await fetch(url, { headers: { Authorization: `Bearer ${token}` } })).json();
const OAUTH = {
  google: {
    id: process.env.GOOGLE_CLIENT_ID, secret: process.env.GOOGLE_CLIENT_SECRET,
    auth: "https://accounts.google.com/o/oauth2/v2/auth", token: "https://oauth2.googleapis.com/token", scope: "openid email profile",
    me: async (t) => { const j = await getJson("https://openidconnect.googleapis.com/v1/userinfo", t); return { sub: j.sub, label: j.email || j.name }; },
  },
  line: {
    id: process.env.LINE_CHANNEL_ID, secret: process.env.LINE_CHANNEL_SECRET,
    auth: "https://access.line.me/oauth2/v2.1/authorize", token: "https://api.line.me/oauth2/v2.1/token", scope: "profile",
    me: async (t) => { const j = await getJson("https://api.line.me/v2/profile", t); return { sub: j.userId, label: j.displayName }; },
  },
};
const enabled = () => Object.keys(OAUTH).filter((k) => OAUTH[k].id && OAUTH[k].secret);
const redirectUri = (p) => `${BASE}/auth/${p}/callback`;

app.get("/api/providers", (_, res) => res.json(enabled()));
app.get("/auth/:p", (req, res) => {
  const p = req.params.p;
  if (!enabled().includes(p)) return res.sendStatus(404);
  const state = crypto.randomBytes(16).toString("hex");
  res.cookie("kk_state", state, { httpOnly: true, sameSite: "lax", secure: PROD, maxAge: 600e3 });
  const q = new URLSearchParams({ response_type: "code", client_id: OAUTH[p].id, redirect_uri: redirectUri(p), scope: OAUTH[p].scope, state });
  res.redirect(`${OAUTH[p].auth}?${q}`);
});
app.get("/auth/:p/callback", async (req, res) => {
  const p = req.params.p;
  if (!enabled().includes(p)) return res.sendStatus(404);
  const back = (m) => res.redirect("/?login_error=" + encodeURIComponent(m));
  const saved = (req.headers.cookie || "").split(/;\s*/).find((c) => c.startsWith("kk_state="))?.slice(9);
  res.clearCookie("kk_state");
  if (req.query.error || !req.query.code || !saved || !eq(saved, req.query.state ?? "")) return back("ログインをキャンセルしたか、確認に失敗しました。");
  const o = OAUTH[p];
  try {
    const tok = await (await fetch(o.token, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: String(req.query.code), redirect_uri: redirectUri(p), client_id: o.id, client_secret: o.secret }),
    })).json();
    if (!tok.access_token) throw new Error("token");
    const who = await o.me(tok.access_token);
    if (!who.sub) throw new Error("profile");
    const id = `${p}:${who.sub}`; // メール登録とは別アカウント(メール乗っ取り対策)
    if (!getUser(id)) {
      if (!db.settings.signupOpen) return back("現在、新規登録を受け付けていません。");
      db.users[id] = { pass: "", plan: "free", suspended: false, created: Date.now(), label: String(who.label ?? "").slice(0, 60) };
      save();
    }
    issue(res, "kk_user", id, 24 * 30); res.redirect("/");
  } catch { back("ログインに失敗しました。もう一度お試しください。"); }
});

const userOnly = (req, res, next) => {
  const id = readCookie(req, "kk_user"), u = id && getUser(id);
  if (!u) return res.status(401).send("ログインしてください。");
  if (u.suspended) return res.status(403).send("このアカウントは停止されています。");
  req.uid = id; req.user = u; next();
};
// ログインしていなければゲスト(端末ごと=Cookieで回数を数える。会話は保存しない)
const GUEST_IP_CAP = Number(process.env.GUEST_IP_CAP) || 50; // 同一IPからのゲスト合計の上限(Cookie消し対策)
const anyUser = (req, res, next) => {
  const id = readCookie(req, "kk_user");
  if (id && getUser(id)) return userOnly(req, res, next);
  let gid = readCookie(req, "kk_guest");
  if (!gid) { gid = crypto.randomBytes(12).toString("hex"); issue(res, "kk_guest", gid, 24 * 365); }
  req.uid = `guest:${gid}`; req.user = { plan: "guest" }; req.guest = true; next();
};
app.get("/api/me", anyUser, (req, res) => {
  const p = planOf(req.user);
  res.json({ guest: !!req.guest, email: req.uid, planName: p.name, modes: p.modes, dailyLimit: p.dailyLimit, used: used(req.uid) });
});

app.post("/api/chat", anyUser, async (req, res) => {
  const { mode = "write", messages = [], convId } = req.body ?? {};
  const p = planOf(req.user);
  const clean = messages
    .filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content)
    .slice(-40);

  if (db.settings.maintenance) return res.status(503).send("メンテナンス中です。しばらくお待ちください。");
  if (!p.modes.includes(mode)) return res.status(403).send("このモードは上位プランで利用できます。");
  if (used(req.uid) >= p.dailyLimit) return res.status(429).send(req.guest ? "本日のゲスト利用上限に達しました。ログインすると回数が増えます。" : "本日の利用上限に達しました。");
  if (!clean.length || clean[0].role !== "user" || clean.at(-1).role !== "user") return res.status(400).send("メッセージが空です。");

  if (req.guest) {
    if (used("ip:" + req.ip) >= GUEST_IP_CAP) return res.status(429).send("このネットワークからのゲスト利用が多すぎます。ログインしてお試しください。");
    db.usage["ip:" + req.ip] = used("ip:" + req.ip) + 1;
  }
  db.usage[req.uid] = used(req.uid) + 1; save();
  let conv = !req.guest && convId && Object.hasOwn(db.convs, convId) && db.convs[convId].owner === req.uid ? db.convs[convId] : null;
  if (!conv && !req.guest) {
    const mine = Object.values(db.convs).filter((c) => c.owner === req.uid).sort((a, b) => a.updated - b.updated);
    while (mine.length >= 50) delete db.convs[mine.shift().id]; // 1人50件まで(古いものから削除)
    const id = crypto.randomBytes(8).toString("hex");
    conv = db.convs[id] = { id, owner: req.uid, mode, title: clean.at(-1).content.slice(0, 30), messages: [], updated: 0 };
  }
  if (conv) res.setHeader("X-Conv-Id", conv.id);
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache");
  try {
    let text = "";
    const stream = client.messages.stream({
      model: p.model || MODEL,
      max_tokens: p.maxTokens,
      system: PROMPTS[mode] ?? PROMPTS.write,
      messages: clean,
    });
    stream.on("text", (t) => { text += t; res.write(t); });
    await stream.finalMessage();
    if (conv) { conv.messages.push(clean.at(-1), { role: "assistant", content: text }); conv.updated = Date.now(); save(); }
  } catch (e) {
    res.write(`\n[エラー] ${e.message}`);
  }
  res.end();
});

app.get("/api/convs", userOnly, (req, res) =>
  res.json(Object.values(db.convs).filter((c) => c.owner === req.uid && c.updated).sort((a, b) => b.updated - a.updated)
    .map(({ id, mode, title, updated }) => ({ id, mode, title, updated }))));
app.get("/api/convs/:id", userOnly, (req, res) => {
  const c = Object.hasOwn(db.convs, req.params.id) && db.convs[req.params.id];
  if (!c || c.owner !== req.uid) return res.sendStatus(404);
  res.json({ id: c.id, mode: c.mode, messages: c.messages });
});
app.delete("/api/convs/:id", userOnly, (req, res) => {
  const c = Object.hasOwn(db.convs, req.params.id) && db.convs[req.params.id];
  if (c && c.owner === req.uid) { delete db.convs[c.id]; save(); }
  res.sendStatus(204);
});

// ----- 管理者 -----
app.get("/admin", (_, res) => res.type("html").send(ADMIN_HTML));
app.post("/admin/login", (req, res) => {
  if (tooMany(req.ip)) return res.status(429).send("試行回数が多すぎます。");
  if (!eq(digest(req.body?.password ?? ""), digest(ADMIN_PASSWORD))) { fail(req.ip); return res.status(401).send("パスワードが違います。"); }
  issue(res, "kk_admin", "admin", 2); res.sendStatus(204);
});
const adminOnly = (req, res, next) => (readCookie(req, "kk_admin") === "admin" ? next() : res.status(401).send("管理者ログインが必要です。"));

app.get("/admin/api/state", adminOnly, (_, res) => {
  used("");
  res.json({
    settings: db.settings, plans: db.plans,
    users: Object.entries(db.users).map(([email, u]) => ({ email, label: u.label ?? "", plan: u.plan, suspended: u.suspended, used: db.usage[email] ?? 0 })),
  });
});
app.put("/admin/api/settings", adminOnly, (req, res) => {
  db.settings = { signupOpen: !!req.body?.signupOpen, maintenance: !!req.body?.maintenance };
  save(); res.sendStatus(204);
});
app.put("/admin/api/plans", adminOnly, (req, res) => {
  const next = {};
  for (const [k, p] of Object.entries(req.body ?? {})) {
    if (!/^[a-z0-9][a-z0-9_-]{0,19}$/.test(k)) return res.status(400).send(`プランIDが不正です: ${k}`);
    next[k] = {
      name: String(p.name ?? k).slice(0, 30),
      dailyLimit: Math.max(0, Math.floor(Number(p.dailyLimit) || 0)),
      maxTokens: Math.min(16000, Math.max(100, Math.floor(Number(p.maxTokens) || 1000))),
      modes: ["write", "site"].filter((m) => p.modes?.includes(m)),
      model: String(p.model ?? "").slice(0, 60),
    };
  }
  next.guest ??= { ...GUEST_PLAN };
  if (!next.free) return res.status(400).send("free プランは必須です(新規登録の初期プランです)。");
  db.plans = next; save(); res.sendStatus(204);
});
app.patch("/admin/api/users/:email", adminOnly, (req, res) => {
  const u = getUser(req.params.email);
  if (!u) return res.sendStatus(404);
  if (Object.hasOwn(db.plans, req.body?.plan)) u.plan = req.body.plan;
  if (typeof req.body?.suspended === "boolean") u.suspended = req.body.suspended;
  save(); res.sendStatus(204);
});
app.delete("/admin/api/users/:email", adminOnly, (req, res) => {
  if (getUser(req.params.email)) {
    for (const c of Object.values(db.convs)) if (c.owner === req.params.email) delete db.convs[c.id];
    delete db.users[req.params.email]; save();
  }
  res.sendStatus(204);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`http://localhost:${PORT}  管理画面: /admin`));

// ===== 画面(チャット画面 / 管理画面)=====
const INDEX_HTML = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ことば工房</title>
<style>
  :root {
    --bg: #eef1f4;
    --panel: #ffffff;
    --ink: #1b2430;
    --muted: #5d6b7a;
    --line: #d5dbe2;
    --accent: #274c77;
    --accent-ink: #ffffff;
    --user: #dfe8f2;
    font-family: "Hiragino Sans", "Yu Gothic", "Noto Sans JP", system-ui, sans-serif;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #12171d; --panel: #1b222b; --ink: #e8edf2; --muted: #9aa8b6;
      --line: #2e3844; --accent: #7fa8d6; --accent-ink: #10202f; --user: #25344a;
    }
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; }
  body { background: var(--bg); color: var(--ink); display: flex; flex-direction: column; }
  :focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }

  header { display: flex; align-items: center; gap: 16px; padding: 10px 16px; border-bottom: 1px solid var(--line); background: var(--panel); }
  h1 { font-size: 1.05rem; margin: 0; letter-spacing: .04em; }
  .tabs { display: flex; gap: 4px; margin-left: auto; }
  .tabs button { border: 1px solid var(--line); background: transparent; color: var(--ink); padding: 8px 14px; border-radius: 8px; font: inherit; cursor: pointer; }
  .tabs button[aria-pressed="true"] { background: var(--accent); color: var(--accent-ink); border-color: var(--accent); }

  main { flex: 1; min-height: 0; display: grid; grid-template-columns: minmax(320px, 440px) 1fr; }
  main.write { grid-template-columns: 1fr; }
  main.write #preview { display: none; }
  main.write .chat { max-width: 760px; width: 100%; margin: 0 auto; border-right: 0; }

  .chat { display: flex; flex-direction: column; min-height: 0; background: var(--panel); border-right: 1px solid var(--line); }
  #log { flex: 1; overflow-y: auto; padding: 16px; display: flex; flex-direction: column; gap: 12px; }
  .empty { color: var(--muted); line-height: 1.8; margin: auto 0; }
  .msg { max-width: 92%; padding: 10px 14px; border-radius: 12px; line-height: 1.8; white-space: pre-wrap; overflow-wrap: anywhere; }
  .msg.user { align-self: flex-end; background: var(--user); }
  .msg.assistant { align-self: flex-start; border: 1px solid var(--line); }
  .msg .tool { display: block; margin-top: 8px; }
  .msg button { font: inherit; font-size: .85rem; border: 1px solid var(--line); background: transparent; color: var(--muted); padding: 4px 10px; border-radius: 6px; cursor: pointer; }
  .chip { color: var(--accent); font-weight: 600; }

  form { display: flex; gap: 8px; padding: 12px; border-top: 1px solid var(--line); }
  textarea { flex: 1; resize: none; min-height: 48px; max-height: 160px; padding: 10px 12px; font: inherit; color: var(--ink); background: var(--bg); border: 1px solid var(--line); border-radius: 10px; }
  form button { align-self: flex-end; height: 48px; padding: 0 18px; border: 0; border-radius: 10px; background: var(--accent); color: var(--accent-ink); font: inherit; font-weight: 600; cursor: pointer; }
  form button:disabled { opacity: .5; cursor: progress; }
  .hint { padding: 0 14px 10px; color: var(--muted); font-size: .8rem; }

  #preview { display: flex; flex-direction: column; min-height: 0; }
  #preview .bar { display: flex; align-items: center; gap: 8px; padding: 8px 12px; border-bottom: 1px solid var(--line); background: var(--panel); color: var(--muted); font-size: .9rem; }
  #preview .bar button { margin-left: auto; font: inherit; font-size: .85rem; padding: 6px 12px; border: 1px solid var(--line); border-radius: 8px; background: transparent; color: var(--ink); cursor: pointer; }
  #preview .bar button:disabled { opacity: .4; cursor: default; }
  iframe { flex: 1; border: 0; width: 100%; background: #fff; }

  @media (max-width: 820px) {
    main { grid-template-columns: 1fr; grid-template-rows: 1fr 1fr; }
    .chat { border-right: 0; border-bottom: 1px solid var(--line); }
    main.write { grid-template-rows: 1fr; }
  }
  .plan { color: var(--muted); font-size: .85rem; }
  header .out { border: 1px solid var(--line); background: transparent; color: var(--ink); padding: 6px 10px; border-radius: 8px; font: inherit; font-size: .85rem; cursor: pointer; }
  .tabs button:disabled { opacity: .45; cursor: not-allowed; }
  #auth { position: fixed; inset: 0; background: var(--bg); display: flex; align-items: center; justify-content: center; padding: 16px; z-index: 10; }
  #auth[hidden] { display: none; }
  #auth .box { width: 100%; max-width: 340px; display: grid; gap: 10px; }
  #auth input { padding: 10px 12px; font: inherit; color: var(--ink); background: var(--panel); border: 1px solid var(--line); border-radius: 10px; }
  #auth .row { display: flex; gap: 8px; } #auth .row button { flex: 1; height: 44px; border-radius: 10px; border: 1px solid var(--line); background: transparent; color: var(--ink); font: inherit; cursor: pointer; }
  #auth .row button.primary { background: var(--accent); color: var(--accent-ink); border-color: var(--accent); font-weight: 600; }
  #autherr { color: #b3261e; min-height: 1.4em; margin: 0; }
  .convbar { display: flex; gap: 6px; padding: 8px 12px; border-bottom: 1px solid var(--line); }
  .convbar select { flex: 1; min-width: 0; padding: 6px 8px; font: inherit; color: var(--ink); background: var(--bg); border: 1px solid var(--line); border-radius: 8px; }
  .convbar button { font: inherit; font-size: .85rem; padding: 6px 10px; border: 1px solid var(--line); border-radius: 8px; background: transparent; color: var(--ink); cursor: pointer; }
  .social { display: grid; gap: 8px; } .social:empty { display: none; }
  .soc { display: flex; align-items: center; justify-content: center; height: 44px; border-radius: 10px; border: 1px solid var(--line); background: var(--panel); color: var(--ink); text-decoration: none; font-weight: 600; }
  .soc.line { background: #06c755; border-color: #06c755; color: #04210f; }
  .convbar[hidden] { display: none; }
</style>
</head>
<body>
<header>
  <h1>ことば工房</h1>
  <div class="tabs" role="group" aria-label="モード">
    <button type="button" data-mode="write" aria-pressed="true">文章</button>
    <button type="button" data-mode="site" aria-pressed="false">サイト</button>
  </div>
  <span id="plan" class="plan"></span>
  <button id="logout" class="out" type="button">ログアウト</button>
</header>

<main class="write" id="main">
  <section class="chat">
    <div class="convbar" id="convbar"><select id="convs" aria-label="会話履歴"></select><button id="newc" type="button">新しい会話</button><button id="delc" type="button">削除</button></div>
    <div id="log" aria-live="polite"></div>
    <form id="form">
      <textarea id="input" rows="2" aria-label="メッセージ"></textarea>
      <button id="send" type="submit">送信</button>
    </form>
    <div class="hint">Ctrl / ⌘ + Enter でも送信できます</div>
  </section>
  <section id="preview" aria-label="プレビュー">
    <div class="bar"><span>プレビュー</span><button id="download" type="button" disabled>HTMLを保存</button></div>
    <iframe id="frame" title="サイトのプレビュー" sandbox="allow-scripts"></iframe>
  </section>
</main>

<div id="auth" hidden>
  <div class="box">
    <h1>ことば工房</h1>
    <div id="social" class="social"></div>
    <input id="em" type="email" autocomplete="username" placeholder="メールアドレス" aria-label="メールアドレス">
    <input id="pw" type="password" autocomplete="current-password" placeholder="パスワード(8文字以上)" aria-label="パスワード">
    <p id="autherr" role="alert"></p>
    <p id="authinfo" style="margin:0;color:var(--muted)"></p>
    <div class="row"><button id="login" class="primary" type="button">ログイン</button><button id="signup" type="button">新規登録</button></div>
    <div class="row"><button id="resend" type="button">確認メールを再送</button><button id="closeauth" type="button">ゲストのまま使う</button></div>
  </div>
</div>
<script>
const MODES = {
  write: {
    placeholder: "例:新商品のお知らせブログを書きたい",
    empty: "どんな文章を書きますか。\\n用途・読む人・雰囲気を教えてもらえれば、そこから書き始めます。",
  },
  site: {
    placeholder: "例:駅前の小さなカフェの紹介サイトを作りたい",
    empty: "どんなサイトを作りますか。\\n何のサイトか、誰に見せるか、載せたい内容を教えてください。右側にプレビューが出ます。",
  },
};

const state = { mode: "write", history: { write: [], site: [] }, convId: { write: null, site: null }, busy: false, shownHtml: "" };
const $ = (id) => document.getElementById(id);
const log = $("log"), input = $("input"), sendBtn = $("send"), frame = $("frame"), dl = $("download");

function latestHtml() {
  const list = state.history.site;
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].role !== "assistant") continue;
    const m = [...list[i].content.matchAll(/\`\`\`html\\s*\\n([\\s\\S]*?)\`\`\`/g)];
    if (m.length) return m[m.length - 1][1];
  }
  return "";
}

function display(content) {
  const parts = [];
  const text = content
    .replace(/\`\`\`html[\\s\\S]*?\`\`\`/g, "\\u0001done\\u0001")
    .replace(/\`\`\`html[\\s\\S]*$/g, "\\u0001busy\\u0001");
  text.split("\\u0001").forEach((p) => {
    if (p === "done") parts.push(chip("▸ サイトを更新しました"));
    else if (p === "busy") parts.push(chip("▸ サイトを作成中…"));
    else if (p) parts.push(document.createTextNode(p));
  });
  return parts;
}
function chip(t) { const s = document.createElement("span"); s.className = "chip"; s.textContent = t; return s; }

function render() {
  const cfg = MODES[state.mode], list = state.history[state.mode];
  input.placeholder = cfg.placeholder;
  log.replaceChildren();
  if (!list.length) {
    const e = document.createElement("p"); e.className = "empty"; e.textContent = cfg.empty; log.append(e);
  }
  list.forEach((m) => {
    const d = document.createElement("div");
    d.className = "msg " + m.role;
    if (m.role === "assistant") {
      d.append(...(state.mode === "site" ? display(m.content) : [document.createTextNode(m.content || "…")]));
      if (state.mode === "write" && m.content && !state.busy) {
        const b = document.createElement("button");
        b.type = "button"; b.className = "tool"; b.textContent = "コピー";
        b.onclick = async () => { await navigator.clipboard.writeText(m.content); b.textContent = "コピーしました"; };
        d.append(b);
      }
    } else d.textContent = m.content;
    log.append(d);
  });
  log.scrollTop = log.scrollHeight;

  sendBtn.disabled = state.busy;
  if (state.mode === "site") {
    const html = latestHtml();
    if (html && html !== state.shownHtml) { frame.srcdoc = html; state.shownHtml = html; }
    dl.disabled = !html;
  }
}

async function send(text) {
  if (state.busy || !text.trim()) return;
  const h = state.history[state.mode], mode = state.mode;
  h.push({ role: "user", content: text });
  const body = { mode, convId: state.convId[mode], messages: h.map(({ role, content }) => ({ role, content })) };
  const reply = { role: "assistant", content: "" };
  h.push(reply);
  state.busy = true; render();
  try {
    const r = await fetch("/api/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (r.status === 401) { reply.content = ""; h.splice(-2); state.busy = false; return loadMe(); }
    if (!r.ok || !r.body) throw new Error(await r.text() || "サーバーに接続できません (" + r.status + ")");
    const cid = r.headers.get("X-Conv-Id"); if (cid) state.convId[mode] = cid;
    const reader = r.body.getReader(), dec = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      reply.content += dec.decode(value, { stream: true });
      render();
    }
  } catch (e) { reply.content += "\\n[エラー] " + e.message; }
  state.busy = false; render(); loadMe();
}

$("form").addEventListener("submit", (e) => { e.preventDefault(); const t = input.value; input.value = ""; send(t); });
input.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); $("form").requestSubmit(); } });

document.querySelectorAll(".tabs button").forEach((b) => b.addEventListener("click", () => {
  state.mode = b.dataset.mode;
  document.querySelectorAll(".tabs button").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
  $("main").className = state.mode;
  render();
}));

dl.addEventListener("click", () => {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([latestHtml()], { type: "text/html" }));
  a.download = "site.html"; a.click(); URL.revokeObjectURL(a.href);
});

let me = null;
async function loadMe() {
  const r = await fetch("/api/me");
  if (!r.ok) { me = null; $("auth").hidden = false; $("plan").textContent = ""; showProviders(); return; }
  me = await r.json(); if (!keepAuth) $("auth").hidden = true; $("convbar").hidden = !!me.guest; if (!me.guest) refreshConvs();
  $("plan").textContent = \`\${me.planName} ・ 今日 \${me.used}/\${me.dailyLimit}\`;
  $("logout").textContent = me.guest ? "ログイン / 登録" : "ログアウト";
  document.querySelectorAll(".tabs button").forEach((b) => {
    const ok = me.modes.includes(b.dataset.mode);
    b.disabled = !ok; b.title = ok ? "" : "上位プランで使えます";
  });
  if (!me.modes.includes(state.mode) && me.modes.length) document.querySelector(\`.tabs button[data-mode="\${me.modes[0]}"]\`).click();
}
async function auth(path) {
  const r = await fetch("/api/" + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: $("em").value, password: $("pw").value }) });
  $("authinfo").textContent = "";
  if (!r.ok) { $("autherr").textContent = await r.text(); return; }
  $("pw").value = ""; $("autherr").textContent = "";
  if (path === "signup") { $("authinfo").textContent = await r.text(); return; }
  state.history = { write: [], site: [] }; state.convId = { write: null, site: null }; state.shownHtml = ""; frame.srcdoc = ""; render();
  keepAuth = false; loadMe();
}
$("login").onclick = () => auth("login");
$("resend").onclick = async () => {
  const r = await fetch("/api/resend", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: $("em").value }) });
  $("autherr").textContent = ""; $("authinfo").textContent = await r.text();
};
$("closeauth").onclick = () => { keepAuth = false; $("auth").hidden = true; };
$("signup").onclick = () => auth("signup");
$("pw").addEventListener("keydown", (e) => { if (e.key === "Enter") auth("login"); });
$("logout").onclick = async () => {
  if (me?.guest) { $("auth").hidden = false; showProviders(); return; }
  await fetch("/api/logout", { method: "POST" });
  state.history = { write: [], site: [] }; state.convId = { write: null, site: null }; state.shownHtml = ""; frame.srcdoc = ""; render(); loadMe();
};

async function refreshConvs() {
  const r = await fetch("/api/convs"); if (!r.ok) return;
  const list = (await r.json()).filter((c) => c.mode === state.mode), sel = $("convs");
  sel.replaceChildren(new Option("(新しい会話)", ""));
  list.forEach((c) => sel.append(new Option(c.title || "(無題)", c.id)));
  sel.value = list.some((c) => c.id === state.convId[state.mode]) ? state.convId[state.mode] : "";
}
function newConv() { state.history[state.mode] = []; state.convId[state.mode] = null; state.shownHtml = ""; frame.srcdoc = ""; render(); refreshConvs(); }
$("newc").onclick = () => { if (!state.busy) newConv(); };
$("delc").onclick = async () => {
  const id = state.convId[state.mode];
  if (state.busy || !id || !confirm("この会話を削除しますか?")) return;
  await fetch("/api/convs/" + id, { method: "DELETE" }); newConv();
};
$("convs").onchange = async (e) => {
  if (state.busy) return refreshConvs();
  if (!e.target.value) return newConv();
  const r = await fetch("/api/convs/" + e.target.value); if (!r.ok) return refreshConvs();
  const c = await r.json();
  state.history[state.mode] = c.messages; state.convId[state.mode] = c.id; state.shownHtml = ""; render();
};
document.querySelectorAll(".tabs button").forEach((b) => b.addEventListener("click", refreshConvs));

let provShown = false, keepAuth = false;
async function showProviders() {
  if (provShown) return; provShown = true;
  try {
    const names = { google: "Googleでログイン", line: "LINEでログイン" };
    const list = await (await fetch("/api/providers")).json();
    $("social").replaceChildren(...list.map((p) => {
      const a = document.createElement("a"); a.href = "/auth/" + p; a.textContent = names[p]; a.className = "soc " + p; return a;
    }));
  } catch {}
}
const loginErr = new URLSearchParams(location.search).get("login_error");
if (loginErr) { $("autherr").textContent = loginErr; history.replaceState(null, "", "/"); keepAuth = true; $("auth").hidden = false; showProviders(); }

render();
loadMe();
</script>
</body>
</html>
`;

const ADMIN_HTML = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>管理者 | ことば工房</title>
<style>
  :root { --bg:#eef1f4; --panel:#fff; --ink:#1b2430; --line:#d5dbe2; --accent:#274c77; font-family:"Hiragino Sans","Yu Gothic","Noto Sans JP",system-ui,sans-serif; }
  @media (prefers-color-scheme: dark) { :root { --bg:#12171d; --panel:#1b222b; --ink:#e8edf2; --line:#2e3844; --accent:#7fa8d6; } }
  body { margin:0; background:var(--bg); color:var(--ink); padding:16px; }
  main { max-width:980px; margin:0 auto; display:grid; gap:16px; }
  section { background:var(--panel); border:1px solid var(--line); border-radius:12px; padding:16px; overflow-x:auto; }
  h1, h2 { margin:0 0 12px; font-size:1.1rem; }
  table { border-collapse:collapse; width:100%; }
  th, td { padding:6px; border-bottom:1px solid var(--line); text-align:left; white-space:nowrap; }
  input, select, button { font:inherit; color:inherit; background:transparent; border:1px solid var(--line); border-radius:6px; padding:6px 8px; }
  input[type=number] { width:90px; } input[type=checkbox] { width:auto; }
  button { cursor:pointer; } button.primary { background:var(--accent); color:var(--bg); border-color:var(--accent); }
  :focus-visible { outline:3px solid var(--accent); outline-offset:2px; }
  #login { max-width:320px; margin:20vh auto; display:grid; gap:8px; }
  [hidden] { display:none !important; }
</style>
</head>
<body>
<div id="login" hidden>
  <h1>管理者ログイン</h1>
  <input id="pw" type="password" placeholder="管理者パスワード" aria-label="管理者パスワード">
  <button class="primary" id="go" type="button">ログイン</button>
  <p id="err" role="alert"></p>
</div>
<main id="panel" hidden>
  <section>
    <h2>サービス設定</h2>
    <label><input type="checkbox" id="signupOpen"> 新規登録を受け付ける</label>
    <label><input type="checkbox" id="maintenance"> メンテナンス中(全員の利用を止める)</label>
    <button class="primary" id="saveSet" type="button">保存</button>
  </section>
  <section>
    <h2>プラン</h2>
    <table id="plans"></table>
    <p><button id="addPlan" type="button">プランを追加</button> <button class="primary" id="savePlans" type="button">プランを保存</button></p>
  </section>
  <section>
    <h2>ユーザー</h2>
    <table id="users"></table>
  </section>
</main>
<script>
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[c]));
let S = null;

async function api(method, url, body) {
  const r = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
  if (r.status === 401 && url !== "/admin/login") { show(false); throw new Error("管理者ログインが必要です。"); }
  if (!r.ok) throw new Error(await r.text());
  return r.headers.get("content-type")?.includes("json") ? r.json() : null;
}
function show(on) { $("panel").hidden = !on; $("login").hidden = on; }

async function load() {
  try { S = await api("GET", "/admin/api/state"); } catch { return show(false); }
  show(true);
  $("signupOpen").checked = S.settings.signupOpen;
  $("maintenance").checked = S.settings.maintenance;
  drawPlans(); drawUsers();
}

function drawPlans() {
  $("plans").innerHTML =
    "<tr><th>ID</th><th>名前</th><th>1日の回数</th><th>最大トークン</th><th>文章</th><th>サイト</th><th>モデル(空=標準)</th><th></th></tr>" +
    Object.entries(S.plans).map(([k, p]) => \`<tr data-k="\${esc(k)}"><td>\${esc(k)}</td>
      <td><input class="n" value="\${esc(p.name)}"></td>
      <td><input class="d" type="number" min="0" value="\${p.dailyLimit}"></td>
      <td><input class="t" type="number" min="100" max="16000" value="\${p.maxTokens}"></td>
      <td><input class="w" type="checkbox" \${p.modes.includes("write") ? "checked" : ""}></td>
      <td><input class="s" type="checkbox" \${p.modes.includes("site") ? "checked" : ""}></td>
      <td><input class="m" value="\${esc(p.model)}"></td>
      <td>\${k === "free" || k === "guest" ? "" : '<button class="del" type="button">削除</button>'}</td></tr>\`).join("");
}
function readPlans() {
  const out = {};
  document.querySelectorAll("#plans tr[data-k]").forEach((tr) => {
    const q = (c) => tr.querySelector(c);
    out[tr.dataset.k] = {
      name: q(".n").value, dailyLimit: +q(".d").value, maxTokens: +q(".t").value,
      modes: [q(".w").checked && "write", q(".s").checked && "site"].filter(Boolean), model: q(".m").value,
    };
  });
  return out;
}
$("addPlan").onclick = () => {
  const k = prompt("プランID(英小文字・数字・ - _ )");
  if (!k) return;
  S.plans = readPlans();
  S.plans[k] = { name: k, dailyLimit: 20, maxTokens: 2000, modes: ["write"], model: "" };
  drawPlans();
};
$("plans").onclick = (e) => {
  if (!e.target.classList.contains("del")) return;
  S.plans = readPlans(); delete S.plans[e.target.closest("tr").dataset.k]; drawPlans();
};
$("savePlans").onclick = async () => {
  try { await api("PUT", "/admin/api/plans", readPlans()); alert("保存しました"); await load(); } catch (e) { alert(e.message); }
};
$("saveSet").onclick = async () => {
  try { await api("PUT", "/admin/api/settings", { signupOpen: $("signupOpen").checked, maintenance: $("maintenance").checked }); alert("保存しました"); }
  catch (e) { alert(e.message); }
};

function drawUsers() {
  const opts = (cur) => Object.entries(S.plans).filter(([id]) => id !== "guest").map(([id, p]) => \`<option value="\${esc(id)}" \${id === cur ? "selected" : ""}>\${esc(p.name)}</option>\`).join("");
  $("users").innerHTML =
    "<tr><th>メール</th><th>プラン</th><th>今日の利用</th><th>状態</th><th></th></tr>" +
    (S.users.map((u) => \`<tr data-e="\${esc(u.email)}"><td>\${esc(u.label ? u.label + " (" + u.email.split(":")[0] + ")" : u.email)}</td>
      <td><select class="pl" aria-label="プラン">\${opts(u.plan)}</select></td><td>\${u.used}</td>
      <td><button class="sus" type="button">\${u.suspended ? "停止中 → 解除" : "有効 → 停止"}</button></td>
      <td><button class="rm" type="button">削除</button></td></tr>\`).join("") || "<tr><td>まだユーザーがいません</td></tr>");
}
async function act(method, tr, body) {
  try { await api(method, "/admin/api/users/" + encodeURIComponent(tr.dataset.e), body); await load(); } catch (e) { alert(e.message); }
}
$("users").onchange = (e) => { if (e.target.classList.contains("pl")) act("PATCH", e.target.closest("tr"), { plan: e.target.value }); };
$("users").onclick = (e) => {
  const tr = e.target.closest("tr"); if (!tr?.dataset.e) return;
  const u = S.users.find((x) => x.email === tr.dataset.e), c = e.target.classList;
  if (c.contains("sus")) act("PATCH", tr, { suspended: !u.suspended });
  if (c.contains("rm") && confirm(u.email + " を削除しますか?")) act("DELETE", tr);
};

$("go").onclick = async () => {
  try { await api("POST", "/admin/login", { password: $("pw").value }); $("pw").value = ""; $("err").textContent = ""; load(); }
  catch (e) { $("err").textContent = e.message; }
};
$("pw").onkeydown = (e) => { if (e.key === "Enter") $("go").click(); };
load();
</script>
</body>
</html>
`;
