# Search collectors

`scripts/discover.mjs search` queries the catalog in `discovery/search-sources.json`, preserving per-source diagnostics. `scripts/discover.mjs run` verifies official postings and produces the application queue. See the [discovery guide](../discovery/README.md) for configuration and provenance.

The optional Python tools offer additional collection paths:

- `python scripts/jobspy-sweep.py --list-groups`: list reusable title query groups. Pass a group or explicit title and location for collection. JobSpy is loaded only during a search. Outputs and per-source reports go into local state.
- `python scripts/feeds-sweep.py --seed state/employer-feeds.yaml --group ic_llm`: collect public employer ATS feeds. Supply your own seed with a `feeds` array of `{company, ats, token}` records. Supported source names and validation are defined in `load_seed`. No employer seed list or application history is distributed.

These collectors produce research leads, not automatic application queues. Verify and normalize their output through discovery before applying. Language, location and publication evidence must remain explicit; unavailable sources stay diagnostic failures. Company-wide exclusions are empty by default in the JobSpy collector, and operators can supply local tracker and decision-ledger policy.

No collector fills forms or submits applications.
