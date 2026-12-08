# Best Deal On private SiteMail port

This mounts the existing CallBots `createMailbox` and `createKbAdmin` runtime functions under only `/internal/bdo/sitemail`. It does not mount the generic public SiteMail routes. The backend verifies a dedicated bearer; the Best Deal On PHP owner surface must establish the existing owner magic-link session and validate CSRF before proxying any POST. Never return the bearer, provider key or encryption key to a browser. PHP must HTML-escape the untrusted message subject/body, KB text and all other returned strings and must not cache them.

## Runtime contract

- Import `mountBestDealOnPrivate({env,dataDir,tenant,bestDealOnCatalog})` from `vendor/sitemail/bestdealon-private.js`, supply the exact verified `bestdealon` tenant, and call its `route(req,res,url)` only on the BDO backend. Invoking it before other body parsers is required for POST. Call `close()` with host shutdown. No routes when disabled.
- Default-off `BDO_SITEMAIL_PRIVATE_ENABLED=1`; separate `BDO_SITEMAIL_PRIVATE_WRITES_ENABLED=1` for local moves, drafts and Brain Box overlay editing. Durable BDO backend DataDir must already exist. New data lives in `bdo-sitemail-private-v1` under it, separately from live phone knowledge, activity, accounts and other SiteMail installs. Only use one backend process for this JSON-backed state until coordinated shared persistence is implemented.
- Require distinct private `BDO_SITEMAIL_OWNER_TOKEN` (32 random bytes encoded as lowercase hex), `BDO_SITEMAIL_MAILBOX_ENC_KEY` (SiteMail Sealer format), explicit exact `BDO_SITEMAIL_INBOX_ID`, `BDO_SITEMAIL_INBOX_ADDRESS` and least-privilege `BDO_SITEMAIL_RESEND_READ_KEY`. The Resend reader checks the actual inbox address and recipients against the exact configured address on `bestdealon.app` and cannot call account-wide receiving, send, attachments or a redirect. Verify that the correct production receiving domain actually uses this exact Resend Inboxes address and a read-only key that can query its inbox, threads and messages before enabling. A webhook receiving address alone is not an Inboxes resource.
- Optional trusted server callback `bestDealOnCatalog('bestdealon') -> {tenant:'bestdealon',entries:[...]}` reads the host's real Best Deal On catalog. It must be tenant-scoped at source. Without it the runtime has only isolated entries; do not present as the live phone knowledge base. The overlay is not attached to the live answering engine; editing does not affect what Grok knows. Store exact used source through BDO runtime, not RF Safe or unlabelled cross-tenant docs.

## Typed routes under the prefix

| Method | Suffix | Meaning |
|---|---|---|
| GET | `/mailbox/folder?f=inbox\|archive\|spam\|trash\|drafts` | Native folder items and unread counts from scoped source |
| GET | `/mailbox/message/{id}` | Native plain-text message or draft with read-state update to private disk |
| POST | `/mailbox/move` | JSON `{id,folder}`, only local folder changes |
| POST | `/mailbox/drafts/new` | JSON `{reply_to_id,subject?,body?}`, derives recipient from scoped original |
| POST | `/mailbox/drafts/{id}/save` / `discard` | JSON `{subject?,body?}` / `{}`, no network delivery |
| GET | `/brain-box/state`, `/folder`, `/entries`, `/activity` | Native private status, queue, catalog, versions audit |
| GET | `/brain-box/entry/{slug}`, `/proposal/{id}` | Native entry/version or proposal details |
| POST | `/brain-box/entry/{slug}/edit` | JSON `{title,text,note?}`; versioned in private overlay only |

The Mailbox and agent Inbox may both read the same owner-proxied mail rows; use separate PHP views for the clean reader and workflow. This slice does not wire real automatic mail agent or KB approval/publish workflows, external agents/keys, attachment download, live missed-question integration, provider sends, or recaps. Existing ops read bridge continues to own BDO missed questions, call logs and sent records. No claim of tile parity. Enable any further capabilities independently following verified production bindings, scope and function tests.

Run `node --test test/bdo-sitemail-private.test.js`. Tests use native runtime and temporary disk with a loopback server and fake provider responses only; no service or provider is contacted.

## Host integration on the phone service

The app now mounts the typed routes when configured and supplies the same registered Best Deal On directories used by the phone KB index. The read boundary rejects a root that overlaps any other registered tenant's roots and ignores symbolic-link documents. The checked-in Best Deal On deployment includes seven Markdown KB files; the tests exercise one of these over the actual HTTP composition without enabling provider calls. The production disk may have other owner-installed entries, whose actual path and access still need review before activating. The route projects Markdown by stable filename slug; private overlays do not modify host text, call prompts or the host answering index. Raw source documents are not copied to a new admin disk.

Misconfiguration leaves the optional route unavailable without interrupting the existing phone service. The host requires a test transport in non-live mode, so a demo cannot silently use live Resend. The scoped Resend Inbox is confirmed to exist; key entitlements for its detail, thread list, and message read calls still need operator verification under authorized production staging, not by using production secrets in these tests. The two backend feature flags remain off unless set deliberately; PHP must use its own independent owner-only flags.

The dedicated read key always wins. If no dedicated key is configured, a separately approved `BDO_SITEMAIL_ALLOW_LEGACY_READ_KEY=1` can let the existing `RESEND_MAIL_READ_KEY` authenticate this strictly scoped GET route in place. Do not set this for a sending/admin credential. The key is not copied across services; it cannot expand the fixed inbox ID/address checks. Verify its Inbox read entitlements before enabling. Store the real Inbox ID/address and secrets only in private backend settings.

