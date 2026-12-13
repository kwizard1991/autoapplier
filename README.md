# Autoapplier

Reusable job-discovery, screening, document-preparation and application tools. Discovery and application are independent commands, joined by a versioned candidate queue.

![Autoapplier architecture](docs/architecture.svg)

For the interactive viewer, clone or download this repository and open `docs/architecture.html` in a browser.

## Install and test

Requires Node.js 22 or newer and npm. Python collectors are optional.

```sh
npm ci
npx playwright install chromium
npm test
```

The tests use fictional applicants, temporary state and local HTTP fixtures. They do not submit applications to employers. Some browser tests skip if the optional browser dependency is unavailable; install it for full coverage.

Optional collectors require Python 3.10+ and their dependencies:

```sh
python -m pip install -r requirements.txt
npm run test:python
```

## Use

```sh
node scripts/discover.mjs --help
node scripts/discover.mjs search --root . --output state/discovery/leads.json --plan
node scripts/apply.mjs --help
node scripts/apply.mjs init --root .
```

`search --plan` lists queries without making requests. Application `init` prints disabled configuration to stdout and creates no files. Save and configure it locally before use. Start with `autoSubmit:false`. Create your own `tracker-MASTER.json` containing `[]` for a new workspace; retain an existing tracker and application state when upgrading.

Discovery imports leads, verifies official employer postings, applies configured filters and exports a version 1 queue. The application command consumes that queue without rerunning discovery. It checks history and limits, uses reviewed documents or prepares documents from explicitly supplied facts, and handles supported forms. Submission requires an explicit `autoSubmit:true`; missing answers and uncertain outcomes stop for input. An uncertain attempt cannot retry automatically.

Read the [discovery guide](discovery/README.md), [application guide](runner/README.md), [search collectors](docs/search.md) and [privacy boundary](docs/privacy.md). Examples are fictional; no applicant profile or operational history is distributed.

## Scope

The search catalog and Python location classifiers currently focus on Germany, with some additional European locations. Configure filters explicitly; these are bounded adapters rather than universal job-board or ATS coverage. The application implementation has been exercised against synthetic forms, not certified against live employer systems. Model-assisted fact ranking is optional and disabled by default; generated prose cannot supply factual form answers.
