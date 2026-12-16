import OpenAI from "openai";

// 동기화 코드를 그대로 인증에 쓴다 — api/sync.js 와 같은 규칙.
// 동기화를 켜지 않은 사람은 질문 기능도 쓸 수 없다.
const KEY_RE = /^[A-Za-z0-9_-]{24,80}$/;

// 모델은 환경변수로 바꿀 수 있다 (OPENAI_MODEL). 기본은 중간 등급.
// gpt-6-astra 가 최상위, gpt-6.1-sol 은 성능이 근접하면서 더 싸다.
const MODEL = process.env.OPENAI_MODEL || "gpt-6.1-sol";
// high 로 두니 긴 답변이 2분 걸렸다. 수험생은 기다리지 못한다.
// medium 으로 낮춘다 — 개념 설명·풀이 품질은 충분하다. 되돌리려면 환경변수로.
const EFFORT = process.env.OPENAI_EFFORT || "medium";   // low | medium | high | xhigh | max
const MAX_OUT = 8000;           // 추론 토큰도 여기서 함께 소모된다
// 답이 길면 10초를 넘긴다. 기본값(15초)이면 그대로 끊겨서
// "인터넷 연결을 확인해주세요"가 뜬다. 넉넉히 둔다.
export const maxDuration = 300;

const MAX_Q = 4000;             // 질문 한 번의 길이 상한
const MAX_TURNS = 10;           // 되돌려 보내는 대화 왕복 수
const MAX_NOTES = 40;           // 테스트 출제에 쓰는 오답 개수 상한
const MAX_IMAGES = 4;           // 한 번에 보낼 사진 수
const MAX_IMG_CHARS = 800000;   // data URL 한 장 길이 상한. 4장 × 0.8M < Vercel 요청 본문 한도(4.5MB)

const IMG_RE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;

// 사진은 이번 질문에만 붙는다. 대화 이력으로는 다시 보내지 않는다 (본문이 금방 한도를 넘는다).
function cleanImages(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(u => typeof u === "string" && u.length <= MAX_IMG_CHARS && IMG_RE.test(u))
    .slice(0, MAX_IMAGES);
}

// ponytail: 호출 횟수 제한 없음. 동기화 코드가 샜을 때만 문제가 되고,
// 코드는 32자 난수라 추측이 안 된다. 비용이 새기 시작하면 Blob에 일일 카운터를 둔다.

// 프롬프트 본문은 저장소에 두지 않는다 (공개 저장소).
// cpa-study/프롬프트.md 내용을 그대로 STUDY_PROMPT 환경변수에 넣고 여기서 읽는다.
function section(md, heading) {
  const i = md.indexOf(heading);
  if (i < 0) return "";
  const m = md.slice(i).match(/```\n([\s\S]*?)```/);
  return m ? m[1].trim() : "";
}

function systemFor(md, subject) {
  const common = section(md, "## 공통");
  if (!common) return null;
  const exam = section(md, "## 시험 제도");
  const amend = section(md, "## 개정");
  const mnemo = section(md, "## 암기법");
  const layer = subject ? section(md, "### " + subject) : "";
  let out = common;
  if (exam) out += "\n\n[시험 제도]\n" + exam;
  if (amend) out += "\n\n[개정]\n" + amend;
  if (mnemo) out += "\n\n[암기법]\n" + mnemo;
  if (layer) out += "\n\n[" + subject + " 추가 지침]\n" + layer;
  return out;
}

function parseBody(req) {
  let b = req.body;
  if (typeof b === "string") { try { b = JSON.parse(b); } catch { b = null; } }
  return b && typeof b === "object" ? b : null;
}

// 대화 이력을 user/assistant 교대로 정리한다. 첫 메시지는 반드시 user.
function cleanHistory(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const m of raw.slice(-MAX_TURNS * 2)) {
    if (!m || (m.role !== "user" && m.role !== "assistant")) continue;
    const text = String(m.content || "").slice(0, MAX_Q);
    if (!text) continue;
    out.push({ role: m.role, content: text });
  }
  while (out.length && out[0].role !== "user") out.shift();
  return out;
}