### Separate `/admin/inbox` agent workspace

The owner PHP bridge can proxy two additional read-only suffixes, sharing the same local Mailbox store:

- `GET /agent-inbox/queue`: `{items,total,capabilities:{automatic_review:false,send:false}}`. Each item has `id,subject,status,updated,reply_to_id,review_count`; at most 100 active, scoped items, latest first.
- `GET /agent-inbox/draft/{id}`: `{draft,reviews,capabilities}`. The draft adds plain-text `body`; review rows have `at,decision,note,agent`. Native notes stored on that draft are preferred, otherwise the native checker records explicitly bound to that draft are read. No recipient address, original message body, tool trace, or raw internal report is returned.

An empty store returns a real empty queue. Pending owner drafts can appear with zero reviews. The workspace does not run reviews, create agents or keys, send, publish, or access Resend. Do not call a pending owner draft agent-reviewed unless the API returns a review. Sent/discarded drafts, any draft for an out-of-scope Inbox ID, and drafts whose source is in Trash or Spam are excluded. All owner authentication and no-cache requirements above apply, and all draft and review text is untrusted display content.

### Optional local Agent Inbox review transitions

The original Mailbox natively records encrypted draft versions, checker verdicts, hold/reprocess steps and owner sends. Its Send action is **not** an approval-only operation, and its Reprocess action may invoke providers. The BDO review bridge reuses the native sealed draft storage and held status, with typed and reversible local transitions rather than exposing either external-effecting command.

Enabling requires `BDO_SITEMAIL_AGENT_REVIEW_WRITES_ENABLED=1` plus an independent 64-character lowercase hexadecimal `BDO_SITEMAIL_REVIEW_WRITE_TOKEN`. The token must differ from the existing read bearer/key and encryption key. GET still requires the existing SiteMail read bearer; POST to these paths requires the review-specific bearer. The PHP owner bridge must verify session and CSRF, and never return either bearer to the browser.

`GET /agent-inbox/draft/{id}` adds `versions`, `decisions`, `allowed_actions`, plus `draft.revision` and `draft.review_state`. Mutations are JSON POST to `/agent-inbox/draft/{id}/{action}`. Use the most recently shown revision; stale revisions return 409.

| Action | Exact confirmation | Additional fields | Local effect |
|---|---|---|---|
| review | REVIEW | `decision:pass\|fail`, optional `note` | An owner-recorded review pass or fail, not proof an external agent reviewed it |
| hold | HOLD | optional `note` | Holds the current draft for owner attention |
| requeue | REQUEUE | optional `note` | Places a held/approved draft back into the pending manual review state |
| approve | APPROVE | optional `note` | Records owner approval after a reviewer pass on the current revision; never delivers |

Every success explicitly says `delivery:"none"`. Existing historical checker notes are visible but do not qualify as a pass on the current edit without a verifiable content binding. Draft edits generate a new sealed content generation and invalidate local review and approval, even if changed back to identical wording; version and review history are retained encrypted. No scheduled runner, provider, publication, mail send, or support for external reviewer credentials is added.

### Optional Brain Box proposal review and private version rollback

Original CallBots agent publishing requires independent role keys, a pass for both Improvement and Accuracy on one exact revision, an unchanged base, an unlocked entry and auto-publish enabled. Its separate owner **Update** bypasses checks and writes to that install's answering KB; do not expose that command on the Best Deal On surface. The Best Deal On review bridge uses the native proposal state, checks, and audit/version files on the **isolated** private overlay. The one authenticated owner records two checklist dimensions, not two independent agents.

Default off. Set `BDO_SITEMAIL_BRAIN_REVIEW_WRITES_ENABLED=1` and a distinct 64-lowercase-hex `BDO_SITEMAIL_BRAIN_REVIEW_WRITE_TOKEN` only after configuring the owner session/CSRF bridge. The typed mutations require the new bearer; existing reads still use the SiteMail owner bearer. All requests remain server-to-server.

| Suffix after `/internal/bdo/sitemail/brain-box/` | JSON body |
|---|---|
| GET `review-controls` | Returns `review_writes`, `knowledge_scope:"private_overlay_only"`, `live_published:false` |
| POST `proposals` | `{confirm:"CREATE_PROPOSAL",slug,title,text,reason}` |
| POST `proposal/{id}/update` | `{confirm:"UPDATE_PROPOSAL",rev,title,text,reason}` |
| POST `proposal/{id}/review` | `{confirm:"RECORD_REVIEW",rev,check:"improvement"|"accuracy",pass:boolean,reason}` |
| POST `proposal/{id}/reject` | `{confirm:"REJECT_PROPOSAL",rev,reason}` |
| POST `proposal/{id}/apply-private` | `{confirm:"APPLY_PRIVATE",rev,reason}` |
| POST `entry/{slug}/revert-private` | `{confirm:"REVERT_PRIVATE",version,current_version,reason}`; version comes from existing owner entry versions |

Reads use the native folder/proposal/detail/activity/versions endpoints documented above. Updates clear both prior checks; a failed check is rejected natively. Applying requires both passes for the exact active revision and a fresh match of the base and lock state. Revert makes a new private version. Successful typed writes return `knowledge_scope:"private_overlay_only",live_published:false`. The native status label `published` means the selected draft was applied **within the private overlay** here; owner UI should label it accordingly, never as publicly published or live on the phone. The bridged host catalog callback is read-only and never reset by a private mutation. External agent keys/claims, automatic or customer-facing publishing, live missed-question resolution, and public article visibility remain unmounted.

Run `node --test test/bdo-brain-review.test.js` to verify this flow with in-process streams, temporary disk and a transport that rejects external access. No TCP listener is opened.
