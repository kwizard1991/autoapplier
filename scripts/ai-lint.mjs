#!/usr/bin/env node
// ai-lint.mjs — deterministic first-pass "Anti-Turing" linter for outward documents.
// Catches mechanical AI tells + the template-reuse catastrophe (wrong company name).
// It cannot judge voice — that's skills/anti-ai-check.md's job. This runs first, cheap, always.
//
// Usage:  node scripts/ai-lint.mjs <file.html|txt|md> [--company "Target Co"]
//   --company: verifies the target's name appears AND that no OTHER tracked company
//              name from tracker-MASTER.json appears (catches copy-paste reuse).
// Exit code 1 if any HIGH finding; 0 otherwise.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const file = args[0];
if (!file) { console.error("usage: node scripts/ai-lint.mjs <file> [--company NAME]"); process.exit(2); }
const companyIdx = args.indexOf("--company");
const targetCompany = companyIdx > -1 ? args[companyIdx + 1] : null;

let raw = fs.readFileSync(file, "utf8");
if (/\.html?$/i.test(file)) {
  raw = raw.replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<script[\s\S]*?<\/script>/gi, "")
           .replace(/<[^>]+>/g, " ")
           .replace(/&amp;/g, "&").replace(/&ndash;|&mdash;/g, "—").replace(/&middot;/g, "·")
           .replace(/&[a-z]+;/g, " ");
}
const text = raw.replace(/[ \t]+/g, " ").trim();
const words = text.split(/\s+/).filter(Boolean);
const findings = [];
const add = (severity, rule, detail) => findings.push({ severity, rule, detail });

// ── 1. Banned / flag phrases ────────────────────────────────────────────────
const HIGH_PHRASES = [
  /\bdelve\b/i, /\bnot (just|only|merely)\b[^.!?]{0,80}\bbut\b/i, /\bisn'?t just\b/i,
  /\bmore than just\b/i, /\bperfect fit\b/i, /\baligns? (perfectly|well|with my)\b/i,
  /\bI am (excited|thrilled) to apply\b/i, /\bproven track record\b/i, /\bresonates? with me\b/i,
  /\bgame.?changer\b/i, /\bin today'?s (fast-paced|rapidly|ever-)/i, /\bAs a (seasoned|passionate|dedicated)\b/i,
  /\bunique blend of\b/i, /\bI'?d welcome the (chance|opportunity)\b/i,
];
const MED_PHRASES = [
  /\bleverage[sd]?\b/i, /\bseamless(ly)?\b/i, /\brobust\b/i, /\bcutting.?edge\b/i,
  /\bpassionate\b/i, /\bjourney\b/i, /\bempower(s|ing|ed)?\b/i, /\belevate\b/i, /\bunlock(s|ing)?\b/i,
  /\bhoned\b/i, /\bFurthermore\b/, /\bMoreover\b/, /\bIn conclusion\b/i, /\bFirstly\b/i,
  /\bstate.of.the.art\b/i, /\bdeep(ly)? (expertise|passion)\b/i, /\bspearheaded\b/i,
];
for (const re of HIGH_PHRASES) { const m = text.match(re); if (m) add("HIGH", "banned-phrase", `"${m[0]}"`); }
for (const re of MED_PHRASES) { const m = text.match(re); if (m) add("MED", "flag-phrase", `"${m[0]}"`); }

// ── 2. Em-dash density ──────────────────────────────────────────────────────
// Strip legitimate range dashes first (date and number ranges on CVs are formatting, not prose tells):
// "Nov 2022 – Jul 2025", "2013–2014", "2–8", "77–94.3k". Only PROSE dashes should count.
const prose = text
  .replace(/\b\d{4}\s*[—–]\s*(?:\d{4}|Present|Current)\b/gi, " ")
  .replace(/\b[A-Z][a-z]{2}\.?\s*\d{4}\s*[—–]\s*(?:[A-Z][a-z]{2}\.?\s*\d{4}|Present|Current)\b/g, " ")
  .replace(/\b[\d.,]+\s*[—–]\s*[\d.,]+\s*[kK%]?\b/g, " ");
