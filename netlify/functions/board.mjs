// 자료실 게시판 (AI 카드뉴스 · 종가베팅 리포트 · AI 기초 학습) — 주소: /api/board (POST, JSON 본문 { action, ... })
// 글 목록은 저장소 study-board 의 "index" 하나에 모두 담고, 카드 이미지·HTML 원본은 study-board-files 에 따로 둬요.
// 관리자 키는 신청 시스템과 같은 STUDY_ADMIN_KEY 예요.
import { getStore } from "@netlify/blobs";
import { createHmac, timingSafeEqual, randomBytes } from "node:crypto";

export const config = { path: "/api/board" };

const boardStore = () => getStore({ name: "study-board", consistency: "strong" });
const files = () => getStore({ name: "study-board-files", consistency: "strong" });
const study = () => getStore({ name: "study-config", consistency: "strong" });
// 댓글: 글 하나당 한 묶음(키 = 글 id). "counts" = 글별 댓글 수, "rate/<닉네임>" = 도배 방지
const cmts = () => getStore({ name: "study-board-comments", consistency: "strong" });
const members = () => getStore({ name: "study-members", consistency: "strong" });

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
const fail = (msg, status = 400) => json({ ok: false, error: msg }, status);

const BOARDS = ["ai", "close", "edu"];
// edu(AI 기초 학습) = HTML 교육자료 1개가 본문이고, 카드는 표지 0~1장. 직종(job)으로 골라 봐요
const PAGE = 10;
const MAX_CARD = 3 * 1024 * 1024, MAX_HTML = 4 * 1024 * 1024, MAX_CARDS = 30;
const okId = (v) => /^[a-z0-9]{12,30}$/.test(String(v ?? ""));
const okDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d ?? ""));
const clean = (s, max) => String(s ?? "").trim().replace(/\s+/g, " ").slice(0, max);
const multiline = (s, max) => String(s ?? "").replace(/\r/g, "").replace(/\n{3,}/g, "\n\n").trim().slice(0, max);
const isAdmin = (body) => { const k = process.env.STUDY_ADMIN_KEY; return !!k && String(body.key ?? "") === k; };
// 홈페이지·신청 페이지가 보는 번호를 올려서, 열려 있는 홈페이지가 배너를 새로 그리게 해요
const bump = () => study().setJSON("rev", { rev: Date.now() });

const readIndex = async () => ((await boardStore().get("index", { type: "json" })) || { posts: [] }).posts;
const writeIndex = (posts) => boardStore().setJSON("index", { posts });
const newest = (a, b) => b.date.localeCompare(a.date) || b.at.localeCompare(a.at);
/* 댓글 쓰기는 가입한 스터디원만: 신청 페이지(/api/study login)가 준 로그인 증표를 여기서 똑같이 확인해요.
   비밀번호는 여기로 오지 않아요(틀린 비밀번호 잠금은 신청 페이지 로그인이 맡아요). */
const nickKey = (nick) => encodeURIComponent(clean(nick, 40).toLowerCase());
const sign = (m, exp) => createHmac("sha256", m.hash).update(`study-login|${nickKey(m.name)}|${exp}`).digest("hex");
async function member({ name, token }) {
  const [, exp, sig] = /^(\d{13})\.([0-9a-f]{64})$/.exec(String(token ?? "")) || [];
  if (!exp || +exp <= Date.now()) return null;
  const m = await members().get(nickKey(name), { type: "json" });
  return m && !m.leaving && timingSafeEqual(Buffer.from(sig, "hex"), Buffer.from(sign(m, exp), "hex")) ? m : null;
}
const MAX_CMTS = 200, RATE_N = 3, RATE_MS = 60e3;
const readCmts = async (postId) => ((await cmts().get(postId, { type: "json" })) || { list: [] }).list;
/* 댓글, 댓글 수, 알림은 여러 분이 같은 순간에 저장할 수 있어요. 읽은 뒤 바뀌지 않았을 때만 저장하고, 그사이 바뀌었으면 다시 읽어요.
   next(지금 값)이 { save } 를 주면 저장하고, 없으면 저장하지 않고 받은 것을 그대로 돌려줘요. (study.mjs 의 update 와 같은 방법)
   30명이 한꺼번에 눌러도 20번 안에 끝나요. 20번 거절되면 저장소가 예상과 다르게 움직이는 것이라, 댓글을 못 다는 일이 없게 조건 없이 저장해요. */
