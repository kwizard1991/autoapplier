"""Reusable job discovery and source diagnostics. See docs/search.md."""
import contextlib
import importlib.util
import io
import json
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location("feeds", Path(__file__).with_name("feeds-sweep.py"))
feeds = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(feeds)

NOW = datetime.now(timezone.utc)
FRESH = (NOW - timedelta(days=3)).isoformat()
STALE = (NOW - timedelta(days=40)).isoformat()
EN_JD = ("We are building agents with RAG and LLM evaluation. You will lead the team and own the roadmap. "
         "You have shipped production systems and you are fluent in English. We offer a great team, "
         "a budget for learning and the chance to build something new with us in Berlin. ") * 2
DE_JD = ("Wir suchen eine Person, die mit uns das Team aufbaut. Du bist für die KI-Strategie verantwortlich "
         "und arbeitest mit dem Vorstand zusammen. Wir bieten dir eine spannende Aufgabe und ein tolles Team. "
         "Bei uns hast du die Möglichkeit, die Zukunft der Firma zu gestalten und mit uns zu wachsen. ") * 2


def gh_list(*jobs):
    return {"jobs": [dict(id=i, title=t, absolute_url=f"https://job-boards.greenhouse.io/acme/jobs/{i}",
                          location={"name": loc}, first_published=d, updated_at=d, language="en",
                          company_name="Acme") for i, (t, loc, d) in enumerate(jobs, 1)]}


class FakeWeb:
    """url-prefix -> (status, content_type, body). Records every URL requested."""
    def __init__(self, routes):
        self.routes, self.seen = routes, []

    def __call__(self, url):
        self.seen.append(url)
        for prefix, resp in self.routes.items():
            if url.startswith(prefix):
                status, ctype, body = resp
                return status, ctype, body if isinstance(body, str) else json.dumps(body)
        return 404, "application/json", '{"status":404}'


class Base(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root / "state").mkdir()
        self.tracker([])

    def tracker(self, rows):
        (self.root / "tracker-MASTER.json").write_text(json.dumps(rows), encoding="utf-8")

    def seed(self, entries):
        import yaml
        path = self.root / "state" / "employer-feeds.yaml"
        path.write_text(yaml.safe_dump({"feeds": entries}), encoding="utf-8")
        return path

    def run_sweep(self, entries, routes, args=()):
        web = FakeWeb(routes)
        seed = self.seed(entries)
        argv = ["feeds-sweep", "--seed", str(seed), "--workers", "1"] + list(args)
        out = io.StringIO()
        with patch.object(feeds, "ROOT", self.root), patch.object(feeds, "http_get", web), \
             patch.object(sys, "argv", argv), contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            code = feeds.main()
        self.output, self.web = out.getvalue(), web
        cands = sorted(p for p in (self.root / "state").glob("feeds-*.json") if not p.name.endswith(".run.json"))
        rows = json.loads(cands[-1].read_text(encoding="utf-8"))
        report = json.loads(cands[-1].with_suffix(".run.json").read_text(encoding="utf-8"))
        return code, rows, report


class LocationTests(unittest.TestCase):
    def cls(self, *texts, **kw):
        return feeds.classify_location(list(texts), **kw)[0]

    def test_germany_by_city_country_and_code(self):
        self.assertEqual(self.cls("Berlin"), "germany")
        self.assertEqual(self.cls("Remote - Germany"), "germany")
        self.assertEqual(self.cls("Paris", countries={"DE"}), "germany")
        self.assertEqual(self.cls("München, Bayern"), "germany")
        self.assertEqual(self.cls("Berlin, DE"), "germany")

    def test_us_namesakes_are_not_germany(self):
        self.assertIsNone(self.cls("Berlin, NH"))
        self.assertIsNone(self.cls("Hamburg, NY, United States"))
        self.assertEqual(self.cls("Berlin; New York, NY"), "germany")

    def test_europe_remote_is_a_separate_unverified_lane(self):
        self.assertEqual(self.cls("Remote - Europe"), "remote_eu_unverified")
        self.assertEqual(self.cls("EMEA"), "remote_eu_unverified")
        self.assertEqual(self.cls("Remote (EU)"), "remote_eu_unverified")
        self.assertEqual(self.cls("Anywhere", remote=True), "remote_eu_unverified")

    def test_bare_remote_needs_a_german_employer(self):
        self.assertIsNone(self.cls("Remote"))
        self.assertEqual(self.cls("Remote", hq_country="DE"), "remote_eu_unverified")
        self.assertIsNone(self.cls("Remote", countries={"US"}, hq_country="DE"))

    def test_lowercase_eu_and_other_places_do_not_match(self):
        self.assertIsNone(self.cls("Neu-Isenburg area, eu-west"))
        self.assertIsNone(self.cls("London, United Kingdom"))

    def test_extra_cities_only_behind_flag(self):
        self.assertIsNone(self.cls("Madrid, Spain"))
        self.assertEqual(self.cls("Madrid, Spain", extra=True), "extra_city")
        self.assertEqual(self.cls("Zürich", extra=True), "extra_city")
        self.assertEqual(self.cls("Berlin or Barcelona", extra=True), "germany")


