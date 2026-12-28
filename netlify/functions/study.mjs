// 제주 AI 스터디 — 가입·로그인·참여 신청·비밀번호 찾기·활동 사진·관리자 기능
// 주소: /api/study   (POST, JSON 본문 { action, ... })
// 관리자 키: Netlify 환경 변수 STUDY_ADMIN_KEY 에 나초만 아는 긴 문자열을 넣어주세요.
import { getStore } from "@netlify/blobs";
import { scryptSync, randomBytes, randomInt, timingSafeEqual, createHmac } from "node:crypto";

export const config = { path: "/api/study" };

const opt = (name) => getStore({ name, consistency: "strong" });
const members = () => opt("study-members");
const joins = () => opt("study-joins");
const cancels = () => opt("study-cancels");  // 결제했거나 입금 대기였던 신청을 취소한 기록 (환불 확인용). 휴대폰 번호는 넣지 않아요
const photos = () => opt("study-photos");
const photoMeta = () => opt("study-photo-meta");
const settings = () => opt("study-config");  // 모임 기본값·개설한 모임·쉬는 날·화면 문구
const qnas = () => opt("study-qna");         // Q&A: 누구나 질문, 운영자가 답하면 공개
const chats = () => opt("study-chat");       // 모임 대화: 그 모임에 신청한 사람만
const tries = () => opt("study-login");      // 비밀번호를 연달아 틀린 횟수와 시각 (로그인을 잠깐 멈추는 데만 써요)
const comments = () => opt("study-board-comments");  // 자료실 댓글·답글 알림. 평소에는 board.mjs 가 맡고, 여기서는 탈퇴 처리할 때만 고쳐요
const ledger = () => opt("study-ledger");    // 탈퇴한 분의 회비 기록(pay/)과 지운 기록(log/). 관리자만 봐요. 스터디원 화면이 부르는 기능에서는 읽지 않아요

const json = (body, status = 200, more) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", ...more } });
const fail = (msg, status = 400) => json({ ok: false, error: msg }, status);

const clean = (s, max = 40) => String(s ?? "").trim().replace(/\s+/g, " ").slice(0, max);
const nickKey = (nick) => encodeURIComponent(clean(nick).toLowerCase());
const normPhone = (v) => {
  const n = String(v ?? "").replace(/\D/g, "");
  return /^01[016789]\d{7,8}$/.test(n) ? n.replace(/^(\d{3})(\d{3,4})(\d{4})$/, "$1-$2-$3") : null;
};
const normAnswer = (a) => String(a ?? "").toLowerCase().replace(/\s+/g, "");
const hash = (v, salt) => scryptSync(String(v), salt, 64).toString("hex");
const same = (v, salt, h) => {
  const a = Buffer.from(hash(v, salt), "hex"), b = Buffer.from(h, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
};
const kst = (at) => new Date(+new Date(at) + 9 * 3600e3).toISOString();   // 한국 시각 "2027-01-09T21:00:00.000Z"
const kstNow = () => kst(Date.now());
const kstToday = () => kstNow().slice(0, 10);
const kstDay = (at) => (Date.parse(at) ? kst(at).slice(0, 10) : "");   // 저장해 둔 시각이 한국 날짜로 며칠인지
const daysTo = (date, from = kstToday()) => Math.round((Date.parse(date) - Date.parse(from)) / 864e5);   // 오늘(또는 from)부터 며칠 뒤인지
const okDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d ?? ""));
const isAdmin = (body) => { const k = process.env.STUDY_ADMIN_KEY; return !!k && String(body.key ?? "") === k; };
const MAX_FAILS = 5;
const NO_MATCH = "닉네임 또는 비밀번호가 맞지 않아요.";
const NO_QUESTION = "찾기 질문을 등록하지 않은 닉네임이에요. 운영자에게 연락하면 본인 확인 후 임시 비밀번호를 만들어 드려요.";
// 관리 화면에서 무언가 바꿀 때마다 올라가는 번호 → 열려 있는 신청 페이지가 보고 바로 다시 그려요
const bump = () => settings().setJSON("rev", { rev: Date.now() });
const getRev = async () => ((await settings().get("rev", { type: "json" })) || { rev: 0 }).rev;
const newId = () => Date.now().toString(36) + randomBytes(3).toString("hex");
// 지우기 전에 번호부터 봐요: 번호가 비면 사진 저장소가 통째로, 모임 대화는 그날 것이 모두 지워질 수 있어요
const okId = (v) => typeof v === "string" && /^[a-z0-9]{6,40}$/.test(v), badId = () => fail("번호가 올바르지 않아요. 화면을 새로고침해 주세요.");
const multiline = (s, max) => String(s ?? "").replace(/\r/g, "").replace(/\n{3,}/g, "\n\n").trim().slice(0, max);
/* 저장소는 이름표를 풀어서 돌려줘요 ("…/%EB%82%98" 로 저장해도 목록에는 "…/나").
   그래서 목록에서 받은 이름표로 다시 읽을 때는 주소에 쓸 수 있게 바꿔서 읽어요. */
const readKey = (k) => k.split("/").map((p) => { try { p = decodeURIComponent(p); } catch {} return encodeURIComponent(p); }).join("/");
async function listJSON(store, prefix) {
  const { blobs } = await store.list(prefix ? { prefix } : undefined);
  return (await Promise.all(blobs.map((b) => store.get(readKey(b.key), { type: "json" })))).filter(Boolean);
}
// 모임 대화를 볼 수 있는지: 로그인 + 그 날짜 모임에 신청한 사람
async function chatMember(body) {
  const m = await login(body);
  if (!m) return { err: fail("닉네임 또는 비밀번호가 맞지 않아요.", 401) };
  if (!okDate(body.date)) return { err: fail("모임 날짜가 올바르지 않아요.") };
  if (!(await joins().get(`${body.date}/${nickKey(m.name)}`))) return { err: fail("이 모임에 신청한 사람만 모임 대화를 볼 수 있어요.", 403) };
  return { m };
}
const chatOut = (list) => list.sort((a, b) => a.at.localeCompare(b.at)).slice(-200)
  .map(({ id, name, text, at, admin }) => ({ id, name, text, at, admin: !!admin }));

/* 관리 화면에서 저장하는 설정: 깨진 값이 들어와도 신청 페이지가 멈추지 않게 걸러서 저장 */
const okTime = (v) => (/^\d{2}:\d{2}$/.test(String(v ?? "")) ? String(v) : null);
const okFee = (v) => (v === "drink" ? "drink" : Number.isFinite(+v) && +v >= 0 && +v <= 1e6 ? Math.round(+v) : null);
// 정원: 1~200명. 비워 두거나 그 밖의 값이면 null(제한 없음)
const okCap = (v) => { const n = v === "" || v == null ? 0 : Math.round(Number(v)); return n >= 1 && n <= 200 ? n : null; };
// 부가 설명: 여러 줄, 300자까지
const okNote = (v) => String(v ?? "").replace(/\r/g, "").replace(/\n{3,}/g, "\n\n").trim().slice(0, 300);
const CHAT_URL = "https://open.kakao.com/o/gUs9XkZi";
const okChatUrl = (u) => typeof u === "string" && u.length <= 200 && /^https:\/\/open\.kakao\.com\/[\w\-./?=&%]+$/.test(u);
const dayOf = (date) => new Date(Date.parse(date)).getUTCDay();   // 0 = 일요일
function cleanConfig(c) {
  c = c && typeof c === "object" ? c : {};
  const r = c.regular || { title: "토요 정기 스터디" };
  const regular = {
    on: r.on !== false,
    day: Number.isInteger(+r.day) && +r.day >= 0 && +r.day <= 6 ? +r.day : 6,
    start: okTime(r.start) || "19:00", end: okTime(r.end) || "21:00",
    fee: okFee(r.fee) ?? 20000,
    place: clean(r.place, 80) || "책쟁이 AI CENTER 강의실",
    title: clean(r.title, 60) || "정기 스터디",
    weeksAhead: Math.min(12, Math.max(1, parseInt(r.weeksAhead, 10) || 4)),
    cap: r.cap === undefined ? 12 : okCap(r.cap), note: okNote(r.note),
  };
  const meetings = (Array.isArray(c.meetings) ? c.meetings : []).filter((m) => m && okDate(m.date)).slice(0, 300).map((m) => ({
    date: m.date, start: okTime(m.start) || regular.start, end: okTime(m.end) || regular.end,
    title: clean(m.title, 60) || regular.title, place: clean(m.place, 80) || regular.place, fee: okFee(m.fee) ?? regular.fee,
    cap: m.cap !== undefined ? okCap(m.cap) : dayOf(m.date) === regular.day ? regular.cap : null,   // 정원 칸이 없던 때 개설한 모임
    note: okNote(m.note),
  }));
  const days = (v) => (Array.isArray(v) ? v : []).filter(okDate).slice(0, 300);
  const texts = {};
  for (const [k, v] of Object.entries(c.texts && typeof c.texts === "object" ? c.texts : {}).slice(0, 400)) {
    if (/^[a-zA-Z0-9._-]{1,40}$/.test(k) && typeof v === "string") texts[k] = v.replace(/\r/g, "").slice(0, 1000);
  }
  const chat = { on: c.chat?.on !== false, url: okChatUrl(c.chat?.url) ? c.chat.url : CHAT_URL };
  return { regular, meetings, skip: days(c.skip), closed: days(c.closed), texts, chat };
}

const loadConfig = async () => cleanConfig(await settings().get("config", { type: "json" }));
// 회비 받는 계좌 (관리 화면 '모임 개설' 탭). 비어 있거나 예시 글자([ ])가 남아 있으면 없는 것으로 봐요
const accountOf = (cfg) => { const a = (cfg.texts["pay.account"] || "").trim(); return /\[.*\]/.test(a) ? "" : a; };

