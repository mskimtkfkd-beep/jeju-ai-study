// 관리자 인사이트 — 주소: /api/insight (POST, JSON 본문 { action, ... })
// 방문자는 브라우저마다 만든 뜻 없는 임의 번호(vid)를 해시해서 "오늘 이미 셌나"만 판단해요. IP·이름·번호는 저장하지 않아요.
// 저장소 study-insight:  v/<날짜>/<해시> = 그 사람의 그날 기록 · sum/<날짜> = 지난 날짜 합계(만들고 나면 v/ 기록은 지움, 400일 뒤 삭제)
import { getStore } from "@netlify/blobs";
import { createHash } from "node:crypto";

export const config = { path: "/api/insight" };

const opt = (name) => getStore({ name, consistency: "strong" });
const store = () => opt("study-insight");
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
const fail = (msg, status = 400) => json({ ok: false, error: msg }, status);
const isAdmin = (body) => { const k = process.env.STUDY_ADMIN_KEY; return !!k && String(body.key ?? "") === k; };

const KST = 9 * 3600e3, DAY = 864e5;
const kstDate = (t = Date.now()) => new Date(t + KST).toISOString().slice(0, 10);
const shift = (date, n) => new Date(Date.parse(date + "T00:00:00Z") + n * DAY).toISOString().slice(0, 10);
const okVid = (v) => /^[a-z0-9]{16,40}$/.test(String(v ?? ""));
const okId = (v) => /^[a-z0-9]{12,30}$/.test(String(v ?? ""));
const PAGES = ["home", "study", "board-ai", "board-close", "board-edu"];
const SRCS = ["threads", "insta", "search", "kakao", "direct", "other"];
const EVENTS = ["view", "dl", "zoom", "share"];
const MAX_EV = 200, KEEP_DAYS = 400;
const BOT = /bot|crawl|spider|slurp|facebookexternalhit|preview|headless|lighthouse|python|curl|wget|httpclient/i;
const vkey = (date, vid) => `v/${date}/${createHash("sha256").update("study-insight|" + vid).digest("hex").slice(0, 20)}`;
const readKey = (k) => k.split("/").map((p) => { try { p = decodeURIComponent(p); } catch {} return encodeURIComponent(p); }).join("/");

// 그 사람의 그날 기록에 더하기 (같은 사람만 같은 키를 쓰니 겹쳐 쓸 일이 거의 없어요)
const touch = async (vid, fn) => {
  const s = store(), key = vkey(kstDate(), vid);
  const rec = (await s.get(key, { type: "json" })) || { src: "", pages: {}, ev: {} };
  if (fn(rec) === false) return;
  await s.setJSON(key, rec);
};

const empty = () => ({ visitors: 0, pages: {}, src: {}, ev: {} });
const build = async (date) => {
  const s = store(), { blobs } = await s.list({ prefix: `v/${date}/` });
  const out = empty();
  const recs = await Promise.all(blobs.map((b) => s.get(readKey(b.key), { type: "json" })));
  for (const r of recs) {
    if (!r) continue;
    out.visitors++;
    out.src[r.src || "direct"] = (out.src[r.src || "direct"] || 0) + 1;
    for (const [p, n] of Object.entries(r.pages || {})) {
      const o = (out.pages[p] ||= { pv: 0, uv: 0 }); o.pv += n; o.uv++;
    }
    for (const [k, n] of Object.entries(r.ev || {})) out.ev[k] = (out.ev[k] || 0) + n;
  }
  return { sum: out, keys: blobs.map((b) => b.key) };
};
// 지난 날짜는 합계로 굳히고 개별 기록을 지워요. 오늘은 그때그때 세요.
const day = async (date, today) => {
  const s = store();
  if (date < today) {
    const saved = await s.get(`sum/${date}`, { type: "json" });
    if (saved) return saved;
  }
  const { sum, keys } = await build(date);
  if (date < today) {
    await s.setJSON(`sum/${date}`, sum);
    await Promise.all(keys.map((k) => s.delete(readKey(k))));
  }
  return sum;
};
const prune = async (today) => {
  const s = store(), cut = shift(today, -KEEP_DAYS), { blobs } = await s.list({ prefix: "sum/" });
  await Promise.all(blobs.filter((b) => b.key.slice(4) < cut).map((b) => s.delete(b.key)));
};

// 가입·모임 신청·댓글: 이미 저장된 시각을 날짜별로 세기만 해요 (이름·번호는 내보내지 않음)
const countBy = (dates, from, to) => {
  const m = {};
  for (const d of dates) if (d && d >= from && d <= to) m[d] = (m[d] || 0) + 1;
  return m;
};
const readAll = async (s, prefix) => {
  const { blobs } = await s.list(prefix ? { prefix } : {});
  return (await Promise.all(blobs.map((b) => s.get(readKey(b.key), { type: "json" })))).filter(Boolean);
};
const toKst = (iso) => { const t = Date.parse(iso || ""); return isNaN(t) ? "" : kstDate(t); };

