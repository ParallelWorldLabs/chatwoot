// BlueWMS 名片服务 — Chatwoot Dashboard App 后端
// 零依赖 Node（>=18），数据存 data/cards.json，头像存 public/avatars/
//
// 权限模型：
//   - 客服（agent）只能看/改自己的名片
//   - 管理员（administrator）可以 CRUD 所有人
//   - 身份来源：请求头 x-chatwoot-token（客服个人 access token），服务端拿它调
//     Chatwoot /api/v1/profile 核实身份和角色，不信任前端自报。
//
// 与桥的集成：GET /api/card/for-conversation/:convId  → 桥调用（用 bot token 鉴权），
//   返回该会话负责人（assignee）的名片；无负责人 → 公司默认名片。

import http from "node:http";
import QRCode from "qrcode";
import sharp from "sharp";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_FILE = path.join(__dirname, "data", "cards.json");
const AVATAR_DIR = path.join(__dirname, "public", "avatars");
const PUBLIC_DIR = path.join(__dirname, "public");

const CFG = {
  port: Number(process.env.CARD_PORT || 8400),
  chatwootBase: process.env.CHATWOOT_BASE_URL || "https://chat.blueaisoft.com",
  // 给客户浏览器加载 SDK 用的公网地址（服务端调 API 可走内网，两者分开）
  chatwootPublic: process.env.CHATWOOT_PUBLIC_URL || process.env.CHATWOOT_BASE_URL || "https://chat.blueaisoft.com",
  accountId: Number(process.env.CHATWOOT_ACCOUNT_ID || 1),
  // 桥调用用这个 token 鉴权（桥自己的 bot token 之一即可）
  bridgeTokens: (process.env.CARD_BRIDGE_TOKENS || "").split(",").map(s => s.trim()).filter(Boolean),
  // 列客服/Bot 列表需要管理员权限（bot token 会 403）；只用于读列表
  adminToken: process.env.CHATWOOT_ADMIN_TOKEN || "",
  publicBase: process.env.CARD_PUBLIC_BASE || "", // 名片页公网地址前缀，如 https://chat.blueaisoft.com/card-service
};

const INVITE_FILE = path.join(__dirname, "data", "invites.json");
const loadInvites = () => {
  try { return JSON.parse(fs.readFileSync(INVITE_FILE, "utf8")); } catch { return { invites: [] }; }
};
const saveInvites = d => fs.writeFileSync(INVITE_FILE, JSON.stringify(d, null, 2));
if (!fs.existsSync(INVITE_FILE)) fs.writeFileSync(INVITE_FILE, JSON.stringify({ invites: [] }, null, 2));

fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
fs.mkdirSync(AVATAR_DIR, { recursive: true });
if (!fs.existsSync(DATA_FILE)) fs.writeFileSync(DATA_FILE, JSON.stringify({ cards: [] }, null, 2));

// ── 数据层 ──
function load() { return JSON.parse(fs.readFileSync(DATA_FILE, "utf8")); }
function save(db) { fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2)); }

// ── 品牌（渠道）──
// 一个品牌对应一组收件箱；名片必须挂在品牌下，选卡时绝不跨品牌，
// 否则卓风（inbox 8）的客户会收到 BlueWMS 的名片。
function ensureBrands(db) {
  if (!Array.isArray(db.brands)) db.brands = [];
  return db.brands;
}
function brandForInbox(db, inboxId) {
  const id = Number(inboxId);
  if (!id) return null;
  return ensureBrands(db).find((b) => (b.inboxes || []).map(Number).includes(id)) || null;
}
function brandById(db, brandId) {
  return ensureBrands(db).find((b) => b.id === brandId) || null;
}
/** 设某品牌的默认名片（同时同步卡的 isDefault 便于列表显示） */
function setBrandDefault(db, brandId, cardId) {
  const b = brandById(db, brandId);
  if (!b) return false;
  b.defaultCardId = cardId || null;
  db.cards.forEach((c) => {
    if ((c.brand || "") === brandId) c.isDefault = c.id === cardId;
  });
  return true;
}