/* ---------- 모임 규칙: 회비·정원·신청 마감은 화면이 보낸 값이 아니라 저장된 설정으로 정해요 ---------- */
// 그 날짜에 잡혀 있는 모임. 쉬기로 했거나 지운 날이면 null
function planned({ regular: r, meetings, skip }, date) {
  const m = meetings.findLast((x) => x.date === date);
  if (m) return m;
  if (!r.on || skip.includes(date) || dayOf(date) !== r.day) return null;
  return { date, start: r.start, end: r.end, title: r.title, place: r.place, fee: r.fee, cap: r.cap, note: r.note, regular: true };
}
// 끝나는 시각이 시작보다 이르면 자정을 넘기는 모임이라, 그날이 지날 때까지 열어 둬요
const isOver = ({ date, start, end }, now = kstNow()) => { const [d, t] = now.split("T"); return date < d || (date === d && end > start && t.slice(0, 5) >= end); };
/* 없앤 모임(쉬기로 했거나 지운 모임)에 한 신청인지. 그날이 지나도 회비를 돌려줄 수 있게, 설정을 저장할 때 closed 에 날짜를 적어 둬요.
   지난 날을 지금 일정으로만 보면, 정기 요일을 바꿨을 때 이미 열린 모임까지 없앤 모임으로 보여요. 그래서 시작한 모임은 없앤 모임으로 보지 않아요 */
const begun = (date, start, now = kstNow()) => now.slice(0, 16) >= `${date}T${start}`;
const isClosed = (cfg, j, now) => cfg.closed.includes(j.date) || (!planned(cfg, j.date) && !begun(j.date, j.time, now));
const isDone = (cfg, j, now) => isOver(planned(cfg, j.date) || { date: j.date, start: j.time, end: j.end }, now);   // 신청한 모임이 끝났는지
// 지금 신청을 받는 모임 (화면의 study-common.js upcoming() 과 같은 규칙)
function openOn(cfg, date) {
  const s = planned(cfg, date);
  return s && !isOver(s) && (!s.regular || daysTo(date) < 7 * cfg.regular.weeksAhead) ? s : null;
}
const feeText = (f) => (f === "drink" ? "본인 음료값" : f === 0 ? "무료" : f.toLocaleString("ko-KR") + "원");

/* 신청 상태: done 신청 완료(무료·음료값) · wait 입금 대기 · onsite 현장 결제 예정 · paid 결제 완료. 상태가 없던 때의 기록은 done */
const statusOf = (j) => j.status || "done";
const PAY = { bank: "wait", card: "onsite" };   // 고른 결제 방법 → 신청 직후 상태
// 지금 취소하면 돌려줄 금액: 2일 전까지 전액, 전날 50%, 당일은 없음. 모임이 없어졌거나 날짜를 옮겼으면 전액. 탈퇴 처리는 오늘 대신 요청받은 날(from)로 계산해요
function refundOf(j, full, from) {
  if (!["paid", "wait"].includes(statusOf(j))) return 0;
  const left = daysTo(j.date, from);
  return Math.round(j.won * (full || j.moved || left >= 2 ? 1 : left === 1 ? 0.5 : 0));
}
/* 취소 기록: 돈을 받았거나(paid) 이미 보냈을 수도 있는(wait) 신청만 남겨요.
   같은 신청은 늘 같은 이름표라서, 취소를 두 번 눌러도 환불은 한 건이에요. refund = 돌려줄 금액(입금 대기였으면 '입금했다면' 돌려줄 금액) */
async function keepCancel(j, full, asked) {
  const was = statusOf(j);
  if (was !== "paid" && was !== "wait") return;
  const { date, name, title, time, end, place, fee, won, pay } = j, id = Date.parse(j.at).toString(36), refund = refundOf(j, full, asked);
  const status = was === "paid" && refund ? "refund" : "canceled";
  await cancels().setJSON(`${date}/${nickKey(name)}/${id}`, { id, date, name, title, time, end, place, fee, won, pay, was, status, refund, canceledAt: new Date().toISOString(), refundedAt: null, ...(asked && { asked }) }, { onlyIfNew: true });
}
const LEFT = "탈퇴한 스터디원";   // 지난 모임 신청과 운영자가 답한 글에서 닉네임 자리에 적는 말
const byAt = (a, b) => String(a.at).localeCompare(String(b.at)) || nickKey(a.name).localeCompare(nickKey(b.name));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
/* 저장소에는 동시에 누른 사람을 막는 장치가 없어요. 그래서 저장한 뒤 다시 세어 보고, 신청 시각 순서로 정원 밖이면 되돌려요.
   마지막 자리 근처에서는 거의 동시에 저장한 사람까지 보이도록 잠깐 뒤에 한 번 더 세요. */
async function outOfSeats(date, name, cap) {
  const late = async () => (await listJSON(joins(), date + "/")).sort(byAt).findIndex((j) => nickKey(j.name) === nickKey(name)) >= cap;
  if (await late()) return true;
  if ((await joins().list({ prefix: date + "/" })).blobs.length < cap - 2) return false;
  await wait(400);
  return late();
}

async function getMember(nick) { return nickKey(nick) ? members().get(nickKey(nick), { type: "json" }) : null; }   // 이름표가 비면 회원 한 명이 아니라 저장소 전체를 가리켜요
/* 로그인 증표(토큰): 비밀번호를 기기에 저장하지 않고 로그인을 이어가게 해요.
   회원마다 다른 비밀번호 해시로 서명해서, 비밀번호를 바꾸거나 회원을 지우면 예전 증표는 바로 못 써요. 7일 뒤 만료. */
const TOKEN_MS = 7 * 864e5;
const sign = (m, exp) => createHmac("sha256", m.hash).update(`study-login|${nickKey(m.name)}|${exp}`).digest("hex");
const newToken = (m) => { const exp = Date.now() + TOKEN_MS; return `${exp}.${sign(m, exp)}`; };
function okToken(m, token) {
  const [, exp, sig] = /^(\d{13})\.([0-9a-f]{64})$/.exec(String(token ?? "")) || [];
  return !!exp && +exp > Date.now() && timingSafeEqual(Buffer.from(sig, "hex"), Buffer.from(sign(m, exp), "hex"));
}
// 로그인한 사람인지: 증표만 봐요. 여기서 비밀번호도 받으면 신청이나 질문으로 비밀번호를 계속 맞춰 볼 수 있어요
async function login({ name, token }) {
  const m = await getMember(name);
  return m && !m.leaving && okToken(m, token) ? m : null;   // 지우는 중인 분은 비밀번호가 이미 없어요
}

/* ---------- 비밀번호를 여러 번 틀리면 로그인을 잠깐 멈추기 ----------
   닉네임마다 { n: 연달아 틀린 횟수, at: 마지막으로 틀린 시각 } 만 저장해요. IP 주소, 기기 정보, 넣은 비밀번호는 저장하지 않아요.
   처음 보는 기기(new/)와 전에 로그인한 기기(known/)를 따로 세요. 그래서 남이 일부러 틀려도 본인이 쓰던 기기에서는 들어올 수 있어요. */
const DAY = 864e5, STOPS = { 5: [10, "10분"], 10: [60, "1시간"], 15: [1440, "하루"] };   // 연달아 틀린 횟수 → 멈추는 시간(분)
const stopEnd = ({ n, at }) => (STOPS[n] ? Math.ceil(at / 60e3 + STOPS[n][0]) * 60e3 : 0);   // 안내한 시각에 꼭 풀려 있게 분 단위로 올려요
const clock = (ms) => {   // 한국 시각 "15시 20분". 날이 넘어가면 앞에 '내일' (밤 11시 59분에 하루를 멈추면 '모레')
  const [d, t] = new Date(ms + 9 * 3600e3).toISOString().split("T"), [h, min] = t.split(":").map(Number);
  return ["", "내일 ", "모레 "][daysTo(d)] + h + "시" + (min ? ` ${min}분` : "");
};
const stopText = (end) => `이 닉네임으로 비밀번호가 여러 번 틀려서 로그인을 잠깐 멈췄어요. ${clock(end)}부터 다시 할 수 있어요. 직접 틀린 게 아니거나 급하면 운영자에게 연락해 주세요.`;
const clearTries = (nick) => Promise.all(["new", "known"].map((lane) => tries().delete(`${lane}/${nickKey(nick)}`)));

/* 읽은 뒤 바뀌지 않았을 때만 저장하고, 그사이 바뀌었으면 다시 읽어요. 한꺼번에 여러 번 보내도 횟수가 빠지지 않게 해요.
   next(지금 값)이 { save } 를 주면 저장하고, 없으면 저장하지 않고 받은 것을 그대로 돌려줘요.
   보통 몇 번 안에 끝나요. 10번 거절되면 저장소가 예상과 다르게 움직이는 것이라, 아무도 못 들어오는 일이 없게 조건 없이 저장해요. */
async function update(store, key, next) {
  for (let i = 1; ; i++) {
    const got = await store.getWithMetadata(key, { type: "json" }), to = await next(got?.data);
    if (!to.save) return to;
    if (i > 10) console.warn("조건부 저장이 10번 거절돼서 조건 없이 저장했어요");
    // 그사이 지워진 기록이면(맞게 들어온 다른 요청이 지움) 저장소가 거절 대신 404 오류를 내요. 그때도 다시 읽어요
    const r = await store.setJSON(key, to.save, i > 10 ? {} : got ? { onlyIfMatch: got.etag } : { onlyIfNew: true }).catch((e) => { if (i > 10 || e.status !== 404) throw e; return { modified: false }; });
    if (r?.modified !== false) return to;
    await wait(Math.random() * 30);
  }
}

// 저장하려는 바로 그 순간 지워진 기록이면 저장소가 거절 대신 404 오류를 내요. 거절당한 것과 같이 다뤄요
const ifGone = (e) => { if (e.status !== 404) throw e; return { modified: false }; };