async function update(key, next) {
  for (let i = 1; ; i++) {
    const got = await cmts().getWithMetadata(key, { type: "json" }), to = await next(got?.data), last = i > 20;
    if (!to.save) return to;
    if (last) console.warn("조건부 저장이 20번 거절돼서 조건 없이 저장했어요");
    // 그사이 지워진 기록이면 저장소가 거절 대신 404 오류를 내요. 그때도 다시 읽어요
    const r = await cmts().setJSON(key, to.save, last ? {} : got ? { onlyIfMatch: got.etag } : { onlyIfNew: true }).catch((e) => { if (last || e.status !== 404) throw e; return { modified: false }; });
    if (r?.modified !== false) return to;
    await new Promise((f) => setTimeout(f, Math.random() * 100));
  }
}
// 글마다 댓글이 몇 개(n)인지 적어요. 적는 사이에 그 글의 댓글이 또 바뀌었으면 다시 적어요
async function recount(postId, n) {
  for (let was; n !== was; n = (await readCmts(postId)).length) {
    was = n;
    await update("counts", ({ [postId]: _, ...rest } = {}) => ({ save: n ? { ...rest, [postId]: n } : rest }));
  }
}
// 댓글 하나 고치기. change(댓글)이 고친 댓글을 주면 바꾸고, null 이면 지우고, { err } 이면 그대로 둬요
async function editCmt(postId, id, change) {
  const r = await update(postId, (d) => {
    const c = d?.list.find((x) => x.id === id), to = c && change(c);
    if (!c) return { err: fail("그 댓글이 없어요.", 404) };
    return to?.err ? to : { c: to, save: { list: d.list.flatMap((x) => (x !== c ? [x] : to ? [to] : [])) } };
  });
  if (!r.err && !r.c) await recount(postId, r.save.list.length);
  return r;
}
const dropCmts = async (postId) => { await cmts().delete(postId); await recount(postId, 0); };
// 밖으로 내보낼 때는 닉네임·내용·날짜만 (휴대폰 번호 등은 애초에 댓글에 없음)
const cmtOut = ({ id, name, text, at, done, reply }) => ({ id, name, text, at, done: !!done, reply: reply || null });
// 스터디원 알림함: "inbox/<닉네임>" = [{ postId, id(댓글), at(답글 시각), seen }]
const inboxKey = (owner) => "inbox/" + owner;
const inboxSet = (owner, postId, id, at) => update(inboxKey(owner), (box = []) => ({ save: [...(at ? [{ postId, id, at, seen: false }] : []), ...box.filter((x) => x.id !== id)].slice(0, 50) }));
const adminSeen = async () => ((await cmts().get("admin-seen", { type: "json" })) || { at: "" }).at;
async function allComments() {
  const posts = await readIndex(), out = [];
  for (const p of posts) for (const c of await readCmts(p.id)) out.push({ ...cmtOut(c), postId: p.id, board: p.board, title: p.title });
  return out.sort((a, b) => b.at.localeCompare(a.at));
}
const newCid = () => Date.now().toString(36) + randomBytes(3).toString("hex");
const totalsOf = (posts) => Object.fromEntries(BOARDS.map((b) => [b, posts.filter((p) => p.board === b).length]));
const fileIds = (p) => [...p.cards, ...(p.original ? [p.original.id] : [])];

