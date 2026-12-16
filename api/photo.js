import { put, get, del } from "@vercel/blob";
import crypto from "node:crypto";

// POST { key, dataUrl } → { id }      사진 보관 (동기화 코드로 인증)
// GET  ?id=...          → 이미지 바이트
// DELETE ?key=..&id=..  → 삭제
//
// 사진 id를 동기화 코드와 분리한 이유: <img src>에 동기화 코드가 들어가면
// 브라우저 기록·서버 로그에 코드가 남는다. id는 128비트 난수라 그 자체가 비밀이 된다.

const KEY_RE = /^[A-Za-z0-9_-]{24,80}$/;
const ID_RE = /^[a-f0-9]{32}$/;
const MAX_BYTES = 3 * 1024 * 1024;
const OK_TYPES = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
const EXTS = ["jpg", "png", "webp"];

const pathFor = (id, ext) => `img/${id}.${ext}`;

async function findBlob(id) {
  for (const ext of EXTS) {
    try {
      const r = await get(pathFor(id, ext), { access: "private", useCache: false });
      if (r && r.statusCode === 200 && r.stream) return { r, ext };
    } catch (e) {
      if (!(e && e.name === "BlobNotFoundError")) throw e;
    }
  }
  return null;
}

export default async function handler(req, res) {
  try {
    if (req.method === "GET") {
      const id = String((req.query && req.query.id) || "");
      if (!ID_RE.test(id)) return res.status(400).json({ error: "bad_id" });
      const hit = await findBlob(id);
      if (!hit) return res.status(404).json({ error: "not_found" });
      const buf = Buffer.from(await new Response(hit.r.stream).arrayBuffer());
      res.setHeader("Content-Type", (hit.r.blob && hit.r.blob.contentType) || "image/jpeg");
      res.setHeader("Cache-Control", "private, max-age=31536000, immutable");
      return res.status(200).send(buf);
    }

    if (req.method === "POST") {
      let b = req.body;
      if (typeof b === "string") { try { b = JSON.parse(b); } catch { b = null; } }
      if (!b) return res.status(400).json({ error: "bad_body" });
      if (!KEY_RE.test(String(b.key || ""))) return res.status(401).json({ error: "bad_key" });

      const m = /^data:([a-z/+-]+);base64,(.+)$/i.exec(String(b.dataUrl || ""));
      if (!m) return res.status(400).json({ error: "bad_image" });
      const type = m[1].toLowerCase();
      const ext = OK_TYPES[type];
      if (!ext) return res.status(415).json({ error: "bad_type" });

      const buf = Buffer.from(m[2], "base64");
      if (!buf.length) return res.status(400).json({ error: "empty" });
      if (buf.length > MAX_BYTES) return res.status(413).json({ error: "too_large" });

      const id = crypto.randomBytes(16).toString("hex");
      await put(pathFor(id, ext), buf, {
        access: "private", allowOverwrite: false, addRandomSuffix: false,
        contentType: type, cacheControlMaxAge: 31536000,
      });
      return res.status(200).json({ id, bytes: buf.length });
    }

    if (req.method === "DELETE") {
      const q = req.query || {};
      if (!KEY_RE.test(String(q.key || ""))) return res.status(401).json({ error: "bad_key" });
      const id = String(q.id || "");
      if (!ID_RE.test(id)) return res.status(400).json({ error: "bad_id" });
      const hit = await findBlob(id);
      if (hit) await del(pathFor(id, hit.ext));
      return res.status(200).json({ ok: true });
    }

    res.setHeader("Allow", "GET, POST, DELETE");
    return res.status(405).json({ error: "method_not_allowed" });
  } catch (e) {
    return res.status(500).json({ error: "server_error", message: String((e && e.message) || e) });
  }
}
