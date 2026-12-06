import { DurableObject } from "cloudflare:workers";

const MAX_HISTORY = 100;   // 저장할 최근 메시지 수
const MAX_LEN = 300;       // 메시지 최대 글자 수
const COOLDOWN_MS = 700;   // 도배 방지 간격
const ADMIN_NICK = "★관리자★";
const GHOST_SLOTS = 140;   // 유령 접속자 후보 수
const GHOST_MIN = 50;      // 유령 접속자 최소 (대략)
const GHOST_MAX = 100;     // 유령 접속자 최대 (대략)
const PRESENCE_TICK = 45000; // 유령 접속자 목록 갱신 주기
const MAX_RAW = 2000;        // 한 번에 받을 수 있는 데이터 최대 크기
const MAX_CONN_PER_IP = 8;   // 같은 곳(IP)에서 동시에 열 수 있는 창 수
const LOGIN_MAX_FAILS = 5;   // 로그인 비밀번호 연속 실패 허용 횟수 (관리자/회원 공통)
const LOGIN_LOCK_MS = 15 * 60000; // 넘으면 15분 동안 로그인 잠금
const MEMBER_SESSION_MS = 30 * 24 * 3600e3; // 회원 로그인 유지 30일
const ADMIN_SESSION_MS = 12 * 3600e3;       // 관리자 로그인 유지 12시간
const MAX_PENDING_PER_IP = 3;   // 한 곳에서 동시에 넣을 수 있는 가입 신청 수
const MAX_PENDING_TOTAL = 300;  // 전체 대기 중 가입 신청 최대
const ID_RE = /^[a-z0-9_가-힣]{2,12}$/;

const WORDS = [
  "guest", "toto", "dark", "lucky", "champion", "shadow", "ghost", "neo",
  "cyber", "zero", "matrix", "phantom", "angel", "dragon", "user", "better",
  "anonymous", "nightowl", "pixel", "modem", "winamp", "dialup", "error", "exe",
  "admin_x", "sniper", "blue", "red", "king", "killer", "star", "moon",
];
const SUFFIX = ["", "", "_king", "_01", "_x", "_kr", "zz", "88", "777"];

function nickFrom(rand) {
  const w = WORDS[Math.floor(rand() * WORDS.length)];
  const s = SUFFIX[Math.floor(rand() * SUFFIX.length)];
  const n = Math.floor(rand() * 1000);
  return `${w}${s}${n}`;
}
const randomNick = () => nickFrom(Math.random);

// 같은 시드면 항상 같은 값 → 모든 사람에게 같은 유령 목록이 보임
function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 전체 붐비는 정도 (0~1): 15분마다 새 목표값, 그 사이는 부드럽게 이어짐
function crowdLevel(now) {
  const B = 15 * 60000, k = Math.floor(now / B), t = (now % B) / B;
  const a = seeded(k * 7919 + 1)(), b = seeded((k + 1) * 7919 + 1)();
  const sm = t * t * (3 - 2 * t);
  return a + (b - a) * sm;
}

// 유령 접속자: 각자 몇 분씩 들어왔다 나갔다 하는 가짜 닉네임 (저장 안 함, 매번 계산)
function ghosts() {
  const now = Date.now(), out = [];
  const p = (GHOST_MIN + (GHOST_MAX - GHOST_MIN) * crowdLevel(now)) / GHOST_SLOTS;
  const off = [];
  for (let i = 0; i < GHOST_SLOTS; i++) {
    const period = (5 + ((i * 7) % 16)) * 60000;   // 각자 5~20분마다 들어왔다/나갔다
    const k = Math.floor((now + i * 37117) / period);
    const r = seeded(i * 1000003 + k);
    (r() < p ? out : off).push(nickFrom(r));
  }
  while (out.length < GHOST_MIN && off.length) out.push(off.shift());   // 범위 보정
  return out.slice(0, GHOST_MAX);
}

function sortKey(s) {
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h;
}

