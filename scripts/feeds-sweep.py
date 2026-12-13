"""Reusable job discovery and source diagnostics. See docs/search.md."""
import argparse, html, importlib.util, json, re, sys, time
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone, timedelta
from pathlib import Path

try: sys.stdout.reconfigure(encoding="utf-8")
except Exception: pass
ROOT = Path(__file__).resolve().parent.parent
SEED = ROOT / "state" / "employer-feeds.yaml"

_spec = importlib.util.spec_from_file_location("jobspy_sweep", Path(__file__).with_name("jobspy-sweep.py"))
jobspy = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(jobspy)
GROUPS, NEGATIVE_TITLE, company_key, dupe_status = (jobspy.GROUPS, jobspy.NEGATIVE_TITLE,
                                                    jobspy.company_key, jobspy.dupe_status)
EXTRA_JUNIOR = re.compile(r"(\w*praktik(um|ant)\w*|\bworking[- ]student|\b(master|bachelor)'?s? ?thesis|"
                          r"\b(master|bachelor|abschluss)arbeit|^promotion\b|\bdoktorand|\bph\.?d\.? (student|candidate)|"
                          r"\bgap year|\bpremaster)", re.I)

USER_AGENT = "feeds-sweep/1.0 (personal job-search script; python-requests)"
ATS_CONCURRENCY = {"workable": 1, "join": 2}
_SEMAPHORES = {}


def polite(ats, fn):
    import threading
    sem = _SEMAPHORES.setdefault(ats, threading.Semaphore(ATS_CONCURRENCY.get(ats, 64)))
    with sem:
        return fn()
TIMEOUT = 25
ATS = ("greenhouse", "ashby", "lever", "lever_eu", "personio", "recruitee", "workable", "smartrecruiters", "join")

DATE_KIND = {
    "greenhouse": ("first_published", "first_published"),
    "ashby": ("publishedAt", "published (can reflect the last re-publish)"),
    "lever": ("createdAt", "created"), "lever_eu": ("createdAt", "created"),
    "personio": ("createdAt", "created"),
    "recruitee": ("published_at", "published"),
    "workable": ("published_on", "published"),
    "smartrecruiters": ("releasedDate", "released (can move on a re-release)"),
    "join": ("createdAt", "created"),
}

STOP = {"of", "and", "the", "for", "a", "in", "to", "at", "on"}
BROAD_TITLE = re.compile(r"\b(ai|ml|llm|llms|genai|gen ai|machine learning|data|analytics|scien(?:ce|tist)s?|"
                         r"ki|nlp|agents?|agentic|mlops|intelligence)\b", re.I)


def words(s):
    return set(w.lower() for w in re.findall(r"[A-Za-z]+", s or "")) - STOP


def title_matcher(groups):
    """Superset test, as in jobspy-sweep.py: a title must contain EVERY content word of one requested
    title. Returns a function title -> (group, search_title) or None."""
    table = [(g, t, words(t)) for g in groups for t in GROUPS[g]]
    def match(title):
        tw = words(title)
        for g, t, tok in table:
            if tok and tok <= tw:
                return g, t
        return None
    return match


DE_CITIES = (r"berlin|munich|münchen|muenchen|hamburg|frankfurt|cologne|köln|koeln|stuttgart|düsseldorf|"
             r"duesseldorf|dusseldorf|leipzig|dresden|hannover|hanover|nuremberg|nürnberg|nuernberg|karlsruhe|"
             r"heidelberg|bonn|essen|dortmund|mannheim|aachen|potsdam|freiburg|augsburg|darmstadt|bremen|"
             r"münster|muenster|regensburg|erlangen|ulm|jena|mainz|wiesbaden|walldorf|garching|ingolstadt|"
             r"wolfsburg|braunschweig|göttingen|goettingen|würzburg|wuerzburg|kiel|lübeck|luebeck|rostock|"
             r"bielefeld|saarbrücken|saarbruecken|unterföhring|ismaning|oberkochen|tübingen|tuebingen|"
             r"heilbronn|chemnitz|eschborn|magdeburg|erfurt|kassel|osnabrück|osnabrueck|bochum|wuppertal|"
             r"ludwigsburg|böblingen|boeblingen|sindelfingen|pforzheim|koblenz|trier|konstanz|kaiserslautern|"
             r"neuss|leverkusen|planegg|martinsried|halle|gelsenkirchen|duisburg|oldenburg|paderborn")
DE_TEXT = re.compile(rf"\b(germany|deutschland|allemagne|alemania|{DE_CITIES})\b", re.I)
DE_COUNTRY = re.compile(r"\b(germany|deutschland|allemagne|alemania)\b", re.I)
US_GUARD = re.compile(r"(?i:\b(united states|usa|u\.s\.a?\.?)\b)|"
                      rf"(?i:\b({DE_CITIES})\b)\s*,\s*(?:"
                      r"(?i:connecticut|new hampshire|new jersey|maryland|wisconsin|pennsylvania|ohio|vermont|"
                      r"new york|georgia|indiana|tennessee|arkansas|north dakota|kentucky|illinois|texas)\b|"
                      r"(?:NH|CT|NJ|MD|WI|PA|NY|OH|ND|VT|IN|IL|MI|MN|IA|TX|KY|AR|"
                      r"GA|CA|WA|MA|VA|NC|SC|TN|MO|AL|OK|OR|KS|NE|CO)\b)")
NEGATED_DE = re.compile(r"\b(excluding|except|excl\.?|not in|outside(?: of)?|other than|ex)\b[^,;)]{0,25}?"
                        r"\b(germany|deutschland)\b", re.I)
DE_CODE = re.compile(r"^\s*(?:(?:remote|hybrid)\s*[-–,(/]\s*)?(?:DE|DEU)(?:\s*[-–,)/]\s*(?:remote|hybrid)\)?)?\s*$", re.I)
DE_STATES = re.compile(r"\b(bayern|bavaria|baden-württemberg|baden-wuerttemberg|nordrhein-westfalen|"
                       r"north rhine-westphalia|nrw|niedersachsen|lower saxony|hessen|hesse|sachsen|saxony|"
                       r"rheinland-pfalz|rhineland-palatinate|schleswig-holstein|brandenburg|thüringen|thuringia|"
                       r"sachsen-anhalt|saxony-anhalt|mecklenburg-vorpommern|saarland)\b", re.I)
EXTRA_CITY = re.compile(r"\b(madrid|barcelona|zurich|zürich|zuerich)\b", re.I)
EUROPE = re.compile(r"\b(europe|european union|emea|dach|cet|cest)\b", re.I)
EU_UPPER = re.compile(r"\bEU\b")   # case-sensitive: lower-case 'eu' is not a region
REGION_WORDS = re.compile(r"\b(europe|european union|emea|dach|cet|cest|EU|region|time ?zones?|tz|based|only|"
                          r"anywhere in|within|across|in)\b", re.I)