// ── 身份核实（服务端调 Chatwoot，不信前端）──
const profileCache = new Map(); // token -> { exp, profile }
async function resolveAgent(token) {
  if (!token) return null;
  const hit = profileCache.get(token);
  if (hit && hit.exp > Date.now()) return hit.profile;
  const res = await fetch(`${CFG.chatwootBase}/api/v1/profile`, {
    headers: { "api-access-token": token }, // 连字符！nginx 丢下划线头
  });
  if (!res.ok) return null;
  const p = await res.json();
  const acct = (p.accounts || []).find(a => a.id === CFG.accountId) || (p.accounts || [])[0];
  const profile = {
    id: p.id, name: p.name, email: p.email,
    role: acct?.role || p.role, // administrator / agent
    type: p.type,               // SuperAdmin 时 type=SuperAdmin
    isAdmin: p.type === "SuperAdmin" || acct?.role === "administrator" || p.role === "administrator",
  };
  profileCache.set(token, { exp: Date.now() + 5 * 60 * 1000, profile });
  return profile;
}

// ── 可选归属：Chatwoot 的人类客服 + AgentBot ──
let ownersCache = { exp: 0, list: [] };
async function fetchOwners() {
  if (ownersCache.exp > Date.now()) return ownersCache.list;
  const h = { "api-access-token": CFG.adminToken || CFG.bridgeTokens[0] };
  const list = [];
  try {
    const r = await fetch(`${CFG.chatwootBase}/api/v1/accounts/${CFG.accountId}/agents`, { headers: h });
    if (r.ok) {
      for (const a of await r.json()) list.push({ type: "user", id: a.id, name: a.name || a.email || `user ${a.id}` });
    }
  } catch {}
  try {
    const r = await fetch(`${CFG.chatwootBase}/api/v1/accounts/${CFG.accountId}/agent_bots`, { headers: h });
    if (r.ok) {
      for (const b of await r.json()) list.push({ type: "agent_bot", id: b.id, name: b.name || `bot ${b.id}` });
    }
  } catch {}
  ownersCache = { exp: Date.now() + 5 * 60 * 1000, list };
  return list;
}

/** 归属：非管理员强制是自己；管理员可按 body.ownerType/ownerId 指定，名字以 Chatwoot 为准。 */
async function resolveOwner(me, body) {
  const self = { ownerId: me.id, ownerName: me.name, ownerType: "user" };
  if (!me.isAdmin) return self;
  const raw = body.ownerId;
  if (raw === undefined || raw === null || raw === "") return self;
  const wantType = body.ownerType === "agent_bot" ? "agent_bot" : "user";
  const wantId = Number(raw);
  if (!Number.isInteger(wantId) || wantId <= 0) return self;
  const hit = (await fetchOwners()).find(o => o.type === wantType && o.id === wantId);
  return hit ? { ownerId: hit.id, ownerName: hit.name, ownerType: hit.type } : self;
}

// ── 工具 ──
const json = (res, code, obj) => {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*" });
  res.end(JSON.stringify(obj));
};
const readBody = req => new Promise(r => { let b = ""; req.on("data", c => b += c); req.on("end", () => r(b)); });
const mime = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".png": "image/png", ".webp": "image/webp", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".svg": "image/svg+xml", ".ico": "image/x-icon" };
const newId = () => crypto.randomBytes(6).toString("hex"); // 12 位短 id，够用且好抄