const dashes = (prose.match(/—|–| -- /g) || []).length;
const per100 = words.length ? (dashes / words.length) * 100 : 0;
if (dashes > 1 && per100 > 0.8) add(per100 > 1.5 ? "HIGH" : "MED", "em-dash-density", `${dashes} dashes in ${words.length} words (${per100.toFixed(2)}/100w; budget: 1 per document)`);

// ── 3. Rhetorical triads ("X, Y, and Z") ────────────────────────────────────
const triads = (text.match(/\b[\w'-]+, [\w'-]+, and [\w'-]+\b/g) || []).length;
if (triads >= 3) add("MED", "triad-overload", `${triads} "X, Y, and Z" patterns (max ~1 per doc)`);

// ── 4. Sentence rhythm ──────────────────────────────────────────────────────
const sentences = text.split(/(?<=[.!?])\s+(?=[A-ZÀ-Ü])/).map(s => s.split(/\s+/).length).filter(n => n > 2);
if (sentences.length >= 6) {
  const mean = sentences.reduce((a, b) => a + b, 0) / sentences.length;
  const sd = Math.sqrt(sentences.map(n => (n - mean) ** 2).reduce((a, b) => a + b, 0) / sentences.length);
  if (sd / mean < 0.35) add("MED", "uniform-rhythm", `sentence lengths too even (mean ${mean.toFixed(1)}w, cv ${(sd / mean).toFixed(2)}; vary them)`);
}

// ── 5. Anaphora (3+ consecutive sentences opening with the same word) ───────
const openers = text.split(/(?<=[.!?])\s+/).map(s => (s.match(/^[A-Za-z']+/) || [""])[0].toLowerCase()).filter(Boolean);
for (let i = 0; i + 2 < openers.length; i++)
  if (openers[i] && openers[i] === openers[i + 1] && openers[i] === openers[i + 2]) {
    add("MED", "anaphora", `3+ consecutive sentences start with "${openers[i]}"`); break;
  }

// ── 6. Contractions (cover-letter-length prose with none reads machine-formal)
if (words.length > 150 && !/\b(I'm|I've|I'd|don't|doesn't|isn't|it's|that's|can't|won't|there's|wasn't|didn't)\b/i.test(text))
  add("MED", "no-contractions", "no contractions in >150 words (fine for a CV, stiff for a letter)");

// ── 7. Company-name checks (template-reuse catastrophe guard) ───────────────
if (targetCompany) {
  if (!new RegExp(targetCompany.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i").test(text))
    add("MED", "company-missing", `target company "${targetCompany}" never named (fine for a CV, wrong for a letter)`);
  try {
    const apps = JSON.parse(fs.readFileSync(path.join(ROOT, "tracker-MASTER.json"), "utf8"));
    for (const a of apps) {
      const name = a.company;
      if (name.toLowerCase() === targetCompany.toLowerCase()) continue;
      if (name.length < 4) continue; // avoid false hits on tiny names
      if (new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text))
        add("HIGH", "wrong-company", `mentions OTHER tracked company "${name}" — template reuse?`);
    }
  } catch { /* tracker unreadable: skip */ }
}

// ── Report ──────────────────────────────────────────────────────────────────
if (!findings.length) { console.log(`PASS: ${path.basename(file)} — no mechanical tells (${words.length} words). Voice check still required.`); process.exit(0); }
findings.sort((a, b) => (a.severity === "HIGH" ? -1 : 1) - (b.severity === "HIGH" ? -1 : 1));
for (const f of findings) console.log(`${f.severity.padEnd(4)} ${f.rule}: ${f.detail}`);
const highs = findings.filter(f => f.severity === "HIGH").length;
console.log(`${highs ? "FAIL" : "PASS-WITH-FLAGS"}: ${highs} high, ${findings.length - highs} medium. Fix HIGHs by simplifying, not by adding flourish.`);
process.exit(highs ? 1 : 0);