WORLDWIDE = re.compile(r"\b(worldwide|anywhere|global)\b", re.I)
REMOTE = re.compile(r"\b(remote|fully[- ]remote|home ?office|work from home|wfh)\b", re.I)
VAGUE = re.compile(r"^\s*(hybrid|remote|on-?site|in-office|office|multiple(?: locations)?|various|flexible|hq|"
                   r"headquarters|tbd|n/?a)?\s*$", re.I)


def classify_location(texts, countries=(), remote=None, hq_country=None, extra=False):
    """Return (location_class, note). Classes: germany, remote_eu_unverified, extra_city; None = out.
    remote_eu_unverified is Europe/EMEA/worldwide remote that does not name Germany: the research doc
    requires remote to explicitly allow Germany, so these are a separate lane to check by hand."""
    texts = [part.strip() for t in texts if t for part in re.split(r"[;|/·\n]| or ", t) if part.strip()]
    countries = {c.upper() for c in countries if c}
    if "DE" in countries or "DEU" in countries:
        return "germany", "structured country DE"
    texts = [t for t in texts if not NEGATED_DE.search(t)]
    for t in texts:
        if DE_COUNTRY.search(t) or DE_CODE.match(t):
            return "germany", t
        if (DE_TEXT.search(t) or DE_STATES.search(t)) and not US_GUARD.search(t):
            return "germany", t
    if extra:
        for t in texts:
            m = EXTRA_CITY.search(t)
            if m:
                return "extra_city", t
    for t in texts:
        if EUROPE.search(t) or EU_UPPER.search(t):
            leftover = REGION_WORDS.sub(" ", t)
            if REMOTE.search(t) or remote or not re.search(r"[A-Za-zÀ-ÿ]{2,}", leftover):
                return "remote_eu_unverified", t
            continue
        if WORLDWIDE.search(t) and (REMOTE.search(t) or remote):
            return "remote_eu_unverified", t
    is_remote = bool(remote) or any(REMOTE.search(t) for t in texts)
    if is_remote and not countries - {"DE"} and (hq_country or "").upper() == "DE":
        return "remote_eu_unverified", "bare 'remote' at a Germany-based employer"
    return None, "remote_unspecified" if is_remote else "outside"


DE_STOP = set("der die das und ist mit für fuer wir sie du ihr bei auf eine einen einem nicht oder von zu als "
              "auch werden unsere unser deine dein uns dich dir sind wird haben hast bist im zum zur über ueber".split())
EN_STOP = set("the and is with for we you our your to of in a are will on as be this that an have has".split())
GERMAN_WORD = re.compile(r"\b(german|deutsch|deutschkenntniss\w*|deutschsprachig\w*)\b", re.I)  # not 'Germany'/'Deutschland'
GERMAN_AS_LANGUAGE = re.compile(
    r"\b(german|deutsch)\s+(?:is|would be|will be|are|as well|skills?|language|proficiency|fluency|knowledge|level|"
    r"\(|[ABC][12]\b)|(?:knowledge|skills?|command|proficiency|fluency) (?:of|in) german|speak\w* german|"
    r"in german\b(?!\s+(?:compan|market|custom|client|start|sme|law|industr|enterprise|mittelstand|speaking))|"
    r"german and english|english and german|german,? english|"
    r"german\s+(?:is\s+)?(?:required|mandatory|a must|essential|needed)\b|must (?:speak|have) german|"
    r"deutschkenntniss|deutschsprachig|deutsch\s*(?:\(|[ABC][12]|in wort)", re.I)
LANG_CTX = re.compile(
    r"fluen\w*|proficien\w*|native|mother tongue|business[- ]level|working knowledge|command of|\b[ABC][12]\b|"
    r"language|speak(?:s|ing)? german|german[- ]speaker|"
    r"german[- ]speaking(?!\s+(?:customers?|clients?|markets?|regions?|countries|accounts?|users?|area|world|dach))|"
    r"written and spoken|spoken and written|"
    r"verbal and written|kenntnisse|sprache|fließend|fliessend|verhandlungssicher|muttersprach\w*|"
    r"in wort und schrift|excellent german|very good german|good german|strong german|german skills", re.I)
NOT_REQUIRED = re.compile(
    r"not (?:required|necessary|mandatory|needed|a must|a requirement)|isn'?t (?:required|necessary|needed)|"
    r"(?:no|without) german|don'?t (?:need|have to)|do not (?:need|have to)|no need|keine? deutsch\w*|"
    r"nicht (?:erforderlich|notwendig|zwingend)", re.I)
PREFERRED = re.compile(
    r"\bplus\b|nice[- ]to[- ]have|bonus|advantage\w*|beneficial|prefer\w*|helpful|desirable|\basset\b|"
    r"welcome|optional|a benefit|von vorteil|wünschenswert|wuenschenswert|ein plus|willkommen|"
    r"would be great|is great|appreciated|ideally", re.I)
ENGLISH_WORKPLACE = re.compile(r"(?:working|company|team|office|official) language (?:is|=) english|"
                               r"english[- ](?:speaking|first) (?:team|company|environment|workplace|office)|"
                               r"language is english", re.I)
EITHER = re.compile(r"english\s+(?:or|and/or|oder)\s+german|german\s+(?:or|and/or|oder)\s+english|"
                    r"englisch\s+oder\s+deutsch|deutsch\s+oder\s+englisch", re.I)
GERMAN_TITLE = re.compile(r"\b(\w*(?:leiter|leitung|entwickler|berater|referent|mitarbeiter|sachbearbeiter|"
                          r"ingenieur|wissenschaftler|spezialist|verantwortliche)\w*|fachkraft|"
                          r"german[- ]speaking|deutschsprachig\w*)\b", re.I)
CLAUSE_SPLIT = re.compile(r"\s*,?\s*\b(?:but|aber|however|whereas|although|though|jedoch|while)\b\s*|;", re.I)
OTHER_LANG_PLUS = re.compile(r"\b(?:other|additional|further|any other|more)\s+languages?\b[^.;]*", re.I)
LEVEL_HEDGE = re.compile(r"\b(?:ideally|preferably|preferred)\s+(?:at least\s+|level\s+|on\s+)?"
                         r"(?:[ABC][12]\+?|native(?:[- ]level)?|mother tongue)\b", re.I)
EXPLICIT_REQUIRED = re.compile(r"\b(required|requirement|must|mandatory|essential|zwingend|erforderlich|"
                               r"voraussetzung|setzen wir voraus)\b", re.I)
PRODUCT_LANGUAGE = re.compile(r"\b(models?|llms?|multilingual\w*|translat\w*|locali[sz]\w*|"
                              r"other (?:european )?languages|\d+ languages)\b", re.I)
CANDIDATE_LANGUAGE = re.compile(r"\b(you|your|candidates?|applicants?|fluen\w*|proficien\w*|native|speak\w*|"
                                r"[ABC][12]|kenntnisse|fließend|fliessend|verhandlungssicher|muttersprach\w*)\b", re.I)