/* '전에 로그인한 기기' 표시(쿠키). 이것만으로는 로그인되지 않고, 기기를 알아보는 번호도 아니에요(같은 닉네임이면 어느 기기나 같은 값).
   비밀번호 해시로 만들어서, 비밀번호를 바꾸면 예전 표시는 못 써요. */
const deviceMark = (m) => createHmac("sha256", m.hash).update(`study-device|${nickKey(m.name)}`).digest("hex");
const keepDevice = (m) => ({ "set-cookie": `study-known=${deviceMark(m)}; Path=/api/study; Max-Age=31536000; HttpOnly; Secure; SameSite=Strict` });
function isKnown(req, m) {
  const [, mark] = /(?:^|;\s*)study-known=([0-9a-f]{64})(?:;|$)/.exec(req.headers.get("cookie") || "") || [];
  return !!mark && timingSafeEqual(Buffer.from(mark, "hex"), Buffer.from(deviceMark(m), "hex"));
}

// 비밀번호로 로그인. 맞춰 보기 전에 횟수부터 올리고, 맞으면 이 기기가 선 줄만 지워요. 결과는 { m } 또는 { err }
async function passwordLogin(req, { name, password }) {
  const m = await getMember(name);
  if (!m || m.leaving) return { err: fail(NO_MATCH, 401) };   // 가입하지 않았거나 지우는 중인 닉네임은 기록을 만들지 않아요
  const key = `${isKnown(req, m) ? "known" : "new"}/${nickKey(m.name)}`;
  const { save, end } = await update(tries(), key, (t) => {
    if (!t || Date.now() - t.at >= DAY) t = { n: 0 };
    return stopEnd(t) > Date.now() ? { end: stopEnd(t) } : { save: { n: t.n + 1, at: Date.now() } };
  });
  if (end) return { err: fail(stopText(end), 423) };
  if (same(password ?? "", m.salt, m.hash)) { await tries().delete(key); return { m }; }
  if (STOPS[save.n]) return { err: fail(stopText(stopEnd(save)), 423) };
  const left = MAX_FAILS - (save.n % MAX_FAILS);
  return { err: fail(NO_MATCH + (left <= 2 ? ` ${left}번 더 틀리면 ${STOPS[save.n + left][1]} 동안 로그인을 멈춰요.` : ""), 401) };
}
// 모임별 신청 인원수 (누구나): 이름표만 세고 내용은 읽지 않아요. 닉네임은 로그인한 스터디원에게만 보내요
async function joinCounts() {
  const today = kstToday(), counts = {};
  for (const { key } of (await joins().list()).blobs) { const d = key.slice(0, 10); if (okDate(d) && d >= today) counts[d] = (counts[d] || 0) + 1; }
  return counts;
}
// 마지막 대화 시각: 대화 번호 앞부분이 보낸 시각이라 내용은 읽지 않아요
const lastTalk = async (date) => Math.max(0, ...(await chats().list({ prefix: date + "/" })).blobs.map((b) => parseInt(b.key.slice(11, -6), 36) || 0));
/* 로그인한 스터디원에게 주는 것: 신청한 날짜, 오늘 이후 모임별 인원수·닉네임(신청한 순서), 내 신청(mine), 내 취소·환불(gone).
   지난 모임은 빼지만, 없앤 모임에 낸 회비는 돌려받을 때까지 mine 에 남아요 (입금 대기는 한 달). 휴대폰 번호는 어디에도 넣지 않아요 */
async function joinState(nick) {
  const me = nickKey(nick), myKeys = [clean(nick).toLowerCase(), me], today = kstToday(), counts = {}, names = {};
  const [cfg, { blobs }, { blobs: cb }] = await Promise.all([loadConfig(), joins().list(), cancels().list()]);
  const joined = blobs.filter(({ key }) => myKeys.includes(key.slice(11))).map(({ key }) => key.slice(0, 10));
  const read = async (store, list) => (await Promise.all(list.map((b) => store.get(readKey(b.key), { type: "json" })))).filter(Boolean);
  const [all, gone] = await Promise.all([
    read(joins(), blobs.filter(({ key }) => { const d = key.slice(0, 10); return okDate(d) && (d >= today || (cfg.closed.includes(d) && myKeys.includes(key.slice(11)))); })),
    read(cancels(), cb.filter(({ key }) => myKeys.includes(key.slice(11, key.lastIndexOf("/"))))),
  ]);
  for (const j of all.filter((x) => x.date >= today).sort(byAt)) { (names[j.date] ??= []).push(clean(j.name, 20)); counts[j.date] = names[j.date].length; }
  const keep = (j) => j.date >= today || statusOf(j) === "paid" || (statusOf(j) === "wait" && daysTo(j.date) >= -30);
  const mine = await Promise.all(all.filter((j) => nickKey(j.name) === me && keep(j)).sort((a, b) => a.date.localeCompare(b.date)).map(async (j) => {
    const off = isClosed(cfg, j), s = (!off && planned(cfg, j.date)) || { date: j.date, start: j.time, end: j.end, title: j.title, place: j.place };
    return {
      date: j.date, title: s.title || "", time: s.start || "", end: s.end || "", place: s.place || "", cap: s.cap ?? null, note: s.note || "",
      fee: j.fee || "", won: j.won || 0, pay: j.pay || "", status: statusOf(j), closed: off, over: isOver(s), back: refundOf(j, off), talkAt: await lastTalk(j.date),
    };
  }));
  return {
    joined, counts, names, mine, account: mine.some((m) => m.status === "wait" && !m.closed) ? accountOf(cfg) : "",   // 계좌번호는 열리는 모임의 입금을 기다리는 사람에게만
    // lost(돌려주지 못함)는 관리 화면에서만 쓰는 말이라, 본인에게는 환불 필요와 같이 보여요
    gone: gone.map(({ name, asked, ...c }) => (c.status === "lost" ? { ...c, status: "refund" } : c)).filter((c) => c.status === "refund" || daysTo(c.date) >= -30).sort((a, b) => b.canceledAt.localeCompare(a.canceledAt)),
  };
}
function setPassword(m, pw) { m.salt = randomBytes(16).toString("hex"); m.hash = hash(pw, m.salt); }

/* ---------- 탈퇴와 보관 기간 ----------
   닉네임이 이름표라서, 그 닉네임의 기록을 하나도 남기지 않고 회원 정보를 맨 마지막에 지워요. 그래야 같은 닉네임으로 다시 가입해도 앞 사람 기록이 이어지지 않아요.
   기간을 바꿀 때는 처리방침(legal.html) 2번과 가입할 때 동의 글(study.html)도 같이 고쳐요 */
const KEEP_YEARS = 1, PAY_YEARS = 5;     // 마지막 참여일부터 보관하는 기간, 회비 기록을 보관하는 기간 (년)
const TELL_DAYS = 10, CLEAN_DAYS = 5;    // 요청받고 결과를 알려 줄 때까지, 1년이 지나고 지울 때까지 (일)
const LEAVING = "지우는 중인 닉네임이에요.", STILL = "먼저 끝낼 일이 남아 있어요. 화면을 다시 불러온 뒤 확인해 주세요.", NOT_NOW = "지울 대상이 아니에요. 화면을 다시 불러온 뒤 확인해 주세요.", GONE = "다른 창에서 이미 지웠어요. 화면을 다시 불러와 주세요.";
const addDays = (date, n) => new Date(Date.parse(date) + n * 864e5).toISOString().slice(0, 10);
const addYears = (date, n) => { const y = +date.slice(0, 4) + n, d = y + date.slice(4); return d.endsWith("-02-29") && new Date(Date.UTC(y, 1, 29)).getUTCDate() !== 29 ? y + "-02-28" : d; };
const latest = (...dates) => dates.filter(Boolean).sort().at(-1);
const flat = (s) => String(s ?? "").toLowerCase().replace(/\s+/g, "");
/* 글 속의 번호: 0이나 82로 시작하는 9~11자리, 또는 그분 번호의 뒤 여덟 자리(mine). 숫자 사이에 띄어쓰기나 기호가 세 개까지 있어도 알아봐요 (쌍점은 시각이라 빼요).
   화면에는 숫자를 모두 가려서 보내요 */
const half = (t) => String(t ?? "").replace(/[０-９＋]/g, (c) => String.fromCharCode(c.charCodeAt() - 0xfee0));   // 전각 숫자 → 보통 숫자
const hidePhone = (t, mine) => {
  const gap = "[^\\d\\p{L}:]{0,3}", own = mine ? "|" + [...mine].join(gap) : "";
  return half(t).replace(new RegExp(`(?<!\\d)(?:0|\\+?${gap}82${gap}0?)(?:${gap}\\d){8,10}(?!\\d)${own}`, "gu"), (n) => n.replace(/\d/g, "•"));
};
const wonOf = (j) => j.won ?? (/^[\d,]+원$/.test(j.fee || "") ? +j.fee.replace(/\D/g, "") : 0);   // 예전 신청은 금액 칸이 없고 글("20,000원")만 있어요
const nickOf = (part) => { try { part = decodeURIComponent(part); } catch {} return nickKey(part); };   // 목록에서 받은 이름표 → 닉네임 이름표
const ownerOf = (x) => (x.admin || x.name === LEFT ? "" : x.owner || nickKey(x.name));                  // 글쓴이. 운영자와 이미 이름을 바꾼 글은 빼요

// 여러 건을 한 번에 20개씩만: 대화가 많이 쌓여도 저장소에 한꺼번에 몰리지 않게 해요. 하나라도 실패하면 하던 것까지만 하고 멈춰요
async function each(list, fn) {
  const left = [...list]; let bad;
  await Promise.all(Array.from({ length: 20 }, async () => { while (left.length && !bad) await fn(left.shift()).catch((e) => { bad ??= e; }); }));
  if (bad) throw bad;
}
/* 저장소를 통째로 읽어서 닉네임마다 모아요. 모임 대화의 이름표에는 닉네임이 없어서 다 읽어야 찾을 수 있어요.
   그래서 관리 화면을 열 때와 한 사람을 정리할 때만 써요 */
