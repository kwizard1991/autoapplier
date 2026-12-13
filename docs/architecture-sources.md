# Architecture source map

The diagram describes the source files in this export. The map is reviewed against these local files; it is not a claim of committed-revision provenance.

| Diagram component | Implementation |
| --- | --- |
| Job leads | [scripts/discover.mjs](../scripts/discover.mjs) |
| Discovery | [discovery/core.mjs](../discovery/core.mjs), [discovery/search.mjs](../discovery/search.mjs) |
| Candidate queue | [shared/contracts.mjs](../shared/contracts.mjs) |
| Application runner | [runner/pipeline.mjs](../runner/pipeline.mjs), [runner/preparation.mjs](../runner/preparation.mjs) |
| Private inputs | [runner/config.mjs](../runner/config.mjs), [runner/answers.mjs](../runner/answers.mjs) |
| Isolated browser | [runner/auto-browser.mjs](../runner/auto-browser.mjs), [runner/browser.mjs](../runner/browser.mjs) |
| Employer form | [runner/auto-browser.mjs](../runner/auto-browser.mjs) |
| Application state | [runner/state.mjs](../runner/state.mjs), [runner/pipeline.mjs](../runner/pipeline.mjs) |
| Local tracker | [scripts/tracker.mjs](../scripts/tracker.mjs), [runner/pipeline.mjs](../runner/pipeline.mjs) |
| Optional model | [runner/models.mjs](../runner/models.mjs) |
