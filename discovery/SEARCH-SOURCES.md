# Expanded search sources

Indexed discovery covers German job boards and career-page aggregators. The authoritative source list, hosts, native URLs and access alternatives are in [search-sources.json](search-sources.json).

## Search command

```powershell
# Inspect all planned searches without network access or file writes.
node scripts/discover.mjs search --root . --output state/discovery/next-source-search.json --plan

# Collect public indexed results. Choose a new output name for every run.
node scripts/discover.mjs search --root . --output state/discovery/next-source-search.json

# Narrow a run or resume remaining sources after a block/budget limit.
node scripts/discover.mjs search --root . --output state/discovery/next-arbeitnow-search.json --source arbeitnow --query "Applied AI Engineer" --location "Germany remote" --max-requests 10
```

The default plan searches **16 sources × two title groups × two locations = 64 query cells**. The first title group covers AI leadership and founding roles; the second covers hands-on AI/LLM and forward-deployed engineering. Locations are Berlin and Germany remote. Repeated `--query`, `--location` and `--source` flags provide explicit overrides. Existing direct employer/ATS searches and employer feeds remain part of the full sweep.

The added sources are GermanTechJobs, WeAreDevelopers, Berlin Startup Jobs, Wellfound, Arbeitnow, Jobriver, get in IT, Golem Karrierewelt, Relocate.me, StepStone, Xing, Bundesagentur für Arbeit Jobsuche, Uncrowded, Hunt, UnlistedRoles and landed. Honeypot is retired and is not included.

This command performs source-domain **indexed discovery**. Native board filters, private/account search results and each site's API are separate routes. Indexed coverage is partial, especially for jobs that have not reached a search engine. The run report records the actual source and query; a `site:` operator is also checked against every returned URL to reject off-domain matches.

## Outputs and handoff

`NAME.json` contains complete, unverified `{company,title,location,url,provenance}` leads. These can enter the existing employer-verification command as `--input`. Extra fields remain inert. `NAME.run.json` contains the exact query cells, source access alternatives, raw incomplete hits, rejected links, request usage and coverage limits. Generic search titles are retained for factual normalization when employer or location is missing; the script never invents those fields.

Only new files under `state/discovery/` are accepted. Use forward-slash relative paths for `--output` on every platform. Existing outputs and sidecars are protected; reserved names such as `last-run.json`, `resolved-companies.json` and `search-sources.json` cannot be used as output files or directory components. A root intentionally supplied as an existing stable link is resolved normally. A changed root or linked output parent detected during collection stops persistence before directory or file creation. A rerun needs a new filename. Search does not export an application queue, fill forms, contact companies or submit applications.

Public HTML search is the default transport. A configured `--search-url` can supply either supported HTML results or JSON `{results:[{url,title,company?,location?}]}` using a GET `q` parameter. No search subscription or paid API is configured. The library uses the existing public-address checks, response/time/request limits and sequential requests. `--allow-loopback` is an explicit local-test fixture option; real searches leave it off.

## Coverage and access failures

| State | Meaning | Next step |
| --- | --- | --- |
| `ok` | Complete unverified lead records were returned for this cell. | Verify each employer posting; inspect truncation and rejected-hit diagnostics. |
| `needs_normalization` | Hits lack reliable company/title/location fields or fail source-host checks. | Open retained public hits and normalize facts; never infer a company from a teaser. |
| `empty_unverified` | A recognized search response contained no results. | Try native search or direct employer/ATS searches; this does not prove no openings exist. |
| `blocked` | The search provider returned an access/rate/authentication challenge. | Use the catalog's native route, a normal authorized signed-in session or a documented public API. |
| `unavailable` | Network, timeout, response-size or unsupported-response failure. | Read the exact reason; retry a bounded query through a working provider or native source. |
| `skipped_budget` | No request budget remained; the cell was not attempted. | Resume explicit remaining sources/queries with a new output. |

Blocked, unavailable and budget-exhausted cells produce a nonzero CLI exit while preserving partial output. Incomplete normalization, empty indexed results, rejected hits and result caps keep overall coverage partial. A search-provider block is not evidence that the underlying board is blocked. Recognized HTML challenge pages are blocked even on error statuses such as HTTP 503; an ordinary HTTP 503 remains unavailable. Valid JSON result data containing ordinary access-related job text is parsed as data rather than rejected as an HTML challenge. Response size, time and request limits still apply. No CAPTCHA, paywall or access-control bypass is implemented.

Source-specific access considerations:

- **Uncrowded:** its [documented public API](https://uncrowdedjobs.com/docs) covers the US. Use Germany-focused boards or employer searches for German postings.
- **UnlistedRoles:** public/free listings coexist with locked rows that hide employer and application links. Public rows and identifiable employer searches remain available. Locked details need authorized account/subscription access; the script records the limitation and does not purchase access.
- **WeAreDevelopers:** use the catalog's Germany-filtered `/jobs?country=DE` route. Some indexed detail pages can return 403 even while the native board works; resolve the company and title at its employer ATS.
- **Xing:** a broad `/jobs` URL can redirect while specific public job details remain readable. Use public detail pages or a normal authorized signed-in native search, then verify employer dates.
- **Reader failures and client-rendered pages:** a failed text reader can coexist with a working normal browser. Record the failing tool/stage, check the native page, and keep unavailable details unresolved.

## Verify leads before exporting a queue

1. Choose sources and record attempted, empty, blocked and manually supplemented coverage separately.
2. Normalize incomplete public hits and deduplicate by canonical employer URL or requisition. Resolve aggregators to the employer's posting.
3. Verify status, original employer publication date, location and language requirements. Configure the maximum posting age for each use. A 30-day freshness cutoff is the current sweep date minus 30 calendar days, inclusive. Use the original publication date and retain unknowns as unresolved.
4. Preserve unresolved leads and access alternatives. The application runner checks prior applications and its configured limits separately.
