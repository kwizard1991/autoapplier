"""Reusable job discovery and source diagnostics. See docs/search.md."""
import argparse, json, logging, math, re, sys
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

try: sys.stdout.reconfigure(encoding="utf-8")
except Exception: pass
ROOT = Path(__file__).resolve().parent.parent

GROUPS = {
    "leadership":           ["Head of AI", "Head of Data Science", "Director of AI", "Head of Machine Learning", "Head of Data"],
    "leadership_em":        ["Engineering Manager AI", "Engineering Manager Machine Learning", "Team Lead Data Science", "AI Lead"],
    "ic_llm":               ["AI Engineer", "LLM Engineer", "GenAI Engineer", "Applied AI Engineer", "Forward Deployed Engineer"],
    "founder_track":        ["Founder in Residence", "Entrepreneur in Residence", "Founding Engineer", "Founding AI Engineer"],
    "practice_builder":     ["Head of AI Practice", "Head of AI Lab", "AI Solutions Lead", "Principal Consultant AI"],
    "growth_ds":            ["Lead Data Scientist", "Principal Data Scientist"],
    "data_pm":              ["AI Product Manager", "Data Product Manager"],
    "risk_fraud":           ["Head of Risk Analytics", "Head of Fraud Analytics", "Head of Credit Risk", "Lead Data Scientist Risk"],
    "decision_science":     ["Head of Decision Science", "Decision Science Manager", "Lead Decision Scientist"],
    "personalization":      ["Head of Personalization", "Recommender Systems Manager", "Head of Search and Recommendations"],
    "analytics_bi":         ["Head of Analytics", "Head of Data and Analytics", "Head of Business Intelligence", "Analytics Manager"],
    "experimentation":      ["Head of Experimentation", "Head of Growth Analytics"],
    "ai_governance":        ["Head of AI Governance", "Responsible AI Lead", "AI Risk and Compliance Manager"],
    "solutions_fde":        ["AI Solutions Architect", "Head of AI Solutions", "Solutions Engineering Manager"],
    "commercial_analytics": ["Head of Pricing Analytics", "Commercial Analytics Manager"],
    "ml_platform":          ["Head of ML Platform", "ML Engineering Manager", "Head of MLOps"],
    "multimodal":           ["Computer Vision Lead", "Speech AI Lead", "Multimodal AI Lead"],
    "startup_exec":         ["CTO", "VP Engineering", "VP Data", "Head of Engineering"],
}

NEGATIVE_TITLE = re.compile(
    r"\b(werkstudent|praktikum|praktikant|ausbildung|duales|intern|internship|junior|trainee|apprentice|studentische)\b",
    re.I)
GERMAN_HINT = re.compile(r"\b(deutschkenntnisse|fließend deutsch|fluent german|german required|deutsch als muttersprache)\b", re.I)


def clean(value):
    """Turn missing pandas/numpy scalars into None without making NaN truthy."""
    if value is None:
        return None
    try:
        if value != value:
            return None
    except (TypeError, ValueError):  # pandas.NA has no boolean value
        return None
    if hasattr(value, "item"):
        value = value.item()
    return value


def text_value(value):
    value = clean(value)
    return "" if value is None else str(value).strip()


def number_value(value):
    value = clean(value)
    if value is None:
        return None
    try:
        number = float(value)
        return number if math.isfinite(number) else None
    except (TypeError, ValueError):
        return None


def remote_value(value):
    value = clean(value)
    if value is None:
        return None
    if isinstance(value, bool):
        return value
    token = str(value).strip().lower()
    if token in ("true", "1"):
        return True
    if token in ("false", "0"):
        return False
    return None


class Diagnostics(logging.Handler):
    """JobSpy sometimes logs a blocked request and returns an empty DataFrame."""
    def __init__(self):
        super().__init__(logging.INFO)
        self.records = []

    def emit(self, record):
        message = record.getMessage()[:500]
        if record.levelno >= logging.WARNING or self.failure_message(message):
            self.records.append({"level": record.levelname, "message": message})

    @staticmethod
    def failure_message(message):
        return bool(re.search(r"\b(?:HTTP(?: status)?|status(?:\s+code)?)\s*[:=]?\s*[45]\d\d\b|"
                              r"\b(403|429|captcha|blocked|unavailable|failed)\b|rate.?limit", message, re.I))

    def failed(self):
        return any(r["level"] in ("ERROR", "CRITICAL") or
                   self.failure_message(r["message"])
                   for r in self.records)


def salary_label(candidate):
    low, high = candidate["salary_min"], candidate["salary_max"]
    if low is None and high is None:
        return "no band"
    amount = f"{low:.0f}" if low is not None else "?"
    amount += f"-{high:.0f}" if high is not None else "-?"
    return f"{amount} {candidate['currency']} / {candidate['salary_interval'] or 'period unknown'}"