async function everything() {
  const by = new Map(), people = new Map(), talk = [];
  const own = (nick) => by.get(nick) || by.set(nick, { joins: [], cancels: [], chats: [], qna: [], comments: [], rest: [] }).get(nick);
  const read = async (store, fn) => each((await store.list()).blobs, async ({ key }) => { const path = readKey(key), data = await store.get(path, { type: "json" }); if (data) fn({ store, key, path, data }); });
  const post = (kind, x, texts) => { const nick = ownerOf(x.data); talk.push({ nick, kind, text: flat(texts.join(" ")) }); if (nick) own(nick)[kind].push(x); };
  const [cfg] = await Promise.all([
    loadConfig(),
    read(members(), ({ data }) => people.set(nickKey(data.name), data)),
    read(joins(), (x) => { const nick = x.key.slice(11); if (!/^left-[0-9a-f]{24}$/.test(nick)) own(nickOf(nick)).joins.push(x); }),
    read(cancels(), (x) => own(nickOf(x.key.slice(11, x.key.lastIndexOf("/")))).cancels.push(x)),
    read(chats(), (x) => post("chats", x, [x.data.text])),
    read(qnas(), (x) => post("qna", x, [x.data.text, x.data.answer])),
    read(comments(), (x) => {
      const [, nick] = /^(?:inbox|rate)\/(.+)$/s.exec(x.key) || [];   // 답글 알림과 댓글 쓴 시각
      if (nick) own(nickOf(nick)).rest.push(x);
      for (const data of x.data.list || []) post("comments", { postId: x.key, data }, [data.text, data.reply?.text]);
    }),
    read(tries(), (x) => own(nickOf(x.key.slice(x.key.indexOf("/") + 1))).rest.push(x)),
  ]);
  for (const o of by.values()) { o.joins.sort((a, b) => a.data.date.localeCompare(b.data.date)); o.cancels.sort((a, b) => a.data.date.localeCompare(b.data.date)); }
  return { cfg, by, people, talk, of: (nick) => by.get(nick) || { joins: [], cancels: [], chats: [], qna: [], comments: [], rest: [] } };
}
/* 마지막 참여일: 가입한 날, 신청한 모임 날(없앤 모임은 빼고), 질문·댓글 쓴 날, '계속 함께해요'를 누른 날 가운데 가장 늦은 날. 모임 대화는 신청한 사람만 써서 따로 세지 않아요.
   쓴 글이 지워져도 그날 참여한 것은 그대로예요: 지운 질문은 회원 정보의 wroteAt, 지운 댓글은 댓글 쓴 시각(rate/)에 남아 있어요 */
const lastDay = (m, own, cfg) => latest(...[m.createdAt, m.keptAt, m.wroteAt, ...[...own.qna, ...own.comments].map((x) => x.data.at)].map(kstDay),
  ...own.joins.filter((x) => !isClosed(cfg, x.data)).map((x) => x.data.date), ...own.rest.filter((x) => x.key.startsWith("rate/")).flatMap((x) => x.data).map((t) => kst(t).slice(0, 10)));
// 가입하기 전 기록: 예전에 지운 분이 쓰던 닉네임으로 다시 가입했을 때만 있어요
const before = (own, at) => [...own.joins, ...own.chats, ...own.qna, ...own.comments].filter((x) => x.data.at < at).length + own.cancels.filter((x) => parseInt(x.data.id, 36) < Date.parse(at)).length;

// 누구를 왜 지우는지는 화면이 보낸 값이 아니라 여기서 정해요: 지우는 중 → 받아 둔 요청 → 1년 지남 → 주인 없는 기록. 어느 것도 아니면 null
function leaver(all, name) {
  const key = nickKey(name), m = all.people.get(key), own = all.of(key), today = kstToday();
  if (!key) return null;   // 빈 이름표로 지우면 저장소가 통째로 비워져요
  if (m?.leaving) return { key, m, name: m.name, ...m.leaving, leaving: true };
  if (m?.ask) return { key, m, name: m.name, why: m.ask.why, asked: m.ask.asked, came: m.ask.came };
  if (m) return addYears(lastDay(m, own, all.cfg), KEEP_YEARS) < today ? { key, m, name: m.name, why: "year", asked: today, came: {} } : null;
  return all.by.has(key) ? { key, name: nameIn(own, key), why: "orphan", asked: today, came: {} } : null;
}
const nameIn = (own, key) => [...own.joins, ...own.cancels, ...own.chats, ...own.qna, ...own.comments][0]?.data.name || decodeURIComponent(key);

/* 지울 내용. 요청받은 날(asked)보다 먼저 열린 모임은 나온 모임, 아직 안 끝났거나 없앤 모임은 취소한 모임이에요.
   요청한 뒤에 끝난 모임은 운영자가 고른 것(came)을 따라요. 지우는 중이면 잠근 때(at)를 기준으로 봐서, 며칠 뒤에 이어서 해도 결과가 같아요 */
function planOf(all, who, shots = []) {
  const { cfg } = all, own = all.of(who.key), now = kst(who.at || Date.now()), went = [], off = [], todo = [], picked = [], drop = { soon: 0, absent: 0, closed: 0 };
  for (const x of own.joins) {
    const j = x.data, gone = isClosed(cfg, j, now), row = { date: j.date, title: j.title || "", status: statusOf(j), won: j.won || 0 };
    const asks = !gone && isDone(cfg, j, now) && who.why !== "orphan" && j.date >= who.asked, came = asks ? who.came[j.date] ?? (who.leaving ? false : undefined) : !gone && isDone(cfg, j, now);   // 지우는 중에 물어볼 것이 생겼으면 모임 시각을 고친 것이라, 잠글 때처럼 아직 안 열린 모임으로 봐요
    if (asks && came === undefined) { todo.push({ do: "pick", ...row }); continue; }
    if (asks) picked.push({ date: j.date, title: row.title, came });
    if (came) { went.push(x); continue; }
    const of = gone ? "closed" : asks ? "absent" : "soon", full = gone || who.why !== "ask";   // 없앤 모임이거나 운영자가 먼저 지울 때는 전액
    off.push(x); drop[of]++;
    if (["paid", "wait"].includes(row.status)) todo.push({ do: "cancel", ...row, of, full, back: refundOf(j, full, who.asked) });
  }
  for (const { data: c } of own.cancels) if (c.status === "refund") todo.push({ do: "refund", date: c.date, title: c.title || "", status: c.status, won: c.won, back: c.refund, id: c.id });
  const me = flat(who.name), mine = String(who.m?.phone ?? "").replace(/\D/g, "").slice(-8), pay = [...went.filter((x) => wonOf(x.data)).map((x) => payRow("join", x.data)), ...own.cancels.map((x) => payRow("cancel", x.data))];
  const posts = [...own.qna.filter((x) => x.data.answer).map(({ data: q }) => ({ kind: "q", id: q.id, at: q.at, text: q.text, answer: q.answer })), ...own.comments.filter((x) => x.data.reply).map(({ data: c }) => ({ kind: "c", id: c.id, at: c.at, text: c.text, answer: c.reply.text }))]
    .sort((a, b) => a.at.localeCompare(b.at)).map(({ at, text, answer, ...p }) => {
      const t = hidePhone(text, mine), a = hidePhone(answer, mine);
      return { ...p, text: t, answer: a, flag: t !== half(text) || a !== half(answer) ? "phone" : flat(text + answer).includes(me) ? "nick" : "" };
    });
  const said = { chats: 0, qna: 0, comments: 0, photos: shots.filter((p) => flat(p.caption).includes(me)).length };   // 다른 분이나 운영자가 글 속에 적은 닉네임: 지우지 않고 알려만 줘요
  for (const t of all.talk) if (t.nick !== who.key && t.text.includes(me)) said[t.kind]++;
  const days = new Set(went.map((x) => x.data.date));
  return {
    went, view: {
      todo, picked, posts, said, renamed: went.length, drop, photos: shots.filter((p) => days.has(p.date)).length,
      gone: { chats: own.chats.length, qna: own.qna.filter((x) => !x.data.answer).length, comments: own.comments.filter((x) => !x.data.reply).length, alerts: own.rest.filter((x) => x.key.startsWith("inbox/")).reduce((n, x) => n + x.data.length, 0) },
      pay: { n: pay.length, until: latest(...pay.map(payUntil)) || null },
      notes: {
        unpaid: went.filter((x) => ["wait", "onsite"].includes(x.data.status)).length,                       // 나온 모임인데 받았는지 확인하지 않은 회비
        early: own.cancels.filter(({ data: c }) => c.was === "wait" && c.status === "canceled" && c.refund).length,   // 입금을 확인하기 전에 취소한 신청
        legacy: off.filter((x) => !x.data.status && wonOf(x.data)).length,                                   // 결제 상태가 없던 때의 신청이 취소되는 것
        old: who.m ? before(own, who.m.createdAt) : 0,
      },
    },
  };
}
/* 회비 기록: 처리방침 2번에 적은 칸만 옮기고, 시각은 날짜만 남겨요. 휴대폰 번호는 담지 않아요. 모임 날, 결제한 날, 환불한 날 가운데 가장 늦은 날부터 5년 */
const PAY_KEYS = ["name", "date", "title", "won", "pay", "status", "was", "refund", "asked"], PAY_DAYS = ["at", "paidAt", "canceledAt", "refundedAt"];
function payRow(kind, d, leftAt) {
  if (kind === "join") d = { ...d, won: wonOf(d), pay: d.pay || "", status: d.status || "unknown" };   // unknown: 냈는지 확인되지 않음 (상태가 없던 때의 신청)
  return { kind, ...Object.fromEntries([...PAY_KEYS.filter((k) => d[k] != null).map((k) => [k, d[k]]), ...PAY_DAYS.filter((k) => d[k]).map((k) => [k, kstDay(d[k])])]), leftAt };
}
const payUntil = (p) => addYears(latest(p.date, kstDay(p.paidAt), kstDay(p.refundedAt)), PAY_YEARS);

