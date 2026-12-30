# Phase 3 communication safeguards

The global scheduled pipeline remains paused before any work. The Instagram browser worker remains disabled. This release does not process the backlog or create permission records for existing leads.

## Controls

- Only owners and admins may manage communication integrations and AI rules, activate or resume acquisition, change scheduling or automatic WhatsApp preferences, grant recipient permission, approve initial Gmail outreach or hand a conversation back to AI.
- A saved campaign or ICP grants nothing. Explicit Launch, Authorize acquisition or Resume Campaign authorizes acquisition and eligible AI replies. Existing active campaigns require fresh authorization because the old scheduler could launch them. Pausing a campaign blocks new pipeline stages and outbound messages, including human replies tied to that campaign.
- Stop Discovery blocks new searches. It preserves already collected leads, separate WhatsApp preferences and inbound handling. Resume Discovery requires an authorized active campaign. The global pause still prevents scheduled work. In-flight provider calls are not cancelled.
- Turn Off under automatic WhatsApp stops unattended initial WhatsApp only. Turn On is a separate campaign authorization for eligible templates. An old enabled flag alone grants nothing. A manual discovery run can reach this path. Approval of a manual email never enables unattended outreach.
- Members may take over and approve a human reply to a current inbound event. A new inbound can reach the signed WhatsApp webhook even while the scheduler is paused. Owners and admins can run the Gmail inbox check. Neither entry point bypasses dispatch policy.

## Recipient rules

On a lead, open Communication permissions. Record the source, date and supporting evidence of an actual grant, or record the reason for suppression, refusal or withdrawal. The current state is keyed by workspace, channel and normalized address. A fresh explicit grant can lift a block. Previous withdrawal time is retained so an older inbound cannot restore reply permission. Evidence is a human attestation. Public contact details do not count.

Initial sends require the current recipient, campaign authorization, a new or qualified lead, completed research with medium or high confidence and nonempty verified information, a positive current score with supporting reasoning at least as recent as the research, qualified status and a grant for that destination. The policy checks stored evidence, not the external truth of a research claim. Automatic WhatsApp also needs the current template and an AI-owned conversation.

Replies use the latest matching provider event within 24 hours on either channel. The email limit is a conservative product choice. Gmail must report a matching authenticated sender domain. Unsupported or ambiguous messages are retained without granting a reply window. Explicit refusal phrases and negative intent can block sends. Free text rules cannot recognize every language, wording or quoted thread. Review unclear cases and record suppression manually. Automatic recovery and automatic initial Gmail have no supported dispatch action.

## Dispatch and review

The server checks eligibility before generation and the provider transport obtains the final database claim after credential lookup. The database serializes permission changes and claims for a recipient. Conversation ownership changes increment a version, so takeover invalidates pending AI work even across immediate hand-back. A claim is the start of submission. There is no atomic transaction between PostgreSQL and an external network call. Already-authorized in-flight submissions may complete after takeover.

The existing messages table records attempts. The separate service-only receipt is authoritative for retries. Initial operations are unique per lead and per channel destination in a workspace. AI replies are keyed by inbound event. Human replies also include the reviewed text. A repeated attempt with a different client UUID cannot bypass the logical claim. The receipt retains actor, action, destination, payload digest and provider identifier when available. Historical IDs are snapshots for deduplication even if a lead is removed. Workspace deletion removes its policy and receipts.

Only explicit provider refusals permit another attempt, subject to fresh authorization and existing retry limits. Timeouts, ambiguous responses and crashes remain held as uncertain or submitting. A failed message display alone is insufficient evidence for a retry. Earlier unresolved sends are held too. Reconcile with the provider before any future release of a hold. There is no automatic replay, no operator override in this release and no guarantee of exactly-once provider delivery.

## Release and rollback

Run the numbered SQL suites in order on a disposable database and use mocked credentials for application tests. Never replay the historical ledger against production. Leave the scheduler paused. A rollback to older application code would remove dispatch checks. Contain outbound traffic before any rollback, retain permission and dispatch history, and prefer a forward correction. The destructive schema reversal was rehearsed only on an empty disposable database.