class GermanTests(unittest.TestCase):
    def g(self, text, title="Head of AI", hint=None):
        return feeds.german_screen(title, text, hint)["german"]

    def test_jd_in_german_is_required(self):
        self.assertEqual(self.g(DE_JD), "required")
        self.assertEqual(self.g(EN_JD, hint="de"), "required")

    def test_requirement_phrases(self):
        self.assertEqual(self.g(EN_JD + " Fluent German (C1) is required."), "required")
        self.assertEqual(self.g(EN_JD + " You speak German and English fluently."), "required")
        self.assertEqual(self.g(EN_JD + " Sehr gute Deutschkenntnisse in Wort und Schrift."), "required")

    def test_plus_is_preferred(self):
        self.assertEqual(self.g(EN_JD + " German is a plus."), "preferred")
        self.assertEqual(self.g(EN_JD + " Knowledge of German would be an advantage."), "preferred")
        self.assertEqual(self.g(EN_JD + "\n• Fluent English; German language skills are nice to have"), "preferred")

    def test_not_required_market_and_either_or_are_none(self):
        self.assertEqual(self.g(EN_JD + " German is not required."), "none")
        self.assertEqual(self.g(EN_JD + " You know the German market and German customers."), "none")
        self.assertEqual(self.g(EN_JD + " You support our German-speaking customers."), "none")
        self.assertEqual(self.g(EN_JD + " Fluent English or German."), "none")
        self.assertEqual(self.g(EN_JD + " We are a German company and our working language is English."), "none")
        self.assertEqual(self.g(EN_JD + " You have experience in German companies."), "none")

    def test_section_headings(self):
        jd = EN_JD + "\nRequired Hands-On Experience\nAgents and MCP.\nPreferred Qualifications\n" \
                     "Experience with works councils\nProfessional proficiency in German.\n"
        self.assertEqual(self.g(jd), "preferred")
        jd = EN_JD + "\nNice to have\nKubernetes\nWhat you bring\nFluent German (C1).\n"
        self.assertEqual(self.g(jd), "required")
        jd = EN_JD + "\nNice to have\nFluent German is required for this client-facing role.\n"
        self.assertEqual(self.g(jd), "required")

    def test_product_languages_are_not_a_requirement(self):
        jd = EN_JD + "\nOur customers need models that understand German and other European languages and meet regulatory requirements."
        self.assertEqual(self.g(jd), "none")
        self.assertEqual(self.g(EN_JD + "\nYou are fluent in German; our models serve German customers."), "required")

    def test_gender_tag_is_not_language(self):
        self.assertEqual(self.g(EN_JD, title="Head of AI (m/w/d)"), "none")

    def test_german_title(self):
        self.assertEqual(self.g(EN_JD, title="AI Lead (German speaking)"), "required")
        self.assertEqual(self.g("", title="Teamleiter KI (m/w/d)"), "required")

    def test_no_text_is_unknown_not_english(self):
        self.assertEqual(self.g(None), "unknown")


class DateTests(unittest.TestCase):
    def test_formats(self):
        self.assertEqual(feeds.parse_date(1765000000000).tzinfo, timezone.utc)
        self.assertEqual(feeds.parse_date("2026-11-26 08:39:10 UTC").isoformat(), "2026-11-26T08:39:10+00:00")
        self.assertEqual(feeds.parse_date("2026-09-29T19:14:49-04:00").isoformat(), "2026-09-29T23:14:49+00:00")
        self.assertEqual(feeds.parse_date("2026-12-01").isoformat(), "2026-12-01T00:00:00+00:00")
        self.assertEqual(feeds.parse_date("2026-12-01T19:04:53.532Z").hour, 19)
        self.assertIsNone(feeds.parse_date("not a date"))
        self.assertIsNone(feeds.parse_date(None))


class TitleNoiseTests(unittest.TestCase):
    def test_student_and_thesis_titles(self):
        junk = ["Pflichtpraktikum KI & Digital Transformation", "Working Student (f/m/d) AI Innovation",
                "Masterarbeit: KI-gestützte Vorhersage", "Master Thesis AI-Based Prediction",
                "Promotion - Physics-Informed AI", "PreMaster Programm - Gap Year - KI", "PhD Student in ML"]
        keep = ["Head of AI", "Head of Promotions", "Product Manager, Promotion Engine", "Senior Data Scientist"]
        self.assertTrue(all(feeds.EXTRA_JUNIOR.search(t) for t in junk))
        self.assertFalse(any(feeds.EXTRA_JUNIOR.search(t) for t in keep))


