# Best Deal On Mailbox and Brain Box: isolated rehearsal

The reusable runtime was copied by exact Git blob SHA from the version deployed at CallBots, `8c5a3b8703eb7c6e77064d953b6265764cd76207`. No RF Safe KB seed, public-site assets, research index, role prompt packs, customer data or CallBots credentials were copied. The local brand and unsupported research provider were separated from the shared code.

`node --test test/bdo-sitemail-rehearsal.test.js` exercises the actual port using owner session and mail fixtures: sign-in required, origin/CSRF checks, Best Deal On mailbox filtering, listing and reading a message, Brain Box rendering, and no write/sending or phone-route handling. Production app has not mounted this wrapper. It requires explicit fixture mode, a substitute owner-session implementation, isolated storage, and a no-network fixture provider. It is not a live login or inbox.

Next wire the existing BestDealOn.app owner session to a narrow proxy for the canonical `/admin/inbox`, `/admin/mailbox`, and `/admin/brain-box` routes. Avoid forwarding backend cookie/token material to the browser. Keep incoming phone and SMS logic unchanged, use separate site-scoped configuration and credentials, and stage full per-role review and safe sending tests before live enablement.