export default async (req) => {
  if (req.method !== "POST") return fail("POST만 받아요", 405);
  let body;
  try { body = await req.json(); } catch { return fail("요청 형식이 올바르지 않아요"); }
  const action = String(body.action || "");

  /* ---------- 누구나: 세기 (잘못된 값·로봇은 조용히 무시) ---------- */
  if (action === "hit" || action === "ev") {
    const ua = req.headers.get("user-agent") || "";
    if (!okVid(body.vid) || !ua || BOT.test(ua)) return json({ ok: true });
    if (action === "hit") {
      const page = String(body.page || ""), src = SRCS.includes(body.src) ? body.src : "direct";
      if (!PAGES.includes(page)) return json({ ok: true });
      await touch(body.vid, (r) => { if (!r.src) r.src = src; r.pages[page] = Math.min(9999, (r.pages[page] || 0) + 1); });
    } else {
      const type = String(body.type || ""), id = String(body.postId || "");
      if (!EVENTS.includes(type) || !okId(id)) return json({ ok: true });
      await touch(body.vid, (r) => {
        const k = `${type}:${id}`;
        if (!(k in r.ev) && Object.keys(r.ev).length >= MAX_EV) return false;
        r.ev[k] = Math.min(999, (r.ev[k] || 0) + 1);
      });
    }
    return json({ ok: true });
  }

  /* ---------- 관리자 ---------- */
  if (!isAdmin(body)) return fail("관리자 키가 맞지 않아요.", 401);
  const today = kstDate();

  if (action === "admin-today") {
    const { blobs } = await store().list({ prefix: `v/${today}/` });
    return json({ ok: true, today: blobs.length });
  }

  if (action === "admin-insight") {
    const n = [1, 7, 30].includes(+body.days) ? +body.days : 7;
    const from = shift(today, -(n - 1)), pfrom = shift(from, -n), pto = shift(from, -1);
    const dates = Array.from({ length: n * 2 }, (_, i) => shift(pfrom, i));
    const sums = {};
    for (const d of dates) sums[d] = await day(d, today);   // 차례로: 같은 날을 두 번 굳히지 않게
    prune(today).catch(() => {});

    const [mem, joinsAll, index, cmtCounts] = await Promise.all([
      readAll(opt("study-members")),
      readAll(opt("study-joins")),
      opt("study-board").get("index", { type: "json" }),
      opt("study-board-comments").get("counts", { type: "json" }),
    ]);
    const posts = (index && index.posts) || [];
    const cm = opt("study-board-comments");
    const lists = await Promise.all(posts.map((p) => cm.get(p.id, { type: "json" })));
    const cmtDates = lists.flatMap((l) => ((l && l.list) || []).map((c) => toKst(c.at)));
    const signDates = mem.map((m) => toKst(m.createdAt)), joinDates = joinsAll.map((j) => toKst(j.at));

    const range = (a, b) => dates.filter((d) => d >= a && d <= b);
    const total = (a, b) => {
      const ds = range(a, b), sg = countBy(signDates, a, b), jn = countBy(joinDates, a, b), cmn = countBy(cmtDates, a, b);
      const t = { visitors: 0, study: 0, signups: 0, joins: 0, comments: 0 };
      for (const d of ds) {
        t.visitors += sums[d].visitors; t.study += (sums[d].pages.study || {}).uv || 0;
        t.signups += sg[d] || 0; t.joins += jn[d] || 0; t.comments += cmn[d] || 0;
      }
      return t;
    };
    const cur = total(from, today), prev = total(pfrom, pto);
    const sg = countBy(signDates, from, today), jn = countBy(joinDates, from, today);
    const series = range(from, today).map((d) => ({ date: d, visitors: sums[d].visitors, signups: sg[d] || 0, joins: jn[d] || 0 }));

    const src = {}, pages = {}, ev = {};
    for (const d of range(from, today)) {
      const s = sums[d];
      for (const [k, v] of Object.entries(s.src)) src[k] = (src[k] || 0) + v;
      for (const [k, v] of Object.entries(s.pages)) { const o = (pages[k] ||= { pv: 0, uv: 0 }); o.pv += v.pv; o.uv += v.uv; }
      for (const [k, v] of Object.entries(s.ev)) ev[k] = (ev[k] || 0) + v;
    }
    const byPost = {};
    for (const [k, v] of Object.entries(ev)) {
      const [type, id] = k.split(":");
      (byPost[id] ||= { view: 0, dl: 0, zoom: 0, share: 0 })[type] += v;
    }
    const counts = cmtCounts || {};
    const top = posts
      .map((p) => {
        const e = byPost[p.id] || { view: 0, dl: 0, zoom: 0, share: 0 };
        return { id: p.id, title: p.title, board: p.board, date: p.date, ...e, comments: counts[p.id] || 0, score: e.view + e.dl + e.zoom + e.share };
      })
      .filter((p) => p.score > 0 || p.comments > 0)
      .sort((a, b) => b.score - a.score || b.comments - a.comments)
      .slice(0, 10);

    return json({ ok: true, days: n, from, today, cur, prev, series, src, pages, top });
  }

  return fail("알 수 없는 요청이에요.");
};
