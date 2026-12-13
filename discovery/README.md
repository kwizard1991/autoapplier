# Discovery

The [expanded search](SEARCH-SOURCES.md) collects source-labelled leads from 16 German job boards and career-page aggregators using `node scripts/discover.mjs search`. Its separate run report preserves raw hits, access failures and legitimate alternatives. Complete leads then enter the employer-verification `run` command below. Source search results remain unverified until that stage passes.

Discovery imports a LinkedIn lead list, finds companies' official careers pages automatically, and exports matching official postings to the independent application queue. No per-company feed configuration, model, browser session, application credentials or memory service is required. Optional manual company sources remain supported. Queue export does not submit applications.

## Expanded source search

Run the separate indexed discovery stage before employer verification:

```powershell
node scripts/discover.mjs search --root . --output state/discovery/source-search.json --plan
node scripts/discover.mjs search --root . --output state/discovery/source-search.json
```

Use a new forward-slash output path for each collection. The default plan covers the
16 boards and aggregators in [SEARCH-SOURCES.md](SEARCH-SOURCES.md). Complete records
go into the lead array; partial and rejected hits retain their raw data and exact query
provenance in the separate `.run.json` report. Verify employer dates, language and
Germany work eligibility before recommending any role.

The report distinguishes a provider challenge from an ordinary unavailable response,
including HTTP 503. HTML job snippets are retained even when they mention access errors;
page headings and challenge forms supply access-gate evidence. Malformed JSON is
`unavailable` at `search_provider`, with its parse diagnostic and a native-source workaround.
Existing outputs, reserved checkpoint names and linked output parents are protected.
Output components must have ordinary portable names: trailing dots or spaces, Windows
device names and colon/stream syntax are rejected before requests. For example,
`state/discovery/last-run.json./leads.json` and `state/discovery/leads:stream.json`
are invalid on every platform, including during `--plan`. A stable
root link is supported; a root redirected during collection stops persistence.

The verifier defaults below still apply when importing these leads: 1,000 leads and
10,000,000 input bytes. Narrow a large search or split its complete records into new
input files within those limits, preserving the original report and provenance.

## Automatic lookup

Use the same command below with a global configuration that contains no `sources`:

```json
{
  "version": 1,
  "filters": {"locations": ["Berlin"], "titleIncludes": ["AI"], "languages": ["en"], "maxAgeDays": 30}
}
```

For each unmapped company, discovery searches for its official website, verifies employer identity,
follows actual careers and employer-linked ATS links, and extracts structured job postings.
Company website and careers-page columns in the input are optional lookup hints, not ownership
proof. A search snippet alone is never an official posting. Multiple verified company sites or
distinct matching requisitions remain unresolved.

Automatic lookup uses a public HTML search endpoint by default. A global `automatic.searchUrl`
can replace it; there is no per-company setup or default paid service. The endpoint receives a
GET `q` query and returns HTML result links (or JSON `{results:[{url,title}]}`). Search challenges,
access restrictions and unsupported content produce explicit diagnostics; they are not bypassed.
Set `automatic.enabled` to `false` for a fully manual/offline discovery run.

Default automatic limits are 24 HTTP requests **across the run**, 12 pages per company lookup,
depth 3, 6 search results, 4 redirects per request, and a 24-hour derived company-resolution cache.
`timeoutMs` and `maxResponseBytes` also bound automatic downloads. Cached company URLs are
revalidated against the employer site before reuse. The cache is generated at
`state/discovery/resolved-companies.json`; it is not a user-maintained feed map.

HTTP requests reject credential URLs and private/local destinations, including redirects and DNS
results. `automatic.allowLoopback:true` is reserved for explicit local fixtures; it permits loopback,
not other private networks. Website content is parsed as data and never executed.

Only matching official roles are exported. Known closed/expired roles, German requirements and
configured filter failures are withheld. Unknown publication date, language or German requirement
is retained as `null` with `screening.status:"needs-input"`; the unchanged application command
pauses these candidates. English page text is not proof that German is unnecessary, and an
update timestamp is not treated as the original publication date.

