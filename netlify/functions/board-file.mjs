// 자료실 파일 보여주기·내려받기: /api/board-file?id=파일번호
// 카드 이미지는 바로 보여주고, HTML 원본은 기본은 '내려받기'예요.
// &view=1 이면 새 탭에서 바로 보기 — 이때도 sandbox(격리 상자)라서 우리 사이트의 쿠키·저장소·관리 키에 손대지 못해요.
import { getStore } from "@netlify/blobs";

export const config = { path: "/api/board-file" };

export default async (req) => {
  const q = new URL(req.url).searchParams, id = q.get("id") || "", view = q.get("view") === "1";
  if (!/^[a-z0-9]{12,30}$/.test(id)) return new Response("not found", { status: 404 });
  const r = await getStore({ name: "study-board-files", consistency: "strong" }).getWithMetadata(id, { type: "arrayBuffer" });
  if (!r) return new Response("not found", { status: 404 });
  const m = r.metadata || {};
  // 파일 번호는 한 번 정하면 내용이 바뀌지 않아서 오래 저장해도 돼요
  const headers = { "x-content-type-options": "nosniff", "cache-control": "public, max-age=31536000, immutable" };
  if (m.kind === "original") {
    const name = String(m.name || "report.html");
    Object.assign(headers, {
      "content-type": "text/html; charset=utf-8",
      "content-disposition": `${view ? "inline" : "attachment"}; filename="report.html"; filename*=UTF-8''${encodeURIComponent(name)}`,
      // 바로 보기: 자료 안의 버튼·실습은 돌아가지만(allow-scripts) 우리 사이트와는 다른 곳으로 취급돼요(allow-same-origin 없음)
      "content-security-policy": view ? "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads" : "sandbox",
      "referrer-policy": "no-referrer",
    });
  } else headers["content-type"] = /^image\/(jpeg|png|webp)$/.test(m.type) ? m.type : "image/jpeg";
  return new Response(r.data, { headers });
};
