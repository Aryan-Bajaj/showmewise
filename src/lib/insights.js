// Post-annotation "insights" pass: a facilitator-style Summary, an FAQ
// (questions actually asked in the meeting + likely reader questions), and a
// Mermaid flow diagram of the process. All local (Ollama / WebLLM) — nothing
// leaves the browser. Built to be robust on small 3B/4B local models:
//   - tight, delimited output formats that parse leniently
//   - deterministic fallbacks so a section never comes back empty/broken.

import { docHeading, flowFromDocs, flowToMermaid } from "./flow.js"
import { groundInsights } from "./ground.js"
import { callOllama, callWebLLM, callLocalEngine, cleanLLMOutput } from "./llm"
import { isFillerNote, cleanTranscriptText } from "./skillPrompt"

function callLLM(userMsg, systemPrompt, aiMode, model, onStatus, opts = {}) {
  if (aiMode === "ollama") return callOllama(userMsg, systemPrompt, model, opts)
  if (aiMode === "local") return callLocalEngine(userMsg, systemPrompt, null, opts)
  return callWebLLM(userMsg, systemPrompt, onStatus, { ...opts, model })
}

// One-line heading for a doc (procedure step title / first action / transcript).

// Compact outline of the whole recording for the summary/FAQ context.
function buildOutline(docs, maxChars = 3500) {
  let out = ""
  for (const d of docs) {
    const line = `[${d.label}] ${docHeading(d)}\n`
    if (out.length + line.length > maxChars) break
    out += line
  }
  return out.trim()
}

// Evenly sample transcript text across the whole video, capped.
function sampleTranscript(chunks, maxChars = 3000) {
  const clean = (chunks || []).filter((c) => c.text?.trim())
  if (!clean.length) return ""
  let joined = clean.map((c) => c.text.trim()).join(" ")
  if (joined.length <= maxChars) return joined
  // keep beginning, middle and end so a summary reflects the whole thing
  const slice = Math.floor(maxChars / 3)
  const mid = Math.floor(joined.length / 2)
  return [
    joined.slice(0, slice),
    joined.slice(mid - slice / 2, mid + slice / 2),
    joined.slice(joined.length - slice),
  ].join(" … ")
}

// Pull only GENUINE, substantive questions asked during the meeting — not
// conversational filler like "okay?" / "right?" / "you know?".
function extractAskedQuestions(chunks, max = 6) {
  const qs = []
  const tag = /\b(okay|ok|right|yeah|yes|no|huh|hmm|alright|see|you know|correct)\s*\?+$/i
  for (const c of chunks || []) {
    const t = (c.text || "").trim()
    if (!t) continue
    for (const s of t.split(/(?<=[.?!])\s+/)) {
      const st = s.trim()
      if (st.length < 15 || st.length > 160) continue
      if (!st.endsWith("?")) continue        // must actually be a question
      if (tag.test(st)) continue             // skip "okay?", "right?" fillers
      if (st.split(/\s+/).length < 4) continue
      if (!/\b(how|what|why|when|where|which|who|can|could|should|would|will|do|does|did|is|are|may)\b/i.test(st)) continue
      qs.push(st.replace(/\s+/g, " "))
    }
    if (qs.length >= max * 2) break
  }
  return [...new Set(qs)].slice(0, max)
}