HEAD_PREFERRED = re.compile(r"\b(preferred|nice[- ]to[- ]haves?|bonus|good[- ]to[- ]haves?|pluses|plus|stand out|"
                            r"desirable|wünschenswert|wuenschenswert|von vorteil|optional|even better|ideally)\b", re.I)
HEAD_RESET = re.compile(r"\b(requirements?|required|qualifications|must[- ]haves?|bring|looking for|about you|profile|"
                        r"who you are|responsibilities|benefits|offer|about us|role|tasks|aufgaben|anforderungen|"
                        r"mitbringst|bieten|you will|you'll|what you do|why join|perks)\b", re.I)


def plain_text(markup):
    if not markup:
        return ""
    text = re.sub(r"<(br|/p|/li|/h\d|/div|li)\b[^>]*>", "\n", html.unescape(markup), flags=re.I)
    text = html.unescape(re.sub(r"<[^>]+>", " ", text))
    return re.sub(r"[ \t\r\f\v ]+", " ", text).strip()


def jd_language(text, hint=None):
    """'de' / 'en' / 'other' / 'unknown'. A structured 'de' hint wins; text decides otherwise."""
    tokens = re.findall(r"[a-zäöüß]+", (text or "").lower())
    de = sum(t in DE_STOP for t in tokens)
    en = sum(t in EN_STOP for t in tokens)
    if hint == "de":
        return "de"
    if len(tokens) < 40:
        if de >= 3 and de > en:
            return "de"
        return hint if hint in ("en", "de") else "unknown"
    if de > en and de >= 12:
        return "de"
    if en >= de and en >= 12:
        return "en"
    return hint if hint in ("en", "de") else "other"


def german_screen(title, text, lang_hint=None):
    """Return dict(german, german_required, german_preferred, jd_language, german_evidence).
    german: required | preferred | none | unknown (no JD text, so NOT English-friendly by default)."""
    lang = jd_language(text, lang_hint)
    if GERMAN_TITLE.search(title or ""):
        ev = GERMAN_TITLE.search(title).group(0)
        if re.search(r"german|deutsch", ev, re.I):
            return dict(german="required", german_required=True, german_preferred=False,
                        jd_language=lang, german_evidence=f"title: {title}")
        if lang in ("unknown", "other"):
            lang = "de"
    if lang == "de":
        return dict(german="required", german_required=True, german_preferred=False, jd_language=lang,
                    german_evidence="JD written in German")
    if not text:
        return dict(german="unknown", german_required=False, german_preferred=False, jd_language=lang,
                    german_evidence="no JD text fetched")
    required, preferred = None, None
    section = None   # "preferred" while inside a "Preferred qualifications" / "Nice to have" block
    for line in re.split(r"\n+|•", text):
        stripped = line.strip()
        words = stripped.split()
        if (0 < len(words) <= 7 and not stripped.endswith((".", "!", "?")) and "," not in stripped
                and not GERMAN_WORD.search(stripped)):
            opens = " ".join(words[:3])
            if HEAD_PREFERRED.search(opens) or (stripped.endswith(":") and HEAD_PREFERRED.search(stripped)):
                section = "preferred"
            elif HEAD_RESET.search(stripped):
                section = None
        for sentence in re.split(r"(?<=[.!?;:])\s+", line):
            if not GERMAN_WORD.search(sentence):
                continue
            if not (LANG_CTX.search(sentence) or GERMAN_AS_LANGUAGE.search(sentence)):
                continue   # the German market / law / customers, not the language
            bare = OTHER_LANG_PLUS.sub(" ", sentence)
            if PRODUCT_LANGUAGE.search(bare) and not CANDIDATE_LANGUAGE.search(bare):
                continue   # the product handles German; nothing asked of the candidate
            s = sentence.strip()[:220]
            for clause in CLAUSE_SPLIT.split(sentence):
                if not GERMAN_WORD.search(clause):
                    continue
                c = LEVEL_HEDGE.sub(" ", OTHER_LANG_PLUS.sub(" ", clause))
                chunks = [ch for ch in c.split(",") if GERMAN_WORD.search(ch)]
                negated = lambda ch: NOT_REQUIRED.search(ch) or EITHER.search(ch) or ENGLISH_WORKPLACE.search(ch)
                chunks = [ch for ch in chunks if not negated(ch)]
                if not chunks:
                    continue   # "German is not required", "English or German", "our working language is English"
                c = NOT_REQUIRED.sub(" ", c)   # "German, not required": the negation is no requirement
                if any(EXPLICIT_REQUIRED.search(ch) for ch in chunks):
                    required = required or s
                elif any(PREFERRED.search(ch) for ch in chunks):
                    preferred = preferred or s
                elif EXPLICIT_REQUIRED.search(c):
                    required = required or s
                elif PREFERRED.search(c):
                    preferred = preferred or s
                elif section != "preferred":
                    required = required or s
                else:
                    preferred = preferred or f"{s} (under a preferred/nice-to-have heading)"
    if required:
        return dict(german="required", german_required=True, german_preferred=False, jd_language=lang,
                    german_evidence=required)
    if preferred:
        return dict(german="preferred", german_required=False, german_preferred=True, jd_language=lang,
                    german_evidence=preferred)
    if lang == "unknown":
        return dict(german="unknown", german_required=False, german_preferred=False, jd_language=lang,
                    german_evidence=f"JD too short to judge ({len(text.split())} words)")
    return dict(german="none", german_required=False, german_preferred=False, jd_language=lang, german_evidence="")


def parse_date(value):
    """Aware UTC datetime or None. Handles ISO strings, 'YYYY-MM-DD', '... UTC' and epoch milliseconds."""
    if value in (None, ""):
        return None
    if isinstance(value, (int, float)):
        return datetime.fromtimestamp(value / 1000 if value >= 1e11 else value, tz=timezone.utc)
    s = str(value).strip().replace(" UTC", "+00:00")
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", s):
        s += "T00:00:00+00:00"
    try:
        d = datetime.fromisoformat(s.replace(" ", "T", 1) if re.match(r"\d{4}-\d{2}-\d{2} \d", s) else s)
    except ValueError:
        return None
    return (d if d.tzinfo else d.replace(tzinfo=timezone.utc)).astimezone(timezone.utc)


class FeedError(Exception):
    """A feed failed. `partial` carries the postings an adapter had already read (earlier pages)."""
    def __init__(self, msg, partial=None):
        super().__init__(msg)
        self.partial = partial


def decode_body(raw, ctype):
    """Bytes -> text. Charset from the header when it names one, else UTF-8. requests falls back to
    ISO-8859-1 for text/* without a charset, which turned Personio's 'München' into 'MÃ¼nchen'."""
    m = re.search(r"charset=([\w.-]+)", ctype or "", re.I)
    if m:
        try:
            return raw.decode(m.group(1), errors="replace")
        except LookupError:
            pass
    return raw.decode("utf-8", errors="replace")