function quizPrompt(notes, n) {
  const lines = notes.slice(0, MAX_NOTES).map(
    v => "- [" + (v.s || "?") + " / " + (v.w || "?") + " / " + (v.d || "?") + "] " + String(v.t || "").slice(0, 300)
         + (v.a ? "\n  (당시 풀이 요지) " + String(v.a).slice(0, 300) : "")
  ).join("\n");
  return "아래는 내가 틀린 문제 기록이다. 이 중 " + n + "문제를 골라 미니테스트를 내라.\n\n"
    + "- 문제만 내고 정답과 해설은 쓰지 마라. 내가 답한 뒤에 채점한다.\n"
    + "- 각 문제에 과목을 표시하라.\n"
    + "- 기록이 짧아 문제로 만들기 어려우면, 그 기록이 다루는 개념을 묻는 문제로 바꿔라.\n"
    + "- 오래된 기록과 `개념모름`으로 분류된 것을 우선해라.\n\n"
    + "[내 오답 기록]\n" + lines;
}

// output_text 가 있으면 그걸 쓰고, 없으면 출력 블록을 직접 훑는다.
function readText(r) {
  if (typeof r.output_text === "string" && r.output_text) return r.output_text;
  const parts = [];
  for (const item of r.output || []) {
    for (const c of item.content || []) {
      if (c.type === "output_text" && c.text) parts.push(c.text);
    }
  }
  return parts.join("\n").trim();
}

function isRefusal(r) {
  return (r.output || []).some(item =>
    (item.content || []).some(c => c.type === "refusal"));
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "method_not_allowed" });
  }

  const b = parseBody(req);
  if (!b) return res.status(400).json({ error: "bad_body" });
  if (!KEY_RE.test(String(b.key || ""))) return res.status(400).json({ error: "bad_key" });

  const md = process.env.STUDY_PROMPT;
  if (!md) return res.status(500).json({ error: "no_prompt", message: "STUDY_PROMPT 환경변수가 없습니다." });
  if (!process.env.OPENAI_API_KEY) {
    return res.status(500).json({ error: "no_api_key", message: "OPENAI_API_KEY 환경변수가 없습니다." });
  }

  const subject = String(b.subject || "").slice(0, 40);
  const system = systemFor(md, subject);
  if (!system) return res.status(500).json({ error: "bad_prompt", message: "STUDY_PROMPT에서 공통 규칙을 찾지 못했습니다." });

  let turns;
  if (b.mode === "quiz") {
    const notes = Array.isArray(b.notes) ? b.notes : [];
    if (!notes.length) return res.status(400).json({ error: "no_notes" });
    const n = Math.min(Math.max(Number(b.count) || 5, 1), 20);
    turns = [{ role: "user", content: quizPrompt(notes, n) }];
  } else {
    const images = cleanImages(b.images);
    // 사진만 올리고 아무 말도 안 했으면 기본 요청을 붙인다.
    const q = String(b.question || "").trim().slice(0, MAX_Q) || (images.length ? "이 문제 풀어줘." : "");
    if (!q) return res.status(400).json({ error: "no_question" });
    const last = images.length
      ? { role: "user", content: [
          { type: "input_text", text: q },
          ...images.map(u => ({ type: "input_image", image_url: u, detail: "auto" })),
        ] }
      : { role: "user", content: q };
    turns = [...cleanHistory(b.history), last];
  }

  try {
    const client = new OpenAI();
    const r = await client.responses.create({
      model: MODEL,
      reasoning: { effort: EFFORT },
      max_output_tokens: MAX_OUT,
      input: [{ role: "system", content: system }, ...turns],
    });

    if (isRefusal(r)) return res.status(200).json({ text: "", refused: true });

    return res.status(200).json({
      text: readText(r),
      truncated: r.status === "incomplete",
      usage: { in: r.usage?.input_tokens, out: r.usage?.output_tokens },
    });
  } catch (e) {
    // 클래스 이름 대신 상태 코드로 분기한다 — SDK 버전이 올라가도 깨지지 않는다.
    const s = e && e.status;
    if (s === 401 || s === 403) return res.status(500).json({ error: "bad_api_key" });
    if (s === 429)              return res.status(429).json({ error: "rate_limited" });
    if (s === 404)              return res.status(500).json({ error: "bad_model", message: "모델 ID(" + MODEL + ")를 쓸 수 없습니다." });
    if (s)                      return res.status(502).json({ error: "api_error", message: String(e.message || s) });
    return res.status(500).json({ error: "server_error", message: String((e && e.message) || e) });
  }
}