// ── 路由 ──
async function handle(req, res) {
  const url = new URL(req.url, "http://x");
  // 支持挂在反代子路径下（如 /card-service/）：剥掉前缀再路由
  let p = url.pathname;
  for (const prefix of (process.env.CARD_BASE_PATH || "/card-service").split(",").map(s => s.trim()).filter(Boolean)) {
    if (p === prefix) { p = "/"; break; }
    if (p.startsWith(prefix + "/")) { p = p.slice(prefix.length); break; }
  }
  const token = req.headers["x-chatwoot-token"];

  // 静态文件
  if (p === "/" || p === "/admin") { return serve(res, path.join(PUBLIC_DIR, "admin.html")); }
  const qrm = p.match(/^\/qr\/([a-z0-9]+)\.png$/);
  if (qrm) { return serveCardQr(res, qrm[1]); }
  if (p === "/card" || /^\/c\/[a-z0-9]+$/.test(p)) { return serveCardPage(req, res); }
  if (p.startsWith("/avatars/")) { return serve(res, path.join(AVATAR_DIR, path.basename(p)), {"Cache-Control": "public, max-age=31536000, immutable"}); }
  if (p.startsWith("/static/")) { return serve(res, path.join(PUBLIC_DIR, p.slice(8))); }

  // 健康检查
  if (p === "/healthz") return json(res, 200, { ok: true, cards: load().cards.length });
  // vCard 下载：微信内置浏览器不支持 a[download] + data URI，改由服务端返回附件
  const vcfm = p.match(/^\/api\/public\/card\/([a-z0-9]+)\/vcf$/);
  if (vcfm && req.method === "GET") {
    const c = load().cards.find(x => x.id === vcfm[1]);
    if (!c) { res.writeHead(404); return res.end("not found"); }
    const vEsc = s => String(s || "").replace(/[\\;,]/g, m => "\\" + m);
    const vcfBody = [
      "BEGIN:VCARD", "VERSION:3.0",
      `FN:${vEsc(c.name)}`,
      `ORG:${vEsc(c.company)}`,
      `TITLE:${vEsc(c.title)}`,
      `TEL;TYPE=CELL:${vEsc(c.phone)}`,
      c.email ? `EMAIL;TYPE=INTERNET:${vEsc(c.email)}` : "",
      c.website ? `URL:${vEsc(c.website.startsWith("http") ? c.website : "https://" + c.website)}` : "",
      c.bio ? `NOTE:${vEsc(c.bio)}` : "",
      "END:VCARD",
    ].filter(Boolean).join("\r\n");
    res.writeHead(200, {
      "Content-Type": "text/vcard; charset=utf-8",
      "Content-Disposition": `attachment; filename="card-${vcfm[1]}.vcf"`,
      "Cache-Control": "no-store",
    });
    return res.end(vcfBody);
  }


  // 公开读单张名片（客户打开名片页时用，无鉴权，只暴露名片字段）——必须在身份检查之前
  const pub = p.match(/^\/api\/public\/card\/([a-z0-9]+)$/);
  if (pub && req.method === "GET") {
    const c = load().cards.find(x => x.id === pub[1]);
    if (!c) return json(res, 404, { error: "not found" });
    return json(res, 200, { card: publicView(c), chatwoot: { baseUrl: CFG.chatwootPublic, websiteToken: String(c.websiteToken || process.env.CARD_WEBSITE_TOKEN || "") } });
  }

  // ── 桥调用：取会话负责人的名片 ──
  if (p.startsWith("/api/card/for-conversation/") && req.method === "GET") {
    if (!CFG.bridgeTokens.includes(token)) return json(res, 401, { error: "bridge auth" });
    const convId = p.split("/").pop();
    const db = load();
    const card = await cardForConversation(convId, db);
    if (!card) return json(res, 404, { error: "no card" });
    return json(res, 200, { card, url: cardUrl(card) });
  }

  // ── 以下全部需要 Chatwoot 身份 ──
  // ═══ 员工自助建卡（邀请码）/ 自助编辑（专属链接）：免登录 ═══
  if (p === "/join" || p === "/edit") { return serve(res, path.join(PUBLIC_DIR, "join.html")); }

  // 用邀请码建卡（免登录）
  if (p === "/api/join" && req.method === "POST") {
    const body = JSON.parse((await readBody(req)) || "{}");
    const code = String(body.code || "").trim();
    const inv = loadInvites().invites.find(i => i.code === code && i.enabled);
    if (!inv) return json(res, 403, { error: "邀请码无效或已停用" });
    let avatar = String(body.avatar || "").trim();
    const savedJoin = await saveAvatarFromDataUrl(body.dataUrl);
    if (savedJoin) avatar = savedJoin;
    const card = normalize({ ...body, avatar }, { isAdmin: false });
    if (!card) return json(res, 400, { error: "姓名和电话必填" });
    const db = load();
    card.id = newId();
    card.editKey = crypto.randomBytes(12).toString("hex");
    card.ownerId = 0; card.ownerType = "none"; card.ownerName = String(body.name || "").trim();
    card.createdVia = `invite:${code}`;
    card.brand = inv.brandId || (ensureBrands(db)[0]?.id ?? "");
    card.isDefault = false;
    db.cards.push(card); save(db);
    return json(res, 200, {
      card: publicView(card),
      url: cardUrl(card),
      editUrl: `${CFG.publicBase}/edit?k=${card.editKey}`,
    });
  }

  // 用专属链接读取/修改自己的卡（免登录）
  if (p === "/api/join/card") {
    const key = url.searchParams.get("k") || "";
    const db = load();
    const idx = db.cards.findIndex(c => c.editKey && c.editKey === key);
    if (idx < 0) return json(res, 404, { error: "链接无效" });
    const c = db.cards[idx];
    if (req.method === "GET") {
      return json(res, 200, { card: publicView(c), url: cardUrl(c), editUrl: `${CFG.publicBase}/edit?k=${c.editKey}` });
    }
    if (req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      let avatar = String(body.avatar || c.avatar || "").trim();
      const savedEdit = await saveAvatarFromDataUrl(body.dataUrl);
      if (savedEdit) avatar = savedEdit;
      const upd = normalize({ ...c, ...body, avatar }, { isAdmin: false });
      if (!upd) return json(res, 400, { error: "姓名和电话必填" });
      upd.id = c.id; upd.editKey = c.editKey;
      upd.ownerId = c.ownerId; upd.ownerType = c.ownerType; upd.ownerName = c.ownerName;
      upd.isDefault = false; upd.createdVia = c.createdVia;
      db.cards[idx] = upd; save(db);
      return json(res, 200, { card: publicView(upd), url: cardUrl(upd), editUrl: `${CFG.publicBase}/edit?k=${c.editKey}` });
    }
  }


  const me = await resolveAgent(token);
  if (!me) return json(res, 401, { error: "unauthorized" });

  // 我的名片（附公网 URL，供「复制名片链接」用，避免前端拼错）
  if (p === "/api/owners" && req.method === "GET") {
    if (!me.isAdmin) return json(res, 403, { error: "需要管理员" });
    const list = (await fetchOwners()).slice();
    list.push({ type: "user", id: me.id, name: `${me.name}（我）` });
    // 去重（自己可能已经在 agents 里）
    const seen = new Set();
    const uniq = list.filter(o => { const k = o.type + ":" + o.id; if (seen.has(k)) return false; seen.add(k); return true; });
    return json(res, 200, { owners: uniq });
  }

  // ═══ 邀请码管理（管理员）═══
  // 生成/查看邀请码（管理员）
  if (p === "/api/invites" && req.method === "POST") {
    if (!me.isAdmin) return json(res, 403, { error: "需要管理员" });
    const body = JSON.parse((await readBody(req)) || "{}");
    const db = loadInvites();
    const code = String(body.code || "").trim() || crypto.randomBytes(4).toString("hex");
    if (db.invites.some(x => x.code === code)) return json(res, 400, { error: "邀请码已存在" });
    const inv = {
      code,
      label: String(body.label || "").trim(),
      brandId: String(body.brandId || "").trim() || (ensureBrands(load())[0]?.id ?? ""),
      createdAt: new Date().toISOString(),
      enabled: true,
    };
    db.invites.push(inv); saveInvites(db);
    return json(res, 200, { invite: inv, joinUrl: `${CFG.publicBase}/join?code=${encodeURIComponent(code)}` });
  }
  // 停用 / 启用邀请码
  if (p === "/api/invites/toggle" && req.method === "POST") {
    if (!me.isAdmin) return json(res, 403, { error: "需要管理员" });
    const body = JSON.parse((await readBody(req)) || "{}");
    const code = String(body.code || "").trim();
    const db = loadInvites();
    const inv = db.invites.find(i => i.code === code);
    if (!inv) return json(res, 404, { error: "邀请码不存在" });
    inv.enabled = !inv.enabled;           // 不传就用取反；传了就用传的值
    if (typeof body.enabled === "boolean") inv.enabled = body.enabled;
    saveInvites(db);
    return json(res, 200, { invite: inv });
  }

  if (p === "/api/invites" && req.method === "GET") {
    if (!me.isAdmin) return json(res, 403, { error: "需要管理员" });
    const db = loadInvites();
    return json(res, 200, {
      invites: db.invites.map(i => ({ ...i, joinUrl: `${CFG.publicBase}/join?code=${encodeURIComponent(i.code)}` })),
    });
  }

  if (p === "/api/me" && req.method === "GET") {
    const db = load();
    return json(res, 200, {
      me,
      cards: (me.isAdmin ? db.cards : db.cards.filter((c) => c.ownerId === me.id)).map((c) => ({
        ...c,
        url: cardUrl(c),
      })),
      brands: ensureBrands(db).map((b) => ({
        ...b,
        cardCount: db.cards.filter((c) => (c.brand || "") === b.id).length,
      })),
    });
  }

  // 名片列表：客服看自己的，管理员看全部
  if (p === "/api/cards" && req.method === "GET") {
    const db = load();
    const cards = me.isAdmin ? db.cards : db.cards.filter(c => c.ownerId === me.id);
    return json(res, 200, { cards: cards.map(c => ({ ...c, url: cardUrl(c) })) });
  }

  // 新建
  if (p === "/api/cards" && req.method === "POST") {
    const body = JSON.parse(await readBody(req) || "{}");
    const card = normalize(body, me);
    if (!card) return json(res, 400, { error: "姓名和电话必填" });
    const db = load();
    card.id = newId();
    Object.assign(card, await resolveOwner(me, body));
    // 品牌：显式传就用传的，否则落到第一个品牌
    card.brand = String(body.brand || "").trim() || (ensureBrands(db)[0]?.id ?? "");
    card.isDefault = false;
    if (body.isDefault && me.isAdmin && card.brand) setBrandDefault(db, card.brand, card.id);
    db.cards.push(card); save(db);
    return json(res, 200, { card, url: cardUrl(card) });
  }

  // 改 / 删
  const m = p.match(/^\/api\/cards\/([a-z0-9]+)$/);
  if (m) {
    const db = load(); const i = db.cards.findIndex(c => c.id === m[1]);
    if (i < 0) return json(res, 404, { error: "not found" });
    const c = db.cards[i];
    if (c.ownerId !== me.id && !me.isAdmin) return json(res, 403, { error: "不是你的名片" });

    if (req.method === "PUT") {
      const body = JSON.parse(await readBody(req) || "{}");
      const upd = normalize({ ...c, ...body }, me);
      if (!upd) return json(res, 400, { error: "姓名和电话必填" });
      upd.id = c.id;
      const keepOwner = { ownerId: c.ownerId, ownerName: c.ownerName, ownerType: c.ownerType || "user" };
      const asked = body.ownerId === undefined ? keepOwner : await resolveOwner(me, body);
      Object.assign(upd, asked);
      upd.brand = String(body.brand || c.brand || "").trim() || (ensureBrands(db)[0]?.id ?? "");
      upd.isDefault = false;
      db.cards[i] = upd;
      if (body.isDefault && me.isAdmin && upd.brand) setBrandDefault(db, upd.brand, upd.id);
      save(db);
      return json(res, 200, { card: upd, url: cardUrl(upd) });
    }
    if (req.method === "DELETE") { db.cards.splice(i, 1); save(db); return json(res, 200, { ok: true }); }
  }

  // ── 品牌（渠道）：一个品牌 = 一组收件箱 ──
  if (p === "/api/brands" && req.method === "GET") {
    if (!me.isAdmin) return json(res, 403, { error: "需要管理员" });
    const db = load();
    return json(res, 200, {
      brands: ensureBrands(db).map((b) => ({
        ...b,
        cardCount: db.cards.filter((c) => (c.brand || "") === b.id).length,
      })),
    });
  }
  if (p === "/api/brands" && req.method === "POST") {
    if (!me.isAdmin) return json(res, 403, { error: "需要管理员" });
    const body = JSON.parse((await readBody(req)) || "{}");
    const db = load();
    const name = String(body.name || "").trim();
    if (!name) return json(res, 400, { error: "品牌名不能为空" });
    const id = String(body.id || "").trim() || "b" + crypto.randomBytes(3).toString("hex");
    if (brandById(db, id)) return json(res, 400, { error: "品牌 id 已存在" });
    const inboxes = (Array.isArray(body.inboxes) ? body.inboxes : []).map(Number).filter(Boolean);
    const b = { id, name, inboxes, defaultCardId: null };
    ensureBrands(db).push(b);
    save(db);
    return json(res, 200, { brand: b });
  }
  const bm = p.match(/^\/api\/brands\/([a-zA-Z0-9_-]+)$/);
  if (bm) {
    if (!me.isAdmin) return json(res, 403, { error: "需要管理员" });
    const db = load();
    const b = brandById(db, bm[1]);
    if (!b) return json(res, 404, { error: "品牌不存在" });
    if (req.method === "PATCH") {
      const body = JSON.parse((await readBody(req)) || "{}");
      if (body.name !== undefined) b.name = String(body.name || "").trim() || b.name;
      if (Array.isArray(body.inboxes)) b.inboxes = body.inboxes.map(Number).filter(Boolean);
      if (body.defaultCardId !== undefined) setBrandDefault(db, b.id, body.defaultCardId || null);
      save(db);
      return json(res, 200, { brand: b });
    }
    if (req.method === "DELETE") {
      if (db.cards.some((c) => (c.brand || "") === b.id)) {
        return json(res, 400, { error: "该品牌下还有名片，先移走或删除" });
      }
      db.brands = ensureBrands(db).filter((x) => x.id !== b.id);
      save(db);
      return json(res, 200, { ok: true });
    }
  }

  json(res, 404, { error: "unknown route" });
}