def http_get(url):
    """Return (status, content_type, text). Tests patch this. Network failures raise FeedError."""
    import requests
    try:
        r = requests.get(url, headers={"User-Agent": USER_AGENT}, timeout=TIMEOUT)
    except Exception as ex:
        raise FeedError(f"{type(ex).__name__}: {str(ex)[:200]}")
    ctype = r.headers.get("content-type", "")
    return r.status_code, ctype, decode_body(r.content, ctype)


def get_json(url, calls):
    status, ctype, text = http_get(url)
    calls.append({"url": url, "http": status})
    if status != 200:
        raise FeedError(f"HTTP {status} at {url}")
    try:
        return json.loads(text)
    except ValueError:
        raise FeedError(f"non-JSON body ({ctype or 'no content-type'}) at {url}: blocked, challenge or schema change")


def get_text(url, calls):
    status, ctype, text = http_get(url)
    calls.append({"url": url, "http": status})
    if status != 200:
        raise FeedError(f"HTTP {status} at {url}")
    return ctype, text


def need(cond, what):
    if not cond:
        raise FeedError(f"schema: {what}")



def fetch_greenhouse(feed, calls):
    token = feed["token"]
    data = get_json(f"https://boards-api.greenhouse.io/v1/boards/{token}/jobs", calls)
    need(isinstance(data, dict) and isinstance(data.get("jobs"), list), "greenhouse 'jobs' list")
    out = []
    for j in data["jobs"]:
        def detail(jid=j.get("id")):
            d = get_json(f"https://boards-api.greenhouse.io/v1/boards/{token}/jobs/{jid}", calls)
            need(isinstance(d, dict), "greenhouse job object")
            texts = [o.get("location") or o.get("name") or "" for o in (d.get("offices") or [])]
            return plain_text(d.get("content")), d.get("language"), texts
        out.append(dict(id=j.get("id"), title=j.get("title") or "", url=j.get("absolute_url") or "",
                        texts=[(j.get("location") or {}).get("name") or ""], countries=set(), remote=None,
                        date_raw=j.get("first_published"), updated_raw=j.get("updated_at"), text=None,
                        lang_hint=j.get("language"), salary=None, detail=detail,
                        employer=j.get("company_name")))
    return out


def fetch_ashby(feed, calls):
    data = get_json(f"https://api.ashbyhq.com/posting-api/job-board/{feed['token']}?includeCompensation=true", calls)
    need(isinstance(data, dict) and isinstance(data.get("jobs"), list), "ashby 'jobs' list")
    out = []
    for j in data["jobs"]:
        if j.get("isListed") is False:
            continue   # Ashby: unlisted = direct-link only
        texts = [j.get("location") or ""] + [s.get("location") or "" for s in (j.get("secondaryLocations") or [])]
        for a in [j.get("address")] + [s.get("address") for s in (j.get("secondaryLocations") or [])]:
            pa = (a or {}).get("postalAddress") or {}
            texts.append(", ".join(x for x in (pa.get("addressLocality"), pa.get("addressCountry")) if x))
        remote = j.get("isRemote") if j.get("isRemote") is not None else (str(j.get("workplaceType") or "").lower() == "remote" or None)
        sal = None
        for c in ((j.get("compensation") or {}).get("summaryComponents") or []):
            if str(c.get("compensationType", "")).lower() == "salary":
                sal = dict(salary_min=c.get("minValue"), salary_max=c.get("maxValue"),
                           currency=c.get("currencyCode") or "", salary_interval=c.get("interval") or "",
                           salary_source="ashby compensation")
                break
        out.append(dict(id=j.get("id"), title=j.get("title") or "", url=j.get("jobUrl") or "", texts=texts,
                        countries=set(), remote=remote, date_raw=j.get("publishedAt"), updated_raw=None,
                        text=j.get("descriptionPlain") or plain_text(j.get("descriptionHtml")), lang_hint=None,
                        salary=sal, detail=None, employer=None))
    return out


def fetch_lever(feed, calls):
    host = "api.eu.lever.co" if feed["ats"] == "lever_eu" else "api.lever.co"
    out, skip, limit = [], 0, 100
    for _ in range(50):
        try:
            page = get_json(f"https://{host}/v0/postings/{feed['token']}?mode=json&skip={skip}&limit={limit}", calls)
            need(isinstance(page, list), "lever postings list")
        except FeedError as ex:
            raise FeedError(str(ex), partial=out)
        for j in page:
            cat = j.get("categories") or {}
            text = "\n".join([j.get("descriptionPlain") or ""] +
                             [f"{l.get('text', '')}\n{plain_text(l.get('content'))}" for l in (j.get("lists") or [])] +
                             [j.get("additionalPlain") or ""]).strip()
            sr = j.get("salaryRange") or {}
            sal = dict(salary_min=sr.get("min"), salary_max=sr.get("max"), currency=sr.get("currency") or "",
                       salary_interval=sr.get("interval") or "", salary_source="lever salaryRange") if sr else None
            out.append(dict(id=j.get("id"), title=j.get("text") or "", url=j.get("hostedUrl") or "",
                            texts=[cat.get("location") or ""] + list(cat.get("allLocations") or []),
                            countries={j.get("country")} if j.get("country") else set(),
                            remote=(str(j.get("workplaceType") or "").lower() == "remote") or None,
                            date_raw=j.get("createdAt"), updated_raw=j.get("updatedAt"), text=text or None,
                            lang_hint=None, salary=sal, detail=None, employer=None))
        if len(page) < limit:
            return out
        skip += limit
    raise FeedError("lever pagination did not end after 50 pages (5,000 postings); later pages not read", partial=out)


def _personio_positions(xml_text, url):
    try:
        root = ET.fromstring(re.sub(r"^\s*<\?xml[^>]*\?>", "", xml_text))
    except ET.ParseError as ex:
        raise FeedError(f"personio XML parse error at {url}: {ex}")
    need(root.tag == "workzag-jobs", f"personio root <workzag-jobs>, got <{root.tag}>")
    return root.findall("position")