class SweepTests(Base):
    GH = {"company": "Acme", "ats": "greenhouse", "token": "acme"}

    def gh_routes(self, listing, content=EN_JD):
        return {"https://boards-api.greenhouse.io/v1/boards/acme/jobs/": (200, "application/json",
                                                                           {"content": content, "offices": [], "language": "en"}),
                "https://boards-api.greenhouse.io/v1/boards/acme/jobs": (200, "application/json", listing)}

    def test_greenhouse_fresh_title_location(self):
        code, rows, report = self.run_sweep([self.GH], self.gh_routes(gh_list(
            ("Head of AI", "Berlin, Germany", FRESH),
            ("Head of AI", "Berlin, Germany", STALE),
            ("Office Manager", "Berlin", FRESH),
            ("Head of AI", "San Francisco, CA", FRESH),
            ("Junior AI Engineer", "Berlin", FRESH),
            ("Senior Data Scientist", "Berlin", FRESH))))
        self.assertEqual(code, 0)
        self.assertEqual([r["title"] for r in rows], ["Head of AI"])
        r = rows[0]
        self.assertEqual((r["location_class"], r["german"], r["date_field"], r["fresh"]),
                         ("germany", "none", "first_published", True))
        feed = report["feeds"][0]
        self.assertEqual(feed["status"], "ok")
        self.assertEqual(feed["dropped"]["stale"], 1)
        self.assertEqual(feed["dropped"]["junior"], 1)
        self.assertEqual(feed["near_misses"], 1)          # Senior Data Scientist
        self.assertEqual(report["near_misses"][0]["title"], "Senior Data Scientist")
        self.assertEqual(sum("/jobs/" in u for u in self.web.seen), 1)

    def test_status_semantics(self):
        _, _, rep = self.run_sweep([self.GH], {"https://boards-api.greenhouse.io/": (200, "application/json", {"jobs": []})})
        self.assertEqual(rep["feeds"][0]["status"], "empty")
        code, _, rep = self.run_sweep([self.GH], {"https://boards-api.greenhouse.io/": (403, "text/html", "<html>blocked</html>")})
        self.assertEqual((code, rep["feeds"][0]["status"]), (1, "error"))
        self.assertIn("HTTP 403", rep["feeds"][0]["error"])
        code, _, rep = self.run_sweep([self.GH], {"https://boards-api.greenhouse.io/": (200, "text/html", "<html>challenge</html>")})
        self.assertEqual((code, rep["feeds"][0]["status"]), (1, "error"))
        code, _, rep = self.run_sweep([self.GH], {"https://boards-api.greenhouse.io/": (200, "application/json", {"nope": 1})})
        self.assertIn("schema", rep["feeds"][0]["error"])

    def test_one_failing_feed_keeps_the_others(self):
        entries = [self.GH, {"company": "Beta", "ats": "ashby", "token": "beta"}]
        routes = self.gh_routes(gh_list(("Head of AI", "Berlin", FRESH)))
        code, rows, rep = self.run_sweep(entries, routes)
        self.assertEqual(code, 1)
        self.assertEqual(len(rows), 1)
        self.assertEqual({f["token"]: f["status"] for f in rep["feeds"]}, {"acme": "ok", "beta": "error"})

    def test_stage_aware_exclusion(self):
        self.tracker([{"company": "Acme GmbH", "stage": "Applied"}])
        _, rows, rep = self.run_sweep([self.GH], self.gh_routes(gh_list(("Head of AI", "Berlin", FRESH))))
        self.assertEqual((rows, rep["feeds"][0]["status"]), ([], "skipped_excluded"))
        self.assertEqual(self.web.seen, [])                # no request for an excluded company
        _, rows, _ = self.run_sweep([self.GH], self.gh_routes(gh_list(("Head of AI", "Berlin", FRESH))),
                                    ["--include-excluded"])
        self.assertEqual(rows[0]["tracked"], "tracked (Applied)")

    def test_alias_and_shortlist(self):
        self.tracker([{"company": "Acme Property", "stage": "Applied"}])
        entry = {"company": "Acme Compass", "aliases": ["Acme Property"], "ats": "greenhouse", "token": "acme"}
        _, rows, rep = self.run_sweep([entry], self.gh_routes(gh_list(("Head of AI", "Berlin", FRESH))))
        self.assertEqual(rep["feeds"][0]["status"], "skipped_excluded")
        self.tracker([{"company": "Acme", "stage": "Shortlist"}])
        _, rows, rep = self.run_sweep([self.GH], self.gh_routes(gh_list(("Head of AI", "Berlin", FRESH))))
        self.assertEqual((rows, rep["feeds"][0]["status"]), ([], "skipped_excluded"))

    def test_dead_lead_url_dropped(self):
        (self.root / "state" / "dead-leads.md").write_text(
            "- 2026-12-01 | Acme | Head of AI | https://job-boards.greenhouse.io/acme/jobs/1 | KILLED: closed\n",
            encoding="utf-8")
        _, rows, rep = self.run_sweep([self.GH], self.gh_routes(gh_list(("Head of AI", "Berlin", FRESH),
                                                                         ("AI Lead", "Berlin", FRESH))))
        self.assertEqual([r["title"] for r in rows], ["AI Lead"])
        self.assertIn("closed", rows[0]["dead_other_role"])   # a posting-level kill: other roles kept, flagged

    def test_dead_lead_url_keeps_job_id_query(self):
        norm = feeds.norm_url
        self.assertNotEqual(norm("https://jobs.elastic.co/jobs?gh_jid=1"), norm("https://jobs.elastic.co/jobs?gh_jid=2"))
        self.assertEqual(norm("https://Jobs.elastic.co/jobs/?gh_jid=1&utm_source=x#apply"),
                         norm("https://jobs.elastic.co/jobs?gh_jid=1"))
        self.assertEqual(norm("https://jobs.ashbyhq.com/a/1?src=LinkedIn"), norm("https://jobs.ashbyhq.com/a/1/"))

    def test_greenhouse_offices_rescue_ambiguous_location(self):
        routes = self.gh_routes(gh_list(("Head of AI", "Hybrid", FRESH)))
        routes["https://boards-api.greenhouse.io/v1/boards/acme/jobs/"] = (200, "application/json", {
            "content": EN_JD, "language": "en", "offices": [{"name": "Munich", "location": "Munich, Germany"}]})
        _, rows, _ = self.run_sweep([self.GH], routes)
        self.assertEqual(rows[0]["location_class"], "germany")

    def test_ashby_lever_recruitee_workable(self):
        entries = [{"company": "A", "ats": "ashby", "token": "a"}, {"company": "L", "ats": "lever_eu", "token": "l"},
                   {"company": "R", "ats": "recruitee", "token": "r"}, {"company": "W", "ats": "workable", "token": "w"}]
        lever_ms = int((NOW - timedelta(days=2)).timestamp() * 1000)
        routes = {
            "https://api.ashbyhq.com/posting-api/job-board/a": (200, "application/json", {"jobs": [
                {"id": "1", "title": "AI Engineer", "jobUrl": "https://jobs.ashbyhq.com/a/1", "isListed": True,
                 "location": "Remote", "secondaryLocations": [{"location": "Berlin"}], "publishedAt": FRESH,
                 "descriptionPlain": EN_JD + " German is a plus.",
                 "compensation": {"summaryComponents": [{"compensationType": "Salary", "minValue": 90000,
                                                          "maxValue": 120000, "currencyCode": "EUR", "interval": "1 YEAR"}]}},
                {"id": "2", "title": "AI Engineer", "jobUrl": "https://jobs.ashbyhq.com/a/2", "isListed": False,
                 "location": "Berlin", "publishedAt": FRESH}]}),
            "https://api.eu.lever.co/v0/postings/l": (200, "application/json", [
                {"id": "x", "text": "Head of Data", "hostedUrl": "https://jobs.eu.lever.co/l/x", "country": "DE",
                 "categories": {"location": "Hamburg"}, "createdAt": lever_ms, "descriptionPlain": DE_JD}]),
            "https://r.recruitee.com/api/offers/": (200, "application/json", {"offers": [
                {"id": 7, "title": "Lead Data Scientist", "careers_url": "https://r.example/o/7", "location": "Remote job",
                 "country_code": "DE", "remote": True, "published_at": "2026-12-08 08:39:10 UTC",
                 "description": "<p>" + EN_JD + "</p>", "requirements": "", "translations": {"en": {}}}]}),
            "https://apply.workable.com/api/v1/widget/accounts/w": (200, "application/json", {"name": "W", "jobs": [
                {"shortcode": "AB", "title": "AI Product Manager", "url": "https://apply.workable.com/j/AB",
                 "city": "Paris", "country": "France", "published_on": FRESH[:10], "telecommuting": False,
                 "description": EN_JD}]}),
        }
        _, rows, rep = self.run_sweep(entries, routes)
        by = {r["board"]: r for r in rows}
        self.assertEqual(set(by), {"a", "l", "r"})      # Workable posting is in Paris
        self.assertEqual(by["a"]["german"], "preferred")
        self.assertEqual(by["a"]["salary_min"], 90000)
        self.assertEqual(by["l"]["german"], "required")
        self.assertEqual(by["l"]["date_field"], "createdAt")
        self.assertEqual(by["r"]["location_class"], "germany")
        self.assertEqual(rep["feeds"][0]["raw_postings"], 1)   # unlisted Ashby posting ignored

    def test_personio_german_only_posting(self):
        entry = {"company": "P", "ats": "personio", "token": "p"}
        def xml(*positions):
            body = "".join(f"<position><id>{i}</id><office>Berlin</office><name>{n}</name><createdAt>{FRESH}</createdAt>"
                           f"<jobDescriptions><jobDescription><name>Job</name><value><![CDATA[<p>{jd}</p>]]></value>"
                           f"</jobDescription></jobDescriptions></position>" for i, n, jd in positions)
            return f'<?xml version="1.0" encoding="UTF-8"?><workzag-jobs>{body}</workzag-jobs>'
        routes = {"https://p.jobs.personio.de/xml?language=en": (200, "text/xml", xml((1, "Head of AI", EN_JD))),
                  "https://p.jobs.personio.de/xml": (200, "text/xml", xml((1, "Head of AI", DE_JD), (2, "Head of Data", DE_JD)))}
        _, rows, _ = self.run_sweep([entry], routes)
        by = {r["title"]: r for r in rows}
        self.assertEqual(by["Head of AI"]["german"], "none")       # English version exists
        self.assertTrue(by["Head of AI"]["url"].endswith("?language=en"))
        self.assertEqual(by["Head of Data"]["german"], "required")  # German text

    def test_personio_english_listing_without_text_uses_default_text(self):
        entry = {"company": "P", "ats": "personio", "token": "p"}
        def xml(jd):
            return (f'<?xml version="1.0" encoding="UTF-8"?><workzag-jobs><position><id>7</id><office>Berlin</office>'
                    f'<name>Head of AI</name><createdAt>{FRESH}</createdAt><jobDescriptions><jobDescription>'
                    f'<name>Deine Aufgaben</name><value><![CDATA[{jd}]]></value></jobDescription></jobDescriptions>'
                    f'</position></workzag-jobs>')
        routes = {"https://p.jobs.personio.de/xml?language=en": (200, "text/xml", xml("")),
                  "https://p.jobs.personio.de/xml": (200, "text/xml", xml(f"<p>{DE_JD}</p>"))}
        _, rows, _ = self.run_sweep([entry], routes)
        self.assertEqual(rows[0]["german"], "required")
        self.assertEqual(rows[0]["url"], "https://p.jobs.personio.de/job/7")

    def test_personio_english_listing_with_german_text(self):
        entry = {"company": "P", "ats": "personio", "token": "p"}
        body = (f'<?xml version="1.0" encoding="UTF-8"?><workzag-jobs><position><id>1</id><office>München</office>'
                f'<name>Head of AI</name><createdAt>{FRESH}</createdAt><jobDescriptions><jobDescription><name>Job</name>'
                f'<value><![CDATA[<p>{DE_JD}</p>]]></value></jobDescription></jobDescriptions></position></workzag-jobs>')
        routes = {"https://p.jobs.personio.de/xml": (200, "text/xml", body)}
        _, rows, _ = self.run_sweep([entry], routes)
        self.assertEqual((rows[0]["german"], rows[0]["location_class"]), ("required", "germany"))

    def test_join_pagination_and_detail(self):
        entry = {"company": "J", "ats": "join", "token": "j"}
        def page(items, pc):
            return ('<html><script type="application/json" id="island-page-data">' +
                    json.dumps({"pageData": {"company": {"name": "J GmbH"}, "jobs": {
                        "items": items, "pagination": {"page": 1, "pageCount": pc}}}}) + "</script></html>")
        item = lambda i, t: {"id": i, "idParam": f"{i}-x", "title": t, "createdAt": FRESH,
                             "workplaceType": "HYBRID", "city": {"cityName": "Berlin", "countryName": "Germany"}}
        job = ('<script type="application/json" id="island-page-data">' +
               json.dumps({"pageData": {"job": {"description": "<p>" + EN_JD + "</p>", "language": {"iso6391": "en"}}}}) +
               "</script>")
        routes = {"https://join.com/companies/j?page=2": (200, "text/html", page([item(2, "AI Engineer")], 2)),
                  "https://join.com/companies/j/": (200, "text/html", job),
                  "https://join.com/companies/j": (200, "text/html", page([item(1, "Head of AI")], 2))}
        _, rows, rep = self.run_sweep([entry], routes)
        self.assertEqual(sorted(r["title"] for r in rows), ["AI Engineer", "Head of AI"])
        self.assertTrue(all(r["german"] == "none" for r in rows))
        self.assertEqual(rep["feeds"][0]["raw_postings"], 2)

    def test_smartrecruiters_language_code_and_country_filter(self):
        entry = {"company": "S", "ats": "smartrecruiters", "token": "S"}
        routes = {
            "https://api.smartrecruiters.com/v1/companies/S/postings?": (200, "application/json", {
                "totalFound": 1, "content": [{"id": "9", "name": "Head of AI", "releasedDate": FRESH,
                                              "ref": "https://api.smartrecruiters.com/v1/companies/S/postings/9",
                                              "language": {"code": "de"},
                                              "location": {"city": "Berlin", "country": "de", "fullLocation": "Berlin, Germany"}}]}),
            "https://api.smartrecruiters.com/v1/companies/S/postings/9": (200, "application/json", {
                "language": {"code": "de"}, "jobAd": {"sections": {"jobDescription": {"text": DE_JD}}}})}
        _, rows, _ = self.run_sweep([entry], routes)
        self.assertEqual(rows[0]["german"], "required")
        self.assertIn("country=de", self.web.seen[0])

    def test_seed_validation(self):
        bad = self.seed([{"company": "X", "ats": "taleo", "token": "x"}])
        out = io.StringIO()
        with patch.object(sys, "argv", ["feeds-sweep", "--seed", str(bad)]), contextlib.redirect_stderr(out):
            self.assertEqual(feeds.main(), 2)

    def test_title_groups_come_from_jobspy(self):
        self.assertIs(feeds.GROUPS, feeds.jobspy.GROUPS)
        m = feeds.title_matcher(["leadership"])
        self.assertEqual(m("Head of AI & Data"), ("leadership", "Head of AI"))
        self.assertIsNone(m("Head of Earth System Science"))


