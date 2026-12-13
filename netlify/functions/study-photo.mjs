// 활동 사진 보여주기: /api/study-photo?id=사진ID
import { getStore } from "@netlify/blobs";

export const config = { path: "/api/study-photo" };

export default async (req) => {
  const id = new URL(req.url).searchParams.get("id") || "";
  if (!/^[a-z0-9]{6,40}$/.test(id)) return new Response("not found", { status: 404 });
  const r = await getStore({ name: "study-photos", consistency: "strong" }).getWithMetadata(id, { type: "arrayBuffer" });
  if (!r) return new Response("not found", { status: 404 });
  return new Response(r.data, {
    headers: { "content-type": r.metadata?.type || "image/jpeg", "cache-control": "public, max-age=86400" },
  });
};