LEGAL_SUFFIX = re.compile(r"\b(gmbh|ag|se|inc|ltd|llc|bv|nv|oy|ab|plc|co|corp|holding|group|labs?)\b", re.I)


def company_key(name: str) -> str:
    """Normalize legal suffixes and brand qualifiers for duplicate matching."""
    s = re.sub(r"\s*\([^)]*\)\s*", " ", (name or "").lower())
    s = LEGAL_SUFFIX.sub(" ", s)
    return re.sub(r"[^a-z0-9 ]", " ", s).strip().replace("  ", " ")


def dupe_status(company: str, excluded: set) -> str:
    """'exact' -> drop. 'possible' -> KEEP but flag for a human.
    Never silently drop on a fuzzy match: a false exclusion hides a legitimate company forever and
    is invisible, whereas a flagged possible-duplicate costs one manual check."""
    k = company_key(company)
    if not k:
        return "none"
    if k in excluded:
        return "exact"
    kt = k.split()
    for e in excluded:
        et = e.split()
        if not et or not kt:
            continue
        n = min(len(et), len(kt))
        if et[:n] == kt[:n]:
            return "possible"
    return "none"


COMPANY_LEVEL_REASON = re.compile(
    r"\b(hours?|grind|overtime|9.?to.?5|agency|recruit(?:er|ers|ing|ment)|staffing|intermediar\w*|"
    r"body.?leas\w*|outsourc\w*|consultanc\w*|contingent|skipped|company-level|culture|glassdoor|"
    r"kununu|toxic|unless owner reopens|owner.s call|do not re-apply|applied \d{4}|contract(?:or|ors|ing)?|"
    r"freelanc\w*|marketplace|sentiment|extreme ownership|tracked|one application per company|brands?|"
    r"subsidiar\w*|part of|ask.?owner|defen[cs]e|armed forces|counter.?uas|military|weapon\w*)\b", re.I)
FORCE_COMPANY = set()  # Optional operator-maintained company policy, empty by default.
SENIORITY = {"senior", "lead", "head", "staff", "principal", "director", "junior", "chief", "vp"}
SENIOR_ALIAS = {"sr": "senior", "jr": "junior"}
ROLE_LEVEL_REASON = re.compile(
    r"\b(stale|first.?publish\w*|published|posted|repost\w*|old|older|closed|filled|dead|404|expired|"
    r"no longer|not found|gone|german|location|outside|on-?site|relocat\w*|remote|junior|seniority|"
    r"too senior|director\+?|vp|span|managers? of managers|off-profile|off profile|robotics|hardware|"
    r"computer vision|frontend|sales|pre-?sales|phd|clearance|years|yrs|level)\b|deutsch", re.I)
ROLE_NOISE = {"m", "w", "d", "f", "x", "gn", "mfd", "mwd", "fmd", "mfx", "all", "genders", "gender", "hybrid", "remote"}


def role_words(title: str) -> set:
    """Content words of a job title, without gender tags or work-mode words. "Sr" counts as "senior"
    and "vice president" as "vp". A seniority word inside parentheses ("(Senior) AI Engineer") is
    optional and kept with a leading "~"; everything else inside parentheses is dropped."""
    t = (title or "").lower().replace("vice president", "vp")
    norm = lambda ws: {SENIOR_ALIAS.get(w, w) for w in ws}
    optional = {"~" + w for inner in re.findall(r"\(([^)]*)\)", t)
                for w in norm(re.findall(r"[a-z]+", inner)) if w in SENIORITY}
    words = norm(re.findall(r"[a-z]+", re.sub(r"\([^)]*\)", " ", t)))
    return (words - {"of", "and", "the", "for", "a", "in", "to", "at", "on"} - ROLE_NOISE) | optional


def same_role(dead: set, title: set) -> bool:
    """The same role listed again: identical title words, in any order and with any punctuation.
    Not a fuzzy overlap. A city, segment or seniority word makes a different role ("..., Munich" vs
    "..., Berlin" are separate requisitions; "AI Engineer" vs "Senior AI Engineer" are different
    levels). An optional "(Senior)" matches with or without "Senior". When unsure, the role is
    kept and flagged, never silently dropped."""
    def parts(ws):
        optional = {w[1:] for w in ws if w.startswith("~")}
        level = {w for w in ws if w in SENIORITY}
        core = {w for w in ws if not w.startswith("~") and w not in SENIORITY}
        return core, level, optional
    d_core, d_level, d_opt = parts(dead)
    t_core, t_level, t_opt = parts(title)
    if not d_core or d_core != t_core:
        return False
    return d_level <= t_level | t_opt and t_level <= d_level | d_opt


