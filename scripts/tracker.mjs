#!/usr/bin/env node
// tracker.mjs — deterministic CLI over tracker-MASTER.json (single source of truth).
// No LLM needed. Run from the repo root:  node scripts/tracker.mjs <command> [...]
//
// Commands:
//   validate                      parse-check the JSON, report entry count
//   list [--stage X]              compact table (company | role | stage | applied | followup)
//   add --company C --role R --link L --location LOC --source S --stage ST
//       [--cv PATH] [--applied YYYY-MM-DD|today] [--followup YYYY-MM-DD|auto] [--notes "..."]
//   set --company C [--role R] [--stage ST] [--applied D|today] [--followup D|auto|clear]
//       [--match-link URL] [--cv PATH] [--link URL] [--note "text appended to notes"]
//   remove --company C [--role R] [--force]   delete an entry (--force needed past Applied)
//   note --company C [--role R] --append "text"
//   exclude                       all tracked company names, one per line (for sweep prompts)
//   followups                     Applied-stage entries whose followup date is today or past
//   stats                         counts by stage + applications in the last 7 days
//
// Matching: --company is a case-insensitive substring. If it matches >1 entry, add --role
// (also substring) to disambiguate; otherwise the command aborts and lists the matches.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FILE = path.join(ROOT, "tracker-MASTER.json");
const STAGES = ["Lead", "Shortlist", "Applied", "Interview", "Offer", "Rejected"];

function die(msg) { console.error("ERROR: " + msg); process.exit(1); }

function load() {
  let raw;
  try { raw = fs.readFileSync(FILE, "utf8"); } catch { die(`cannot read ${FILE}`); }
  try { return JSON.parse(raw); } catch (e) { die(`tracker-MASTER.json is not valid JSON: ${e.message}`); }
}

function save(apps) {
  // one entry per line, matching the file's historical style (keeps diffs reviewable)
  const body = apps.map(a => "  " + JSON.stringify(a)).join(",\n");
  fs.writeFileSync(FILE, "[\n" + body + "\n]\n", "utf8");
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) { out[key] = true; }
      else { out[key] = next; i++; }
    } else out._.push(a);
  }
  return out;
}

function today() { return new Date().toISOString().slice(0, 10); }
function plusDays(dateStr, n) {
  const d = new Date(dateStr + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function resolveDate(v, base) {
  if (v === "today") return today();
  if (v === "auto") return plusDays(base || today(), 7);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) die(`bad date "${v}" (want YYYY-MM-DD, "today", or "auto")`);
  return v;
}

function findOne(apps, company, role, matchLink) {
  const c = company.toLowerCase();
  if (matchLink !== undefined && (typeof matchLink !== 'string' || typeof role !== 'string')) die('--match-link requires an exact company, role and URL');
  let hits = matchLink !== undefined
    ? apps.filter(a => a.company === company && a.role === role && a.link === matchLink)
    : apps.filter(a => a.company.toLowerCase().includes(c));
  if (role && matchLink === undefined) { const r = role.toLowerCase(); hits = hits.filter(a => (a.role || "").toLowerCase().includes(r)); }
  if (hits.length === 0) die(`no entry matches company~"${company}"${role ? ` role~"${role}"` : ""}`);
  if (hits.length > 1) {
    console.error("Ambiguous — matches:");
    hits.forEach(a => console.error(`  - ${a.company} | ${a.role}`));
    die("add --role to disambiguate");
  }
  return hits[0];
}

// Normalize a company name for the one-application-per-company rule. A parenthetical suffix
// can be a team or requisition qualifier: "Example Workshop (Research)" === "Example Workshop".
function companyKey(name) {
  return name.toLowerCase().replace(/\s*\([^)]*\)\s*/g, " ").replace(/\s+/g, " ").trim();
}

function checkStage(s) {
  if (!STAGES.includes(s)) die(`stage must be one of: ${STAGES.join(", ")}`);
  return s;
}

const argv = parseArgs(process.argv.slice(2));
const cmd = argv._[0];
const apps = load();

