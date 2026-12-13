"""Reusable job discovery and source diagnostics. See docs/search.md."""
import contextlib
import importlib.util
import io
import json
import logging
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location("sweep", Path(__file__).with_name("jobspy-sweep.py"))
sweep = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(sweep)


class Rows:
    def __init__(self, rows):
        self.rows = rows

    def iterrows(self):
        return enumerate(self.rows)


def job(**changes):
    row = dict(title="Head of AI", company="Fresh Example", job_url="https://example.org/jobs/1",
               site="indeed", location="Berlin, Germany", date_posted="2026-10-05")
    row.update(changes)
    return row


class SweepTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.calls = []

    def run_sweep(self, rows=None, args=None, scraper=None):
        def fetch(**kwargs):
            self.calls.append(kwargs)
            return Rows(rows if rows is not None else [job()])
        fake = types.SimpleNamespace(scrape_jobs=scraper or fetch)
        argv = ["jobspy-sweep", "--title", "Head of AI"] + (args or [])
        output = io.StringIO()
        with patch.object(sweep, "ROOT", self.root), patch.object(sys, "argv", argv), \
             patch.dict(sys.modules, {"jobspy": fake}), contextlib.redirect_stdout(output), \
             contextlib.redirect_stderr(output):
            code = sweep.main()
        candidates = sorted(p for p in (self.root / "state").glob("jobspy-*.json")
                            if not p.name.endswith(".run.json"))
        self.output = output.getvalue()
        return code, json.loads(candidates[-1].read_text(encoding="utf-8")) if candidates else []

    def reports(self):
        return [json.loads(p.read_text(encoding="utf-8"))
                for p in (self.root / "state").glob("*.run.json")]

    def test_default_uses_indeed_only(self):
        self.run_sweep()
        self.assertEqual(self.calls[0]["site_name"], ["indeed"])

    def test_missing_values_stay_unknown(self):
        _, rows = self.run_sweep([job(is_remote=float("nan"), currency=float("nan"),
                                     date_posted=float("nan"), location=float("nan"))])
        self.assertIsNone(rows[0]["is_remote"])
        self.assertEqual(rows[0]["currency"], "")
        self.assertEqual(rows[0]["date_posted"], "")
        self.assertEqual(rows[0]["location"], "")

    def test_missing_identity_or_url_is_not_a_candidate(self):
        _, rows = self.run_sweep([job(company=float("nan")), job(job_url=float("nan"))])
        self.assertEqual(rows, [])

    def test_gender_marker_is_not_a_german_requirement(self):
        _, rows = self.run_sweep([job(title="Head of AI (m/w/d)")])
        self.assertFalse(rows[0]["german_flag"])
        _, rows = self.run_sweep([job(title="Head of AI - fließend Deutsch")])
        self.assertTrue(rows[0]["german_flag"])

    def test_salary_period_and_origin_survive(self):
        _, rows = self.run_sweep([job(min_amount=9000, max_amount=11000,
                                     currency="EUR", interval="monthly", salary_source="direct_data")])
        self.assertEqual(rows[0].get("salary_interval"), "monthly")
        self.assertEqual(rows[0].get("salary_source"), "direct_data")
        self.assertIn("monthly", self.output)

    def test_partial_salary_band_does_not_crash(self):
        code, rows = self.run_sweep([job(min_amount=120000, max_amount=float("nan"), currency="EUR")])
        self.assertEqual(code, 0)
        self.assertIsNone(rows[0]["salary_max"])

    def test_separate_runs_preserve_both_outputs(self):
        self.run_sweep()
        self.run_sweep()
        outputs = [p for p in (self.root / "state").glob("jobspy-*.json")
                   if not p.name.endswith(".run.json")]
        self.assertEqual(len(outputs), 2)
        self.assertEqual(len(self.reports()), 2)

    def test_source_failure_keeps_other_source_results(self):
        def fetch(**kwargs):
            self.calls.append(kwargs)
            if kwargs["site_name"] == ["linkedin"]:
                raise RuntimeError("HTTP 429")
            return Rows([job()])
        code, rows = self.run_sweep(args=["--sites", "indeed,linkedin"], scraper=fetch)
        self.assertEqual([c["site_name"] for c in self.calls], [["indeed"], ["linkedin"]])
        self.assertEqual(code, 1)
        self.assertEqual(len(rows), 1)
        self.assertEqual([q["status"] for q in self.reports()[0]["queries"]], ["ok", "error"])

    def test_logged_error_is_not_a_successful_empty_search(self):
        logger = logging.getLogger("JobSpy:Indeed")
        logger.propagate = False
        def fetch(**kwargs):
            logger.error("Indeed response status code 403")
            return Rows([])
        code, _ = self.run_sweep(scraper=fetch)
        self.assertEqual(code, 1)
        self.assertEqual(self.reports()[0]["queries"][0]["status"], "error")

    def test_empty_without_diagnostics_is_explicitly_unverified(self):
        code, _ = self.run_sweep(rows=[])
        self.assertEqual(code, 0)
        self.assertEqual(self.reports()[0]["queries"][0]["status"], "empty_unverified")

    def test_installed_indeed_http_failures_logged_at_info_are_reported(self):
        import jobspy
        import requests
        for status in (403, 500):
            with self.subTest(status=status):
                response = requests.Response()
                response.status_code = status
                with patch("requests.sessions.Session.post", return_value=response):
                    code, rows = self.run_sweep(scraper=jobspy.scrape_jobs)
                self.assertEqual(code, 1)
                self.assertEqual(rows, [])
                report = self.reports()[-1]
                self.assertEqual(report["queries"][0]["status"], "error")
                self.assertTrue(any(str(status) in r["message"]
                                    for r in report["queries"][0]["diagnostics"]))

    def test_installed_indeed_partial_page_failure_preserves_candidates(self):
        import jobspy
        import requests
        from jobspy.indeed import Indeed
        from jobspy.model import JobPost
        first = requests.Response()
        first.status_code = 200
        first._content = json.dumps({"data": {"jobSearch": {
            "results": [{"job": {"key": "fixture-1"}}], "pageInfo": {"nextCursor": "next-page"}
        }}}).encode()
        failed = requests.Response()
        failed.status_code = 429
        def process(scraper, raw):
            return JobPost(title="Head of AI", company="Fresh Example",
                           job_url="https://example.org/jobs/1", location=None)
        with patch("requests.sessions.Session.post", side_effect=[first, failed]), \
             patch.object(Indeed, "_process_job", new=process):
            code, rows = self.run_sweep(scraper=jobspy.scrape_jobs)
        self.assertEqual(code, 1)
        self.assertEqual(len(rows), 1)
        query = self.reports()[0]["queries"][0]
        self.assertEqual(query["raw_results"], 1)
        self.assertEqual(query["status"], "error")

    def test_progress_info_is_not_a_source_failure(self):
        diagnostic = sweep.Diagnostics()
        diagnostic.emit(logging.LogRecord("JobSpy:Indeed", logging.INFO, "", 0,
                                           "search page: 1 / 1", (), None))
        self.assertFalse(diagnostic.failed())
        self.assertEqual(diagnostic.records, [])

    def test_explicit_google_query_includes_title_and_location(self):
        self.run_sweep(args=["--sites", "google", "--location", "Munich, Germany"])
        self.assertIn("Head of AI", self.calls[0].get("google_search_term", ""))
        self.assertIn("Munich, Germany", self.calls[0].get("google_search_term", ""))