def fetch_personio(feed, calls):
    """Reads ?language=en (the English version where one exists), then the default listing for any
    posting the English one lacks or lists without text. The English listing can contain German-only
    postings. Determine language from the posting text and use the default listing for missing text."""
    base = f"https://{feed['token']}.jobs.personio.{feed.get('tld', 'de')}"
    by_id = {}
    for lang in ("en", None):
        url = f"{base}/xml" + (f"?language={lang}" if lang else "")
        try:
            ctype, text = get_text(url, calls)
            need("xml" in ctype.lower() or text.lstrip().startswith("<?xml"), f"personio XML content-type, got {ctype}")
            positions = _personio_positions(text, url)
        except FeedError as ex:
            raise FeedError(str(ex), partial=list(by_id.values()))
        for p in positions:
            pid = p.findtext("id")
            parts = [(d.findtext("name") or "", plain_text(d.findtext("value")))
                     for d in p.findall("jobDescriptions/jobDescription")]
            jd = "\n".join(f"{n}\n{v}" for n, v in parts) if any(v.strip() for _, v in parts) else None
            if pid in by_id:
                if not by_id[pid]["text"] and jd:
                    by_id[pid].update(text=jd, url=f"{base}/job/{pid}")
                continue
            by_id[pid] = dict(id=pid, title=p.findtext("name") or "",
                              url=f"{base}/job/{pid}" + ("?language=en" if lang == "en" else ""),
                              texts=[p.findtext("office") or ""] + [o.text or "" for o in p.findall("additionalOffices/office")],
                              countries=set(), remote=None, date_raw=p.findtext("createdAt"), updated_raw=None,
                              text=jd, lang_hint=None, salary=None, detail=None,
                              employer=p.findtext("subcompany"))
    return list(by_id.values())


def fetch_recruitee(feed, calls):
    data = get_json(f"https://{feed['token']}.recruitee.com/api/offers/", calls)
    need(isinstance(data, dict) and isinstance(data.get("offers"), list), "recruitee 'offers' list")
    out = []
    for o in data["offers"]:
        tr = (o.get("translations") or {})
        en = tr.get("en") or {}
        title = en.get("title") or o.get("title") or ""
        text = plain_text((en.get("description") or o.get("description") or "") + "\n" +
                          (en.get("requirements") or o.get("requirements") or ""))
        locs = o.get("locations") or []
        texts = [o.get("location") or "", o.get("city") or "", o.get("country") or ""] + \
                [", ".join(x for x in (l.get("city"), l.get("country")) if x) for l in locs]
        countries = {o.get("country_code")} | {l.get("country_code") for l in locs}
        s = o.get("salary") or {}
        sal = dict(salary_min=s.get("min"), salary_max=s.get("max"), currency=s.get("currency") or "",
                   salary_interval=s.get("period") or "", salary_source="recruitee salary") if (s.get("min") or s.get("max")) else None
        out.append(dict(id=o.get("id"), title=title, url=o.get("careers_url") or "", texts=texts,
                        countries={c for c in countries if c}, remote=o.get("remote"),
                        date_raw=o.get("published_at") or o.get("created_at"), updated_raw=o.get("updated_at"),
                        text=text or None, lang_hint="en" if en else (next(iter(tr), None) if len(tr) == 1 else None),
                        salary=sal, detail=None, employer=o.get("company_name")))
    return out


def fetch_workable(feed, calls):
    data = get_json(f"https://apply.workable.com/api/v1/widget/accounts/{feed['token']}?details=true", calls)
    need(isinstance(data, dict) and isinstance(data.get("jobs"), list), "workable 'jobs' list")
    out = []
    for j in data["jobs"]:
        locs = j.get("locations") or []
        texts = [", ".join(x for x in (j.get("city"), j.get("country")) if x)] + \
                [", ".join(x for x in (l.get("city"), l.get("country")) if x) for l in locs]
        out.append(dict(id=j.get("shortcode"), title=j.get("title") or "", url=j.get("url") or "", texts=texts,
                        countries={l.get("countryCode") for l in locs if l.get("countryCode")},
                        remote=bool(j.get("telecommuting")) if j.get("telecommuting") is not None else None,
                        date_raw=j.get("published_on") or j.get("created_at"), updated_raw=None,
                        text=plain_text(j.get("description")) or None, lang_hint=None, salary=None, detail=None,
                        employer=data.get("name")))
    return out


def fetch_smartrecruiters(feed, calls, countries=("de",)):
    """Server-side country filter: big employers (Bosch: 5,000+ postings) would otherwise need dozens
    of pages. Remote roles registered outside these countries are not seen."""
    ident, out = feed["token"], []
    for country in countries:
        offset = 0
        for _ in range(40):
            try:
                data = get_json(f"https://api.smartrecruiters.com/v1/companies/{ident}/postings"
                                f"?limit=100&offset={offset}&country={country}", calls)
                need(isinstance(data, dict) and isinstance(data.get("content"), list), "smartrecruiters 'content' list")
            except FeedError as ex:
                raise FeedError(str(ex), partial=out)
            for p in data["content"]:
                loc = p.get("location") or {}
                def detail(ref=p.get("ref"), pid=p.get("id")):
                    d = get_json(ref or f"https://api.smartrecruiters.com/v1/companies/{ident}/postings/{pid}", calls)
                    sections = ((d.get("jobAd") or {}).get("sections") or {})
                    text = "\n".join(plain_text((sections.get(k) or {}).get("text"))
                                     for k in ("jobDescription", "qualifications", "additionalInformation"))
                    return text, (d.get("language") or {}).get("code"), []
                out.append(dict(id=p.get("id"), title=p.get("name") or "",
                                url=f"https://jobs.smartrecruiters.com/{ident}/{p.get('id')}",
                                texts=[loc.get("fullLocation") or "", loc.get("city") or ""],
                                countries={(loc.get("country") or "").upper()} - {""}, remote=loc.get("remote"),
                                date_raw=p.get("releasedDate"), updated_raw=None, text=None,
                                lang_hint=(p.get("language") or {}).get("code"), salary=None, detail=detail,
                                employer=(p.get("company") or {}).get("name")))
            offset += 100
            if offset >= int(data.get("totalFound") or 0):
                break
        else:
            raise FeedError(f"smartrecruiters stopped at 40 pages for country={country} "
                            f"({data.get('totalFound')} postings); later pages not read", partial=out)
    return out


ISLAND = re.compile(r'<script type="application/json" id="island-page-data">(.*?)</script>', re.S)


def _join_page(url, calls):
    _, text = get_text(url, calls)
    m = ISLAND.search(text)
    need(m, "join island-page-data JSON (page shape changed, or a challenge page)")
    try:
        return json.loads(m.group(1)).get("pageData") or {}
    except ValueError:
        raise FeedError(f"join island-page-data is not JSON at {url}")


def fetch_join(feed, calls):
    base = f"https://join.com/companies/{feed['token']}"
    out, page, pages = [], 1, 1
    while page <= pages:
        if page > 30:
            raise FeedError(f"join stopped at 30 pages of {pages}; later pages not read", partial=out)
        try:
            pd = _join_page(base + (f"?page={page}" if page > 1 else ""), calls)
            jobs = pd.get("jobs") or {}
            need(isinstance(jobs.get("items"), list), "join pageData.jobs.items list")
        except FeedError as ex:
            raise FeedError(str(ex), partial=out)
        pages = int((jobs.get("pagination") or {}).get("pageCount") or 1)
        employer = (pd.get("company") or {}).get("name")
        for i in jobs["items"]:
            city = i.get("city") or {}
            def detail(id_param=i.get("idParam")):
                job = _join_page(f"{base}/{id_param}", calls).get("job") or {}
                return plain_text(job.get("description")), (job.get("language") or {}).get("iso6391"), []
            wt = str(i.get("workplaceType") or "").upper()
            out.append(dict(id=i.get("id"), title=i.get("title") or "", url=f"{base}/{i.get('idParam')}",
                            texts=[", ".join(x for x in (city.get("cityName"), city.get("countryName")) if x)],
                            countries=set(), remote=(wt == "REMOTE") or None, date_raw=i.get("createdAt"),
                            updated_raw=None, text=None, lang_hint=None, salary=None, detail=detail,
                            employer=employer))
        page += 1
    return out