// ── 名片字段 ──
function normalize(b, me) {
  const name = String(b.name || "").trim();
  const phone = String(b.phone || "").trim();
  if (!name || !phone) return null;
  return {
    name, phone,
    title: String(b.title || "").trim(),
    company: String(b.company || "BlueWMS").trim(),
    email: String(b.email || "").trim(),
    website: String(b.website || "").trim(),
    wechatSameAsPhone: b.wechatSameAsPhone !== false,
    telegram: String(b.telegram || "").trim(),
    // 企业微信「联系我」链接：https://work.weixin.qq.com/kfid/xxx 或 wework://
    wecom: String(b.wecom || "").trim(),
    avatar: String(b.avatar || "").trim(), // /avatars/xxx.png
    bio: String(b.bio || "").trim(),
  };
}
/**
 * 保存头像：手机原图常常 1~4MB，而页面只显示 132px。
 * 统一压成 400px 以内的 webp（~20KB），加载快且看不出差别。
 */
async function saveAvatarFromDataUrl(dataUrl) {
  const m = String(dataUrl || "").match(/^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/);
  if (!m) return null;
  try {
    const buf = Buffer.from(m[2], "base64");
    const out = await sharp(buf)
      .rotate()                                     // 按 EXIF 自动转正（手机竖拍常见）
      .resize(400, 400, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 82 })
      .toBuffer();
    const file = `${newId()}.webp`;
    fs.writeFileSync(path.join(AVATAR_DIR, file), out);
    return `avatars/${file}`;
  } catch {
    return null;
  }
}