def load_excluded():
    """Company-level exclusions (every tracked company: one application per company, plus
    company-level dead-leads lines) and role-level dead leads {company_key: [(role words, reason)]}."""
    keys, labels, dead_roles = set(), {}, {}
    tracker = ROOT / "tracker-MASTER.json"
    if tracker.exists():
        for e in json.loads(tracker.read_text(encoding="utf-8")):
            k = company_key(e.get("company", ""))
            if k:
                keys.add(k); labels[k] = f'tracked ({e.get("stage")})'
    ledgers = [ROOT / "state" / "dead-leads.md"] + sorted((ROOT / "state").glob("dead-postings-*.md"))
    for ledger in ledgers:
        if not ledger.exists():
            continue
        for line in ledger.read_text(encoding="utf-8").splitlines():
            if not (line.startswith("- ") and "|" in line):
                continue
            parts = [p.strip() for p in line[2:].split("|")]
            if len(parts) < 2 or parts[1].lower() == "company":
                continue
            role = parts[2] if len(parts) > 2 else ""
            reason = " | ".join(parts[4:]) if len(parts) > 4 else ""
            role_level = bool(role) and bool(reason) and not COMPANY_LEVEL_REASON.search(reason) \
                and bool(ROLE_LEVEL_REASON.search(reason)) and company_key(parts[1]) not in FORCE_COMPANY
            names = [n for n in re.split(r"\s+/\s+", parts[1]) if n] if " / " in parts[1] else [parts[1]]
            for name in names:
                k = company_key(name)
                if not k or k in keys:
                    continue
                if role_level:
                    dead_roles.setdefault(k, []).append((role_words(role), reason[:160]))
                else:
                    keys.add(k); labels[k] = "dead-leads ledger (company-level)"
    for k in list(dead_roles):
        if k in FORCE_COMPANY or dupe_status(k, keys) != "none":
            del dead_roles[k]
            if k not in keys:
                keys.add(k); labels[k] = "dead-leads ledger (company-level: collides with tracked/blocked name)"
    return keys, labels, dead_roles


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--group", action="append", default=[], help="title group (repeatable); see --list-groups")
    p.add_argument("--title", action="append", default=[], help="free-text title (repeatable)")
    p.add_argument("--location", default="Berlin, Germany")
    p.add_argument("--sites", default="indeed", help="indeed,google,linkedin,glassdoor; Google is currently unavailable upstream; LinkedIn may block")
    p.add_argument("--results", type=int, default=25, help="results wanted per title per site")
    p.add_argument("--hours-old", type=int, default=336, help="max posting age in hours (default 14 days)")
    p.add_argument("--country", default="Germany")
    p.add_argument("--list-groups", action="store_true")
    a = p.parse_args()

    if a.list_groups:
        for g, t in GROUPS.items():
            print(f"{g:22} {', '.join(t)}")
        return 0

    titles = list(a.title)
    for g in a.group:
        if g not in GROUPS:
            print(f"ERROR: unknown group '{g}'. Run --list-groups.", file=sys.stderr); return 2
        titles += GROUPS[g]
    if not titles:
        print("ERROR: pass --group and/or --title (or --list-groups).", file=sys.stderr); return 2

    sites = list(dict.fromkeys(s.strip().lower() for s in a.sites.split(",") if s.strip()))
    if not sites or any(s not in {"indeed", "google", "linkedin", "glassdoor"} for s in sites):
        p.error("--sites must contain indeed, google, linkedin and/or glassdoor")
    if a.results <= 0 or a.hours_old <= 0:
        p.error("--results and --hours-old must be positive")
    titles = list(dict.fromkeys(titles))
    from jobspy import scrape_jobs
    excluded, _, dead_roles = load_excluded()
    loggers = [logger for name, logger in logging.Logger.manager.loggerDict.items()
               if name.startswith("JobSpy:") and isinstance(logger, logging.Logger)]
    loggers.append(logging.getLogger())
    if "google" in sites:
        print("WARNING: JobSpy currently documents Google Jobs as unavailable; this is an explicit probe.", file=sys.stderr)

    kept, dropped = [], {"excluded": 0, "dead_role": 0, "junior": 0, "offtitle": 0, "dupe": 0, "invalid": 0}
    queries = []
    seen = set()
    STOP = {"of", "and", "the", "for", "a", "in", "to", "at", "on"}
    def words(s):
        return set(w.lower() for w in re.findall(r"[A-Za-z]+", s)) - STOP
    tokens = [words(t) for t in titles]

    for t in titles:
        for site in sites:
            diagnostic = Diagnostics()
            for logger in loggers:
                logger.addHandler(diagnostic)
            query = {"site": site, "search": t, "status": "ok", "raw_results": 0}
            rows = []
            try:
                params = dict(site_name=[site], search_term=t, location=a.location,
                              results_wanted=a.results, hours_old=a.hours_old,
                              country_indeed=a.country, verbose=2)
                if site == "google":
                    params["google_search_term"] = f'"{t}" jobs in {a.location}'
                df = scrape_jobs(**params)
                rows = list(df.iterrows())
                query["raw_results"] = len(rows)
                query["status"] = "error" if diagnostic.failed() else ("ok" if rows else "empty_unverified")
            except Exception as ex:
                query.update(status="error", error=f"{type(ex).__name__}: {str(ex)[:300]}")
            finally:
                for logger in loggers:
                    logger.removeHandler(diagnostic)
            query["diagnostics"] = diagnostic.records
            queries.append(query)
            print(f"  {site}: {t} -> {query['status']} ({query['raw_results']} raw)")
            if query["status"] == "error":
                print(f"  ! {site}: {query.get('error') or diagnostic.records}", file=sys.stderr)
            for _, r in rows:
                title, company = text_value(r.get("title")), text_value(r.get("company"))
                url = text_value(r.get("job_url"))
                if not title or not company or not re.match(r"^https?://[^/\s]+", url):
                    dropped["invalid"] += 1; continue
                if url in seen:
                    dropped["dupe"] += 1; continue
                seen.add(url)
                if NEGATIVE_TITLE.search(title):
                    dropped["junior"] += 1; continue
                dstat = dupe_status(company, excluded)
                if dstat == "exact":
                    dropped["excluded"] += 1; continue
                tl = words(title)
                if not any(tok and tok <= tl for tok in tokens):
                    dropped["offtitle"] += 1; continue
                ck, tw = company_key(company), role_words(title)
                earlier = dead_roles.get(ck, [])
                if any(same_role(dw, tw) for dw, _ in earlier):
                    dropped["dead_role"] += 1; continue
                kept.append({
                    "title": title, "company": company, "location": text_value(r.get("location")),
                    "date_posted": text_value(r.get("date_posted")), "site": site,
                    "url": url, "is_remote": remote_value(r.get("is_remote")),
                    "salary_min": number_value(r.get("min_amount")),
                    "salary_max": number_value(r.get("max_amount")),
                    "currency": text_value(r.get("currency")), "job_level": text_value(r.get("job_level")),
                    "salary_interval": text_value(r.get("interval")),
                    "salary_source": text_value(r.get("salary_source")),
                    "german_flag": bool(GERMAN_HINT.search(title)),
                    "dupe_warning": dstat == "possible",
                    "dead_other_role": "; ".join(r for _, r in earlier)[:300] if earlier else "",
                    "matched_search": t,
                })

    kept.sort(key=lambda x: x["date_posted"], reverse=True)
    fetched_at = datetime.now(timezone.utc)
    run_id = f"{fetched_at.strftime('%Y-%m-%dT%H%M%S%fZ')}-{uuid4().hex[:8]}"
    out = ROOT / "state" / f"jobspy-{run_id}.json"
    out.parent.mkdir(exist_ok=True)
    out.write_text(json.dumps(kept, indent=1, ensure_ascii=False, allow_nan=False), encoding="utf-8")
    report = out.with_suffix(".run.json")
    failed = sum(q["status"] == "error" for q in queries)
    report.write_text(json.dumps({"fetched_at": fetched_at.isoformat(), "location": a.location,
                                 "country": a.country, "hours_old": a.hours_old, "sites": sites,
                                 "candidate_file": out.name, "candidate_count": len(kept),
                                 "failed_queries": failed, "dropped": dropped, "queries": queries},
                                indent=2, ensure_ascii=False, allow_nan=False), encoding="utf-8")

    print(f"\n{len(kept)} candidates  (dropped: {dropped['excluded']} already-tracked/company-level dead, "
          f"{dropped['dead_role']} same role already on dead-leads, "
          f"{dropped['junior']} junior/working-student, {dropped['offtitle']} off-title, {dropped['dupe']} duplicate, {dropped['invalid']} missing identity/URL)")
    print(f"searched {len(titles)} titles x {sites} in '{a.location}', requested age <= {a.hours_old}h; {failed} failed queries\n")
    print("Age/location filters are board-dependent; check actual posting dates and locations.")
    print("empty_unverified means the library returned no rows; it does not prove there are no jobs.")
    for c in kept[:40]:
        sal = salary_label(c)
        flag = (" [DE?]" if c["german_flag"] else "") + (" [DUPE?]" if c.get("dupe_warning") else "") \
            + (" [DEAD-OTHER-ROLE]" if c.get("dead_other_role") else "")
        print(f"  {c['date_posted']}  {c['title'][:46]:46} {c['company'][:22]:22} {sal:>16}{flag}")
    print(f"\n-> {out}")
    print(f"Source report -> {report}")
    print("NOT verified and NOT screened. Open every posting, then run skills/screen-job.md.")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