export default async (req) => {
  if (req.method !== "POST") return fail("POST만 받아요", 405);
  let body;
  try { body = await req.json(); } catch { return fail("요청 형식이 올바르지 않아요"); }
  const action = String(body.action || "");

  /* ---------- 누구나 ---------- */
  if (action === "list") {
    if (!BOARDS.includes(body.board)) return fail("게시판이 올바르지 않아요.");
    const offset = Math.max(0, parseInt(body.offset, 10) || 0);
    const mine = (await readIndex()).filter((p) => p.board === body.board).sort(newest);
    const job = clean(body.job, 20), all = job ? mine.filter((p) => p.job === job) : mine;
    const counts = (await cmts().get("counts", { type: "json" })) || {};
    const out = { ok: true, totals: totalsOf(await readIndex()), posts: all.slice(offset, offset + PAGE).map((p) => ({ ...p, comments: counts[p.id] || 0 })), more: all.length > offset + PAGE };
    if (body.board === "edu") out.jobs = [...new Set(mine.map((p) => p.job).filter(Boolean))];
    return json(out);
  }
  // 홈페이지: 게시판마다 최근 글 4개와 전체 글 수 (latest 는 배포 전에 열어 둔 홈 화면이 써요)
  if (action === "latest") {
    const all = (await readIndex()).sort(newest), latest = {}, recent = {};
    for (const b of BOARDS) { recent[b] = all.filter((p) => p.board === b).slice(0, 4); latest[b] = recent[b][0] || null; }
    return json({ ok: true, latest, recent, totals: totalsOf(all) });
  }

  // 글 하나 (게시물 바로가기 주소 board.html?post=…)
  if (action === "one") {
    const p = okId(body.id) && (await readIndex()).find((x) => x.id === body.id);
    if (!p) return fail("그 글을 찾을 수 없어요. 지워졌을 수 있어요.", 404);
    const counts = (await cmts().get("counts", { type: "json" })) || {};
    return json({ ok: true, post: { ...p, comments: counts[p.id] || 0 } });
  }
  // 내 댓글에 달린 운영자 답글 알림 (로그인한 스터디원)
  if (action === "my-alerts" || action === "my-alerts-seen") {
    const m = await member(body);
    if (!m) return fail("로그인이 풀렸어요. 다시 로그인해 주세요.", 401);
    const owner = nickKey(m.name), box = (await cmts().get(inboxKey(owner), { type: "json" })) || [];
    if (action === "my-alerts-seen") {   // 확인하는 사이에 새로 온 답글은 안 본 것으로 남겨요
      await update(inboxKey(owner), (now) => (now ? { save: now.map((x) => (box.some((b) => b.id === x.id && b.at === x.at) ? { ...x, seen: true } : x)) } : {}));
      return json({ ok: true });
    }
    const posts = await readIndex(), alerts = [];
    for (const a of box) {
      const p = posts.find((x) => x.id === a.postId), c = p && (await readCmts(p.id)).find((x) => x.id === a.id);
      if (c && c.reply) alerts.push({ postId: p.id, board: p.board, title: p.title, text: c.text.slice(0, 60), reply: c.reply.text.slice(0, 80), at: a.at, seen: !!a.seen });
    }
    return json({ ok: true, alerts, unread: alerts.filter((a) => !a.seen).length });
  }

  /* ---------- 댓글: 읽기는 누구나, 쓰기·지우기는 로그인한 스터디원 ---------- */
  if (action === "comments") {
    if (!okId(body.postId)) return fail("글이 올바르지 않아요.");
    return json({ ok: true, comments: (await readCmts(body.postId)).map(cmtOut) });
  }
  if (action === "comment-add" || action === "comment-delete") {
    const m = await member(body);
    if (!m) return fail("로그인이 풀렸어요. 다시 로그인해 주세요.", 401);
    const gone = async () => !okId(body.postId) || !(await readIndex()).some((p) => p.id === body.postId), noPost = () => fail("그 글이 없어요.", 404), owner = nickKey(m.name);
    if (await gone()) return noPost();
    if (action === "comment-delete") {
      const { err } = await editCmt(body.postId, body.id, (c) => (c.owner === owner ? null : { err: fail("내가 쓴 댓글만 지울 수 있어요.", 403) }));
      return err || json({ ok: true });
    }
    const text = multiline(body.text, 500);
    if (text.length < 2) return fail("댓글을 두 글자 이상 적어주세요.");
    if ((await readCmts(body.postId)).length >= MAX_CMTS) return fail("이 글에는 댓글이 가득 찼어요.", 429);
    const now = Date.now(), { save } = await update("rate/" + owner, (times = []) => { const recent = times.filter((t) => now - t < RATE_MS); return recent.length < RATE_N ? { save: [...recent, now] } : {}; });
    if (!save) return fail("잠시 뒤에 다시 써 주세요. (1분에 3개까지)", 429);
    const c = { id: newCid(), postId: body.postId, name: m.name, owner, text, at: new Date(now).toISOString(), done: false, reply: null };
    const { save: { list } } = await update(body.postId, (d) => ({ save: { list: [...(d?.list || []), c] } }));
    if (await gone()) { await dropCmts(body.postId); return noPost(); } // 저장하는 사이에 글이 지워졌으면 댓글도 남기지 않아요
    await recount(body.postId, list.length);
    return json({ ok: true, comment: cmtOut(c) });
  }

  /* ---------- 관리자 ---------- */
  if (!action.startsWith("admin")) return fail("알 수 없는 요청이에요.");
  if (!isAdmin(body)) return fail("관리자 키가 맞지 않아요.", 401);

  // 파일 하나 올리기 (게시하기 전 단계). 번호는 관리 화면이 정해요: 다시 시도해도 두 개가 되지 않게
  if (action === "admin-file") {
    if (!okId(body.id)) return fail("파일 번호가 올바르지 않아요.");
    if (body.kind === "card") {
      const m = /^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(String(body.dataUrl ?? ""));
      if (!m) return fail("카드 이미지 형식이 올바르지 않아요 (JPG·PNG·WEBP).");
      const bytes = Buffer.from(m[2], "base64");
      if (bytes.length > MAX_CARD) return fail("카드 이미지가 너무 커요 (3MB 이하).");
      await files().set(body.id, bytes, { metadata: { kind: "card", type: "image/" + m[1] } });
    } else if (body.kind === "original") {
      const html = String(body.html ?? "");
      if (!html.trim()) return fail("빈 파일이에요.");
      if (Buffer.byteLength(html) > MAX_HTML) return fail("원본 파일이 너무 커요 (4MB 이하).");
      const name = clean(body.name, 100).replace(/[\\/:*?"<>|]/g, "_") || "report.html";
      await files().set(body.id, html, { metadata: { kind: "original", type: "text/html; charset=utf-8", name, size: Buffer.byteLength(html) } });
    } else return fail("파일 종류가 올바르지 않아요.");
    return json({ ok: true, id: body.id });
  }

  // 게시하기 (새 글이든 수정이든). 수정에서 빠진 파일은 저장소에서도 지워요
  if (action === "admin-save") {
    const p = body.post || {};
    if (!okId(p.id)) return fail("글 번호가 올바르지 않아요.");
    if (!BOARDS.includes(p.board)) return fail("게시판을 골라주세요.");
    if (!okDate(p.date)) return fail("날짜를 골라주세요.");
    const title = clean(p.title, 80);
    if (!title) return fail("제목을 적어주세요.");
    const edu = p.board === "edu";
    const cards = Array.isArray(p.cards) ? [...new Set(p.cards)] : [];
    const original = p.original && okId(p.original.id) ? { id: p.original.id, name: clean(p.original.name, 100) || "report.html" } : null;
    const job = edu ? clean(p.job, 20) : "";
    if (edu) {
      if (!job) return fail("어떤 직종을 위한 자료인지 적어주세요. (예: 경찰)");
      if (!original) return fail("교육자료 HTML 파일을 올려주세요.");
      if (cards.length > 1 || !cards.every(okId)) return fail("표지 이미지는 1장까지 올릴 수 있어요.");
    } else {
      if (!cards.length) return fail("카드뉴스 이미지를 1장 이상 올려주세요.");
      if (cards.length > MAX_CARDS || !cards.every(okId)) return fail(`카드는 ${MAX_CARDS}장까지 올릴 수 있어요.`);
    }
    // 올린 파일이 정말 저장돼 있는지 확인
    const metas = await Promise.all([...cards, ...(original ? [original.id] : [])].map((id) => files().getMetadata(id)));
    if (metas.some((m) => !m)) return fail("아직 저장되지 않은 파일이 있어요. 빨간 칸의 파일을 다시 올려주세요.");
    if (original && metas.at(-1).metadata?.kind !== "original") return fail("원본 파일이 올바르지 않아요.");
    if (cards.some((_, i) => metas[i].metadata?.kind !== "card")) return fail("이미지 파일이 올바르지 않아요.");
    if (original && metas.at(-1).metadata?.size) original.size = metas.at(-1).metadata.size;

    const all = await readIndex(), before = all.find((x) => x.id === p.id);
    const post = { id: p.id, board: p.board, date: p.date, title, note: multiline(p.note, 300), cards, original, at: before?.at || new Date().toISOString() };
    if (edu) post.job = job;
    await writeIndex([...all.filter((x) => x.id !== p.id), post]);
    if (before) { const keep = new Set(fileIds(post)); await Promise.all(fileIds(before).filter((id) => !keep.has(id)).map((id) => files().delete(id))); }
    await bump();
    return json({ ok: true, post });
  }

  if (action === "admin-delete") {
    const all = await readIndex(), gone = all.find((x) => x.id === body.id);
    if (!gone) return fail("그 글이 없어요.", 404);
    await writeIndex(all.filter((x) => x.id !== body.id));
    await Promise.all(fileIds(gone).map((id) => files().delete(id)));
    await dropCmts(body.id); // 그 글의 댓글도 함께
    await bump();
    return json({ ok: true });
  }

  // 새 댓글 모아 보기 (최신 200개, 어느 글인지와 함께)
  if (action === "admin-comments") {
    const out = await allComments(), seen = await adminSeen();
    return json({ ok: true, comments: out.slice(0, 200), seen, unread: out.filter((c) => c.at > seen).length });
  }
  // 관리 화면 오른쪽 위 '새 댓글' 숫자: 운영자가 아직 확인하지 않은 댓글 수
  if (action === "admin-comments-count") {
    const seen = await adminSeen();
    return json({ ok: true, unread: (await allComments()).filter((c) => c.at > seen).length });
  }
  if (action === "admin-comments-seen") {
    const at = String(body.at ?? "").slice(0, 30);
    if (at > (await adminSeen())) await cmts().setJSON("admin-seen", { at });
    return json({ ok: true });
  }
  if (action === "admin-comment-reply" || action === "admin-comment-mark" || action === "admin-comment-delete") {
    if (!okId(body.postId)) return fail("글이 올바르지 않아요.");
    const text = multiline(body.text, 500), reply = text ? { text, at: new Date().toISOString() } : null;
    const { err, c } = await editCmt(body.postId, body.id, (c) => (action === "admin-comment-delete" ? null : action === "admin-comment-mark" ? { ...c, done: !!body.done } : { ...c, reply }));
    if (err || !c) return err || json({ ok: true });
    if (action === "admin-comment-reply" && c.owner) await inboxSet(c.owner, body.postId, c.id, reply?.at); // 댓글 쓴 사람에게 알림
    return json({ ok: true, comment: cmtOut(c) });
  }

  if (action === "admin-list") return json({ ok: true, posts: (await readIndex()).sort(newest) });

  return fail("알 수 없는 요청이에요.");
};