class ReviewRound1Tests(Base):
    """Regression cases for feed and screening boundaries."""
    GH = {"company": "Acme", "ats": "greenhouse", "token": "acme"}

    def gh_routes(self, listing, detail=(200, "application/json", {"content": EN_JD, "offices": [], "language": "en"})):
        return {"https://boards-api.greenhouse.io/v1/boards/acme/jobs/": detail,
                "https://boards-api.greenhouse.io/v1/boards/acme/jobs": (200, "application/json", listing)}

    def test_body_decoding_without_charset_is_utf8(self):
        self.assertEqual(feeds.decode_body("München (81671)".encode("utf-8"), "text/xml"), "München (81671)")
        self.assertEqual(feeds.decode_body("Köln".encode("latin-1"), "text/html; charset=ISO-8859-1"), "Köln")
        self.assertEqual(feeds.decode_body("Düsseldorf".encode("utf-8"), "application/json"), "Düsseldorf")
        self.assertEqual(feeds.classify_location(["München (81671)"])[0], "germany")

    def test_possible_dupe_of_applied_company_is_quarantined(self):
        self.tracker([{"company": "Pineglass Parts", "stage": "Applied"}])
        entry = {"company": "Pineglass GmbH", "ats": "greenhouse", "token": "acme"}
        self.assertEqual(feeds.exclusion(["Pineglass GmbH"], {feeds.company_key("Pineglass Parts")}),
                         "hard_possible")
        code, rows, rep = self.run_sweep([entry], self.gh_routes(gh_list(("Head of AI", "Berlin", FRESH))))
        self.assertEqual(rows, [])
        self.assertEqual(len(rep["quarantined_possible_dupes"]), 1)
        self.assertEqual(rep["feeds"][0]["quarantined"], 1)

    def test_every_tracked_stage_is_excluded(self):
        for stage in ("Lead", "Shortlist", "Applied", "Offer", "Interview", "Rejected", "SomeNewStage", ""):
            self.tracker([{"company": "Acme", "stage": stage}])
            _, rows, rep = self.run_sweep([self.GH], self.gh_routes(gh_list(("Head of AI", "Berlin", FRESH))))
            self.assertEqual(rep["feeds"][0]["status"], "skipped_excluded", stage)
        self.tracker([{"company": "Someone Else", "stage": "Applied"}])
        _, rows, _ = self.run_sweep([self.GH], self.gh_routes(gh_list(("Head of AI", "Berlin", FRESH))))
        self.assertEqual(len(rows), 1)

    def test_missing_tracker_refuses_to_run(self):
        (self.root / "tracker-MASTER.json").unlink()
        seed = self.seed([self.GH])
        out = io.StringIO()
        with patch.object(feeds, "ROOT", self.root), patch.object(sys, "argv", ["feeds-sweep", "--seed", str(seed)]), \
             contextlib.redirect_stderr(out):
            self.assertEqual(feeds.main(), 2)

    def test_bad_aliases_fail_seed_validation(self):
        for aliases in ([123], "Acme Inc", [""]):
            bad = self.seed([dict(self.GH, aliases=aliases)])
            with self.assertRaises(ValueError):
                feeds.load_seed(bad)

    def test_german_requirement_false_negatives(self):
        g = lambda t: feeds.german_screen("Head of AI", EN_JD + "\n" + t)["german"]
        self.assertEqual(g("Fluency in German and English is required, ideally C1."), "required")
        self.assertEqual(g("You don't need to be a native speaker, but fluent German (C1) is required."), "required")
        self.assertEqual(g("Requirements\nStrong Python, ideally PyTorch\nFluent German and English"), "required")
        self.assertEqual(g("German required."), "required")
        self.assertEqual(g("Must have German."), "required")
        self.assertEqual(g("German mandatory."), "required")
        self.assertEqual(g("Our working language is English, but business German is required."), "required")
        self.assertEqual(g("Very good German and English skills, other languages are a plus."), "required")
        self.assertEqual(g("Excellent German, ideally C2."), "required")

    def test_german_preferred_still_preferred(self):
        g = lambda t: feeds.german_screen("Head of AI", EN_JD + "\n" + t)["german"]
        self.assertEqual(g("Fluent English is a must, German is a plus."), "preferred")
        self.assertEqual(g("Knowledge of German, French or Spanish is a plus."), "preferred")
        self.assertEqual(g("German is a plus, not a requirement."), "preferred")
        self.assertEqual(g("German is not required."), "none")

    def test_short_texts(self):
        self.assertEqual(feeds.german_screen("Head of AI", "Du baust mit uns die KI-Plattform und wir wachsen.")["german"],
                         "required")
        self.assertEqual(feeds.german_screen("Head of AI", "Build our AI platform.")["german"], "unknown")

    def test_failed_detail_call_makes_the_feed_an_error(self):
        routes = self.gh_routes(gh_list(("Head of AI", "Berlin", FRESH)), detail=(429, "text/html", "slow down"))
        code, rows, rep = self.run_sweep([self.GH], routes)
        self.assertEqual(code, 1)
        self.assertEqual(rep["feeds"][0]["status"], "error")
        self.assertIn("HTTP 429", rep["feeds"][0]["error"])
        self.assertEqual(rows[0]["german"], "unknown")        # the row read before the failure is kept

    def test_failed_rescue_detail_is_an_error_not_a_silent_drop(self):
        routes = self.gh_routes(gh_list(("Head of AI", "Hybrid", FRESH)), detail=(403, "text/html", "no"))
        code, rows, rep = self.run_sweep([self.GH], routes)
        self.assertEqual((code, rep["feeds"][0]["status"]), (1, "error"))
        self.assertEqual(rep["feeds"][0]["dropped"].get("location_unknown_detail_failed"), 1)

    def test_partial_pages_kept_when_a_later_page_fails(self):
        entry = {"company": "L", "ats": "lever", "token": "l"}
        ms = int((NOW - timedelta(days=2)).timestamp() * 1000)
        page1 = [{"id": str(i), "text": "Head of AI" if i == 0 else "Office Manager", "hostedUrl": f"https://jobs.lever.co/l/{i}",
                  "country": "DE", "categories": {"location": "Berlin"}, "createdAt": ms, "descriptionPlain": EN_JD}
                 for i in range(100)]
        routes = {"https://api.lever.co/v0/postings/l?mode=json&skip=0": (200, "application/json", page1),
                  "https://api.lever.co/v0/postings/l?mode=json&skip=100": (500, "text/html", "oops")}
        code, rows, rep = self.run_sweep([entry], routes)
        self.assertEqual((code, rep["feeds"][0]["status"], rep["feeds"][0]["raw_postings"]), (1, "error", 100))
        self.assertEqual([r["title"] for r in rows], ["Head of AI"])

    def test_dead_postings_files_and_job_ids_across_hosts(self):
        (self.root / "state" / "dead-postings-2026-12-02.md").write_text(
            "- 2026-12-02 | Acme | Head of AI | https://job-boards.eu.greenhouse.io/acme/jobs/4852654101 | STALE\n",
            encoding="utf-8")
        listing = {"jobs": [dict(id=4852654101, title="Head of AI", location={"name": "Berlin"}, first_published=FRESH,
                                 absolute_url="https://careers.acme.com/jobs?gh_jid=4852654101", company_name="Acme"),
                            dict(id=4852654102, title="AI Lead", location={"name": "Berlin"}, first_published=FRESH,
                                 absolute_url="https://careers.acme.com/jobs?gh_jid=4852654102", company_name="Acme")]}
        _, rows, rep = self.run_sweep([self.GH], self.gh_routes(listing))
        self.assertEqual([r["title"] for r in rows], ["AI Lead"])
        self.assertEqual(rep["feeds"][0]["dropped"]["dead_lead_url"], 1)

    def test_a_ledger_key_matching_many_postings_drops_none(self):
        (self.root / "state" / "dead-leads.md").write_text(
            "- 2026-12-09 | Acme | Head of AI | https://careers.acme.com/open | KILLED: stale\n", encoding="utf-8")
        listing = {"jobs": [dict(id=i, title=t, location={"name": "Berlin"}, first_published=FRESH,
                                 absolute_url="https://careers.acme.com/open", company_name="Acme")
                            for i, t in ((1, "Head of AI"), (2, "AI Lead"))]}
        _, rows, rep = self.run_sweep([self.GH], self.gh_routes(listing))
        self.assertEqual(len(rows), 1)                       # dropped by URL dedupe only, not by the ledger
        self.assertNotIn("dead_lead_url", rep["feeds"][0]["dropped"])
        self.assertIn("matched 2 postings", rep["feeds"][0]["dead_lead_ambiguous"][0])

    def test_company_level_kill_blocks_the_company(self):
        (self.root / "state" / "dead-leads.md").write_text(
            "- 2026-12-08 | Acme | Head of Data | https://x.example/1 | KILLED: hours/culture (Glassdoor)\n",
            encoding="utf-8")
        _, rows, rep = self.run_sweep([self.GH], self.gh_routes(gh_list(("Head of AI", "Berlin", FRESH))))
        self.assertEqual((rows, rep["feeds"][0]["status"]), ([], "skipped_excluded"))
        self.assertIn("company-level", rep["feeds"][0]["note"])

    def test_role_level_kill_drops_the_same_role_at_a_new_url(self):
        (self.root / "state" / "dead-leads.md").write_text(
            "- 2026-12-08 | Acme | Head of AI (m/w/d) | https://old.example/9 | KILLED: German required\n",
            encoding="utf-8")
        _, rows, rep = self.run_sweep([self.GH], self.gh_routes(gh_list(("Head of AI", "Berlin", FRESH),
                                                                         ("Senior AI Engineer", "Berlin", FRESH))))
        self.assertEqual([r["title"] for r in rows], ["Senior AI Engineer"])
        self.assertEqual(rep["feeds"][0]["dropped"]["dead_role"], 1)
        self.assertIn("German required", rows[0]["dead_other_role"])

    def test_location_negation_codes_states_and_guards(self):
        cls = lambda *t, **kw: feeds.classify_location(list(t), **kw)[0]
        self.assertIsNone(cls("Remote - Europe (excluding Germany)"))
        self.assertEqual(cls("Remote, DE"), "germany")
        self.assertEqual(cls("DE - Remote"), "germany")
        self.assertEqual(cls("Bayern"), "germany")
        self.assertIsNone(cls("Wilmington, DE"))
        self.assertIsNone(cls("Dresden, United States"))
        self.assertIsNone(cls("Berlin, Connecticut"))
        self.assertEqual(cls("Berlin, London, New York"), "germany")
        self.assertEqual(cls("Berlin, in office 3 days"), "germany")
        self.assertIsNone(cls("Paris, France - EMEA"))
        self.assertEqual(cls("Remote - EMEA"), "remote_eu_unverified")
        self.assertEqual(cls("Heilbronn"), "germany")

    def test_recall_run_gets_its_own_file_name(self):
        self.tracker([{"company": "Acme", "stage": "Applied"}])
        self.run_sweep([self.GH], self.gh_routes(gh_list(("Head of AI", "Berlin", FRESH))), ["--include-excluded"])
        names = [p.name for p in (self.root / "state").glob("feeds-*.json")]
        self.assertTrue(names and all(n.startswith("feeds-recall-") for n in names))

    def test_only_without_match_exits_2(self):
        seed = self.seed([self.GH])
        out = io.StringIO()
        with patch.object(feeds, "ROOT", self.root), \
             patch.object(sys, "argv", ["feeds-sweep", "--seed", str(seed), "--only", "nomatch"]), \
             contextlib.redirect_stderr(out):
            self.assertEqual(feeds.main(), 2)

    def test_epoch_seconds(self):
        self.assertEqual(feeds.parse_date(1764000000).year, 2025)
        self.assertEqual(feeds.parse_date(1764000000000).year, 2025)


if __name__ == "__main__":
    unittest.main()