ADAPTERS = {"greenhouse": fetch_greenhouse, "ashby": fetch_ashby, "lever": fetch_lever, "lever_eu": fetch_lever,
            "personio": fetch_personio, "recruitee": fetch_recruitee, "workable": fetch_workable,
            "smartrecruiters": fetch_smartrecruiters, "join": fetch_join}


def load_exclusions(root):
    """jobspy-sweep.py's load_excluded(), pointed at `root`: (keys, labels, dead_roles).
    keys = every tracked company (any stage) + companies a dead-leads line kills company-wide;
    labels = key -> why; dead_roles = key -> [(role words, reason)] for posting-level kills."""
    if not (root / "tracker-MASTER.json").exists():
        raise FileNotFoundError(root / "tracker-MASTER.json")   # no tracker = no exclusions: refuse
    jobspy.ROOT = root   # this module's private copy of jobspy; the shared file is never touched
    return jobspy.load_excluded()


URL_RE = re.compile(r"https?://[^\s|)>\]]+")


TRACKING_PARAM = re.compile(r"^(utm_\w+|ref|src|source|lever-\w+|gh_src|trk|trackingid)$", re.I)


def norm_url(u):
    """Lower-cased URL without fragment, trailing slash or tracking params. The query is KEPT:
    some boards identify the job only there (jobs.elastic.co/jobs?gh_jid=...)."""
    u = (u or "").strip().split("#", 1)[0]
    base, _, query = u.partition("?")
    keep = sorted(p for p in query.split("&") if p and not TRACKING_PARAM.match(p.split("=", 1)[0]))
    return (base.rstrip("/") + ("?" + "&".join(keep) if keep else "")).lower()


UUID = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"


def job_id(url):
    """The ATS job id inside a posting URL, so a ledger URL on another host form still matches
    (job-boards.eu.greenhouse.io/x/jobs/N, boards.greenhouse.io/x/jobs/N, careers.x.com/?gh_jid=N).
    Only long numbers and UUIDs count: short ids could collide across boards."""
    u = (url or "").lower()
    m = re.search(r"[?&]gh_jid=(\d{6,})", u) or re.search(rf"({UUID})", u)
    if m:
        return m.group(1)
    last = norm_url(u).split("?", 1)[0].rsplit("/", 1)[-1]
    m = re.match(r"(\d{6,})(?:-|$)", last)
    return m.group(1) if m else None


def load_dead_urls(root):
    """Exact posting kills: URLs and job ids from state/dead-leads.md and every state/dead-postings-*.md
    (the files jobspy-sweep.py reads). This catches a killed posting even when its title changed."""
    urls, ids = set(), set()
    state = root / "state"
    for ledger in [state / "dead-leads.md"] + sorted(state.glob("dead-postings-*.md")):
        if not ledger.exists():
            continue
        for line in ledger.read_text(encoding="utf-8").splitlines():
            if line.startswith("- ") and "|" in line:
                for u in URL_RE.findall(line):
                    urls.add(norm_url(u))
                    if job_id(u):
                        ids.add(job_id(u))
    return urls, ids


def exclusion(names, keys):
    """'hard' (exact match to an excluded company), 'hard_possible' (close name) or None."""
    status = None
    for n in names:
        d = dupe_status(n, keys)
        if d == "exact":
            return "hard"
        if d == "possible":
            status = "hard_possible"
    return status


def exclusion_label(names, keys, labels):
    for n in names:
        k = company_key(n)
        if k in labels:
            return labels[k]
    for n in names:   # possible match: name the tracked company it is close to
        for k in keys:
            if dupe_status(n, {k}) == "possible":
                return f"close to '{k}': {labels.get(k, '')}"
    return ""


def load_seed(path):
    import yaml
    data = yaml.safe_load(Path(path).read_text(encoding="utf-8"))
    feeds = data.get("feeds") if isinstance(data, dict) else data
    if not isinstance(feeds, list):
        raise ValueError("seed must be a list, or a mapping with a 'feeds' list")
    seen, clean = set(), []
    for i, f in enumerate(feeds):
        if not isinstance(f, dict) or not f.get("company") or not f.get("token") or f.get("ats") not in ATS:
            raise ValueError(f"seed entry {i} needs company, token and ats in {ATS}: {f!r}")
        key = (f["ats"], str(f["token"]).lower())
        if key in seen:
            raise ValueError(f"duplicate feed {key}")
        seen.add(key)
        aliases = f.get("aliases") or []
        if not isinstance(aliases, list) or not all(isinstance(x, str) and x.strip() for x in aliases):
            raise ValueError(f"seed entry {i} ({f['company']}): aliases must be a list of names")
        if not isinstance(f["company"], str):
            raise ValueError(f"seed entry {i}: company must be a string")
        f = dict(f, token=str(f["token"]), aliases=list(aliases))
        clean.append(f)
    return clean