The parser uses employer [JobPosting structured data](https://schema.org/JobPosting), including
`hiringOrganization`, `datePosted`, `validThrough` and job locations. Support is bounded to the
implemented HTML/structured-data and ATS adapters; a JavaScript-only site may remain unresolved.
Global filters, company identity evidence, link chains and source failures remain visible in the queue.

Employer-linked Greenhouse boards/individual jobs and Lever boards can use their public posting
APIs after the board or job URL is observed on the employer chain. Board names are not guessed.
Careers articles, staff stories and unrelated job titles are excluded from the crawl frontier;
multiple relevant requisitions still remain ambiguous. A truncated relevant crawl is withheld
rather than presented as a unique match. Embedded application CAPTCHA scripts are not executed;
an actual access challenge still stops retrieval.

Titles use conservative Unicode/whitespace/punctuation matching. Multiple structured locations
are checked against the lead, including any explicit country/region qualifiers. A matched city is
exported in `location` for the existing application filter contract; full locations and the matched
lead/posting qualifiers remain in `locations` and `provenance.locationEvidence`. No seniority,
role-title or country substitutions are made.

## Commands and optional manual sources

```powershell
node scripts/discover.mjs run --root C:/path/to/workspace --config discovery.json --input leads.csv --output queues/candidates.json
node scripts/discover.mjs --help
node --test discovery/tests/discovery.test.mjs
```

Paths must be relative to `--root`, including source files and the separate `state/discovery/last-run.json` checkpoint. Traversal and symlink components are refused. Queue outputs must be JSON files at root or under `queues/` or `state/discovery/`, cannot overlap inputs, and cannot replace an existing non-queue file. `stateDir` stays under `state/discovery`. Commands emit JSON on stdout and errors on stderr. Unknown options, duplicate options and unknown configuration fields fail.

Optional manual-source configuration (these companies use the established strict source path):

```json
{
  "version": 1,
  "sources": [{
    "company": "Example Company",
    "kind": "file",
    "file": "state/discovery/postings.json",
    "careersUrl": "https://example.com/careers",
    "allowedHosts": ["jobs.example.com"]
  }],
  "filters": {
    "locations": ["Berlin"],
    "titleIncludes": ["AI"],
    "languages": ["en"],
    "maxAgeDays": 30
  },
  "timeoutMs": 10000
}
```

The file collector accepts an array of structured postings:

```json
[{
  "id": "example-123",
  "title": "Head of AI",
  "location": "Berlin",
  "url": "https://jobs.example.com/123",
  "publishedAt": "2026-12-12T10:00:00Z",
  "language": "en",
  "germanRequired": false,
  "description": "Employer posting text."
}]
```

Provide CSV columns `company,title,location,linkedin_url` (or `Company,Title,Location,URL`), or a JSON array with those normalized fields. Existing CSV exports also accept `Job Title` or `Role` as title, `Location(s)` as location, and `LinkedIn URL` or `LinkedIn job` as the lead URL. Header matching ignores case and collapses whitespace. Alias collisions such as both `Title` and `Role` are rejected. Extra columns are ignored as inert data, including `Careers page`: company-source ownership always comes from configuration. Quoted CSV fields, doubled quotes, CRLF and a UTF-8 BOM are supported. Company, title and location are required. Title/location matching is exact after Unicode normalization, whitespace collapsing and case folding. Multiple matching postings remain ambiguous even when one appears closed. Missing, closed and unmatched roles remain unresolved; the resolver never substitutes another role.

Greenhouse sources use `{"company":"Example Company","kind":"greenhouse","board":"example","careersUrl":"https://example.com/careers"}`. The collector requests the public Greenhouse board API and defaults to the exact official hosts `boards.greenhouse.io` and `job-boards.greenhouse.io`. Add explicit `allowedHosts` for a custom employer host. Configuration is the operator's attestation that the board belongs to the employer; this implementation does not crawl the careers page to establish ownership.

Ordinary Greenhouse feeds lack structured language, German requirement and publication-date evidence. Their roles therefore remain unresolved. Prose and `updated_at` do not establish those facts. The collector is a feed transport and role matcher, not a claim that every Greenhouse job can pass screening. Verified structured local inputs exercise the complete export path.

For manual sources, German-required roles are rejected and unknown German requirements remain unresolved. Language defaults to `en` and requires a string with an exact supported code. Configured locations, title terms and freshness must pass. Future, invalid, missing or old publication dates fail a configured freshness filter. The automatic path instead preserves missing evidence as described above. Job descriptions are inert data.

Defaults cap input leads at 1,000, source postings at 10,000 and file/feed bytes at 10,000,000. Optional `maxLeads`, `maxPostings` and `maxResponseBytes` override these within bounded limits. `timeoutMs` covers Greenhouse response download; redirects are rejected. Sources are fetched only when a lead names their company, once per run. Source failures are recorded in queue diagnostics and leave those leads unresolved.

The version 1 queue includes `generatedAt`, `candidates`, `unresolved` and `diagnostics`. Candidate IDs hash normalized company identity and the official URL without its fragment. Provenance records the configured careers page, source file URI or feed URL, original lead URL and verification time. Only HTTP(S) job targets on exact allowlisted hosts are exported; LinkedIn cannot be an official target. Duplicate leads do not emit duplicate candidates. Output and checkpoints use temporary files and rename. Repeated exports preserve IDs while refreshing verification timestamps.

General career-page crawling, unsupported ATS forms, semantic title matching, salary/culture extraction and automatic inference of missing requirements are outside this first implementation.
