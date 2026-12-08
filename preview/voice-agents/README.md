# Best Deal On: Voice Agents preview

Open index.html in a browser. No server, sign-in, or real credentials are needed. It is an offline mock UI and does not change the installed admin or call routing.

Start with Grok Voice active. Add OpenAI, save the sample setup, test, and switch. The failure controls intentionally make an inactive provider unavailable. Verify the active provider remains unchanged after a failed switch. Reload resets the demo.

Run: node --test preview/voice-agents/voice-agents.test.js

Build base: Best Deal On deploy a51c10281c7eef13b285ff64bd17b12331a2150e. This branch does not change the deployed bestdealon branch or any app runtime file.

Implementation boundary: one configured provider is selected per site; each new session takes a snapshot of that selection. Provider adapters handle audio and normalize tool requests; existing knowledge, product lookup, SMS, email, consent and transfer rules stay in app code. Real credentials must be handled by the authenticated server using its encrypted, tenant-scoped store, never by this HTML. Use one-time setup/test separately from selecting a verified provider. Preserve the working Grok route until a real end-to-end audio test and rollback rehearsal are authorized. The Twilio line currently reaches Grok before the site; this prototype never tries to reroute it.
