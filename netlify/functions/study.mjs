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

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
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
const kstNow = () => new Date(Date.now() + 9 * 3600e3).toISOString();   // 한국 시각 "2027-01-09T21:00:00.000Z"
const kstToday = () => kstNow().slice(0, 10);
const daysTo = (date) => Math.round((Date.parse(date) - Date.parse(kstToday())) / 864e5);   // 오늘부터 며칠 뒤인지
const okDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d ?? ""));
const isAdmin = (body) => { const k = process.env.STUDY_ADMIN_KEY; return !!k && String(body.key ?? "") === k; };
const MAX_FAILS = 5;
const NO_QUESTION = "찾기 질문을 등록하지 않은 닉네임이에요. 운영자에게 연락하면 본인 확인 후 임시 비밀번호를 만들어 드려요.";
// 관리 화면에서 무언가 바꿀 때마다 올라가는 번호 → 열려 있는 신청 페이지가 보고 바로 다시 그려요
const bump = () => settings().setJSON("rev", { rev: Date.now() });
const getRev = async () => ((await settings().get("rev", { type: "json" })) || { rev: 0 }).rev;
const newId = () => Date.now().toString(36) + randomBytes(3).toString("hex");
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
    cap: r.cap === undefined ? 12 : okCap(r.cap),
  };
  const meetings = (Array.isArray(c.meetings) ? c.meetings : []).filter((m) => m && okDate(m.date)).slice(0, 300).map((m) => ({
    date: m.date, start: okTime(m.start) || regular.start, end: okTime(m.end) || regular.end,
    title: clean(m.title, 60) || regular.title, place: clean(m.place, 80) || regular.place, fee: okFee(m.fee) ?? regular.fee,
    cap: m.cap !== undefined ? okCap(m.cap) : dayOf(m.date) === regular.day ? regular.cap : null,   // 정원 칸이 없던 때 개설한 모임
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
  return { date, start: r.start, end: r.end, title: r.title, place: r.place, fee: r.fee, cap: r.cap, regular: true };
}
// 끝나는 시각이 시작보다 이르면 자정을 넘기는 모임이라, 그날이 지날 때까지 열어 둬요
const isOver = ({ date, start, end }) => { const [d, t] = kstNow().split("T"); return date < d || (date === d && end > start && t.slice(0, 5) >= end); };
/* 없앤 모임(쉬기로 했거나 지운 모임)에 한 신청인지. 그날이 지나도 회비를 돌려줄 수 있게, 설정을 저장할 때 closed 에 날짜를 적어 둬요.
   지난 날을 지금 일정으로만 보면, 정기 요일을 바꿨을 때 이미 열린 모임까지 없앤 모임으로 보여요. 그래서 시작한 모임은 없앤 모임으로 보지 않아요 */
const begun = (date, start) => kstNow().slice(0, 16) >= `${date}T${start}`;
const isClosed = (cfg, j) => cfg.closed.includes(j.date) || (!planned(cfg, j.date) && !begun(j.date, j.time));
// 지금 신청을 받는 모임 (화면의 study-common.js upcoming() 과 같은 규칙)
function openOn(cfg, date) {
  const s = planned(cfg, date);
  return s && !isOver(s) && (!s.regular || daysTo(date) < 7 * cfg.regular.weeksAhead) ? s : null;
}
const feeText = (f) => (f === "drink" ? "본인 음료값" : f === 0 ? "무료" : f.toLocaleString("ko-KR") + "원");

/* 신청 상태: done 신청 완료(무료·음료값) · wait 입금 대기 · onsite 현장 결제 예정 · paid 결제 완료. 상태가 없던 때의 기록은 done */
const statusOf = (j) => j.status || "done";
const PAY = { bank: "wait", card: "onsite" };   // 고른 결제 방법 → 신청 직후 상태
// 지금 취소하면 돌려줄 금액: 2일 전까지 전액, 전날 50%, 당일은 없음. 모임이 없어졌거나 날짜를 옮겼으면 전액
function refundOf(j, closed) {
  if (!["paid", "wait"].includes(statusOf(j))) return 0;
  const left = daysTo(j.date);
  return Math.round(j.won * (closed || j.moved || left >= 2 ? 1 : left === 1 ? 0.5 : 0));
}
/* 취소 기록: 돈을 받았거나(paid) 이미 보냈을 수도 있는(wait) 신청만 남겨요.
   같은 신청은 늘 같은 이름표라서, 취소를 두 번 눌러도 환불은 한 건이에요. refund = 돌려줄 금액(입금 대기였으면 '입금했다면' 돌려줄 금액) */
async function keepCancel(j, closed) {
  const was = statusOf(j);
  if (was !== "paid" && was !== "wait") return;
  const { date, name, title, time, end, place, fee, won, pay } = j, id = Date.parse(j.at).toString(36), refund = refundOf(j, closed);
  const status = was === "paid" && refund ? "refund" : "canceled";
  await cancels().setJSON(`${date}/${nickKey(name)}/${id}`, { id, date, name, title, time, end, place, fee, won, pay, was, status, refund, canceledAt: new Date().toISOString(), refundedAt: null }, { onlyIfNew: true });
}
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

async function getMember(nick) { return members().get(nickKey(nick), { type: "json" }); }
/* 로그인 증표(토큰): 비밀번호를 기기에 저장하지 않고 로그인을 이어가게 해요.
   회원마다 다른 비밀번호 해시로 서명해서, 비밀번호를 바꾸거나 회원을 지우면 예전 증표는 바로 못 써요. 7일 뒤 만료. */
const TOKEN_MS = 7 * 864e5;
const sign = (m, exp) => createHmac("sha256", m.hash).update(`study-login|${nickKey(m.name)}|${exp}`).digest("hex");
const newToken = (m) => { const exp = Date.now() + TOKEN_MS; return `${exp}.${sign(m, exp)}`; };
function okToken(m, token) {
  const [, exp, sig] = /^(\d{13})\.([0-9a-f]{64})$/.exec(String(token ?? "")) || [];
  return !!exp && +exp > Date.now() && timingSafeEqual(Buffer.from(sig, "hex"), Buffer.from(sign(m, exp), "hex"));
}
async function login({ name, password, token }) {
  const m = await getMember(name);
  if (!m) return null;
  return (token != null ? okToken(m, token) : same(password, m.salt, m.hash)) ? m : null;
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
      date: j.date, title: s.title || "", time: s.start || "", end: s.end || "", place: s.place || "", cap: s.cap ?? null,
      fee: j.fee || "", won: j.won || 0, pay: j.pay || "", status: statusOf(j), closed: off, over: isOver(s), back: refundOf(j, off), talkAt: await lastTalk(j.date),
    };
  }));
  return {
    joined, counts, names, mine, account: mine.some((m) => m.status === "wait" && !m.closed) ? accountOf(cfg) : "",   // 계좌번호는 열리는 모임의 입금을 기다리는 사람에게만
    gone: gone.filter((c) => c.status === "refund" || daysTo(c.date) >= -30).sort((a, b) => b.canceledAt.localeCompare(a.canceledAt)).map(({ name, ...c }) => c),
  };
}
function setPassword(m, pw) { m.salt = randomBytes(16).toString("hex"); m.hash = hash(pw, m.salt); }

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
    return json({ ok: true, name: nick, token: newToken(m), ...(await joinState(nick)) });
  }

  if (action === "login") {
    const m = await login(body);
    if (!m) return fail("닉네임 또는 비밀번호가 맞지 않아요.", 401);
    return json({ ok: true, name: m.name, token: newToken(m), ...(await joinState(m.name)) });
  }

  // 비밀번호 찾기 1단계: 닉네임으로 질문 확인
  if (action === "question") {
    const m = await getMember(body.name);
    if (!m) return fail("그 닉네임으로 가입된 정보가 없어요.", 404);
    if (!m.question) return fail(NO_QUESTION, 404);
    return json({ ok: true, question: m.question });
  }

  // 비밀번호 찾기 2단계: 닉네임 + 휴대폰 + 답이 모두 맞아야 새 비밀번호로 변경
  if (action === "reset") {
    const m = await getMember(body.name);
    if (!m) return fail("입력한 정보가 맞지 않아요.", 401);
    if (!m.answerHash) return fail(NO_QUESTION, 404);
    if ((m.resetFails || 0) >= MAX_FAILS) return fail("확인 실패가 여러 번 있어 잠겼어요. 운영자에게 연락해 주세요.", 423);
    const pw = String(body.newPassword ?? "");
    if (pw.length < 4 || pw.length > 64) return fail("새 비밀번호는 4자 이상으로 정해주세요.");
    const okPhone = normPhone(body.phone) === m.phone;
    const okAnswer = m.answerHash && same(normAnswer(body.answer), m.answerSalt, m.answerHash);
    if (!okPhone || !okAnswer) {
      m.resetFails = (m.resetFails || 0) + 1;
      await members().setJSON(nickKey(m.name), m);
      const left = MAX_FAILS - m.resetFails;
      return fail(left > 0 ? `입력한 정보가 맞지 않아요. (${left}번 남음)` : "확인 실패가 여러 번 있어 잠겼어요. 운영자에게 연락해 주세요.", 401);
    }
    setPassword(m, pw); m.resetFails = 0;
    await members().setJSON(nickKey(m.name), m);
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
      if (!off && isOver(planned(cfg, date) || { date, start: had.time, end: had.end })) return fail("이미 끝난 모임이라 취소할 수 없어요.", 409);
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
    const names = (await listJSON(members())).sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map((x) => x.name);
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
  if (action === "admin") {
    const [ms, lists] = await Promise.all([listJSON(members()), joinLists()]);
    return json({ ok: true, members: ms.map(({ name, phone, createdAt, resetFails }) => ({ name, phone, createdAt, locked: (resetFails || 0) >= MAX_FAILS })), ...lists });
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
      const r = await joins().setJSON(key, { ...j, status, paidAt: status === "paid" ? new Date().toISOString() : null }, { onlyIfMatch: got.etag });
      if (r?.modified === false) return fail("방금 바뀐 신청이에요. 다시 불러온 뒤 눌러주세요.", 409);
    }
    return json({ ok: true, ...(await joinLists()) });
  }
  // 환불 완료(refunded) · 되돌리기 또는 취소한 뒤 입금이 확인됨(refund)
  if (action === "admin-refund") {
    const id = String(body.id ?? "");
    if (!okDate(body.date) || !/^[a-zA-Z0-9]{1,12}$/.test(id)) return fail("취소 기록을 찾지 못했어요.");
    const key = `${body.date}/${nickKey(body.name)}/${id}`, got = await cancels().getWithMetadata(key, { type: "json" }), c = got?.data;
    if (!c) return fail("취소 기록을 찾지 못했어요.", 404);
    if (!["refund", "refunded"].includes(body.to)) return fail("알 수 없는 상태예요.");
    if (!c.refund) return fail("환불 규정에 따라 돌려줄 금액이 없는 신청이에요.");
    if (body.to === "refunded" && c.status === "canceled") return fail("입금이 확인된 뒤에 환불 완료로 바꿀 수 있어요.");
    const r = await cancels().setJSON(key, { ...c, status: body.to, refundedAt: body.to === "refunded" ? new Date().toISOString() : null }, { onlyIfMatch: got.etag });
    if (r?.modified === false) return fail("방금 바뀐 기록이에요. 다시 불러온 뒤 눌러주세요.", 409);
    return json({ ok: true, ...(await joinLists()) });
  }

  // 본인 확인(등록된 번호로 통화 등) 후 임시 비밀번호 발급 — 잠금도 풀림
  if (action === "admin-temp-password") {
    const m = await getMember(body.name);
    if (!m) return fail("그 닉네임이 없어요.", 404);
    const temp = String(randomInt(100000, 1000000));
    setPassword(m, temp); m.resetFails = 0;
    await members().setJSON(nickKey(m.name), m);
    return json({ ok: true, temp });
  }

  // 가입자 지우기: 예전 신청 기록에 남아 있던 휴대폰 번호도 같이 지워요. 신청 기록은 그대로예요
  if (action === "admin-delete-member") {
    const me = nickKey(body.name), mine = [clean(body.name).toLowerCase(), me];
    for (const { key } of (await joins().list()).blobs.filter((b) => mine.includes(b.key.slice(11)))) {
      const { phone, ...j } = (await joins().get(readKey(key), { type: "json" })) || {};
      if (phone) await joins().setJSON(readKey(key), j);
    }
    await members().delete(me);
    return json({ ok: true });
  }

  if (action === "admin-config-save") {
    if (JSON.stringify(body.config ?? {}).length > 200000) return fail("설정이 너무 커요.");
    const chat = body.config?.chat;
    if (chat && !okChatUrl(chat.url)) return fail("오픈채팅방 주소는 https://open.kakao.com/ 으로 시작해야 해요.");
    // 예전에 열어 둔 관리 화면에서 저장하면 채팅방·정원 칸이 없어요. 그때는 저장돼 있던 값을 지켜요.
    const from = body.meetingFrom, to = body.meetingTo, old = [], c = body.config || {};
    const saved = await settings().get("config", { type: "json" }), prev = cleanConfig(saved);
    const capOf = (m) => m.cap !== undefined ? m.cap : prev.meetings.findLast((x) => x.date === m.date || (m.date === to && x.date === from))?.cap;
    const cfg = cleanConfig({
      ...c, chat: chat ?? saved?.chat,
      regular: c.regular && { ...c.regular, cap: c.regular.cap === undefined ? prev.regular.cap : c.regular.cap },
      meetings: (Array.isArray(c.meetings) ? c.meetings : []).filter(Boolean).map((m) => ({ ...m, cap: capOf(m) })),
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
      const rank = (j) => ["done", "onsite", "wait", "paid"].indexOf(statusOf(j));
      for (const j of await listJSON(joins(), from + "/")) {
        // 옮길 날짜에도 신청해 둔 사람: 결제가 더 진행된 쪽을 남기고, 다른 쪽은 전액 환불로 넘겨요
        const other = there.find((x) => nickKey(x.name) === nickKey(j.name) && x.at !== j.at);
        const stay = other && rank(other) >= rank(j) ? other : j;
        if (other) await keepCancel(stay === j ? other : j, true);
        const next = { ...stay, date: to, title: mt.title, time: mt.start, end: mt.end, place: mt.place, ...(move && stay === j ? { moved: true } : {}) };
        if (JSON.stringify(next) !== JSON.stringify(stay)) await joins().setJSON(`${to}/${nickKey(j.name)}`, next);
        if (move) old.push(() => joins().delete(`${from}/${nickKey(j.name)}`));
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
    await qnas().delete(clean(body.id, 40));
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
    await chats().delete(`${body.date}/${clean(body.id, 40)}`);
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
    const id = clean(body.id, 40);
    await Promise.all([photos().delete(id), photoMeta().delete(id)]);
    await bump();
    return json({ ok: true });
  }

  return fail("알 수 없는 요청이에요.");
};