// Purpose and summary are prose for a printed manual: no markdown heading
// marks, no bold stars and no label line ("**PURPOSE**", "# Summary") that a
// model put on top. Seen on real runs as "PURPOSE**" and "# the session ...".
export function plainProse(text) {
  return (text || "")
    .replace(/^\s*[*#_\s]*(purpose|summary|overview|in short)[*#_\s]*:?[*_\s]*(\n+|$)/i, "")
    .replace(/^\s*#{1,6}\s+/gm, "")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/^\s*\*\*?\s*/gm, "")
    .replace(/(\S)\*\*(?=\s|$)/g, "$1")
    .trim()
    .replace(/^[a-z]/, (c) => c.toUpperCase())
}

// ── Purpose (document-level, once) ──
async function genPurpose(outline, transcript, tools, aiMode, model, onStatus) {
  const toolNames = tools?.length ? tools.join(", ") : ""
  const system = `You write the PURPOSE statement of a Desktop Procedure (SOP). In 2-3 sentences, state what this procedure enables the reader to do and why it matters. No preamble, no "this document". Be specific to the actual task. Do not invent.
${toolNames ? `The ONLY software involved is: ${toolNames}. Never mention any other product (e.g. Excel, Power BI, Salesforce) — they are not used here.` : ""}`
  const toolLine = tools?.length ? `Tools/systems involved: ${tools.join(", ")}.\n` : ""
  const raw = await callLLM(`${toolLine}OUTLINE:\n${outline}\n\nTRANSCRIPT EXCERPTS:\n${transcript}`, system, aiMode, model, onStatus, { maxTokens: 220, temperature: 0.3 })
  return plainProse(cleanLLMOutput(raw))
}

// ── Prerequisites (document-level, once) → array of bullet strings ──
async function genPrerequisites(outline, transcript, tools, aiMode, model, onStatus) {
  const toolLine = tools?.length ? `Detected tools/systems: ${tools.join(", ")}.\n` : ""
  const only = tools?.length ? tools.join(", ") : ""
  const system = `List the PREREQUISITES a reader needs BEFORE starting this procedure: access, systems, tools, files, or permissions.
Output ONLY a plain bullet list, 3-6 lines, each starting with "- ".
Do NOT write any preamble, heading, outline, or timestamps. Do NOT explain anything.
${only ? `The ONLY software involved is: ${only}. NEVER list any other product (do NOT write Excel, Power BI, Salesforce, etc.) — they are not used in this procedure.` : ""}
Example shape (use the ACTUAL tools/permissions from this session, not these words):
- Access to <the system used>
- Permission to view <the relevant data>`
  const raw = await callLLM(`${toolLine}TASK OUTLINE:\n${outline}`, system, aiMode, model, onStatus, { maxTokens: 220, temperature: 0.2 })
  const lines = cleanLLMOutput(raw)
    .split("\n")
    .map((l) => l.replace(/^[\-\*•\d.\)\s]+/, "").trim())
    .filter((l) => l.length > 3 && l.length < 120)
    .filter((l) => !/\[\d{1,2}:\d{2}/.test(l))                 // drop timestamped outline lines
    .filter((l) => !/\*\*/.test(l))                            // drop markdown headers
    .filter((l) => !/^(outline|okay|here|sure|based on|task outline|tools?\s*\/|this )/i.test(l))
  return [...new Set(lines)].slice(0, 6)
}

// ── Summary ──
// The old prompt DEMANDED "key decisions" and "outcome / next steps" slots —
// when the session didn't contain them, the model invented them to fill the
// template (fabricated conclusions, dramatized "critical decisions"). Now every
// section is conditional on evidence, and embellished narration is banned.
async function genSummary(outline, transcript, tools, aiMode, model, onStatus) {
  const only = tools?.length ? tools.join(", ") : ""
  const system = `You write a factual SUMMARY of a recorded working session so a reader who did NOT attend understands what happened without watching the video.
Cover, in flowing prose (no bullet list, no preamble like "This recording"), ONLY what the material below actually supports:
1. What was worked on and, IF stated, why.
2. The main activities in order.
3. Decisions or reasoning — ONLY if someone actually said them. A system limitation ("we only have read access") is a constraint, not a decision.
4. Open points or next steps — ONLY if explicitly mentioned. If the session just ends, say nothing about outcomes.

HARD RULES:
- Do NOT invent objectives, conclusions, decisions, or next steps to round off the story. A summary with a missing "outcome" is correct; an invented one is a serious error.
- Neutral tone. No dramatizing words ("critical", "key moment", "meticulously", "significant") unless the speaker used them.
- Do not interpret what findings "reveal" or "warrant" — describe what was done, not what it implies.
${only ? `- The ONLY software in this session is: ${only}. NEVER name any other product (no Tableau, Excel, Power BI, …) unless it literally appears in the material below.` : ""}
Write 5-9 specific sentences.`
  const user = `OUTLINE (chronological):\n${outline}\n\nTRANSCRIPT EXCERPTS:\n${transcript}`
  const raw = await callLLM(user, system, aiMode, model, onStatus, { maxTokens: 650, temperature: 0.3 })
  return plainProse(cleanLLMOutput(raw))
}

// ── FAQ ──
// ── Lightweight RAG for FAQ answers ──
// 1) generate good questions, 2) for each, RETRIEVE the most relevant transcript
// chunks (keyword overlap), 3) answer grounded ONLY in those chunks. Far better
// answers than a single echo-prone pass.
const STOP = new Set("the a an of to in on for and or is are was how what why do does did you it this that with at by your our their as be can will would should i we they he she".split(" "))
function tokenize(s) {
  return (s || "").toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w))
}
function retrieveChunks(question, chunks, k = 6) {
  const q = new Set(tokenize(question))
  if (!q.size) return []
  return (chunks || [])
    .map((c) => {
      let s = 0
      for (const w of tokenize(c.text)) if (q.has(w)) s++
      return { c, s }
    })
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .slice(0, k)
    .map((x) => x.c)
}

// Drop near-duplicate questions (high significant-word overlap). Threshold is
// deliberately loose: two questions about the same feature from different
// angles ("why this filter?" vs "which table type?") are BOTH worth keeping — a
// stricter cut was leaving documents with one lonely FAQ.
function dedupeQuestions(qs) {
  const kept = [], sets = []
  for (const q of qs) {
    const s = new Set(tokenize(q))
    if (!s.size) continue
    let dup = false
    for (const prev of sets) {
      const inter = [...s].filter((w) => prev.has(w)).length
      const uni = new Set([...s, ...prev]).size
      if (uni && inter / uni > 0.75) { dup = true; break }
    }
    if (!dup) { kept.push(q); sets.push(s) }
  }
  return kept
}

async function genFAQQuestions(outline, transcript, asked, aiMode, model, onStatus) {
  const askedBlock = asked.length ? `Questions actually raised in the session:\n${asked.map((q) => `- ${q}`).join("\n")}\n\n` : ""
  const system = `Generate 5-6 DIVERSE, genuinely useful FAQ questions for this procedure's documentation. Each must cover a DIFFERENT angle — pick from:
- the PURPOSE or reasoning behind a key part ("Why is ... done?")
- what a specific term, field, option or value MEANS
- a common pitfall, gotcha, or thing to be careful about
- a decision point ("When should I ...?" / "Which option ...?")
- a question someone in the session actually asked

Rules:
- Do NOT ask "How do I open/access ...?" for each step — the steps already cover that. No repetitive or near-duplicate questions.
- Every question must be clearly DISTINCT from the others, complete, and end with "?".
- Base them on the actual session content below, not generic guesses.
Output ONLY the questions, one per line. No numbering, no answers, no preamble.`
  const user = `${askedBlock}WHAT THE SESSION COVERED (transcript):\n${transcript}\n\nSTEPS (for reference only):\n${(outline || '').slice(0, 1200)}`
  const raw = await callLLM(user, system, aiMode, model, onStatus, { maxTokens: 320, temperature: 0.5 })
  const qs = cleanLLMOutput(raw)
    .split("\n")
    .map((l) => l.replace(/^[\-\*\d.\)\s]+/, "").trim())
    .filter((l) => l.endsWith("?") && l.split(/\s+/).length >= 4)
    .filter((l) => !/^how (do|can) i (open|access|navigate|go)/i.test(l)) // drop step-mirroring "how do I open X"
  return dedupeQuestions(qs).slice(0, 6)
}