async function hashIp(ip, salt) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}|${ip}`));
  return [...new Uint8Array(d)].slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("");
}

const strip = ({ h, uid, ...m }) => m; // IP 해시와 회원 ID는 절대 다른 사람 브라우저로 보내지 않음 (익명 유지)

// 비밀번호 비교: 글자 하나씩 비교하면 걸린 시간으로 추측할 수 있어서, 해시끼리 한 번에 비교
async function sameSecret(a, b) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(a)), crypto.subtle.digest("SHA-256", enc.encode(b))]);
  return crypto.subtle.timingSafeEqual(x, y);
}

// ───── 회원 비밀번호: 원문은 저장하지 않고 PBKDF2로 변환한 값만 저장 ─────
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function derive(pw, salt) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pw), "PBKDF2", false, ["deriveBits"]);
  return crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 100000 }, key, 256);
}
async function hashPw(pw) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return { salt: b64(salt), hash: b64(await derive(pw, salt)) };
}
async function checkPw(pw, rec) {
  const got = await derive(pw, unb64(rec.salt));
  const want = unb64(rec.hash);
  return got.byteLength === want.byteLength && crypto.subtle.timingSafeEqual(got, want);
}
const newToken = () => b64(crypto.getRandomValues(new Uint8Array(32))).replace(/[+/=]/g, (c) => ({ "+": "-", "/": "_", "=": "" })[c]);

function json(obj, status = 200, headers = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers } });
}
const cookie = (token, ms) => `sid=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${Math.floor(ms / 1000)}`;
function readSid(request) {
  const m = /(?:^|;\s*)sid=([A-Za-z0-9_-]{20,64})/.exec(request.headers.get("Cookie") || "");
  return m ? m[1] : null;
}
const sameOrigin = (request, url) => {
  const o = request.headers.get("Origin");
  if (!o) return false;
  try { return new URL(o).host === url.host; } catch { return false; }
};

// ───── 사이트 임시 닫기: true = 닫힘 페이지만 보임 / false = 정상 운영 ─────
// (채팅 기록, 회원 정보는 그대로 보존됨)
const SITE_CLOSED = true;

// ───── 회원 정보 일괄 삭제: 이 값을 새 값으로 바꿔 배포하면, 사이트에 처음 접속이 들어올 때 한 번만 실행됨 ─────
// 삭제 대상: 회원 계정, 가입 요청, 로그인 상태 (채팅 기록/차단 목록은 유지)
const MEMBER_WIPE_ID = "wipe-2026-12-06";

const CLOSED_HTML = `<!DOCTYPE html>
<html lang="ko"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>2001.EXE - 사이트 점검 중</title>
<style>
  html,body{margin:0;height:100%}
  body{background:#3a6ea5;display:grid;place-items:center;font:14px/1.7 "Dotum","돋움","Gulim",sans-serif;padding:12px;box-sizing:border-box}
  .win{width:420px;max-width:100%;background:#d4d0c8;padding:3px;box-shadow:inset -1px -1px #404040,inset 1px 1px #d4d0c8,inset -2px -2px #808080,inset 2px 2px #fff,4px 4px 14px rgba(0,0,0,.45)}
  .tb{background:linear-gradient(90deg,#0a246a,#3a6ec8 55%,#a6caf0);color:#fff;font:bold 13px Tahoma,"Dotum",sans-serif;padding:3px 6px}
  .bd{background:radial-gradient(ellipse at 50% 0,#1b3c9a,#061340 60%,#020822);color:#e8eeff;text-align:center;padding:26px 18px;border:2px solid #3b6dff;margin:3px}
  h1{margin:0 0 6px;font:italic 900 34px "Arial Black",Impact,sans-serif;letter-spacing:-1px;color:#e8eef4;text-shadow:2px 3px 0 #000,0 0 10px #3a7dff}
  h1 em{color:#ff3a3a}
  .t{font:900 20px "Malgun Gothic",sans-serif;margin:10px 0;animation:r .8s steps(1) infinite}
  @keyframes r{0%{color:#ff3cf0}25%{color:#ffe14a}50%{color:#3cff6a}75%{color:#2ab8ff}}
  .y{color:#ffe14a;font-weight:bold}.g{color:#9aa8cc;font-size:12px}
  .ft{display:flex;justify-content:flex-end;padding:4px 6px}
  .ft span{padding:3px 18px;background:#d4d0c8;box-shadow:inset -1px -1px #404040,inset 1px 1px #fff,inset -2px -2px #808080,0 0 0 1px #000}
</style></head><body>
<div class="win"><div class="tb">2001.EXE - Microsoft Internet Explorer</div>
<div class="bd">
  <h1>2001<em>.EXE</em></h1>
  <div class="t">★☆ 사이트 점검 중 ☆★</div>
  <p>지금은 사이트가 <span class="y">잠시 문을 닫았어요</span> (_ _)</p>
  <p>더 좋은 모습으로 돌아올게요~<br>다시 열면 꼭!! 공지할게요 ^ㅡ^*</p>
  <p class="g">페이지를 표시할 수 없습니다. 나중에 다시 시도하십시오.</p>
</div>
<div class="ft"><span>확인</span></div></div>
</body></html>`;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (SITE_CLOSED) {
      // 닫혀 있어도 회원 정보 삭제 같은 관리 작업은 뒤에서 실행
      ctx.waitUntil(env.CHAT.get(env.CHAT.idFromName("lobby")).fetch("https://internal/__maint").catch(() => {}));
      if (url.pathname === "/ws" || url.pathname.startsWith("/api/")) return new Response("closed", { status: 503 });
      return new Response(CLOSED_HTML, { status: 503, headers: {
        "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Retry-After": "3600",
        "X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      } });
    }
    const room = () => env.CHAT.get(env.CHAT.idFromName("lobby"));

    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("WebSocket 연결만 가능합니다", { status: 426 });
      }
      // 다른 사이트에서 몰래 우리 채팅에 접속하는 것 차단
      if (request.headers.get("Origin") && !sameOrigin(request, url)) return new Response("Forbidden", { status: 403 });
      return room().fetch(request);
    }

    if (url.pathname.startsWith("/api/")) {
      if (request.method === "POST") {
        if (!sameOrigin(request, url)) return json({ ok: false, error: "잘못된 요청입니다." }, 403);
        if (Number(request.headers.get("Content-Length") || 0) > 4000) return json({ ok: false, error: "너무 커요." }, 413);
      } else if (request.method !== "GET") {
        return json({ ok: false }, 405);
      }
      return room().fetch(request);
    }
    return env.ASSETS.fetch(request);   // 그 외에는 public 폴더의 파일(사이트 화면)
  },
};

export class ChatRoom extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url);
    await this.maintenance();
    if (url.pathname === "/__maint") return new Response("ok");
    const ip = request.headers.get("CF-Connecting-IP") || "local";
    const h = await hashIp(ip, this.env.ADMIN_KEY || "2001exe");
    if (url.pathname === "/ws") return this.openSocket(request, h);
    try {
      return await this.api(request, url.pathname, h);
    } catch (e) {
      return json({ ok: false, error: "서버 오류가 났어요. 잠시 후 다시 시도해 주세요." }, 500);
    }
  }

  // 회원 정보 일괄 삭제 (MEMBER_WIPE_ID가 바뀌었을 때 한 번만)
  async maintenance() {
    if (this.wipeChecked === MEMBER_WIPE_ID) return;
    if ((await this.ctx.storage.get("wipeDone")) !== MEMBER_WIPE_ID) {
      for (const prefix of ["user:", "req:", "sess:"]) {
        const keys = [...(await this.ctx.storage.list({ prefix })).keys()];
        for (let i = 0; i < keys.length; i += 128) await this.ctx.storage.delete(keys.slice(i, i + 128));
      }
      await this.ctx.storage.put("wipeDone", MEMBER_WIPE_ID);
      // 접속 중인 회원은 비회원으로 전환
      this.kick((si) => !!si.uid, { type: "kicked" });
    }
    this.wipeChecked = MEMBER_WIPE_ID;
  }

  // ───────── 로그인 / 회원가입 API ─────────
  async api(request, path, h) {
    let body = {};
    if (request.method === "POST") {
      try { body = await request.json(); } catch { return json({ ok: false, error: "잘못된 요청입니다." }, 400); }
      if (!body || typeof body !== "object") body = {};
    }
    const str = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");

    switch (path) {
      case "/api/me": {
        const s = await this.session(request);
        return json(s ? { ok: true, id: s.id || null, admin: !!s.admin } : { ok: false });
      }

      case "/api/presence": {   // 비회원도 접속자 수/목록은 볼 수 있음 (유령 포함)
        return json({ ok: true, users: this.presenceList() });
      }

      case "/api/signup": {
        const id = str(body.id, 40).toLowerCase(), pw = typeof body.pw === "string" ? body.pw : "", who = str(body.who, 200);
        if (!ID_RE.test(id)) return json({ ok: false, error: "아이디는 영어 소문자/숫자/한글/_ 로 2~12자로 해주세요." });
        if (pw.length < 6 || pw.length > 64) return json({ ok: false, error: "비밀번호는 6~64자로 해주세요." });
        if (who.length < 2) return json({ ok: false, error: "누구신지 알려주셔야 가입 신청이 돼요 (_ _)" });
        if ((await this.ctx.storage.get("bans") || {})[h]) return json({ ok: false, error: "차단된 접속입니다." });
        if ((await this.ctx.storage.get("user:" + id)) || (await this.ctx.storage.get("req:" + id))) {
          return json({ ok: false, error: "이미 있는 아이디예요. 다른 걸로 해주세요." });
        }
        const reqs = [...(await this.ctx.storage.list({ prefix: "req:" })).values()];
        if (reqs.length >= MAX_PENDING_TOTAL) return json({ ok: false, error: "가입 신청이 밀려 있어요. 나중에 다시 해주세요." });
        if (reqs.filter((r) => r.h === h).length >= MAX_PENDING_PER_IP) return json({ ok: false, error: "이미 신청하신 게 있어요. 관리자 승인을 기다려 주세요." });
        await this.ctx.storage.put("req:" + id, { id, who, ts: Date.now(), h, ...(await hashPw(pw)) });
        await this.sendAdmin("requests");
        return json({ ok: true });
      }

      case "/api/login": {
        const lock = await this.loginLocked(h);
        if (lock) return json({ ok: false, error: lock });
        const id = str(body.id, 40).toLowerCase(), pw = typeof body.pw === "string" ? body.pw.slice(0, 64) : "";
        if ((await this.ctx.storage.get("bans") || {})[h]) return json({ ok: false, error: "차단된 접속입니다." });
        const user = ID_RE.test(id) ? await this.ctx.storage.get("user:" + id) : null;
        if (user && (await checkPw(pw, user))) {
          await this.loginResult(h, true);
          if (user.banned) return json({ ok: false, error: "관리자에 의해 차단된 계정입니다." });
          const token = newToken();
          await this.ctx.storage.put("sess:" + token, { id, exp: Date.now() + MEMBER_SESSION_MS });
          return json({ ok: true, id }, 200, { "Set-Cookie": cookie(token, MEMBER_SESSION_MS) });
        }
        const req = ID_RE.test(id) ? await this.ctx.storage.get("req:" + id) : null;
        if (req && (await checkPw(pw, req))) return json({ ok: false, error: "아직 관리자 승인 대기 중이에요. 조금만 기다려 주세요 (_ _)" });
        await this.loginResult(h, false);
        return json({ ok: false, error: "아이디 또는 비밀번호가 틀렸습니다." });
      }

      case "/api/admin-login": {
        const lock = await this.loginLocked(h);
        if (lock) return json({ ok: false, error: lock });
        const key = this.env.ADMIN_KEY;
        if (!key) return json({ ok: false, error: "서버에 관리자 비밀번호(ADMIN_KEY)가 설정되지 않았습니다." });
        const ok = typeof body.key === "string" && body.key.length <= 200 && (await sameSecret(body.key, key));
        await this.loginResult(h, ok);
        if (!ok) return json({ ok: false, error: "비밀번호가 틀렸습니다." });
        const token = newToken();
        await this.ctx.storage.put("sess:" + token, { admin: true, exp: Date.now() + ADMIN_SESSION_MS });
        return json({ ok: true }, 200, { "Set-Cookie": cookie(token, ADMIN_SESSION_MS) });
      }

      case "/api/logout": {
        const sid = readSid(request);
        if (sid) await this.ctx.storage.delete("sess:" + sid);
        return json({ ok: true }, 200, { "Set-Cookie": cookie("x", 0) });
      }
    }
    return json({ ok: false }, 404);
  }

  // 비밀번호 여러 번 틀리면 그 IP는 15분 동안 로그인 시도 자체를 막음
  async loginLocked(h) {
    const f = ((await this.ctx.storage.get("loginFails")) || {})[h];
    if (f && f.until > Date.now()) return `비밀번호를 너무 많이 틀렸습니다. ${Math.ceil((f.until - Date.now()) / 60000)}분 뒤에 다시 시도하세요.`;
    return null;
  }
  async loginResult(h, ok) {
    const fails = (await this.ctx.storage.get("loginFails")) || {};
    if (ok) { if (!fails[h]) return; delete fails[h]; }
    else {
      const f = fails[h] || { n: 0, until: 0 };
      f.n++;
      if (f.n >= LOGIN_MAX_FAILS) { f.n = 0; f.until = Date.now() + LOGIN_LOCK_MS; }
      fails[h] = f;
    }
    for (const k in fails) if (!fails[k].n && fails[k].until < Date.now()) delete fails[k];
    await this.ctx.storage.put("loginFails", fails);
  }

  async session(request) {
    const sid = readSid(request);
    if (!sid) return null;
    const s = await this.ctx.storage.get("sess:" + sid);
    if (!s || s.exp < Date.now()) { if (s) await this.ctx.storage.delete("sess:" + sid); return null; }
    if (s.admin) return s;
    const user = await this.ctx.storage.get("user:" + s.id);
    if (!user || user.banned) return null;
    return s;
  }

  async dropSessions(id) {
    const all = await this.ctx.storage.list({ prefix: "sess:" });
    const del = [...all].filter(([, s]) => s.id === id).map(([k]) => k);
    if (del.length) await this.ctx.storage.delete(del);
  }

  // ───────── 채팅 연결: 누구나 구경 가능, 채팅은 회원/관리자만 ─────────
  async openSocket(request, h) {
    const s = await this.session(request);   // 없으면 비회원(구경만)

    // 한 곳에서 창을 너무 많이 여는 것(도배/공격) 제한 → 연결 자체를 거절
    const same = this.sockets().filter((x) => { const i = this.info(x); return i && i.h === h && !i.banned; }).length;
    if (same >= MAX_CONN_PER_IP) return new Response("Too many connections", { status: 429 });

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);

    const bans = (await this.ctx.storage.get("bans")) || {};
    if (bans[h] && !s?.admin) {
      server.serializeAttachment({ banned: true });
      server.send(JSON.stringify({ type: "banned" }));
      server.close(4003, "banned");
      return new Response(null, { status: 101, webSocket: client });
    }

    const admin = !!s?.admin;
    server.serializeAttachment({ nick: admin ? ADMIN_NICK : randomNick(), h, uid: s?.id || null, admin, guest: !s, last: 0 });

    const history = (await this.ctx.storage.get("history")) || [];
    const locked = (await this.ctx.storage.get("locked")) || false;
    server.send(JSON.stringify({ type: "welcome", history: history.map(strip), locked, admin, member: !!s }));
    if (admin) {
      server.send(JSON.stringify({ type: "bans", bans: await this.banList() }));
      server.send(JSON.stringify({ type: "requests", list: await this.requestList() }));
      server.send(JSON.stringify({ type: "members", list: await this.memberList() }));
    }

    await this.broadcastPresence();
    await this.ensureAlarm();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > MAX_RAW) return;
    let data;
    try { data = JSON.parse(raw); } catch { return; }
    const info = this.info(ws);
    if (!info || info.banned || typeof data?.type !== "string") return;

    if (data.type === "chat") return this.onChat(ws, info, data);
    if (!info.admin) return;
    switch (data.type) {
      case "delete": return this.onDelete(data);
      case "ban": return this.onBan(ws, info, data);
      case "unban": return this.onUnban(data);
      case "lock": return this.onLock(!!data.on);
      case "approve": return this.onApprove(String(data.id || ""));
      case "reject": return this.onReject(String(data.id || ""));
      case "remove_member": return this.onRemoveMember(String(data.id || ""));
    }
  }

  async onChat(ws, info, data) {
    if (typeof data.text !== "string") return;
    const text = data.text.replace(/\s+/g, " ").trim().slice(0, MAX_LEN);
    if (!text) return;

    const now = Date.now();
    if (info.guest) {
      ws.send(JSON.stringify({ type: "system", text: "채팅은 회원만 할 수 있어요. 로그인 해주세요 (_ _)", ts: now }));
      return;
    }
    if (!info.admin && (await this.ctx.storage.get("locked"))) {
      ws.send(JSON.stringify({ type: "system", text: "지금은 채팅방이 얼어 있어요. 관리자가 풀 때까지 기다려 주세요 (_ _)", ts: now }));
      return;
    }
    if (now - info.last < COOLDOWN_MS) {
      ws.send(JSON.stringify({ type: "system", text: "너무 빨라요! 잠시 후 다시 입력하세요.", ts: now }));
      return;
    }
    info.last = now;
    // 메시지를 보낼 때마다 새 닉네임 (관리자는 고정)
    info.nick = info.admin ? ADMIN_NICK : randomNick();
    ws.serializeAttachment(info);

    const msg = { type: "chat", id: crypto.randomUUID().slice(0, 8), nick: info.nick, text, ts: now, admin: !!info.admin };
    const history = (await this.ctx.storage.get("history")) || [];
    history.push({ ...msg, h: info.h, uid: info.uid });
    await this.ctx.storage.put("history", history.slice(-MAX_HISTORY));

    const payload = JSON.stringify(msg), mine = JSON.stringify({ ...msg, mine: true });
    for (const s of this.sockets()) {
      if (this.info(s)?.banned) continue;
      try { s.send(s === ws ? mine : payload); } catch {}
    }
    await this.broadcastPresence();
  }

  async onDelete(data) {
    const history = (await this.ctx.storage.get("history")) || [];
    await this.ctx.storage.put("history", history.filter((m) => m.id !== data.id));
    this.broadcast({ type: "delete", ids: [data.id] });
  }

  // 차단: 그 메시지를 쓴 사람의 계정 + IP 차단, 그 사람 메시지 전부 삭제, 즉시 강퇴
  async onBan(ws, info, data) {
    const history = (await this.ctx.storage.get("history")) || [];
    const target = history.find((m) => m.id === data.id);
    if (!target) return ws.send(JSON.stringify({ type: "system", text: "이미 지워진 메시지라 차단할 수 없습니다.", ts: Date.now() }));
    if (target.admin) return ws.send(JSON.stringify({ type: "system", text: "관리자는 차단할 수 없습니다.", ts: Date.now() }));
    if (target.h === info.h) return ws.send(JSON.stringify({ type: "system", text: "관리자와 같은 곳(IP)에서 쓴 글이라 IP 차단은 안 돼요. 회원 목록에서 탈퇴시켜 주세요.", ts: Date.now() }));

    const bans = (await this.ctx.storage.get("bans")) || {};
    bans[target.h] = { ts: Date.now(), sample: target.text.slice(0, 40), uid: target.uid || null };
    await this.ctx.storage.put("bans", bans);
    if (target.uid) {
      const user = await this.ctx.storage.get("user:" + target.uid);
      if (user) { user.banned = true; await this.ctx.storage.put("user:" + target.uid, user); }
      await this.dropSessions(target.uid);
    }

    const removed = history.filter((m) => m.h === target.h || (target.uid && m.uid === target.uid)).map((m) => m.id);
    await this.ctx.storage.put("history", history.filter((m) => !removed.includes(m.id)));
    this.broadcast({ type: "delete", ids: removed });

    this.kick((si) => !si.admin && (si.h === target.h || (target.uid && si.uid === target.uid)), { type: "banned" });
    this.broadcast({ type: "system", text: "관리자에 의해 한 명이 차단되었습니다.", ts: Date.now() });
    await this.sendAdmin("bans", "members");
    await this.broadcastPresence();
  }

  async onUnban(data) {
    const bans = (await this.ctx.storage.get("bans")) || {};
    const b = bans[data.h];
    delete bans[data.h];
    await this.ctx.storage.put("bans", bans);
    if (b?.uid) {
      const user = await this.ctx.storage.get("user:" + b.uid);
      if (user) { delete user.banned; await this.ctx.storage.put("user:" + b.uid, user); }
    }
    await this.sendAdmin("bans", "members");
  }

  // 채팅 잠금(얼리기): 관리자만 말할 수 있음
  async onLock(on) {
    await this.ctx.storage.put("locked", on);
    this.broadcast({ type: "lock", on });
    this.broadcast({ type: "system", ts: Date.now(), text: on
      ? "분위기가 과열되어 관리자가 채팅방을 잠시 얼렸습니다. 진정하시고 잠시만 기다려 주세요 -_-;;"
      : "채팅방이 다시 열렸습니다! 사이좋게 대화합시다~ ^^*" });
  }

  // ───────── 가입 승인 / 거절 / 회원 탈퇴 ─────────
  async onApprove(id) {
    const req = await this.ctx.storage.get("req:" + id);
    if (!req) return this.sendAdmin("requests");
    const { h, ...rest } = req;
    await this.ctx.storage.put("user:" + id, { ...rest, ts: Date.now(), reqTs: req.ts });
    await this.ctx.storage.delete("req:" + id);
    await this.sendAdmin("requests", "members");
  }

  async onReject(id) {
    await this.ctx.storage.delete("req:" + id);
    await this.sendAdmin("requests");
  }

  async onRemoveMember(id) {
    await this.ctx.storage.delete("user:" + id);
    await this.dropSessions(id);
    this.kick((si) => si.uid === id && !si.admin, { type: "kicked" });
    await this.sendAdmin("members");
    await this.broadcastPresence();
  }

  kick(match, msg) {
    for (const s of this.sockets()) {
      const si = this.info(s);
      if (si && !si.banned && match(si)) {
        si.banned = true;
        s.serializeAttachment(si);
        try { s.send(JSON.stringify(msg)); s.close(4003, "bye"); } catch {}
      }
    }
  }

  async requestList() {
    const all = await this.ctx.storage.list({ prefix: "req:" });
    return [...all.values()].map(({ id, who, ts }) => ({ id, who, ts })).sort((a, b) => a.ts - b.ts);
  }
  async memberList() {
    const all = await this.ctx.storage.list({ prefix: "user:" });
    return [...all.values()].map(({ id, who, ts, banned }) => ({ id, who, ts, banned: !!banned })).sort((a, b) => b.ts - a.ts);
  }
  async banList() {
    const bans = (await this.ctx.storage.get("bans")) || {};
    return Object.entries(bans).map(([h, b]) => ({ h, ...b })).sort((a, b) => b.ts - a.ts);
  }

  // 관리자 화면에 최신 목록 보내기
  async sendAdmin(...kinds) {
    const admins = this.sockets().filter((s) => this.info(s)?.admin);
    if (!admins.length) return;
    for (const k of kinds) {
      const payload = JSON.stringify(
        k === "requests" ? { type: "requests", list: await this.requestList() }
        : k === "members" ? { type: "members", list: await this.memberList() }
        : { type: "bans", bans: await this.banList() });
      for (const s of admins) try { s.send(payload); } catch {}
    }
  }

  async webSocketClose(ws) { await this.leave(ws); }
  async webSocketError(ws) { await this.leave(ws); }

  async leave(ws) {
    try { ws.close(1000, "bye"); } catch {}
    await this.broadcastPresence(ws);
  }

  async ensureAlarm() {
    if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + PRESENCE_TICK);
  }

  async alarm() {
    // 만료된 로그인 정리
    const sess = await this.ctx.storage.list({ prefix: "sess:" });
    const old = [...sess].filter(([, s]) => s.exp < Date.now()).map(([k]) => k);
    for (let i = 0; i < old.length; i += 128) await this.ctx.storage.delete(old.slice(i, i + 128));

    if (this.sockets().length) {
      await this.broadcastPresence();
      await this.ctx.storage.setAlarm(Date.now() + PRESENCE_TICK);
    }
  }

  sockets(exclude) {
    return this.ctx.getWebSockets().filter((s) => s !== exclude);
  }

  info(ws) {
    try { return ws.deserializeAttachment(); } catch { return null; }
  }

  broadcast(obj, exclude) {
    const payload = JSON.stringify(obj);
    for (const s of this.sockets(exclude)) {
      if (this.info(s)?.banned) continue;
      try { s.send(payload); } catch {}
    }
  }

  // 실제 접속자 + 유령 접속자를 섞은 목록 (누가 진짜인지 구분 안 되게)
  presenceList(exclude) {
    const real = this.sockets(exclude).map((s) => this.info(s)).filter((i) => i && !i.banned).map((i) => i.nick);
    return [...new Set([...real, ...ghosts()])].sort((a, b) => sortKey(a) - sortKey(b));
  }

  async broadcastPresence(exclude) {
    const users = this.presenceList(exclude);
    for (const s of this.sockets(exclude)) {
      const i = this.info(s);
      if (!i || i.banned) continue;
      try { s.send(JSON.stringify({ type: "presence", users, me: i.nick })); } catch {}
    }
  }
}