class RoleLevelDeadLeadsTests(unittest.TestCase):
    """Dead-leads lines block a company only for company-level reasons (2026-12-09)."""

    def same(self, a, b):
        return sweep.same_role(sweep.role_words(a), sweep.role_words(b))

    def test_same_role_needs_identical_title_words(self):
        self.assertTrue(self.same("Lead AI Engineer", "AI Lead Engineer (m/f/d)"))
        self.assertTrue(self.same("Lead AI Engineer", "Lead AI Engineer (Hybrid)"))
        self.assertFalse(self.same("Forward Deployed Engineer, Munich", "Forward Deployed Engineer, Berlin"))
        self.assertFalse(self.same("Head of Data", "Head of Data & AI"))
        self.assertFalse(self.same("Senior Data Scientist", "Senior Data Scientist - Research EU/UK"))

    def test_same_role_seniority(self):
        self.assertFalse(self.same("AI Engineer", "Senior AI Engineer"))
        self.assertTrue(self.same("Sr. Data Science Manager", "Senior Data Science Manager"))
        self.assertTrue(self.same("VP AI", "Vice President AI"))
        self.assertTrue(self.same("(Senior) GenAI Engineer", "Senior GenAI Engineer"))
        self.assertTrue(self.same("(Senior) GenAI Engineer", "GenAI Engineer"))
        self.assertFalse(self.same("Director", "Director"))  # no content words: never a match

    def test_load_excluded_splits_company_and_role_level(self):
        root = Path(tempfile.mkdtemp())
        self.addCleanup(lambda: __import__("shutil").rmtree(root, ignore_errors=True))
        (root / "state").mkdir()
        (root / "tracker-MASTER.json").write_text(json.dumps([
            {"company": "Birch Relay Energy", "stage": "Applied"},
            {"company": "Archive Loom", "stage": "Shortlist"},
            {"company": "Paper Circuit Telecom", "stage": "Rejected"}]), encoding="utf-8")
        line = "- 2026-12-09 | {} | {} | https://example.org | {}"
        (root / "state" / "dead-leads.md").write_text("\n".join([
            "- Date | Company | Role | URL | KILLED: reason",
            line.format("Amber Orchard", "Lead AI Engineer", "KILLED: stale, first published 2026-04-28"),
            line.format("Quartz Meadow", "Head of Data", "KILLED: overtime requirement"),
            line.format("Pollen Relay", "AI Engineer", "ASK-owner: defence customers; GERMAN REQUIRED"),
            line.format("Cedar Circuit", "AI Lead", "STALE (2026-08-04) and defence"),
            line.format("Birch Relay", "Head of Data", "DEAD: page not found"),
            line.format("Archive Loom Software", "Head of Data", "DEAD: not among open roles"),
            line.format("Maple Dock", "Python Engineer", "KILLED: closed, US-based only, contractor"),
            line.format("Paper Mobile", "Head of AI", "EXCLUDED: Paper Circuit Telecom is tracked"),
            line.format("Winter Lantern", "Senior FDE", "DEAD: no longer available"),
            line.format("Cobalt Filing", "Director AI", "SKIPPED by owner (posting was stale)")]), encoding="utf-8")
        (root / "state" / "dead-postings-2026-11-30.md").write_text(
            line.format("Harbor Prism", "FDE", "KILLED: sentiment cluster") + "\n"
            + line.format("Velvet Clock", "Sr. Data Science Manager", "DEAD: job URL redirects"), encoding="utf-8")
        with patch.object(sweep, "ROOT", root), patch.object(sweep, "FORCE_COMPANY", {"winter lantern"}):
            keys, labels, dead = sweep.load_excluded()
        for company in ["Quartz Meadow", "Pollen Relay", "Cedar Circuit", "Birch Relay", "Archive Loom Software", "Maple Dock",
                        "Paper Mobile", "Winter Lantern", "Cobalt Filing", "Harbor Prism", "Birch Relay Energy"]:
            self.assertEqual(sweep.dupe_status(company, keys), "exact", company)
        self.assertEqual(sorted(dead), ["amber orchard", "velvet clock"])
        self.assertNotIn("company", keys)  # the header row is not a company
        self.assertTrue(sweep.same_role(dead["velvet clock"][0][0], sweep.role_words("Senior Data Science Manager")))

    def test_released_company_keeps_other_roles_with_a_flag(self):
        root = Path(tempfile.mkdtemp())
        self.addCleanup(lambda: __import__("shutil").rmtree(root, ignore_errors=True))
        (root / "state").mkdir()
        (root / "state" / "dead-leads.md").write_text(
            "- 2026-12-09 | Amber Orchard | Head of AI | https://example.org | KILLED: stale, posted 2026-04-28",
            encoding="utf-8")
        rows = [job(company="Amber Orchard", title="Head of AI", job_url="https://example.org/1"),
                job(company="Amber Orchard", title="Head of AI Engineering", job_url="https://example.org/2")]
        case = SweepTests("test_default_uses_indeed_only")
        case.setUp()
        self.addCleanup(case.temp.cleanup)
        case.root = root
        code, found = case.run_sweep(rows=rows, args=["--title", "Head of AI Engineering"])
        self.assertEqual([c["title"] for c in found], ["Head of AI Engineering"])
        self.assertIn("stale", found[0]["dead_other_role"])
        self.assertEqual(json.loads(next((root / "state").glob("*.run.json")).read_text(encoding="utf-8"))["dropped"]["dead_role"], 1)

if __name__ == "__main__":
    unittest.main()