const publicView = c => ({ id: c.id, name: c.name, title: c.title, company: c.company, phone: c.phone, email: c.email, website: c.website, wechatSameAsPhone: c.wechatSameAsPhone, telegram: c.telegram, wecom: c.wecom, avatar: c.avatar, bio: c.bio });
function myCards(me) { const db = load(); return me.isAdmin ? db.cards : db.cards.filter(c => c.ownerId === me.id); }
function cardUrl(c) { return `${CFG.publicBase}/c/${c.id}`; }

// 查会话负责人 → 名片；用桥 token 查会话，避免暴露 bot token 给前端
async function cardForConversation(convId, db) {
  let inboxId = null;
  let assignee = null;
  let wantedCardId = null;
  try {
    const token = CFG.bridgeTokens[0];
    const r = await fetch(`${CFG.chatwootBase}/api/v1/accounts/${CFG.accountId}/conversations/${convId}`, {
      headers: { "api-access-token": token },
    });
    if (r.ok) {
      const conv = await r.json();
      inboxId = conv.inbox_id;
      wantedCardId = conv.custom_attributes && conv.custom_attributes.card_id;
      assignee = conv.meta && conv.meta.assignee;
    }
  } catch {}

  const brand = brandForInbox(db, inboxId);
  // 配了品牌就只在该品牌内挑，绝不退到别的品牌
  const inBrand = (c) => (brand ? (c.brand || "") === brand.id : true);

  // ① 从名片页进来的会话：名片页写了 card_id，就发那张（必须同品牌）
  if (wantedCardId) {
    const picked = db.cards.find((c) => c.id === wantedCardId);
    if (picked && inBrand(picked)) return picked;
  }

  // ② 该品牌下，按会话负责人找（人 / Bot 各自编号，必须按类型匹配）
  if (assignee && assignee.id) {
    const at = assignee.type === "agent_bot" || assignee.bot_type ? "agent_bot" : "user";
    const own = db.cards.find(
      (c) => inBrand(c) && c.ownerId === assignee.id && (c.ownerType || "user") === at,
    );
    if (own) return own;
  }

  // ③ 该品牌的默认卡
  if (brand) {
    const byId = brand.defaultCardId ? db.cards.find((c) => c.id === brand.defaultCardId) : null;
    if (byId && inBrand(byId)) return byId;
    // 这个品牌还没有卡（例如卓风）→ 返回 null，让插件走兜底文案，
    // 绝不能拿别的品牌的名片顶上
    return null;
  }

  // ④ 没配置品牌的收件箱（测试箱等）→ 保持旧行为
  return db.cards.find((c) => c.isDefault) || db.cards[0] || null;
}