switch (cmd) {
  case "validate": {
    // Errors break the boot chain (exit 1). Warnings are things a human should look at
    // but that must not stop a session from starting.
    const errors = [], warns = [];
    const label = e => `${e.company} | ${e.role}`;
    const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(v);

    for (const e of apps) {
      if (!STAGES.includes(e.stage)) errors.push(`nonstandard stage "${e.stage}" on ${label(e)}`);
      for (const f of ["company", "role", "link", "location", "source", "stage"])
        if (!e[f]) warns.push(`${label(e)} is missing "${f}"`);
      if (e.applied && !isDate(e.applied)) errors.push(`bad applied date "${e.applied}" on ${label(e)}`);
      if (e.followup && !isDate(e.followup)) errors.push(`bad followup date "${e.followup}" on ${label(e)}`);
      if (e.applied && e.followup && e.followup < e.applied)
        errors.push(`followup precedes applied on ${label(e)}`);
      // Stage and dates must agree: you cannot have applied before you applied.
      if (["Lead", "Shortlist"].includes(e.stage) && e.applied)
        warns.push(`${label(e)} is ${e.stage} but carries applied=${e.applied}`);
      if (["Applied", "Interview", "Offer"].includes(e.stage) && !e.applied)
        warns.push(`${label(e)} is ${e.stage} but has no applied date`);
      if (e.stage === "Rejected" && e.followup)
        warns.push(`${label(e)} is Rejected but still has followup=${e.followup}`);
      if (e.stage === "Applied" && !e.followup)
        warns.push(`${label(e)} is Applied with no followup date`);
      if (e.cv && !fs.existsSync(path.resolve(ROOT, e.cv)))
        warns.push(`${label(e)} points at a CV that does not exist: ${e.cv}`);
    }

    // One application per company, ever. Exact-match dedupe in `add` misses the two ways
    // the same employer shows up twice: a second req later, and a "Company (Brand)" suffix.
    const groups = new Map();
    for (const e of apps) {
      const key = companyKey(e.company);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(e);
    }
    for (const [key, group] of groups) {
      if (group.length < 2) continue;
      const applied = group.filter(e => ["Applied", "Interview", "Offer", "Rejected"].includes(e.stage));
      const line = group.map(e => `${e.company} [${e.stage}${e.applied ? " " + e.applied : ""}]`).join(" + ");
      if (applied.length > 1) warns.push(`ONE-APP-PER-COMPANY: "${key}" has ${applied.length} applications — ${line}`);
      else warns.push(`duplicate company "${key}" — ${line}`);
    }

    for (const w of warns) console.log(`WARN: ${w}`);
    for (const e of errors) console.log(`ERROR: ${e}`);
    console.log(`${errors.length ? "FAILED" : "OK"}: ${apps.length} entries, all parseable. ` +
                `${errors.length} error(s), ${warns.length} warning(s).`);
    if (errors.length) process.exit(1);
    break;
  }
  case "list": {
    const rows = apps.filter(a => !argv.stage || a.stage === argv.stage);
    for (const a of rows)
      console.log([a.company, a.role, a.stage, a.applied || "-", a.followup || "-"].join(" | "));
    console.log(`(${rows.length} entries)`);
    break;
  }
  case "add": {
    for (const req of ["company", "role", "link", "location", "source", "stage"])
      if (typeof argv[req] !== "string") die(`--${req} is required`);
    checkStage(argv.stage);
    const dup = apps.find(a => companyKey(a.company) === companyKey(argv.company));
    if (dup && !argv.force)
      die(`"${dup.company}" already tracked (stage ${dup.stage}). One-application-per-company rule — use --force only if this is a deliberate watch/meta entry.`);
    const e = { company: argv.company, role: argv.role, link: argv.link, location: argv.location, source: argv.source, stage: argv.stage };
    if (argv.cv) e.cv = argv.cv;
    if (argv.applied) e.applied = resolveDate(argv.applied);
    if (argv.followup) e.followup = resolveDate(argv.followup, e.applied);
    e.notes = typeof argv.notes === "string" ? argv.notes : "";
    apps.push(e); save(apps);
    console.log(`Added: ${e.company} | ${e.role} | ${e.stage}`);
    break;
  }
  case "set": {
    if (typeof argv.company !== "string") die("--company is required");
    const e = findOne(apps, argv.company, argv.role, argv['match-link']);
    if (argv.stage) e.stage = checkStage(argv.stage);
    if (argv.applied) e.applied = resolveDate(argv.applied);
    if (argv.followup === "clear") delete e.followup;
    else if (argv.followup) e.followup = resolveDate(argv.followup, e.applied);
    if (argv.cv) e.cv = argv.cv;
    if (argv.link) e.link = argv.link;
    if (typeof argv.note === "string") e.notes = (e.notes ? e.notes + " " : "") + argv.note;
    if (e.stage === "Rejected") delete e.followup;           // no follow-ups on closed threads
    save(apps);
    console.log(`Updated: ${e.company} | ${e.role} -> ${e.stage}${e.followup ? ` (followup ${e.followup})` : ""}`);
    break;
  }
  case "remove": {
    if (typeof argv.company !== "string") die("--company is required");
    const e = findOne(apps, argv.company, argv.role);
    if (["Applied", "Interview", "Offer", "Rejected"].includes(e.stage) && !argv.force)
      die(`"${e.company}" is at stage ${e.stage} — removing it would erase an application from the record ` +
          `and break the one-application-per-company guarantee. Use --force if you are certain.`);
    apps.splice(apps.indexOf(e), 1); save(apps);
    console.log(`Removed: ${e.company} | ${e.role}`);
    break;
  }
  case "note": {
    if (typeof argv.company !== "string" || typeof argv.append !== "string") die("--company and --append are required");
    const e = findOne(apps, argv.company, argv.role);
    e.notes = (e.notes ? e.notes + " " : "") + argv.append;
    save(apps);
    console.log(`Note appended to ${e.company}.`);
    break;
  }
  case "exclude": {
    const names = [...new Set(apps.map(a => a.company))];
    names.forEach(n => console.log(n));
    break;
  }
  case "followups": {
    const t = today();
    const due = apps.filter(a => a.stage === "Applied" && a.followup && a.followup <= t);
    if (!due.length) { console.log("No follow-ups due."); break; }
    for (const a of due) console.log(`${a.followup} | ${a.company} | ${a.role} | ${a.link}`);
    break;
  }
  case "stats": {
    const byStage = {};
    for (const a of apps) byStage[a.stage] = (byStage[a.stage] || 0) + 1;
    console.log("By stage: " + Object.entries(byStage).map(([k, v]) => `${k}=${v}`).join("  "));
    const weekAgo = plusDays(today(), -7);
    const recent = apps.filter(a => a.applied && a.applied > weekAgo);
    console.log(`Applied in the last 7 days: ${recent.length}` + (recent.length ? ` (${recent.map(a => a.company).join(", ")})` : ""));
    break;
  }
  default:
    die(`unknown command "${cmd || ""}". Commands: validate, list, add, set, remove, note, exclude, followups, stats`);
}
