// 제주 AI 스터디 — 가입·로그인·참여 신청·비밀번호 찾기·활동 사진·관리자 기능
// 주소: /api/study   (POST, JSON 본문 { action, ... })
// 관리자 키: Netlify 환경 변수 STUDY_ADMIN_KEY 에 나초만 아는 긴 문자열을 넣어주세요.
import { getStore } from "@netlify/blobs";
import { scryptSync, randomBytes, randomInt, timingSafeEqual, createHmac } from "node:crypto";

export const config = { path: "/api/study" };

const opt = (name) => getStore({ name, consistency: "strong" });
const members = () => opt("study-members");
const joins = () => opt("study-joins");
const photos = () => opt("study-photos");
const photoMeta = () => opt("study-photo-meta");
const settings = () => opt("study-config");
const qnas = () => opt("study-qna");         // Q&A: 누구나 질문, 운영자가 답하면 공개
const chats = () => opt("study-chat");       // 모임별 이야기방: 그 모임에 신청한 사람만   // 모임 기본값·개설한 모임·쉬는 날·화면 문구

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
const kstToday = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const okDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d ?? ""));
const isAdmin = (body) => { const k = process.env.STUDY_ADMIN_KEY; return !!k && String(body.key ?? "") === k; };
const MAX_FAILS = 5;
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
// 이야기방에 들어올 수 있는지: 로그인 + 그 날짜 모임에 신청한 사람
async function chatMember(body) {
  const m = await login(body);
  if (!m) return { err: fail("닉네임 또는 비밀번호가 맞지 않아요.", 401) };
  if (!okDate(body.date)) return { err: fail("모임 날짜가 올바르지 않아요.") };
  if (!(await joins().get(`${body.date}/${nickKey(m.name)}`))) return { err: fail("이 모임에 신청한 사람만 이야기방에 들어올 수 있어요.", 403) };
  return { m };
}
const chatOut = (list) => list.sort((a, b) => a.at.localeCompare(b.at)).slice(-200)
  .map(({ id, name, text, at, admin }) => ({ id, name, text, at, admin: !!admin }));