def sweep_feed(feed, ctx):
    t0 = time.monotonic()
    calls = []
    rep = {"company": feed["company"], "ats": feed["ats"], "token": feed["token"], "status": "ok",
           "raw_postings": 0, "germany_located": 0, "candidates": 0, "near_misses": 0, "stale_matches": 0,
           "quarantined": 0}
    names = [feed["company"]] + feed["aliases"]
    feed_excl = exclusion(names, ctx["hard"])
    if feed_excl == "hard" and not ctx["include_excluded"]:
        rep.update(status="skipped_excluded", note=exclusion_label(names, ctx["hard"], ctx["labels"]))
        return rep, [], [], []
    kept, near, quarantine, dropped, errors, loc_samples = [], [], [], {}, [], {}
    def drop(reason):
        dropped[reason] = dropped.get(reason, 0) + 1
    try:
        try:
            if feed["ats"] == "smartrecruiters":
                postings = fetch_smartrecruiters(feed, calls, ctx["sr_countries"])
            else:
                postings = ADAPTERS[feed["ats"]](feed, calls)
        except FeedError as ex:
            errors.append(str(ex)[:400])
            postings = ex.partial or []
        rep["raw_postings"] = len(postings)
        if not postings and not errors:
            rep["status"] = "empty"
            if feed["ats"] == "smartrecruiters":
                rep["note"] = "SmartRecruiters answers 200 with 0 postings for unknown identifiers too; token unproven"
        def dead_keys(p):
            ks = []
            if norm_url(p["url"]) in ctx["dead_urls"]:
                ks.append("url:" + norm_url(p["url"]))
            jid = job_id(p["url"])
            if jid and jid in ctx["dead_ids"]:
                ks.append("id:" + jid)
            return ks
        key_hits = {}
        for p in postings:
            for k in dead_keys(p):
                key_hits[k] = key_hits.get(k, 0) + 1
        ambiguous = {k for k, n in key_hits.items() if n > 1}
        if ambiguous:
            rep["dead_lead_ambiguous"] = sorted(f"{k} matched {key_hits[k]} postings" for k in ambiguous)[:10]
        date_field, date_kind = DATE_KIND[feed["ats"]]
        for p in postings:
            title = re.sub(r"\s+", " ", p["title"]).strip()
            if not title or not p["url"]:
                drop("invalid"); continue
            pre_class, _ = classify_location(p["texts"], p["countries"], p["remote"], feed.get("hq_country"), False)
            if pre_class == "germany":
                rep["germany_located"] += 1   # feed-health check: before any title or date filter
            if NEGATIVE_TITLE.search(title) or EXTRA_JUNIOR.search(title):
                drop("junior"); continue
            if any(k not in ambiguous for k in dead_keys(p)):
                drop("dead_lead_url"); continue
            hit = ctx["match"](title)
            broad = not hit and bool(BROAD_TITLE.search(title))
            if not hit and not broad:
                drop("offtitle"); continue
            loc_class, loc_note = classify_location(p["texts"], p["countries"], p["remote"],
                                                    feed.get("hq_country"), ctx["extra"])
            detail_cache = None
            if loc_class is None and hit and p.get("detail") and all(VAGUE.match(t or "") for t in p["texts"]):
                try:
                    detail_cache = p["detail"]()
                    loc_class, loc_note = classify_location(p["texts"] + detail_cache[2], p["countries"],
                                                            p["remote"], feed.get("hq_country"), ctx["extra"])
                except FeedError as ex:
                    errors.append(f"detail call for '{title[:60]}': {str(ex)[:200]}")
                    loc_class, loc_note = None, "unknown_detail_failed"
            if loc_class is None:
                drop("location_" + loc_note)
                for t in p["texts"]:
                    if t and len(loc_samples) < 15:
                        loc_samples[t] = loc_samples.get(t, 0) + 1
                continue
            published = parse_date(p["date_raw"])
            age = round((ctx["now"] - published).total_seconds() / 86400, 1) if published else None
            fresh = None if published is None else published >= ctx["cutoff"]
            if fresh is False:
                drop("stale")
                if hit:
                    rep["stale_matches"] += 1
                continue
            row_base = {"title": title, "company": feed["company"], "employer_name": p.get("employer") or "",
                        "location": " | ".join(dict.fromkeys(t for t in p["texts"] if t)),
                        "location_class": loc_class, "location_note": loc_note,
                        "date_posted": published.date().isoformat() if published else "",
                        "date_field": date_field, "date_kind": date_kind,
                        "published_at": published.isoformat() if published else "",
                        "updated_at": str(p.get("updated_raw") or ""), "age_days": age, "fresh": fresh,
                        "site": f"feeds:{feed['ats']}", "board": feed["token"], "url": p["url"]}
            if not hit:
                near.append(row_base)
                rep["near_misses"] += 1
                drop("offtitle_near_miss"); continue
            all_names = names + ([p["employer"]] if p.get("employer") else [])
            excl = exclusion(all_names, ctx["hard"])
            label = exclusion_label(all_names, ctx["hard"], ctx["labels"]) if excl else ""
            if excl == "hard" and not ctx["include_excluded"]:
                drop("excluded"); continue
            if excl == "hard_possible" and not ctx["include_excluded"]:
                quarantine.append({**row_base, "tracked": label, "employer_names": sorted(set(all_names))})
                rep["quarantined"] += 1
                drop("quarantined_possible_dupe"); continue
            tw = jobspy.role_words(title)
            earlier = [d for n in all_names for d in ctx["dead_roles"].get(company_key(n), [])]
            if any(jobspy.same_role(dw, tw) for dw, _ in earlier):
                drop("dead_role"); continue
            text, hint = p["text"], p["lang_hint"]
            if p.get("detail"):
                try:
                    text, dhint, extra_texts = detail_cache or p["detail"]()
                    hint = dhint or hint
                    if extra_texts and loc_class != "germany":
                        c2, n2 = classify_location(p["texts"] + extra_texts, p["countries"], p["remote"],
                                                   feed.get("hq_country"), ctx["extra"])
                        if c2 == "germany":
                            row_base.update(location_class=c2, location_note=n2)
                except FeedError as ex:
                    text = None   # kept as german=unknown; the feed is reported as an error below
                    errors.append(f"detail call for '{title[:60]}': {str(ex)[:200]}")
            g = german_screen(title, text, hint)
            sal = p.get("salary") or {}
            kept.append({**row_base, **g,
                         "salary_min": sal.get("salary_min"), "salary_max": sal.get("salary_max"),
                         "currency": sal.get("currency", ""), "salary_interval": sal.get("salary_interval", ""),
                         "salary_source": sal.get("salary_source", ""),
                         "group": hit[0], "matched_search": hit[1],
                         "tracked": label,   # only set in an --include-excluded recall run
                         "dupe_warning": excl == "hard_possible",
                         "dead_other_role": "; ".join(dict.fromkeys(r for _, r in earlier))[:300],
                         "jd_chars": len(text or "")})
    except Exception as ex:  # an adapter bug must not hide the other feeds
        errors.append(f"{type(ex).__name__}: {str(ex)[:300]}")
    rep["candidates"] = len(kept)
    if errors:
        rep.update(status="error", error=errors[0], errors=errors[:10], error_count=len(errors))
    rep["dropped"] = dropped
    if loc_samples:
        rep["dropped_locations"] = loc_samples   # title-matching postings dropped on location: check for missed German places
    rep["http"] = [c["http"] for c in calls][:12]
    rep["requests"] = len(calls)
    rep["elapsed_s"] = round(time.monotonic() - t0, 2)
    return rep, kept, near, quarantine


