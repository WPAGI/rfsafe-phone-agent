# Best Deal On owner-only Admin data port

Original CallBots reference: `WPAGI/rfsafe-phone-agent@8c5a3b8`, `src/adminui.js` tiles and corresponding `src/app.js` `adminUi` handlers. This ports a read-only subset of the original capabilities, not full parity.

| Original admin route | Best Deal On private backend under `/internal/bdo-parity/v1/` | Capability |
|---|---|---|
| `/admin/subscribers` | `subscribers` | Current owner-visible subscriber/contact and joined email/SMS consent state; no edit, merge, delete, unsubscribe, enrollment or audits |
| `/admin/newsletter` | `newsletter` | Actual native consent events + counts; no creation, campaigns or sends |
| `/admin/edge-testing` | `edge-testing`, `edge-testing/check/{id}` | Native site's saved fixtures/results-presence and deterministic native importer preflight; no import, saved-result body, replay, model grade or owner review |
| `/admin/calls.csv` | `export/calls` | Actual call archive; caller suffix only, no transcript |
| `/admin/newsletter.csv` | `export/newsletter` | Actual consent entries; omit IP/user-agent/call linkage and full consent wording |
| `/admin/kb-gaps.csv` | `export/kb-gaps` | Actual known missed questions with privacy scrub |
| `/admin/messages.csv?type=sms` | `export/sent-texts` | Actual outgoing text; no inbound, fingerprints or provider IDs |
| `/admin/messages.csv?type=email` | `export/sent-emails` | Actual outgoing email plain text; no raw HTML, fingerprints or provider IDs |

The backend reuses the existing read-only ops flag and bearer, verifies the registered `bestdealon` tenant and `bestdealon.app` brand, rejects browser-origin requests and accepts GET only. All responses are no-store. PHP must enforce its verified owner session, keep the bearer out of the browser, and avoid caching or logging these records. Export responses are private attachments with fixed filenames and formula-protected cells. Never deliver exports to a shared thread or cache. The views return at most 100 rows and a total count; exports return the records retained by their existing native archive. No BDO production data, external providers, or other tenant records were used for tests.

Next work requires verified server-only storage and separate consent for subscriber writes, plus isolated deterministic fixture/result comparisons and an approved no-send model replay path for Edge Testing. Do not copy CallBots/RF Safe examples into Best Deal On or enable real workflows as a side effect of viewing these pages.

## Separate, default-off local actions

The original CallBots subscriber page also edits, merges, deletes, and unsubscribes an existing contact. This continuation ports only the original native opt-out function, with exact state binding. The public double opt-in remains unchanged. Existing-contact enrollments, general edits/merges/deletes, campaigns and delivery are not added. The original Newsletter tile was an opt-in overview, not a campaign composer. The optional private newsletter draft workbench is a new local-only feature, not a cloned send engine.

Backend `BDO_PARITY_LOCAL_WRITES_ENABLED=1` and an independent 64-character lowercase hexadecimal `BDO_PARITY_WRITE_KEY` are required. The existing read flag is also required, but its bearer cannot authorize any POST. Owner PHP must require its session and CSRF for each POST and never send both credentials. Confirm the selected channel explicitly to the owner. Mutation routes require exact JSON fields:

| Route suffix under `/internal/bdo-parity/v1/` | Request |
|---|---|
| POST `subscribers/opt-out` | `{id,channel:"email"|"sms",confirm:"OPT_OUT"}`; the authenticated GET Subscribers response adds a hashed, consent-state-bound `id` and `opt_out` capability |
| GET `newsletter/drafts` | Read key; returns private drafts and archives |
| POST `newsletter/drafts` | `{title,body,confirm:"SAVE_DRAFT"}` |
| POST `newsletter/drafts/{id}` | `{title,body,revision,confirm:"SAVE_DRAFT"}` |
| POST `newsletter/drafts/{id}/archive` | `{revision,confirm:"ARCHIVE_DRAFT"}` |
| POST `edge-testing/replay` | `{id,baseline_run?,confirm:"DRY_RUN"}`; GET case preflight lists eligible Best Deal On baseline IDs |

