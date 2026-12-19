// 자료실 파일 보여주기·내려받기: /api/board-file?id=파일번호
// 카드 이미지는 바로 보여주고, HTML 원본은 홈페이지 안에서 열리지 않게 항상 '내려받기'로만 보내요.
import { getStore } from "@netlify/blobs";

export const config = { path: "/api/board-file" };

export default async (req) => {
  const id = new URL(req.url).searchParams.get("id") || "";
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
      "content-disposition": `attachment; filename="report.html"; filename*=UTF-8''${encodeURIComponent(name)}`,
      "content-security-policy": "sandbox",
    });
  } else headers["content-type"] = /^image\/(jpeg|png|webp)$/.test(m.type) ? m.type : "image/jpeg";
  return new Response(r.data, { headers });
};
