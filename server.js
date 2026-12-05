import crypto from "node:crypto";
import fs from "node:fs";
import nodemailer from "nodemailer";
import express from "express";
import Anthropic from "@anthropic-ai/sdk";

const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(express.static("public"));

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
app.get("/admin", (_, res) => res.sendFile("admin.html", { root: "public" }));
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