/* 한 사람의 기록 정리: 남길 것은 새로 적은 다음에 예전 것을 지워요. 새 이름표는 그 사람에게만 만든 임시 열쇠(salt)로 계산해서,
   중간에 끊겨 다시 해도 같은 자리에 적히고, 회원 정보를 지우면 거꾸로 이을 수 없어요 */
async function clearOut(own, went, { key, at, keep, salt }) {
  const move = (kind, x) => ledger().setJSON(`pay/${tagOf(salt, kind + x.path)}`, payRow(kind, x.data, kstDay(at)));
  const blank = (x) => ({ ...x, name: LEFT, owner: "" });
  await each([
    ...own.joins.map((x) => async () => {
      const j = x.data, tag = "left-" + tagOf(salt, "left" + x.path);   // 회비 기록의 번호와 다르게: 같으면 이름을 지운 신청이 누구 것인지 알 수 있어요
      if (went.includes(x)) {
        if (wonOf(j)) await move("join", x);
        await joins().setJSON(`${j.date}/${tag}`, { date: j.date, tag, name: LEFT, title: j.title || "", time: j.time || "", end: j.end || "", place: j.place || "", fee: j.fee || "", won: 0, pay: "", status: "done", at: `${kstDay(j.at) || j.date}T03:00:00.000Z` });   // 신청 시각은 날짜만 (한국 낮 12시)
      }
      await joins().delete(x.path);
    }),
    ...own.cancels.map((x) => async () => { await move("cancel", x); await cancels().delete(x.path); }),
    ...own.qna.map((x) => async () => (keep.includes(x.data.id) && x.data.answer ? qnas().setJSON(x.path, blank(x.data)) : qnas().delete(x.path))),
    ...[...new Set(own.comments.map((x) => x.postId))].map((id) => async () => update(comments(), id, (d) => (d ? { save: { ...d, list: d.list.flatMap((c) => (ownerOf(c) !== key ? [c] : keep.includes(c.id) && c.reply ? [blank(c)] : [])) } } : {}))),
    ...[...own.chats, ...own.rest].map((x) => async () => x.store.delete(x.path)),
  ], (job) => job());
}
const tagOf = (salt, path) => createHmac("sha256", salt).update(path).digest("hex").slice(0, 24);
// 글마다 댓글이 몇 개인지 처음부터 다시 세요. 세는 사이 다른 분이 댓글을 달면 다시 세요
const recount = () => update(comments(), "counts", async (now = {}) => {
  const c = {};
  await each((await comments().list()).blobs.filter(({ key }) => /^[a-z0-9]{12,30}$/.test(key)), async ({ key }) => { const n = (await comments().get(key, { type: "json" }))?.list?.length; if (n) c[key] = n; });
  return Object.keys({ ...now, ...c }).every((k) => now[k] === c[k]) ? {} : { save: c };
});

/* 지우기. 순서: ① 로그인 막기 → ② 먼저 끝낼 일이 그사이 생겼는지 보기 → ③ 번호와 비밀번호 지우기 → ④ 나머지 정리 → ⑤ 남은 것이 있는지 다시 훑기 → ⑥ 지운 기록 한 줄, 회원 정보 지우기.
   중간에 끊기면 회원 정보에 '지우는 중'(leaving)이 남고, 다시 부르면 거기 적힌 값으로 이어서 해요 */
async function sayGoodbye(name, wish) {
  let all = await everything(), who = leaver(all, name), plan = who && planOf(all, who);
  if (!who) return fail(NOT_NOW, 409);
  if (plan.view.todo.length) return fail(STILL, 409);
  const { key } = who, mine = (m) => m?.leaving?.salt === who.salt;
  if (!who.leaving) {
    const { m, why, asked, came } = who, at = new Date().toISOString();
    const leaving = { at, why, asked, came, keep: plan.view.posts.map((p) => p.id).filter((id) => wish.includes(id)), salt: randomBytes(16).toString("hex") };
    // 주인 없는 기록은 회원 정보가 없어서, 정리하는 동안만 만들어 그 닉네임을 잡아 둬요
    const { err } = await update(members(), key, (now) => (JSON.stringify(now) === JSON.stringify(m) ? { save: { ...(m || { name: who.name, createdAt: at }), leaving } } : { err: fail("방금 바뀐 정보예요. 화면을 다시 불러온 뒤 눌러 주세요.", 409) }));
    if (err) return err;
    who = { ...who, ...leaving, leaving: true };
  }
  if (!who.n) {
    await wait(400);   // 누르는 순간에 들어온 신청이나 취소까지 보이게 잠깐 뒤에 다시 봐요
    all = await everything(); plan = planOf(all, who);
    const own = all.of(key), { todo, renamed, pay } = plan.view;
    if (todo.length) {   // 아직 아무것도 지우지 않았으니 표시만 풀어요
      if (who.why === "orphan") { if (mine(await getMember(name))) await members().delete(key); }
      else await update(members(), key, (now) => { if (!mine(now)) return {}; const { leaving, ...m } = now; return { save: m }; });
      return fail(STILL, 409);
    }
    who = { ...who, renamed, n: { joins: own.joins.length, chats: own.chats.length, qna: own.qna.length, comments: own.comments.length, pay: pay.n } };
    await update(members(), key, (now) => (mine(now) ? { save: { name: now.name, createdAt: now.createdAt, leaving: { ...now.leaving, renamed, n: who.n } } } : {}));
  }
  for (let round = 0; all.by.has(key); round++) {
    if (round > 2) throw new Error("기록이 계속 새로 생겨요");
    // 다른 창에서 먼저 끝냈으면 여기서 멈춰요. 그사이 같은 닉네임으로 가입한 분의 기록을 지우지 않게, 지우기 바로 앞에서 봐요
    if (!mine(await getMember(name))) return fail(GONE, 409);
    if (plan.view.todo.length) return fail(STILL, 409);
    await clearOut(all.of(key), plan.went, who);
    await wait(400);   // 그 순간 다른 분이 댓글을 달면서 지운 댓글이 되살아나는 일까지 잡아요
    all = await everything();
    plan = planOf(all, who);
  }
  await recount();
  await ledger().setJSON(`log/${tagOf(who.salt, "log")}`, { at: new Date().toISOString(), why: who.why, n: who.n }, { onlyIfNew: true });
  await bump();
  const last = await getMember(name);
  if (last && !mine(last)) return fail(GONE, 409);
  if (last) await members().delete(key);
  const until = latest(...(await listJSON(ledger(), "pay/")).filter((p) => p.leftAt === kstDay(who.at) && nickKey(p.name) === key).map(payUntil)) || null;
  return json({ ok: true, why: who.why, renamed: who.renamed, kept: who.keep.length, until });
}