/* 관리 화면에서 저장하는 설정: 깨진 값이 들어와도 신청 페이지가 멈추지 않게 걸러서 저장 */
const okTime = (v) => (/^\d{2}:\d{2}$/.test(String(v ?? "")) ? String(v) : null);
const okFee = (v) => (v === "drink" ? "drink" : Number.isFinite(+v) && +v >= 0 && +v <= 1e6 ? Math.round(+v) : null);
const CHAT_URL = "https://open.kakao.com/o/gUs9XkZi";
const okChatUrl = (u) => typeof u === "string" && u.length <= 200 && /^https:\/\/open\.kakao\.com\/[\w\-./?=&%]+$/.test(u);
function cleanConfig(c) {
  c = c && typeof c === "object" ? c : {};
  const r = c.regular || {};
  const regular = {
    on: r.on !== false,
    day: Number.isInteger(+r.day) && +r.day >= 0 && +r.day <= 6 ? +r.day : 6,
    start: okTime(r.start) || "19:00", end: okTime(r.end) || "21:00",
    fee: okFee(r.fee) ?? 20000,
    place: clean(r.place, 80) || "책쟁이 AI CENTER 강의실",
    title: clean(r.title, 60) || "정기 스터디",
    weeksAhead: Math.min(12, Math.max(1, parseInt(r.weeksAhead, 10) || 4)),
  };
  const meetings = (Array.isArray(c.meetings) ? c.meetings : []).filter((m) => m && okDate(m.date)).slice(0, 300).map((m) => ({
    date: m.date, start: okTime(m.start) || regular.start, end: okTime(m.end) || regular.end,
    title: clean(m.title, 60) || regular.title, place: clean(m.place, 80) || regular.place, fee: okFee(m.fee) ?? regular.fee,
  }));
  const skip = (Array.isArray(c.skip) ? c.skip : []).filter(okDate).slice(0, 300);
  const texts = {};
  for (const [k, v] of Object.entries(c.texts && typeof c.texts === "object" ? c.texts : {}).slice(0, 400)) {
    if (/^[a-zA-Z0-9._-]{1,40}$/.test(k) && typeof v === "string") texts[k] = v.replace(/\r/g, "").slice(0, 1000);
  }
  const chat = { on: c.chat?.on !== false, url: okChatUrl(c.chat?.url) ? c.chat.url : CHAT_URL };
  return { regular, meetings, skip, texts, chat };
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
async function joinedDates(nick) {
  return (await joinState(nick)).joined;
}
// 오늘 이후 모임별 참석자 닉네임 (신청한 순서). 누구나 보는 명단이라 닉네임만 꺼내요 — 휴대폰 번호는 절대 넣지 않기
async function attendees(blobs) {
  const today = kstToday(), by = {};
  const up = blobs.filter(({ key }) => { const d = key.split("/")[0]; return okDate(d) && d >= today; });
  const list = (await Promise.all(up.map((b) => joins().get(readKey(b.key), { type: "json" })))).filter(Boolean);
  for (const j of list.sort((a, b) => String(a.at).localeCompare(String(b.at)))) (by[j.date] ??= []).push(clean(j.name, 20));
  return by;
}
// 내가 신청한 날짜 + 오늘 이후 모임별 신청 인원수·참석자 닉네임
async function joinState(nick) {
  const { blobs } = await joins().list();
  const mine = [clean(nick).toLowerCase(), nickKey(nick)], today = kstToday(), counts = {}, joined = [];
  for (const { key } of blobs) {
    const date = key.split("/")[0];
    if (mine.includes(key.slice(date.length + 1))) joined.push(date);
    if (okDate(date) && date >= today) counts[date] = (counts[date] || 0) + 1;
  }
  return { joined, counts, names: await attendees(blobs) };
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
    if (!question || answer.length < 1) return fail("비밀번호 찾기 질문과 답을 적어주세요.");
    if (body.consent !== true) return fail("개인정보 수집·이용에 동의해 주셔야 가입돼요.");
    const store = members(), key = nickKey(nick);
    if (await store.get(key)) return fail("이미 쓰고 있는 닉네임이에요. 다른 닉네임을 정해주세요.", 409);
    const now = new Date().toISOString();
    const m = { name: nick, phone, question, answerSalt: randomBytes(16).toString("hex"), resetFails: 0, consentAt: now, createdAt: now };
    m.answerHash = hash(answer, m.answerSalt);
    setPassword(m, pw);
    const r = await store.setJSON(key, m, { onlyIfNew: true });
    if (r && r.modified === false) return fail("이미 쓰고 있는 닉네임이에요. 다른 닉네임을 정해주세요.", 409);
    return json({ ok: true, name: nick, token: newToken(m), joined: [] });
  }

  if (action === "login") {
    const m = await login(body);
    if (!m) return fail("닉네임 또는 비밀번호가 맞지 않아요.", 401);
    return json({ ok: true, name: m.name, token: newToken(m), ...(await joinState(m.name)) });
  }

  // 비밀번호 찾기 1단계: 닉네임으로 질문 확인
  if (action === "question") {
    const m = await getMember(body.name);
    if (!m || !m.question) return fail("그 닉네임으로 가입된 정보가 없어요.", 404);
    return json({ ok: true, question: m.question });
  }

  // 비밀번호 찾기 2단계: 닉네임 + 휴대폰 + 답이 모두 맞아야 새 비밀번호로 변경
  if (action === "reset") {
    const m = await getMember(body.name);
    if (!m) return fail("입력한 정보가 맞지 않아요.", 401);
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
    const key = `${body.date}/${nickKey(m.name)}`;
    if (action === "join") {
      const s = body.session || {};
      await joins().setJSON(key, {
        date: body.date, name: m.name, phone: m.phone,
        title: clean(s.title, 60), time: clean(s.time, 10), place: clean(s.place, 80), fee: clean(s.fee, 30),
        at: new Date().toISOString(),
      });
    } else await joins().delete(key);
    return json({ ok: true, ...(await joinState(m.name)) });
  }
  // 모임별 참석자 명단 (누구나): 닉네임만
  if (action === "attendees") {
    const { blobs } = await joins().list();
    return json({ ok: true, names: await attendees(blobs) });
  }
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

  // 모임 일정·화면 문구 (누구나) — 저장된 게 없으면 null, 화면이 기본값을 씀
  if (action === "config") {
    const [config, rev] = await Promise.all([settings().get("config", { type: "json" }), getRev()]);
    return json({ ok: true, config, rev });
  }
  // 바뀐 게 있는지만 가볍게 확인 (신청 페이지가 20초마다 물어봐요)
  if (action === "rev") {
    return json({ ok: true, rev: await getRev() });
  }

  // 회차별 활동 기록 (누구나): 지난 모임 날짜 + 참여 인원수 + 그 회차 사진. 이름·연락처는 내보내지 않아요.
  // 회차 = 온라인 신청이 있었던 지난 날짜 ∪ 사진이 올라간 날짜
  if (action === "activity") {
    const js = joins(), pm = photoMeta();
    const [{ blobs: jb }, { blobs: pb }] = await Promise.all([js.list(), pm.list()]);
    const today = kstToday(), map = {}, firstKey = {};
    const at = (date) => (map[date] ??= { date, title: "", time: "", count: 0, photos: [] });
    for (const b of jb) {
      const date = b.key.split("/")[0];
      if (!okDate(date) || date > today) continue;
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

  /* ---------- 모임 이야기방 ---------- */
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

  if (action === "admin") {
    const ms = members(), js = joins();
    const [{ blobs: mb }, { blobs: jb }] = await Promise.all([ms.list(), js.list()]);
    const memberList = (await Promise.all(mb.map((b) => ms.get(readKey(b.key), { type: "json" }))))
      .filter(Boolean).map(({ name, phone, createdAt, resetFails }) => ({ name, phone, createdAt, locked: (resetFails || 0) >= MAX_FAILS }));
    const joinList = (await Promise.all(jb.map((b) => js.get(readKey(b.key), { type: "json" })))).filter(Boolean);
    return json({ ok: true, members: memberList, joins: joinList });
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

  if (action === "admin-delete-member") {
    await members().delete(nickKey(body.name));
    return json({ ok: true });
  }

  if (action === "admin-config-save") {
    if (JSON.stringify(body.config ?? {}).length > 200000) return fail("설정이 너무 커요.");
    const chat = body.config?.chat;
    if (chat && !okChatUrl(chat.url)) return fail("오픈채팅방 주소는 https://open.kakao.com/ 으로 시작해야 해요.");
    // 예전에 열어 둔 관리 화면에서 저장하면 채팅방 칸이 없어요. 그때는 저장돼 있던 값을 지켜요.
    const kept = chat ?? (await settings().get("config", { type: "json" }))?.chat;
    const cfg = cleanConfig({ ...body.config, chat: kept });
    // 모임을 수정했을 때: 신청 명단과 이야기방을 새 날짜·내용으로 함께 옮겨요.
    // 복사 → 설정 저장 → 예전 것 지우기 순서라, 중간에 끊겨 다시 저장해도 신청이 사라지지 않아요.
    const from = body.meetingFrom, to = body.meetingTo, old = [];
    const mt = okDate(from) && okDate(to) ? cfg.meetings.find((m) => m.date === to) : null;
    if (mt) {
      const fee = mt.fee === "drink" ? "본인 음료값" : mt.fee === 0 ? "무료" : mt.fee.toLocaleString("ko-KR") + "원";
      for (const j of await listJSON(joins(), from + "/")) {
        await joins().setJSON(`${to}/${nickKey(j.name)}`, { ...j, date: to, title: mt.title, time: mt.start, place: mt.place, fee });
        if (from !== to) old.push(() => joins().delete(`${from}/${nickKey(j.name)}`));
      }
      if (from !== to) for (const c of await listJSON(chats(), from + "/")) {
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