async function genFAQ(outline, transcript, asked, transcriptChunks, aiMode, model, onStatus) {
  const questions = await genFAQQuestions(outline, transcript, asked, aiMode, model, onStatus)
  const faqs = []
  for (const q of questions) {
    const hits = retrieveChunks(q, transcriptChunks, 8)
    // Scrub meeting chatter from the retrieved context so an answer never says
    // things like "the user was directed to mute themselves".
    const ctx = (hits.length ? hits : (transcriptChunks || []).slice(0, 6))
      .map((c) => cleanTranscriptText(c.text)).filter(Boolean).join("\n")
    const system = `Answer this question about a procedure clearly and helpfully.
Use the TRANSCRIPT EXCERPTS below as the PRIMARY source for any specifics (exact names, values, steps).
You MAY add brief, accurate general knowledge about the concepts involved (e.g. budgets, pivot tables, dimensions) to make the answer clearer — but do NOT contradict the excerpts, do NOT invent specific names or values, and NEVER name a software product (such as Excel, Power BI, or Salesforce) that is not actually mentioned in the excerpts.
Reply in 1-3 sentences of plain prose, written for a reader who has never seen the excerpts: never mention "the transcript" or "the excerpts". If the question is unrelated to this material, or the excerpts do not answer it, reply EXACTLY "SKIP" and nothing else.

TRANSCRIPT EXCERPTS:
${ctx.slice(0, 2400)}`
    let a = ""
    try { a = cleanLLMOutput(await callLLM(q, system, aiMode, model, onStatus, { maxTokens: 200, temperature: 0.2 })) } catch { /* skip */ }
    // A reader has no transcript: keep only the sentences that answer
    a = plainAnswer(a)
    if (a.length > 10) faqs.push({ q, a })
  }
  return faqs.filter(isRealFAQ)
}