export default async (req) => {
  if (req.method !== "POST") return fail("POST만 받아요", 405);
  let body;
  try { body = await req.json(); } catch { return fail("요청 형식이 올바르지 않아요"); }
  const action = String(body.action || "");

  /* ---------- 참여자 ---------- */
  if (action === "signup") {
    const nick = clean(body.name, 20), phone = normPhone(body.phone), pw = String(body.password ?? "");
    const question = clean(body.question, 60), answer = normAnswer(body.answer);
    if (nick.length < 2) return fail("닉네임은 2자 이상으로 정해주세요.");
    if (flat(nick) === flat(LEFT) || /^[. ]+$/.test(nick)) return fail("쓸 수 없는 닉네임이에요. 다른 닉네임을 정해주세요.");
    if (/[%/\\]/.test(nick)) return fail("닉네임에는 %, /, \\ 를 쓸 수 없어요. 다른 닉네임을 정해주세요.");   // 저장소 이름표에서 다르게 읽혀서, 탈퇴할 때 그분의 기록을 다 찾지 못해요
    if (pw.length < 4 || pw.length > 64) return fail("비밀번호는 4자 이상으로 정해주세요.");
    if (!phone) return fail("휴대폰 번호를 확인해 주세요. 예: 010-1234-5678");
    if (body.consent !== true) return fail("개인정보 수집·이용에 동의해 주셔야 가입돼요.");
    const store = members(), key = nickKey(nick);
    if (await store.get(key)) return fail("이미 쓰고 있는 닉네임이에요. 다른 닉네임을 정해주세요.", 409);
    const now = new Date().toISOString();
    const m = { name: nick, phone, resetFails: 0, consentAt: now, createdAt: now };
    // 찾기 질문은 이제 받지 않아요. 예전에 열어 둔 가입 화면에서 보내면 그대로 저장해요
    if (question && answer) { m.question = question; m.answerSalt = randomBytes(16).toString("hex"); m.answerHash = hash(answer, m.answerSalt); }
    setPassword(m, pw);
    const r = await store.setJSON(key, m, { onlyIfNew: true });
    if (r && r.modified === false) return fail("이미 쓰고 있는 닉네임이에요. 다른 닉네임을 정해주세요.", 409);
    return json({ ok: true, name: nick, token: newToken(m), ...(await joinState(nick)) }, 200, keepDevice(m));
  }

  if (action === "login") {
    // 증표로 이어서 들어오면(v23 화면이 열릴 때) 비밀번호를 보지 않으니 세지 않아요
    const { m, err } = body.token != null ? { m: await login(body) } : await passwordLogin(req, body);
    if (!m) return err || fail(NO_MATCH, 401);
    return json({ ok: true, name: m.name, token: newToken(m), ...(await joinState(m.name)) }, 200, keepDevice(m));
  }

  // 비밀번호 찾기 1단계: 닉네임으로 질문 확인
  if (action === "question") {
    const m = await getMember(body.name);
    if (!m || m.leaving) return fail("그 닉네임으로 가입된 정보가 없어요.", 404);
    if (!m.question) return fail(NO_QUESTION, 404);
    return json({ ok: true, question: m.question });
  }

  // 비밀번호 찾기 2단계: 닉네임 + 휴대폰 + 답이 모두 맞아야 새 비밀번호로 변경. 로그인처럼 맞춰 보기 전에 횟수부터 올려요
  if (action === "reset") {
    const pw = String(body.newPassword ?? ""), key = nickKey(body.name), LOCKED = "확인 실패가 여러 번 있어 잠겼어요. 운영자에게 연락해 주세요.";
    if (!key) return fail("입력한 정보가 맞지 않아요.", 401);
    const { save: m, err } = await update(members(), key, (m) => {
      if (!m || m.leaving) return { err: fail("입력한 정보가 맞지 않아요.", 401) };
      if (!m.answerHash) return { err: fail(NO_QUESTION, 404) };
      if ((m.resetFails || 0) >= MAX_FAILS) return { err: fail(LOCKED, 423) };
      if (pw.length < 4 || pw.length > 64) return { err: fail("새 비밀번호는 4자 이상으로 정해주세요.") };
      return { save: { ...m, resetFails: (m.resetFails || 0) + 1 } };
    });
    if (err) return err;
    // 하나가 틀려도 둘 다 봐요. 걸린 시간으로 번호가 맞는지 알 수 없게 해요
    const okPhone = normPhone(body.phone) === m.phone, okAnswer = same(normAnswer(body.answer), m.answerSalt, m.answerHash);
    if (!okPhone || !okAnswer) {
      const left = MAX_FAILS - m.resetFails;
      return fail(left > 0 ? `입력한 정보가 맞지 않아요. (${left}번 남음)` : LOCKED, 401);
    }
    setPassword(m, pw);
    // 그사이 지워진 회원이면 저장하지 않아요
    await update(members(), key, (now) => (now ? { save: { ...now, salt: m.salt, hash: m.hash, resetFails: 0 } } : {}));
    await clearTries(m.name);
    return json({ ok: true });
  }

  if (action === "join" || action === "cancel") {
    const m = await login(body);
    if (!m) return fail("닉네임 또는 비밀번호가 맞지 않아요.", 401);
    if (!okDate(body.date)) return fail("모임 날짜가 올바르지 않아요.");
    const date = body.date, key = `${date}/${nickKey(m.name)}`, store = joins();
    const [cfg, had] = await Promise.all([loadConfig(), store.get(key, { type: "json" })]);

    // 이미 신청한 모임을 또 누르면 처음 신청(시각·결제 상태)을 그대로 두고 지금 상태만 알려줘요
    if (action === "join" && !had) {
      const s = openOn(cfg, date);
      if (!s) return fail("지금은 신청을 받지 않는 모임이에요. 다른 모임을 골라주세요.", 409);
      if (body.fee !== undefined && String(body.fee) !== String(s.fee)) return fail("방금 회비가 바뀌었어요. 금액을 확인하고 다시 신청해 주세요.", 409);
      const won = s.fee === "drink" ? 0 : s.fee;
      if (won && !Object.hasOwn(PAY, String(body.pay))) return fail("결제 방법을 골라주세요. 고르는 곳이 보이지 않으면 화면을 새로고침해 주세요.");
      if (won && body.agree !== true) return fail("환불 규정을 확인했다고 표시해 주세요.");
      if (s.cap && (await store.list({ prefix: date + "/" })).blobs.length >= s.cap) return fail("이 모임은 자리가 모두 찼어요. 다른 모임을 골라주세요.", 409);
      const now = new Date().toISOString();
      const r = await store.setJSON(key, {
        date, name: m.name, title: s.title, time: s.start, end: s.end, place: s.place,
        fee: feeText(s.fee), won, pay: won ? body.pay : "", status: won ? PAY[body.pay] : "done", agreedAt: won ? now : null, paidAt: null, at: now,
      }, { onlyIfNew: true });
      if (r?.modified !== false && s.cap && (await outOfSeats(date, m.name, s.cap))) {
        await store.delete(key);
        return fail("방금 마지막 자리가 찼어요. 다른 모임을 골라주세요.", 409);
      }
    }
    if (action === "cancel" && had) {
      const off = isClosed(cfg, had);
      if (!off && isDone(cfg, had)) return fail("이미 끝난 모임이라 취소할 수 없어요.", 409);
      await keepCancel(had, off);
      await store.delete(key);
    }
    return json({ ok: true, ...(await joinState(m.name)) });
  }
  // 모임별 신청 인원수 (누구나): 닉네임은 보내지 않아요
  if (action === "attendees") return json({ ok: true, counts: await joinCounts() });
  // 로그인한 스터디원: 모임별 신청 인원수·명단 새로 받기 (20초마다)
  if (action === "join-counts") {
    const m = await login(body);
    if (!m) return fail("닉네임 또는 비밀번호가 맞지 않아요.", 401);
    return json({ ok: true, ...(await joinState(m.name)) });
  }

  // 활동 사진 목록 (누구나)
  if (action === "photos") {
    const ms = photoMeta();
    const { blobs } = await ms.list();
    const list = (await Promise.all(blobs.map((b) => ms.get(readKey(b.key), { type: "json" })))).filter(Boolean)
      .sort((a, b) => (b.date + b.at).localeCompare(a.date + a.at)).slice(0, 60);
    return json({ ok: true, photos: list });
  }

  // 모임 일정·화면 문구 (누구나) — 저장된 게 없으면 null, 화면이 기본값을 씀. 계좌번호는 빼고 계좌이체를 고를 수 있는지(bank)만 알려줘요
  if (action === "config") {
    const [saved, rev] = await Promise.all([settings().get("config", { type: "json" }), getRev()]);
    const config = saved && cleanConfig(saved), bank = !!config && !!accountOf(config);
    if (config && !isAdmin(body)) { delete config.texts["pay.account"]; delete config.closed; }
    return json({ ok: true, config, rev, bank });
  }
  // 바뀐 게 있는지만 가볍게 확인 (신청 페이지가 20초마다 물어봐요)
  if (action === "rev") {
    return json({ ok: true, rev: await getRev() });
  }

  // 회차별 활동 기록 (누구나): 지난 모임 날짜 + 참여 인원수 + 그 회차 사진. 이름·연락처는 내보내지 않아요.
  // 회차 = 온라인 신청이 있었던 지난 날짜(없앤 모임은 빼고) ∪ 사진이 올라간 날짜
  if (action === "activity") {
    const js = joins(), pm = photoMeta();
    const [{ blobs: jb }, { blobs: pb }, { closed }] = await Promise.all([js.list(), pm.list(), loadConfig()]);
    const today = kstToday(), map = {}, firstKey = {};
    const at = (date) => (map[date] ??= { date, title: "", time: "", count: 0, photos: [] });
    for (const b of jb) {
      const date = b.key.split("/")[0];
      if (!okDate(date) || date > today || closed.includes(date)) continue;
      at(date).count++;
      firstKey[date] ??= readKey(b.key);
    }
    await Promise.all(Object.entries(firstKey).map(async ([date, key]) => {
      const j = await js.get(key, { type: "json" });
      if (j) { map[date].title = j.title || ""; map[date].time = j.time || ""; }
    }));
    const metas = (await Promise.all(pb.map((b) => pm.get(b.key, { type: "json" })))).filter(Boolean);
    for (const p of metas.sort((a, b) => a.at.localeCompare(b.at))) {
      if (!okDate(p.date) || p.date > today) continue;
      at(p.date).photos.push({ id: p.id, caption: p.caption || "" });
    }
    const sessions = Object.values(map).sort((a, b) => b.date.localeCompare(a.date));
    return json({ ok: true, today, sessions });
  }

  /* ---------- Q&A (로그인한 스터디원만) ---------- */
  if (action === "qna-ask") {
    const m = await login(body);
    if (!m) return fail("로그인한 스터디원만 질문할 수 있어요.", 401);
    const text = multiline(body.text, 500);
    if (text.length < 2) return fail("질문을 적어주세요.");
    const { blobs } = await qnas().list();
    if (blobs.length >= 1000) return fail("질문이 너무 많이 쌓였어요. 잠시 뒤 다시 시도해 주세요.", 429);
    const q = { id: newId(), name: m.name, owner: nickKey(m.name), text, at: new Date().toISOString(), answer: "", answeredAt: null };
    await qnas().setJSON(q.id, q);
    return json({ ok: true });
  }
  // 내 질문(답변 대기 포함) + 모두의 Q&A(운영자가 답한 질문)
  if (action === "qna-list") {
    const m = await login(body);
    if (!m) return fail("로그인한 스터디원만 볼 수 있어요.", 401);
    const all = await listJSON(qnas()), me = nickKey(m.name);
    const mine = all.filter((q) => q.owner === me).sort((a, b) => b.at.localeCompare(a.at))
      .map(({ id, text, answer, at, answeredAt }) => ({ id, text, answer, at, answeredAt }));
    const list = all.filter((q) => q.answer).sort((a, b) => b.answeredAt.localeCompare(a.answeredAt)).slice(0, 50)
      .map(({ id, name, text, answer, at }) => ({ id, name, text, answer, at }));
    return json({ ok: true, mine, list });
  }

  /* ---------- 함께하는 스터디원 (로그인한 스터디원만, 닉네임만) ---------- */
  if (action === "members-list") {
    const m = await login(body);
    if (!m) return fail("로그인한 스터디원만 볼 수 있어요.", 401);
    const names = (await listJSON(members())).filter((x) => !x.leaving).sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map((x) => x.name);
    return json({ ok: true, count: names.length, names });
  }

  /* ---------- 모임 대화 ---------- */
  if (action === "chat-list" || action === "chat-send") {
    const { m, err } = await chatMember(body);
    if (err) return err;
    if (action === "chat-send") {
      const text = multiline(body.text, 500);
      if (!text) return fail("메시지를 적어주세요.");
      const msg = { id: newId(), name: m.name, text, at: new Date().toISOString() };
      await chats().setJSON(`${body.date}/${msg.id}`, msg);
    }
    return json({ ok: true, list: chatOut(await listJSON(chats(), body.date + "/")) });
  }

  /* ---------- 관리자 ---------- */
  if (action.startsWith("admin") && !isAdmin(body)) return fail("관리자 키가 맞지 않아요.", 401);

  // 신청 현황: 예전 신청 기록에 남아 있는 휴대폰 번호는 빼고 보내요 (번호는 본인 확인용 가입자 목록에만)
  const joinLists = async () => {
    const [js, cs] = await Promise.all([listJSON(joins()), listJSON(cancels())]);
    return { joins: js.map(({ phone, ...j }) => ({ ...j, status: statusOf(j) })), cancels: cs.sort((a, b) => b.canceledAt.localeCompare(a.canceledAt)) };
  };
  // 로그인이 멈춘 분: 닉네임 → 풀리는 시각. 마지막으로 틀린 지 하루가 지난 기록은 이때 치워요
  const stopList = async () => {
    const ends = new Map();
    await Promise.all((await tries().list()).blobs.map(async (b) => {
      const key = readKey(b.key), t = await tries().get(key, { type: "json" });
      if (!t) return;
      if (Date.now() - t.at >= DAY) return tries().delete(key);
      const end = stopEnd(t), nick = nickKey(decodeURIComponent(key.slice(key.indexOf("/") + 1)));
      if (end > Date.now()) ends.set(nick, Math.max(end, ends.get(nick) || 0));
    }));
    return ends;
  };
  if (action === "admin") {
    const [ms, lists, ends] = await Promise.all([listJSON(members()), joinLists(), stopList()]);
    const until = (name) => (ends.has(nickKey(name)) ? new Date(ends.get(nickKey(name))).toISOString() : null);
    return json({ ok: true, members: ms.map(({ name, phone, createdAt, resetFails }) => ({ name, phone, createdAt, locked: (resetFails || 0) >= MAX_FAILS, stopUntil: until(name) })), ...lists });
  }

  // 입금 확인(paid) · 확인 되돌리기(unpaid) · 없어진 모임의 결제를 전액 환불로 넘기기(refund)
  if (action === "admin-pay") {
    if (!okDate(body.date)) return fail("모임 날짜가 올바르지 않아요.");
    const key = `${body.date}/${nickKey(body.name)}`, got = await joins().getWithMetadata(key, { type: "json" }), j = got?.data;
    if (!j) return fail("방금 취소된 신청이에요. '취소와 환불'을 확인해 주세요.", 404);
    if (!j.won) return fail("받을 회비가 없는 신청이에요.");
    if (body.to === "refund") {
      if (!isClosed(await loadConfig(), j)) return fail("열려 있는 모임이에요. 스터디원이 취소하면 환불 금액이 정해져요.");
      if (statusOf(j) !== "paid") return fail("결제 완료인 신청만 환불로 넘길 수 있어요.");
      await keepCancel(j, true);
      await joins().delete(key);
    } else {
      const status = body.to === "paid" ? "paid" : body.to === "unpaid" ? PAY[j.pay] || "wait" : null;
      if (!status) return fail("알 수 없는 상태예요.");
      // 확인하는 사이 취소됐거나 다른 창에서 바뀌었으면 저장하지 않아요 (취소한 신청이 되살아나지 않게)
      const r = await joins().setJSON(key, { ...j, status, paidAt: status === "paid" ? new Date().toISOString() : null }, { onlyIfMatch: got.etag }).catch(ifGone);
      if (r?.modified === false) return fail("방금 바뀐 신청이에요. 다시 불러온 뒤 눌러주세요.", 409);
    }
    return json({ ok: true, ...(await joinLists()) });
  }
  // 환불 완료(refunded) · 연락이 끊겨 돌려줄 방법이 없음(lost) · 되돌리기 또는 취소한 뒤 입금이 확인됨(refund)
  if (action === "admin-refund") {
    const id = String(body.id ?? "");
    if (!okDate(body.date) || !/^[a-zA-Z0-9]{1,12}$/.test(id)) return fail("취소 기록을 찾지 못했어요.");
    const key = `${body.date}/${nickKey(body.name)}/${id}`, got = await cancels().getWithMetadata(key, { type: "json" }), c = got?.data;
    if (!c) return fail("취소 기록을 찾지 못했어요.", 404);
    if (!["refund", "refunded", "lost"].includes(body.to)) return fail("알 수 없는 상태예요.");
    if (!c.refund) return fail("환불 규정에 따라 돌려줄 금액이 없는 신청이에요.");
    if (body.to === "refunded" && c.status === "canceled") return fail("입금이 확인된 뒤에 환불 완료로 바꿀 수 있어요.");
    if (body.to === "lost" && c.status !== "refund") return fail("환불 필요인 기록만 바꿀 수 있어요.");
    const r = await cancels().setJSON(key, { ...c, status: body.to, refundedAt: body.to === "refunded" ? new Date().toISOString() : null }, { onlyIfMatch: got.etag }).catch(ifGone);
    if (r?.modified === false) return fail("방금 바뀐 기록이에요. 다시 불러온 뒤 눌러주세요.", 409);
    return json({ ok: true, ...(await joinLists()) });
  }

  // 로그인이 멈춘 분 풀어 주기: 틀린 횟수만 지워요. 비밀번호는 그대로예요
  if (action === "admin-unlock") {
    if (!(await getMember(body.name))) return fail("그 닉네임이 없어요.", 404);
    await clearTries(body.name);
    return json({ ok: true });
  }

  // 본인 확인(등록된 번호로 통화 등) 후 임시 비밀번호 발급 — 잠금도 풀림
  if (action === "admin-temp-password") {
    const key = nickKey(body.name), temp = String(randomInt(100000, 1000000)), next = { resetFails: 0 };
    if (!key) return fail("그 닉네임이 없어요.", 404);
    setPassword(next, temp);
    // 저장하는 순간 탈퇴 처리가 시작됐거나 끝났으면 저장하지 않아요 (지운 번호와 로그인이 되살아나지 않게)
    const { err } = await update(members(), key, (m) => (!m ? { err: fail("그 닉네임이 없어요.", 404) } : m.leaving ? { err: fail(LEAVING, 409) } : { save: { ...m, ...next } }));
    if (err) return err;
    await clearTries(body.name);
    return json({ ok: true, temp });
  }

  /* ---------- 탈퇴와 보관 기간 (관리자) ---------- */
  // 한 분씩 마지막 참여일과 탈퇴 요청, 주인 없는 기록, 보관 중인 회비 기록, 지운 기록. 휴대폰 번호는 넣지 않아요
  if (action === "admin-keep") {
    const [all, pay, log] = await Promise.all([everything(), listJSON(ledger(), "pay/"), listJSON(ledger(), "log/")]);
    const people = [...all.people].map(([key, m]) => {
      const own = all.of(key), last = lastDay(m, own, all.cfg), until = addYears(last, KEEP_YEARS);
      return {
        name: m.name, joined: kstDay(m.createdAt), last, until, left: daysTo(until), booked: own.joins.filter((x) => !isClosed(all.cfg, x.data) && !isDone(all.cfg, x.data)).length, old: before(own, m.createdAt),
        ask: m.ask ? { why: m.ask.why, asked: m.ask.asked, due: m.ask.why === "ask" ? addDays(m.ask.asked, TELL_DAYS) : null } : null, leaving: m.leaving ? { why: m.leaving.why, asked: m.leaving.asked } : null,
      };
    }).sort((a, b) => a.until.localeCompare(b.until) || a.name.localeCompare(b.name));
    const orphans = [...all.by].filter(([key]) => !all.people.has(key)).map(([key, own]) => ({ name: nameIn(own, key), ...Object.fromEntries(Object.entries(own).map(([kind, list]) => [kind, list.length])) }));
    return json({ ok: true, today: kstToday(), people, orphans, pay: pay.map((p) => ({ ...p, until: payUntil(p) })).sort((a, b) => b.leftAt.localeCompare(a.leftAt) || a.date.localeCompare(b.date)), log: log.sort((a, b) => b.at.localeCompare(a.at)) });
  }
  // 탈퇴 요청 받아 두기(on) · 요청한 뒤에 열린 모임에 나왔는지 고르기(came) · 요청 취소(off) / 1년이 됐지만 계속 함께하겠다고 답함(stay)
  if (action === "admin-ask" || action === "admin-stay") {
    const key = nickKey(body.name), date = okDate(body.date) ? body.date : "", at = new Date().toISOString(), today = kstToday();
    if (!key) return fail("그 닉네임이 없어요.", 404);
    const [cfg, j] = await Promise.all([loadConfig(), date && joins().get(`${date}/${key}`, { type: "json" })]);
    const { err } = await update(members(), key, (m) => {
      if (!m) return { err: fail("그 닉네임이 없어요.", 404) };
      if (m.leaving) return { err: fail(LEAVING, 409) };
      const { ask, ...rest } = m;
      if (action === "admin-stay") return { save: { ...m, keptAt: at } };
      if (body.to === "off") return ask ? { save: rest } : {};
      if (body.to === "came") {
        if (!ask || !j || date < ask.asked || isClosed(cfg, j) || !isDone(cfg, j)) return { err: fail("고를 수 있는 모임이 아니에요. 화면을 다시 불러온 뒤 확인해 주세요.", 409) };
        return { save: { ...m, ask: { ...ask, came: { ...ask.came, [date]: body.came === true } } } };
      }
      if (body.to !== "on" || !["ask", "admin"].includes(body.why)) return { err: fail("알 수 없는 요청이에요.") };
      if (ask) return { err: fail("이미 받아 둔 요청이에요. 화면을 다시 불러와 주세요.", 409) };
      const asked = body.why === "admin" ? today : String(body.asked ?? "");
      if (body.why === "ask" && body.checked !== true) return { err: fail("등록된 번호로 본인인지 먼저 확인해 주세요.") };
      if (!okDate(asked) || new Date(Date.parse(asked) || 0).toISOString().slice(0, 10) !== asked || asked < kstDay(m.createdAt) || asked > today) return { err: fail("요청받은 날은 가입한 날부터 오늘까지로 골라 주세요.") };
      return { save: { ...m, ask: { why: body.why, asked, came: {}, at } } };
    });
    return err || json({ ok: true });
  }
  // 지울 내용 보기(아무것도 바꾸지 않아요) · 대신 취소하기
  if (action === "admin-leave-check" || action === "admin-cancel") {
    const [all, shots] = await Promise.all([everything(), action === "admin-leave-check" ? listJSON(photoMeta()) : []]), who = leaver(all, body.name);
    if (!who) return fail(NOT_NOW, 409);
    const { view } = planOf(all, who, shots);
    if (action === "admin-leave-check") {
      const due = who.why === "ask" ? addDays(who.asked, TELL_DAYS) : who.why === "year" && !who.leaving ? addDays(addYears(lastDay(who.m, all.of(who.key), all.cfg), KEEP_YEARS), CLEAN_DAYS) : null;
      return json({ ok: true, name: who.name, why: who.why, asked: who.asked, due, leaving: !!who.leaving, ...view });
    }
    const t = view.todo.find((x) => x.do === "cancel" && x.date === body.date), x = t && all.of(who.key).joins.find((x) => x.data.date === t.date);
    if (!x) return fail("대신 취소할 신청이 아니에요. 화면을 다시 불러온 뒤 확인해 주세요.", 409);
    await keepCancel(x.data, t.full, who.asked);
    await joins().delete(x.path);
    return json({ ok: true, ...(await joinLists()) });
  }
  if (action === "admin-leave") {
    try { return await sayGoodbye(body.name, Array.isArray(body.keep) ? body.keep : []); }
    catch (e) { console.error("탈퇴 처리가 중간에 멈췄어요", e); return fail("지우다가 멈췄어요. 다시 누르면 이어서 지워요.", 500); }
  }
  // 예전에 열어 둔 관리 화면의 '삭제': 회원 정보만 지우고 신청과 글은 남겨서, 같은 닉네임으로 가입한 분에게 이어졌어요
  if (action === "admin-delete-member") return fail("화면을 새로고침해 주세요. '삭제'가 '탈퇴 처리'로 바뀌었어요.", 409);

  if (action === "admin-config-save") {
    if (JSON.stringify(body.config ?? {}).length > 200000) return fail("설정이 너무 커요.");
    const chat = body.config?.chat;
    if (chat && !okChatUrl(chat.url)) return fail("오픈채팅방 주소는 https://open.kakao.com/ 으로 시작해야 해요.");
    // 예전에 열어 둔 관리 화면에서 저장하면 채팅방·정원·부가 설명 칸이 없어요. 그때는 저장돼 있던 값을 지켜요.
    const from = body.meetingFrom, to = body.meetingTo, old = [], c = body.config || {};
    const saved = await settings().get("config", { type: "json" }), prev = cleanConfig(saved);
    const wasOf = (m) => prev.meetings.findLast((x) => x.date === m.date || (m.date === to && x.date === from));
    const cfg = cleanConfig({
      ...c, chat: chat ?? saved?.chat,
      regular: c.regular && { ...c.regular, cap: c.regular.cap === undefined ? prev.regular.cap : c.regular.cap, note: c.regular.note ?? prev.regular.note },
      meetings: (Array.isArray(c.meetings) ? c.meetings : []).filter(Boolean).map((m) => ({ ...m, cap: m.cap !== undefined ? m.cap : wasOf(m)?.cap, note: m.note ?? wasOf(m)?.note })),
    });
    // 없앤 모임: 신청이 있는데 시작하기 전에 일정에서 빠진 날을 적어 둬요. 그날이 지나기 전에 다시 열면 지워요 (관리 화면이 보낸 값은 쓰지 않아요)
    const today = kstToday(), days = new Set((await joins().list()).blobs.map((x) => x.key.slice(0, 10)));
    cfg.closed = [...days].filter((d) => {
      if (d >= today && planned(cfg, d)) return false;
      const was = planned(prev, d);
      return prev.closed.includes(d) || (was ? !begun(d, was.start) : d > today);
    });
    // 모임을 수정했을 때: 신청 명단과 모임 대화를 새 날짜·내용으로 함께 옮겨요. 낸 회비와 결제 상태는 신청할 때 그대로 둬요.
    // 복사 → 설정 저장 → 예전 것 지우기 순서라, 중간에 끊겨 다시 저장해도 신청이 사라지지 않아요.
    const mt = okDate(from) && okDate(to) ? cfg.meetings.findLast((m) => m.date === to) : null;
    if (mt) {
      const move = from !== to, there = move ? await listJSON(joins(), to + "/") : [];
      const rank = (j) => ["done", "onsite", "wait", "paid"].indexOf(statusOf(j)), keyOf = (j) => j.tag || nickKey(j.name);   // 탈퇴한 분들은 이름이 모두 같아서 tag 로 구분해요
      for (const j of await listJSON(joins(), from + "/")) {
        // 옮길 날짜에도 신청해 둔 사람: 결제가 더 진행된 쪽을 남기고, 다른 쪽은 전액 환불로 넘겨요
        const other = there.find((x) => keyOf(x) === keyOf(j) && x.at !== j.at);
        const stay = other && rank(other) >= rank(j) ? other : j;
        if (other) await keepCancel(stay === j ? other : j, true);
        const next = { ...stay, date: to, title: mt.title, time: mt.start, end: mt.end, place: mt.place, ...(move && stay === j ? { moved: true } : {}) };
        if (JSON.stringify(next) !== JSON.stringify(stay)) await joins().setJSON(`${to}/${keyOf(j)}`, next);
        if (move) old.push(() => joins().delete(`${from}/${keyOf(j)}`));
      }
      if (move) for (const c of await listJSON(chats(), from + "/")) {
        await chats().setJSON(`${to}/${c.id}`, c);
        old.push(() => chats().delete(`${from}/${c.id}`));
      }
    }
    await settings().setJSON("config", cfg);
    for (const del of old) await del();
    await bump();
    return json({ ok: true, config: cfg });
  }

  if (action === "admin-qna") {
    const list = (await listJSON(qnas())).sort((a, b) => (a.answer ? 1 : 0) - (b.answer ? 1 : 0) || b.at.localeCompare(a.at));
    return json({ ok: true, list });
  }
  if (action === "admin-qna-answer") {
    const q = await qnas().get(clean(body.id, 40), { type: "json" });
    if (!q) return fail("그 질문이 없어요.", 404);
    q.answer = multiline(body.answer, 1000); q.answeredAt = q.answer ? new Date().toISOString() : null;
    await qnas().setJSON(q.id, q);
    await bump();
    return json({ ok: true });
  }
  if (action === "admin-qna-delete") {
    const { id } = body;
    if (!okId(id)) return badId();
    const q = await qnas().get(id, { type: "json" }), who = q && ownerOf(q);
    // 지운 질문도 그날 참여한 것이라, 마지막 참여일이 앞당겨지지 않게 쓴 때를 회원 정보에 적어 둬요
    if (who) await update(members(), who, (m) => (m && !m.leaving ? { save: { ...m, wroteAt: latest(m.wroteAt, q.at) } } : {}));
    if (q) await qnas().delete(id);
    await bump();
    return json({ ok: true });
  }
  if (action === "admin-chat-list" || action === "admin-chat-send") {
    if (!okDate(body.date)) return fail("모임 날짜가 올바르지 않아요.");
    if (action === "admin-chat-send") {
      const text = multiline(body.text, 500);
      if (!text) return fail("메시지를 적어주세요.");
      const msg = { id: newId(), name: "운영자", text, at: new Date().toISOString(), admin: true };
      await chats().setJSON(`${body.date}/${msg.id}`, msg);
    }
    return json({ ok: true, list: chatOut(await listJSON(chats(), body.date + "/")) });
  }
  if (action === "admin-chat-delete") {
    if (!okDate(body.date)) return fail("모임 날짜가 올바르지 않아요.");
    if (!okId(body.id)) return badId();
    await chats().delete(`${body.date}/${body.id}`);
    return json({ ok: true });
  }

  if (action === "admin-photo-upload") {
    const m = /^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(String(body.dataUrl ?? ""));
    if (!m) return fail("사진 형식이 올바르지 않아요 (JPG·PNG·WEBP).");
    const bytes = Buffer.from(m[2], "base64");
    if (bytes.length > 3 * 1024 * 1024) return fail("사진이 너무 커요 (3MB 이하).");
    // 관리 화면이 정한 번호를 써요: 다시 시도해도 같은 사진이 두 장 저장되지 않게
    const id = /^[a-z0-9]{12,30}$/.test(String(body.id ?? "")) ? body.id : newId();
    const type = "image/" + m[1];
    await photos().set(id, bytes, { metadata: { type } });
    const meta = { id, type, caption: multiline(body.caption, 200), date: okDate(body.date) ? body.date : kstToday(), at: new Date().toISOString() };
    await photoMeta().setJSON(id, meta);
    await bump();
    return json({ ok: true, photo: meta });
  }

  if (action === "admin-photo-delete") {
    const { id } = body;
    if (!okId(id)) return badId();
    if (!(await photoMeta().getMetadata(id))) return fail("그 사진이 없어요. 이미 지워졌을 수 있어요.", 404);
    await photos().delete(id); await photoMeta().delete(id);   // 사진부터: 중간에 끊겨도 목록에 남아서 다시 지울 수 있어요
    await bump();
    return json({ ok: true });
  }

  return fail("알 수 없는 요청이에요.");
};