// ── 静态文件服务 ──
function serve(res, file, headers) {
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end("not found"); }
    const ext = path.extname(file);
    res.writeHead(200, Object.assign({
      "Content-Type": mime[ext] || "application/octet-stream",
      "Cache-Control": "no-cache",
    }, headers || {}));
    res.end(buf);
  });
}

// 名片页服务端渲染：注入 title / description / og，微信分享时才有正经标题和缩略图
async function serveCardQr(res, id) {
  const c = load().cards.find(x => x.id === id);
  if (!c) { res.writeHead(404); return res.end("not found"); }
  try {
    // 二维码内容 = 名片短链接：微信扫一扫或长按识别都能直接打开 H5（按钮全在）
    const png = await QRCode.toBuffer(cardUrl(c), { type: "png", width: 720, margin: 2 });
    res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" });
    res.end(png);
  } catch {
    res.writeHead(500);
    res.end("qr error");
  }
}

function serveCardPage(req, res) {
  const url = new URL(req.url, "http://x");
  const id = url.searchParams.get("id")
    || (url.pathname.match(/\/c\/([a-z0-9]+)$/)?.[1] ?? "");
  const c = id ? load().cards.find(x => x.id === id) : null;
  const h = s => String(s || "").replace(/[&<>"]/g, m => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[m]));
  const title = c
    ? `${c.name}${c.title ? " · " + c.title : ""}${c.company ? " @ " + c.company : ""}`
    : "电子名片";
  const desc = c
    ? (c.bio || `${c.company || ""} ${c.title || ""} 名片，点击直接对话`.replace(/\s+/g, " ").trim())
    : "电子名片";
  const img = (c && c.avatar) ? `${CFG.publicBase}/${String(c.avatar).replace(/^\//, "")}` : "";
  const meta = [
    `<title>${h(title)}</title>`,
    `<meta name="description" content="${h(desc)}">`,
    `<meta property="og:type" content="profile">`,
    `<meta property="og:title" content="${h(title)}">`,
    `<meta property="og:description" content="${h(desc)}">`,
    img ? `<meta property="og:image" content="${h(img)}">` : "",
    `<meta name="twitter:card" content="summary">`,
  ].filter(Boolean).join("\n  ");
  fs.readFile(path.join(PUBLIC_DIR, "card.html"), "utf8", (err, tpl) => {
    if (err) { res.writeHead(500); return res.end("template missing"); }
    const html = tpl.includes("<!--CARD_META-->")
      ? tpl.replace("<!--CARD_META-->", meta)
      : tpl.replace("</head>", meta + "\n</head>");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(html);
  });
}

// 头像上传走另一个简单入口（multipart 太重，前端用 base64 JSON）
const _handle = handle;
handle = async function (req, res) {
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/api/upload-avatar" && req.method === "POST") {
    const me = await resolveAgent(req.headers["x-chatwoot-token"]);
    if (!me) return json(res, 401, { error: "unauthorized" });
    const { dataUrl } = JSON.parse(await readBody(req) || "{}");
    const saved = await saveAvatarFromDataUrl(dataUrl);
    if (!saved) return json(res, 400, { error: "bad image" });
    return json(res, 200, { avatar: saved });
  }
  return _handle(req, res);
};

// 监听局域网（和桥的 *:8300 一样），让 Chatwoot 服务器(205)和客服浏览器能访问
http.createServer((req, res) => handle(req, res).catch(e => json(res, 500, { error: String(e) })))
  .listen(CFG.port, "0.0.0.0", () => console.log(`[card-service] listening 0.0.0.0:${CFG.port}, cards=${load().cards.length}`));