// "Based on the excerpts," lead-ins, sentences about what the source does not
// say, a trailing "SKIP": none of it helps a reader. Cut those sentences and
// keep the rest; an answer with nothing left is dropped by the caller.
const SOURCE_LEAD = /^\s*(based on|according to|from|per)\s+the\s+((provided|available|given)\s+)?(transcript|excerpts?|recording|material|information|details)(\s+(excerpts?|provided|available|given))*\s*,\s*/i
const NO_ANSWER = /\b(transcript|excerpts?|material)\b|(\bnot|n[’']t) (clearly )?(stated|explained|mentioned|specified|described|covered|identified)\b|\bno specific\b[^.]{0,60}\b(identified|given|named|listed|mentioned)\b|\bno (explanation|mention|details?|information) (is )?(given|provided)\b|\bthere is no (explanation|mention)\b|\bI cannot\b|\bSKIP\b|\b(consult|check|refer to)\b[^.]{0,40}\b(documentation|support)\b/i
function plainAnswer(a) {
  const s = String(a || "").trim()
  if (/^skip\b/i.test(s)) return ""
  const kept = s.replace(SOURCE_LEAD, "").split(/(?<=[.!?])\s+/)
    .map((x) => x.replace(SOURCE_LEAD, "")).filter((x) => x && !NO_ANSWER.test(x))
  const t = kept.join(" ").trim()
  return t ? t[0].toUpperCase() + t.slice(1) : ""
}

// Drop junk FAQ entries that slipped through (transcript fragments, filler,
// ASR mishearings). A question built around reported speech ("He will say to
// you, what kind of table…") or a garbled quote ("what does 'brother here'
// mean?") is transcript noise wearing a question mark — never a real FAQ.
function isRealFAQ({ q, a }) {
  if (!q || !a || a.length < 8) return false
  if (!q.endsWith("?")) return false
  if (/\[unclear\]/i.test(q) || /\[unclear\]/i.test(a)) return false
  if (/^\s*(he|she|they|the speaker|someone|the user)\b[^?]*\b(say|says|said|saying|will say)\b/i.test(q)) return false
  if (/\b(okay|right|yeah|you know|i like|i think)\b/i.test(q) && q.split(/\s+/).length < 7) return false
  if (!/\b(how|what|why|when|where|which|who|can|could|should|would|will|do|does|did|is|are|may)\b/i.test(q)) return false
  return true
}

function parseFAQ(text) {
  if (!text) return []
  const faqs = []
  const re = /Q:\s*([\s\S]*?)\n\s*A:\s*([\s\S]*?)(?=\n\s*Q:|$)/gi
  let m
  while ((m = re.exec(text)) !== null) {
    const q = m[1].replace(/\s+/g, " ").trim()
    const a = m[2].replace(/\s+/g, " ").trim()
    if (q && a) faqs.push({ q, a })
  }
  return faqs.slice(0, 8)
}

// ── Mermaid flow ──
// Deterministic fallback flowchart from the step headings — guarantees a valid
// diagram even if the model returns junk.
function fallbackMermaid(docs) {
  let nodes = docs
    .map((d) => docHeading(d))
    .filter(Boolean)
    .filter((h, i, arr) => h !== arr[i - 1]) // drop consecutive dupes
  // Keep it high-level: at most ~8 nodes, evenly sampled, so the chart is short.
  if (nodes.length > 8) {
    const stepN = nodes.length / 8
    nodes = Array.from({ length: 8 }, (_, k) => nodes[Math.floor(k * stepN)])
  }
  if (!nodes.length) return ""
  let out = "flowchart TD\n"
  nodes.forEach((label, i) => {
    const safe = label.replace(/["\n]/g, " ").replace(/[\[\](){}]/g, "").slice(0, 60)
    out += `  N${i}["${safe}"]\n`
    if (i > 0) out += `  N${i - 1} --> N${i}\n`
  })
  return out
}

function sanitizeMermaid(text, docs) {
  if (!text) return fallbackMermaid(docs)
  // pull a fenced block if present
  const fence = text.match(/```(?:mermaid)?\s*([\s\S]*?)```/i)
  let body = (fence ? fence[1] : text).trim()
  const start = body.search(/\b(flowchart|graph)\b/i)
  if (start === -1) return fallbackMermaid(docs)
  body = body.slice(start).trim()
  // basic validity: must have at least one edge
  if (!/-->/.test(body)) return fallbackMermaid(docs)
  // strip stray markdown / prose lines that aren't mermaid
  const lines = body.split("\n").filter((l) => {
    const t = l.trim()
    return t && !/^(here|this|the |note:)/i.test(t)
  })
  return lines.join("\n")
}

function buildPhasedMermaid(docs) {
  return flowToMermaid(flowFromDocs(docs))
}

async function genMermaid(outline, docs, aiMode, model, onStatus) {
  onStatus?.("Drawing flow diagram…")
  return buildPhasedMermaid(docs) // every step kept, grouped into phases for a clean structure
}

// Key Observations = the per-step NOTE fields, de-duplicated. Grounded in the
// actual steps, so no extra LLM call and no fabrication.
function collectKeyObservations(docs) {
  const seen = new Set()
  const out = []
  for (const d of docs || []) {
    let n = (d.step?.note || "").replace(/^[\s\-–—•:]+/, "").trim()
    if (n.length > 3 && !/^[-–—.\s]*$/.test(n) && !isFillerNote(n) && !seen.has(n.toLowerCase())) {
      seen.add(n.toLowerCase()); out.push(n)
    }
  }
  return out.slice(0, 12)
}

// ── Orchestrator ──
// onStatus(label) lets the UI show which insight is being generated.
export async function generateInsights(docs, transcriptChunks, aiMode, model, onStatus, shouldCancel = () => false, tools = []) {
  const empty = { purpose: "", prerequisites: [], keyObservations: [], summary: "", faqs: [], mermaid: "" }
  const usable = (docs || []).filter((d) => d.step || d.annotation || d.text)
  if (!usable.length) return empty

  const outline = buildOutline(usable)
  const transcript = sampleTranscript(transcriptChunks)
  const asked = extractAskedQuestions(transcriptChunks)
  const keyObservations = collectKeyObservations(usable)
  const note = (s) => onStatus?.(s)

  if (shouldCancel()) return { ...empty, keyObservations }
  note("Writing purpose…")
  let purpose = ""
  try { purpose = await genPurpose(outline, transcript, tools, aiMode, model, note) } catch { /* leave blank */ }

  if (shouldCancel()) return { ...empty, purpose, keyObservations }
  note("Listing prerequisites…")
  let prerequisites = []
  try { prerequisites = await genPrerequisites(outline, transcript, tools, aiMode, model, note) } catch { /* leave empty */ }
  // "(e.g., Tableau, Power BI)" is the model guessing examples that were never
  // on screen: drop such asides, the guide only names what was shown or said
  prerequisites = (prerequisites || []).map((t) => String(t || "").replace(/\s*\((?:e\.?\s?g\.?|for example|such as|like)\b[^)]*\)/gi, "").trim()).filter(Boolean)

  if (shouldCancel()) return { ...empty, purpose, prerequisites, keyObservations }
  note("Writing summary…")
  let summary = ""
  try { summary = await genSummary(outline, transcript, tools, aiMode, model, note) } catch { /* leave blank */ }

  if (shouldCancel()) return { ...empty, purpose, prerequisites, keyObservations, summary }
  note("Building FAQ (retrieving answers)…")
  let faqs = []
  try { faqs = await genFAQ(outline, transcript, asked, transcriptChunks, aiMode, model, note) } catch { /* leave empty */ }

  if (shouldCancel()) return { ...empty, purpose, prerequisites, keyObservations, summary, faqs }
  note("Drawing flow diagram…")
  const mermaid = await genMermaid(outline, usable, aiMode, model, note)

  // names must come from the video (a made-up app name becomes "the app")
  const evidence = [(transcriptChunks || []).map((c) => c.text).join(" "), ...(docs || []).map((d) => [d.ocrText, d.text, JSON.stringify(d.step || {})].join(" ")), (tools || []).join(" ")].join(" ")
  return groundInsights({ purpose, prerequisites, keyObservations, summary, faqs, mermaid }, evidence)
}
