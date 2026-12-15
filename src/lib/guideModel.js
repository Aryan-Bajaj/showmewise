// One structure for every export (HTML, PDF, Word), modelled on a hand-written
// process manual: cover details, purpose, what you need, the process at a
// glance, then Part A, B, C… with numbered sub-steps (A1, A2…) and marked-up
// screenshots, a checklist and a quick reference. Every line comes from the
// annotated steps or the insights; nothing new is written here.

import { renderShot } from "./annotateImage"


// The steps put screen names and values in quotes ("Type 'ME23N' and press
// 'Enter'"). A printed manual shows them in bold without the quote marks:
// split a line into plain and bold runs. A quote only counts when it opens
// after a space and closes before one, so "don't" and "user's" stay text.
const BOLD_Q = /(^|[\s(/,])['‘"“]([^'’"”\n]{1,80}?)['’"”](?=$|[\s.,;:)!?/])/g
export function boldRuns(text) {
  const t = String(text ?? "")
  const out = []
  let last = 0
  for (const m of t.matchAll(BOLD_Q)) {
    const start = m.index + m[1].length
    if (start > last) out.push({ t: t.slice(last, start), b: false })
    out.push({ t: m[2], b: true })
    last = m.index + m[0].length
  }
  if (last < t.length) out.push({ t: t.slice(last), b: false })
  for (const r of out) if (!r.b) r.t = strayQuotes(r.t)
  return out.length ? out : [{ t, b: false }]
}
// A quote left without its partner ("scorecards Actuals 2023', Plan 2024" or
// "shown as 'Secondary Costs: +3,517") means nothing to a reader: it goes.
// Apostrophes inside or after a word stay: don't, user's, users' list.
const strayQuotes = (s) => s
  .replace(/(^|[\s(])['‘"“](?=[A-Za-z0-9+])(?![^'’"”\n]*['’"”](?=$|[\s.,;:)!?/]))/g, "$1")
  .replace(/(?<=\d|\b[A-Z][a-z]*[a-rt-z]|[a-z][A-Z]\w*)['’"”](?=$|[\s.,;:)!?/])/g, "")
export const plainText = (text) => boldRuns(text).map((r) => r.t).join("")

// Codes and numbers a reader types (ME23N, 400100, 2024) for the quick reference
const CODE = /\b(?=[A-Z0-9/_-]*\d)(?=[A-Z0-9/_-]*[A-Z])[A-Z0-9/_-]{3,14}\b|\b\d{4,10}\b/g

export function partLetter(i) {
  let s = "", n = i
  do { s = String.fromCharCode(65 + (n % 26)) + s; n = Math.floor(n / 26) - 1 } while (n >= 0)
  return s
}

const fmtTime = (secs) => {
  const s = Math.max(0, Math.round(secs || 0))
  return s >= 60 ? `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s` : `${s} s`
}

// "Access to the app: ask your admin" → { what, detail }
function splitNeed(item) {
  const t = (item || "").trim()
  const m = t.match(/^(.{3,60}?)\s*(?::|\s[-–—]\s)\s*(.+)$/)
  return m ? { what: m[1], detail: m[2] } : { what: t, detail: "" }
}

const clean = (t) => (t || "").replace(/^[-•*]\s*/, "").trim()

// System messages the screen showed (a status bar after Save or Execute, an
// error box): read off the part's own screen text, never written by the AI.
// A printed manual lists them with what they mean for the reader. A bare word
// ("Errors and Duplications", a folder or a column) is not a message: it has
// to read like one ("... is not open", "... was saved", "Error: ...").
const MSG = /^(?:error|warning|information|info)\s*[:-]|\b(not (?:open|possible|allowed|found|authori[sz]ed|available|maintained)|(?:is|are|was|already) (?:closed|locked|blocked)|cannot (?:be )?(?:post|save|change|create|delete|settle|process|open)\w*|(?:was|were|has been|have been) (?:saved|posted|created|changed|deleted|settled|released)|successfully|failed|no (?:data|values|entries) (?:found|selected|exist)|already exists?|does not exist)\b/i
const OK_MSG = /\b(saved|posted|created|changed|settled|released|successfully)\b/i
export function screenMessages(parts) {
  const seen = new Set()
  const out = []
  for (const p of parts) {
    for (const raw of String(p.doc?.ocrText || "").split(/\n+/)) {
      const t = raw.replace(/\s+/g, " ").trim()
      if (t.length < 14 || t.length > 140 || t.split(" ").length < 3 || !MSG.test(t)) continue
      if (!/[a-z]{3}/.test(t) || /[|{}<>]/.test(t)) continue // a real sentence, not a garbled read
      if (/\b(share this window|stop sharing|you.re (sharing|presenting)|is presenting|mute|unmute|camera|meeting)\b/i.test(t)) continue // the call tool, not the app
      const key = t.toLowerCase().replace(/[0-9]+/g, "#").replace(/[^a-z#]+/g, "")
      if (seen.has(key)) continue
      // the same message read twice, one word lost or changed ("this fixed asset" / "this asset;")
      const words = new Set(t.toLowerCase().match(/[a-z]{3,}/g) || [])
      if (out.some((m) => { const o = new Set(m.text.toLowerCase().match(/[a-z]{3,}/g) || []); let same = 0; for (const w of words) if (o.has(w)) same++; return same >= 0.8 * Math.max(words.size, o.size) })) continue
      seen.add(key)
      out.push({ part: p.letter, title: p.title, text: t, ok: OK_MSG.test(t) && !/\b(not|no|error|failed)\b/i.test(t) })
      if (out.length >= 12) return out
    }
  }
  return out
}

export function buildGuide(docs, meta = {}) {
  const ins = meta.insights || {}
  const tools = meta.tools || []
  const title = (meta.title && meta.title.trim()) || "Step-by-Step Guide"
  let steps = (docs || []).filter((d) => d.step || d.annotation)
  // nothing annotated yet (export straight after transcription): document the narration
  if (!steps.length) steps = (docs || []).filter((d) => d.text).map((d) => ({ ...d, annotation: d.text }))

  const parts = steps.map((d, i) => {
    const letter = partLetter(i)
    const actions = (d.step?.steps || []).map(clean).filter(Boolean)
    const marks = d.marks || actions.map(() => null)
    const shots = (d.shots || []).map((s, k) => ({ ...s, fig: 0, key: `${letter}-${k}` }))
    // Group the actions under the screenshot that shows them (A1 text, A2 text,
    // then the picture with markers 1 and 2), the way a manual reads.
    const groups = []
    let current = null
    actions.forEach((text, k) => {
      const n = marks[k]
      const shotIdx = n ? shots.findIndex((s) => s.callouts.some((c) => c.n === n)) : -1
      if (!current || (shotIdx >= 0 && shotIdx !== current.shotIdx && current.shotIdx >= 0)) {
        current = { shotIdx, subs: [] }; groups.push(current)
      } else if (shotIdx >= 0 && current.shotIdx < 0) current.shotIdx = shotIdx
      current.subs.push({ id: `${letter}${k + 1}`, n: k + 1, text, marked: !!n })
    })
    if (!groups.length && d.annotation) groups.push({ shotIdx: -1, subs: [{ id: `${letter}1`, n: 1, text: clean(d.annotation), marked: false }] })
    const entries = [...new Set(actions.flatMap((a) => [
      ...boldRuns(a).filter((r) => r.b).map((r) => r.t.trim()),
      ...(a.match(CODE) || []),
    ]).filter(Boolean))]
    return {
      letter,
      title: d.step?.title || `Step ${i + 1}`,
      label: d.label || "",
      timestamp: d.timestamp ?? 0,
      groups,
      shots,
      result: d.step?.result || "",
      tip: (d.step?.note || "").replace(/^[-\s]+/, ""),
      lowConfidence: !!d.lowConfidence,
      first: plainText(actions[0] || ""), // a card or table cell shows plain words, no quote marks
      entries,
      doc: d,
    }
  })

  // figure numbers in reading order
  // A screenshot shown once is not shown again: a later action on the same
  // screen points back to it ("see Figure 3") instead of repeating the picture.
  let fig = 0
  for (const p of parts) for (const g of p.groups) {
    if (g.shotIdx < 0) continue
    const s = p.shots[g.shotIdx]
    if (s.fig) {
      g.subs.forEach((sub) => { if (sub.marked) sub.text = `${sub.text.replace(/[.]+$/, "")} (see Figure ${s.fig}).` })
      g.shotIdx = -1
    } else s.fig = ++fig
  }

  const purpose = (ins.purpose || "").split(/\n\n+/).map((t) => t.trim()).filter(Boolean)
  const needs = (Array.isArray(ins.prerequisites) ? ins.prerequisites : []).map(splitNeed).filter((n) => n.what)
  if (tools.length && !needs.some((n) => /tool|app|system|software/i.test(n.what))) {
    needs.push({ what: tools.length > 1 ? "Apps used" : "App used", detail: tools.join(", ") })
  }
  const details = [
    ["Process", title],
    ...(tools.length ? [["App", tools.join(", ")]] : []),
    ["Steps", `${parts.length} parts, ${parts.reduce((n, p) => n + p.groups.reduce((m, g) => m + g.subs.length, 0), 0)} actions`],
    ...(meta.duration ? [["Recording", fmtTime(meta.duration)]] : []),
    ...(meta.company ? [["Team", meta.company]] : []),
    ["Created", new Date().toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" })],
    ["Made with", "ShowMeWise"],
  ]

  return {
    title,
    subtitle: purpose[0] ? purpose[0].split(/(?<=[.!?])\s/)[0] : "",
    company: meta.company || "",
    details,
    purpose,
    summary: (ins.summary || "").split(/\n\n+/).map((t) => t.trim()).filter(Boolean),
    needs,
    parts,
    checklist: parts.map((p) => ({ part: p.letter, text: p.result ? `${p.title}: ${plainText(p.result)}` : p.title })),
    quickRef: parts.map((p) => ({ part: p.letter, title: p.title, entries: p.entries.join(", ") })),
    messages: screenMessages(parts),
    observations: Array.isArray(ins.keyObservations) ? ins.keyObservations.filter(Boolean) : [],
    faqs: Array.isArray(ins.faqs) ? ins.faqs.filter((f) => f?.q && f?.a) : [],
    flowImage: meta.flowImage || null,
    figures: fig,
  }
}

// Burn the markers into every screenshot once (shared by all exports).
export async function renderGuideShots(guide, opts) {
  for (const p of guide.parts) {
    for (const s of p.shots) {
      if (s.rendered || !s.image) continue
      try { s.rendered = await renderShot(s.image, s.callouts, opts) } catch { s.rendered = null }
    }
  }
  return guide
}

// Caption for a figure: the actions it shows.
export function figureCaption(part, shot) {
  const ns = shot.callouts.map((c) => c.n)
  const subs = part.groups.flatMap((g) => g.subs).filter((s) => ns.includes(s.n))
  const what = subs.map((s) => plainText(s.text).replace(/\s*\(see Figure \d+\)/, "").replace(/[.]+$/, "")).join(", then ")
  return `Figure ${shot.fig}: ${what.length > 110 ? what.slice(0, 108).trimEnd() + "…" : what}`
}