Newsletter drafts are bounded plain text in an owner-only isolated directory, written atomically using optimistic revision checks. There is no send route or contact linkage. Run one backend writer process for this disk-based state. Subscriber opt-outs use the original consent history and audit files, with all other actions unavailable through this bridge. The same previously rendered ID cannot be used once consent state changes. No subscriber mutation is allowed just by passing contact fields.

Edge replay also requires the independent `BDO_PARITY_EDGE_REPLAY_ENABLED=1` and a trusted host-injected transport `d.bdoEdgeModel` declaring tenant `bestdealon`, model `model`, validated BDO custom bot definitions `definitions(tenant)` (sorter/replier/checker), and `fetch(url,options)`. Production does not bind this transport, and existing API key environment variables do not count as authorization. The native runner uses temporary storage, the BDO KB through read-only functions, no order lookup or public store fetch, and a spy instead of delivery. Provider-bound paths, methods, requests and time are bounded; no credentials are passed through from the vendor client. If an eligible BDO baseline is selected, the native comparison grader supplies an ephemeral verdict. No results are written to the shared Edge store or real mailbox. Non-BDO baseline/test IDs, raw unvalidated fixture input, and untrusted default prompt sets are refused. No replay is queued or scheduled.

To enable a real model adapter later, verify the exact BDO mail prompts, authorize provider use and spend, and add a shared daily budget/replay ledger in addition to per-request bounds. Original Edge fixture create/import, durable dry-run results, audit and human pass/fail review still need an independent explicit port. No production configuration or provider calls were made here.

### Saved synthetic Edge fixtures and verdict history

The native Edge store provides site-scoped case records, soft archive, case/run result hashes, revisions and human review. This extension keeps the existing Best Deal On-only Edge store; it does not mount native bulk import or connect the real Mailbox. `BDO_PARITY_EDGE_WRITES_ENABLED=1` is an additional default-off flag, requires the existing local-writes flag and its separate write key, and does not enable model transport. The owner PHP bridge must still check the owner session and CSRF for POST. All responses remain private, no-store, and text is untrusted for HTML display.

| Route under `/internal/bdo-parity/v1/` | Request or response |
|---|---|
| GET `edge-testing/history/{id}` | Fixture content, native stored dry-run verdicts with result hashes, optional grade, human review, and archived status. Up to 30 runs. |
| POST `edge-testing/fixtures/create` | `{subject,question,expected,synthetic:true,confirm:"SAVE_FIXTURE"}` |
| POST `edge-testing/fixtures/update` | Same fields plus `id,revision`, confirmation `"UPDATE_FIXTURE"` |
| POST `edge-testing/fixtures/archive` | `{id,revision,confirm:"ARCHIVE_FIXTURE"}`. Keeps saved results. |
| POST `edge-testing/fixtures/review` | `{id,run_id,result_hash,verdict:"pass"|"fail",note,confirm:"MARK_REVIEWED"}`. One review per exact result. |
| POST `edge-testing/replay` | Existing request plus `persist:true,fixture_revision` to save a dry-run result. When request selects a baseline for persisted comparison, that baseline must prove the same fixture revision. |

Typing or pasting real customer mail is not supported; owner explicitly attests synthetic fixture input. Native importer normalization/redaction is applied to fixtures, and reviews, replies and grade reasons are redacted again before persistence. Do not rely on basic redaction to anonymize naturally identifying facts. Case edits issue a fresh revision even if wording is changed back later. Legacy baseline results have no verifiable fixture revision and cannot be used for a saved comparison; they can still be read. Existing replay requires separate host injection and flags, no provider transport is configured automatically, and saved runs never send. Original bulk fixture import, cross-run batch reruns and real model cost/transport activation remain outside this port.
