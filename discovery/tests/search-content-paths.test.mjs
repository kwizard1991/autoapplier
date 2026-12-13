import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { searchJobs } from "../search.mjs";

const jobUrl = "https://www.arbeitnow.com/jobs/fixture-ai-engineer";
const resultTitle = "AI Engineer";
const resultHtml = `<!doctype html><html><head><title>Results</title></head><body>
  <article class="result">
    <a class="result__a" href="${jobUrl}">${resultTitle}</a>
    <p class="result__snippet">Diagnose access denied errors in data pipelines.</p>
  </article>
</body></html>`;
const accessDeniedHtml = `<!doctype html><html><head><title>Access denied</title></head>
  <body><h1>Access denied</h1><p>Your request is blocked.</p></body></html>`;
const challengeHtml = `<!doctype html><html><head><title>Just a moment...</title></head>
  <body><form id="challenge-form" action="/cdn-cgi/challenge-platform/verify">
    <p>Verify you are human to continue.</p><input name="challenge-token">
  </form></body></html>`;
const supportHtml = `<!doctype html><html><head><title>Service temporarily unavailable</title></head>
  <body><h1>Scheduled maintenance</h1>
    <p>If you see an access denied error after service is restored, contact support.</p>
  </body></html>`;
const malformedJson = `{"results":[{"url":"${jobUrl}","title":"Diagnose access denied errors"`;
const validJson = JSON.stringify({
  results: [{ url: jobUrl, title: resultTitle, company: "Example Company", location: "Berlin" }],
});

async function fixture(t, status, contentType, body) {
  const root = await mkdtemp(join(tmpdir(), "discovery-search-acceptance-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = join(root, "state", "discovery");
  await mkdir(stateDir, { recursive: true });
  await mkdir(join(root, "discovery"));
  await copyFile(
    new URL("../search-sources.json", import.meta.url),
    join(root, "discovery", "search-sources.json"),
  );

  const requests = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    response.writeHead(status, { "content-type": contentType });
    response.end(body);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));

  return {
    requests,
    stateDir,
    options: {
      root,
      output: "state/discovery/search-results.json",
      queries: ["AI Engineer"],
      locations: ["Berlin"],
      sources: ["arbeitnow"],
      searchUrl: `http://127.0.0.1:${server.address().port}/search`,
      allowLoopback: true,
    },
  };
}

async function checkResultHtml(t) {
  const { options, requests } = await fixture(t, 200, "text/html", resultHtml);
  const { leads, report } = await searchJobs(options);

  assert.equal(requests.length, 1);
  assert.equal(report.cells.length, 1);
  assert.equal(report.cells[0].status, "needs_normalization");
  assert.equal(report.cells[0].sourceId, "arbeitnow");
  assert.equal(report.hasFailures, false);
  assert.equal(report.provider, options.searchUrl);
  assert.deepEqual(leads, []);
  assert.equal(report.unresolved.length, 1);
  const [hit] = report.unresolved;
  assert.equal(hit.url, jobUrl);
  assert.equal(hit.searchTitle, resultTitle);
  assert.equal(hit.provenance.sourceId, "arbeitnow");
  assert.match(hit.provenance.query, /AI Engineer/i);
  assert.equal(hit.provenance.searchLocation, "Berlin");
}

async function checkProviderFailure(t, status, contentType, body, expectedStatus, reason) {
  const { options, requests } = await fixture(t, status, contentType, body);
  const { leads, report } = await searchJobs(options);

  assert.equal(requests.length, 1);
  assert.deepEqual(leads, []);
  assert.deepEqual(report.unresolved, []);
  assert.equal(report.cells.length, 1);
  const [cell] = report.cells;
  assert.equal(cell.status, expectedStatus);
  assert.equal(cell.stage, "search_provider");
  assert.equal(cell.sourceId, "arbeitnow");
  assert.equal(report.provider, options.searchUrl);
  assert.equal(report.hasFailures, true);
  assert.match(cell.reason, reason);
  assert.match(cell.workaround, /\S/);
}

const malformedDiagnostic = /(?:malformed|invalid|pars(?:e|ing)|syntax).*json|json.*(?:malformed|invalid|pars(?:e|ing)|syntax)/i;
const challengeDiagnostic = /challenge|access denied|block|verif/i;

test("search-html-result-snippet-access-text", async (t) => {
  await t.test("keeps a genuine result whose snippet mentions access denied", checkResultHtml);
  await t.test("blocks a standalone Access denied heading", (subtest) =>
    checkProviderFailure(subtest, 200, "text/html", accessDeniedHtml, "blocked", challengeDiagnostic));
  await t.test("blocks a 503 challenge form", (subtest) =>
    checkProviderFailure(subtest, 503, "text/html", challengeHtml, "blocked", challengeDiagnostic));
});

test("search-malformed-json-access-text", (t) =>
  checkProviderFailure(t, 200, "application/json", malformedJson, "unavailable", malformedDiagnostic));

test("search-provider-challenge-page-evidence", async (t) => {
  await t.test("accepts result anchors on an ordinary HTML page", checkResultHtml);
  await t.test("reports 503 maintenance with incidental access text as unavailable", (subtest) =>
    checkProviderFailure(subtest, 503, "text/html", supportHtml, "unavailable", /503|unavailable/i));
  await t.test("reports a JSON parsing failure with incidental access text", (subtest) =>
    checkProviderFailure(subtest, 200, "application/json", malformedJson, "unavailable", malformedDiagnostic));
  await t.test("blocks a challenge form served with 202", (subtest) =>
    checkProviderFailure(subtest, 202, "text/html", challengeHtml, "blocked", challengeDiagnostic));
});

test("search-output-windows-ordinary-paths", async (t) => {
  const invalidOutputs = [
    "state/discovery/last-run.json./child.json",
    "state/discovery/last-run.json /child.json",
    "state/discovery/last-run.json:stream.json",
    "state/discovery/search-results:stream.json",
    "state/discovery/folder:stream/child.json",
  ];
  for (const output of invalidOutputs) {
    await t.test(`rejects ${JSON.stringify(output)} before network or writes`, async (subtest) => {
      const { options, requests, stateDir } = await fixture(subtest, 200, "application/json", validJson);
      await assert.rejects(() => searchJobs({ ...options, output }));
      assert.deepEqual(requests, []);
      assert.deepEqual(await readdir(stateDir), []);
    });
  }

  await t.test("writes ordinary forward-slash relative JSON and its report", async (subtest) => {
    const { options, requests, stateDir } = await fixture(subtest, 200, "application/json", validJson);
    const { leads, report } = await searchJobs(options);

    assert.equal(requests.length, 1);
    assert.equal(report.hasFailures, false);
    assert.equal(report.cells[0].status, "ok");
    assert.equal(leads.length, 1);
    assert.equal(leads[0].url, jobUrl);
    assert.deepEqual(JSON.parse(await readFile(join(stateDir, "search-results.json"), "utf8")), leads);
    const savedReport = JSON.parse(await readFile(join(stateDir, "search-results.run.json"), "utf8"));
    assert.equal(savedReport.kind, "discovery-source-search");
    assert.deepEqual(savedReport.cells, report.cells);
  });
});