def main():
    p = argparse.ArgumentParser(description="Collect roles from employers' public ATS feeds.")
    p.add_argument("--seed", default=str(SEED))
    p.add_argument("--group", action="append", default=[], help="title group (repeatable; default: all)")
    p.add_argument("--days", type=int, default=14, help="freshness cutoff on the employer date (default 14)")
    p.add_argument("--extra-cities", action="store_true", help="also keep Madrid, Barcelona and Zurich")
    p.add_argument("--include-excluded", action="store_true",
                   help="recall check: keep tracked and blocked companies, flagged in 'tracked'")
    p.add_argument("--only", action="append", default=[], help="only feeds whose company/token contains this")
    p.add_argument("--workers", type=int, default=8)
    p.add_argument("--out-dir", default=None, help="where to write feeds-*.json (default: state/)")
    p.add_argument("--list-groups", action="store_true")
    a = p.parse_args()

    if a.list_groups:
        for g, t in GROUPS.items():
            print(f"{g:22} {', '.join(t)}")
        return 0
    groups = a.group or list(GROUPS)
    unknown = [g for g in groups if g not in GROUPS]
    if unknown:
        print(f"ERROR: unknown group(s) {unknown}. Run --list-groups.", file=sys.stderr); return 2
    if a.days <= 0 or a.workers <= 0:
        p.error("--days and --workers must be positive")
    try:
        feeds = load_seed(a.seed)
    except Exception as ex:
        print(f"ERROR: cannot load seed {a.seed}: {ex}", file=sys.stderr); return 2
    if a.only:
        needles = [n.lower() for n in a.only]
        feeds = [f for f in feeds if any(n in f["company"].lower() or n in f["token"].lower() for n in needles)]
        if not feeds:
            print(f"ERROR: --only {a.only} matches no feed in the seed", file=sys.stderr); return 2

    try:
        keys, labels, dead_roles = load_exclusions(ROOT)
    except Exception as ex:   # no tracker = no exclusions: refuse rather than surface applied companies
        print(f"ERROR: cannot read the tracker or the dead-leads ledgers: {ex}", file=sys.stderr); return 2
    dead_urls, dead_ids = load_dead_urls(ROOT)
    now = datetime.now(timezone.utc)
    ctx = dict(match=title_matcher(groups), hard=keys, labels=labels, dead_roles=dead_roles, dead_urls=dead_urls,
               dead_ids=dead_ids, now=now, cutoff=now - timedelta(days=a.days),
               extra=a.extra_cities, include_excluded=a.include_excluded,
               sr_countries=("de", "es", "ch") if a.extra_cities else ("de",))

    with ThreadPoolExecutor(max_workers=a.workers) as ex:
        results = list(ex.map(lambda f: polite(f["ats"], lambda: sweep_feed(f, ctx)), feeds))

    reports, kept, near, quarantine = [], [], [], []
    seen = set()
    for rep, k, n, q in results:
        reports.append(rep)
        quarantine.extend(q)
        for row in k:
            u = norm_url(row["url"])
            if u not in seen:
                seen.add(u); kept.append(row)
        near.extend(n)
    kept.sort(key=lambda x: x["published_at"], reverse=True)   # newest first, then fresh before unknown-date
    kept.sort(key=lambda x: x["fresh"] is not True)
    near.sort(key=lambda x: x["published_at"], reverse=True)

    dropped = {}
    for rep in reports:
        for k2, v in (rep.get("dropped") or {}).items():
            dropped[k2] = dropped.get(k2, 0) + v
    status_counts = {}
    for rep in reports:
        status_counts[rep["status"]] = status_counts.get(rep["status"], 0) + 1
    by_ats = {}
    for rep in reports:
        b = by_ats.setdefault(rep["ats"], {"feeds": 0, "ok": 0, "empty": 0, "error": 0, "skipped_excluded": 0,
                                           "raw_postings": 0, "candidates": 0})
        b["feeds"] += 1; b[rep["status"]] += 1
        b["raw_postings"] += rep["raw_postings"]; b["candidates"] += rep["candidates"]

    run_id = now.strftime("%Y-%m-%dT%H%M%S%fZ")
    stem = "feeds-recall-" if a.include_excluded else "feeds-"
    out = (Path(a.out_dir) if a.out_dir else ROOT / "state") / f"{stem}{run_id}.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(kept, indent=1, ensure_ascii=False, allow_nan=False), encoding="utf-8")
    report = out.with_suffix(".run.json")
    failed = status_counts.get("error", 0)
    report.write_text(json.dumps({
        "fetched_at": now.isoformat(), "seed": str(a.seed), "feeds_in_seed": len(feeds),
        "days": a.days, "cutoff": ctx["cutoff"].isoformat(), "groups": groups, "extra_cities": a.extra_cities,
        "include_excluded": a.include_excluded, "candidate_file": out.name, "candidate_count": len(kept),
        "status_counts": status_counts, "failed_feeds": failed, "by_ats": by_ats, "dropped": dropped,
        "date_kinds": {k: v[1] for k, v in DATE_KIND.items()},
        "quarantined_possible_dupes": quarantine,
        "feeds": reports, "near_misses": near[:300]},
        indent=2, ensure_ascii=False, allow_nan=False, default=str), encoding="utf-8")

    fresh = [c for c in kept if c["fresh"]]
    english = [c for c in fresh if c["german"] in ("none", "preferred")]
    print(f"{len(feeds)} feeds: " + ", ".join(f"{k}={v}" for k, v in sorted(status_counts.items())))
    for ats, b in sorted(by_ats.items()):
        print(f"  {ats:16} feeds={b['feeds']:3} ok={b['ok']:3} empty={b['empty']:2} error={b['error']:2} "
              f"skipped={b['skipped_excluded']:2} raw={b['raw_postings']:5} candidates={b['candidates']}")
    print(f"\n{len(kept)} candidates ({len(fresh)} fresh <= {a.days}d, {len(english)} of those English-friendly); "
          f"{len(near)} near-miss titles kept in the run report")
    if quarantine:
        print(f"{len(quarantine)} held back: employer name close to a tracked or blocked company "
              f"(see quarantined_possible_dupes in the run report)")
    print("dropped: " + ", ".join(f"{k}={v}" for k, v in sorted(dropped.items())))
    for c in kept[:60]:
        flag = {"required": " [DE REQ]", "preferred": " [DE+]", "unknown": " [DE?]"}.get(c["german"], "")
        flag += f" [EXCLUDED: {c['tracked'][:40]}]" if c["tracked"] else ""
        flag += " [DEAD-OTHER-ROLE]" if c["dead_other_role"] else ""
        flag += " [DUPE?]" if c["dupe_warning"] else ""
        loc = {"germany": "DE", "remote_eu_unverified": "EU?", "extra_city": "XTRA"}[c["location_class"]]
        print(f"  {c['date_posted'] or '????-??-??'} {loc:4} {c['title'][:48]:48} {c['company'][:20]:20} {c['site'][6:]}{flag}")
    for rep in reports:
        if rep["status"] == "error":
            print(f"  ! {rep['ats']}:{rep['token']}: {rep.get('error')}"
                  + (f" (+{rep['error_count'] - 1} more)" if rep.get("error_count", 1) > 1 else ""), file=sys.stderr)
    print(f"\n-> {out}\nSource report -> {report}")
    print("Dates are the employer's own field (see date_kind). NOT verified and NOT screened: open every "
          "posting, then run skills/screen-job.md.")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
