# Tools and recovery reference

Tools are exposed only when granted by the version 3 access policy. Tool grants also apply to recovery actions; mailbox, sender, attachment, and inbox-action restrictions remain independent checks.

## Available MCP Tools

- `list_mailboxes`: returns a page of Proton Bridge IMAP mailboxes, whether each is allowed by the read policy, and the `manage_message` actions policy grants on messages there (`allowedInboxActions`; never in Drafts). See metadata list paging below.
- `search_messages`: returns paginated allowed summaries by received date, or complete physical identities with `projection: "ids"`. Sender filtering happens before pagination in both modes. Summaries include `attachmentCount`, the number of attachments `list_attachments` would report, when Bridge returns the message structure. See the pagination contract below.
- `get_message`: reads one allowed message by mailbox, UID, and UIDVALIDITY, and returns that complete reference for follow-up tools. HTML-only messages are converted to plain text, and runs of invisible padding characters that marketing mail puts after its preview line are removed. Bodies are paged; see the body paging contract below. Attachment contents are omitted; `attachmentCount` reports how many `list_attachments` would return. Drafts written in Proton Mail can be read here even though `get_draft` refuses their HTML. Messages larger than 10 MiB must be read in Proton Mail.
- `batch_get_messages`: reads 1–20 explicit physical message references in request order using the same plain-text and policy checks as `get_message`. Returns typed outcomes per item and stops at an aggregate output budget. See the batch contract below.
- `list_attachments`: lists filename, MIME type, transfer-encoded size, attachment ID, and download eligibility for an allowed message. Pages metadata with `limit`, `offset`, and `nextOffset` (see below). Fetches MIME structure without downloading attachment contents. Eligibility describes policy and metadata checks; downloading also validates actual part headers and decoded size.
- `get_attachment`: downloads one attachment ID returned by `list_attachments`, using the same mailbox, UID, and UIDVALIDITY. Downloads only that part, even if the whole message exceeds the message-read limit. Always returns original bytes as an MCP embedded binary resource, with untrusted metadata and client compatibility guidance. All attachment downloads are limited to 5 MiB of decoded bytes. The local policy can require human approval before each download. The receiving client handles text decoding, document parsing, rendering, and OCR.
- `get_thread`: reconstructs a reply chain across allowed mailboxes using exact Message-ID, References, and In-Reply-To tokens. When present, `X-Pm-Internal-Id` and `X-Pm-External-Id` provide aliases for the same message, including Bridge's synthetic `<id@protonmail.internalid>` IDs. These aliases help connect reply references and deduplicate mailbox appearances; they are not conversation IDs. Missing or malformed Bridge IDs leave standard-header reconstruction available. Optional `bridgeInternalId` and `bridgeExternalId` fields report usable metadata. This remains a best-effort reconstruction under the same mailbox and sender restrictions. `limit` defaults to 10. `limitReached: true` means at least one more related message was found than returned; the result then keeps the requested message plus the newest other messages that fit the count and 256 KiB serialized message-array budget, in chronological order. Discovery runs independently of the requested result limit, inspecting up to 1,000 candidate locations and making up to 100 header searches, with at most 100 IDs per search. `discoveryComplete: true` means all discovered reply links were searched, so the result contains the newest reconstructed members plus the anchor. `discoveryComplete: false` means a work budget stopped discovery; newer messages can remain undiscovered, and `limitReached: false` does not prove the entire thread fits. Reconstruction uses current mailbox contents rather than a stored snapshot. Defaults to summaries with `includeText: false`; set `includeText: true` to request bodies, then `bodyStatus` explains whether each body is included or unavailable. An included body adds only `text` to the summary. Total returned thread text is limited to 32,000 characters and is spent on the newest messages first. Use `get_message` for bodies omitted by that limit. Thread summaries use the metadata caps below.
- `create_mailbox`: ensures a custom folder or label exists. Supply `kind: "folder"` or `"label"` and a single `name`. Folders may also specify an existing custom `parent` path, such as `Folders/Projects`; labels cannot have children, and `parent` with `kind: "label"` is rejected. Requires the tool grant and the matching `mailboxCreation` kind grant. An existing selectable path is success. Retry the same arguments after a lost acknowledgement; the tool checks the exact path before creating. Unlike message mutations, this desired-state action does not use an operation UUID or journal. It never deletes or renames a mailbox or grants access to its messages.
- `get_inbox_capabilities`: reports native MOVE support, the current inbox write policy, and readable mailbox kinds and write grants. Individual flag operations also require the selected mailbox to advertise permanent flag support.
- `manage_message`: changes one allowed message using a durable `operationId`, mailbox, UID, UIDVALIDITY and `change`. Actions are `mark_read`, `mark_unread`, `star`, `unstar`, `archive`, `trash`, `move`, `apply_label`, and `remove_label`. Moves require native IMAP MOVE; copy/delete fallback is refused. No action permanently deletes mail or mutates Drafts.
- `get_inbox_operation` and `list_inbox_operations`: inspect local operation metadata or paginate unresolved operations without reading bodies. Repeating a recorded request returns its outcome without another write.
- `reconcile_inbox_operation`: checks positive flag or placement evidence for an uncertain operation without writing mail. Missing, ambiguous or changed evidence keeps uncertainty. An operation still marked `reserved` or `submitting` cannot be reconciled because its writer may still be running.
- `create_draft`: saves a plain-text draft, including an empty composition. Requires an `operationId` UUID. Identical retries return the durable operation without another APPEND. Successful identity and revision are in `outcome`. It never sends mail.
- `create_reply_draft`: creates a reply or reply-all draft from an allowed mailbox, UID, and UIDVALIDITY. It respects Reply-To, excludes configured own addresses, deduplicates recipients, never copies original Bcc recipients, and derives In-Reply-To and References. `replyAll` defaults to false; `text` may be empty. Requires an `operationId` UUID reused on retries, source read permission and Drafts access. It never sends mail.
- `get_draft`: reads an allowed draft by `draftId` or by mailbox, UID and UIDVALIDITY. Returns its stable `draftId`, physical identity, `revision` token, Bcc, and byte-free attachment/inline-image manifests. The body is paged with `textOffset`, `textLimit`, and `textPage`, using the same defaults as `get_message`. Continue with the first page’s `revision` as `expectedRevision`; a changed revision is refused so pages cannot silently mix draft versions. Supports unfinished drafts, plain text, files and the generated inline-image body. Arbitrary HTML is refused.
- `edit_draft`: patches a readable plain-text draft using either `draftId` or UID and UIDVALIDITY, plus `expectedRevision` from `get_draft` and a new `operationId` UUID. Omitted fields are retained. Empty recipient arrays clear those recipients; empty strings clear subject or body. Preserves the logical draft ID, sender alias, Reply-To and reply headers. Creates one replacement with a unique Message-ID, then deletes the unchanged original using UIDPLUS. A stale revision is rejected before APPEND. Identical retries return the saved operation.
- `delete_draft`: permanently deletes one readable draft in the configured Drafts mailbox, by `draftId` or UID and UIDVALIDITY, plus `expectedRevision` from `get_draft`. A changed draft is retained with `DRAFT_CHANGED`. Drafts held by an attempted send, an unresolved edit or an inbox operation are refused with `OPERATION_CONFLICT`; use the recovery tools for those. Returns `deleted`, or `already_absent` when the UID is gone, so identical retries are safe. While a deletion runs, the draft is reserved against sends, edits, inbox actions and other deletions; a reservation left by an interrupted delete lapses after ten minutes. Requires UIDPLUS.
- `get_draft_operation` and `list_draft_operations`: inspect durable draft operation metadata or list unresolved operations without fetching message bodies. Lists accept `limit` and `offset`; `nextOffset: null` ends pagination. The unresolved set can change between pages.
- `reconcile_draft_operation`: searches allowed Drafts for exactly one operation Message-ID with matching canonical content. Harmless transport headers may differ; recipients, sender, subject, body and reply headers must match. No match keeps uncertainty, and conflicting or duplicate copies are refused. Never appends or deletes mail.
- `retry_draft_cleanup`: deletes only an edit operation's recorded original after verifying both original and replacement revisions, current policy, UIDVALIDITY and UIDPLUS. Never appends or sends. Reconcile uncertain APPEND first.

- `send_email`: sends text with optional attachments and inline images after mandatory user approval of the sender, recipients, subject, reply metadata, complete body and file/image manifests. Bodies are limited to 100,000 characters. Requires a new `operationId` UUID for each intended send; repeat the same ID and arguments to retrieve an attempted operation's outcome without submitting it again.
- `send_draft`: sends a supported Drafts snapshot identified by `draftId` or by UID and UIDVALIDITY after full-message approval. Requires an `operationId` UUID and account, mailbox, and sender read permission. It preserves recipients, Bcc, sender, subject, text, Reply-To, threading headers, files and supported inline images. Arbitrary HTML, unsupported media, invalid headers, unconfigured sender aliases, and oversized drafts are refused. Changing the snapshot requires a new operation and approval. After full SMTP acceptance, it checks the snapshot again before deleting only that draft with UIDPLUS. Deletion is a separately reported outcome; a deletion failure never triggers another send.
- `forward_email`: quotes the allowed source's headers and plain text, adds an optional introduction, and sends after the same full-message approval and durable journal checks as other sends. Requires `operationId`, `source: { mailbox, uid, uidValidity }`, and new recipients. Original Bcc and attachments are omitted; supplied outgoing attachments/images are explicitly approved. The source is reauthorized and its quoted fields are checked after approval. It never deletes or changes the source.
- `get_send_operation`: retrieves the current account's durable operation record by `operationId`, including after a restart. It never sends mail. Interrupted submissions are reported as uncertain.
- `list_send_operations`: lists prepared, uncertain, partial, and accepted operations needing draft cleanup. Uses the same `limit`, `offset`, and `nextOffset` pagination contract as draft operations.
- `retry_send_cleanup`: retries only deletion of the recorded unchanged draft for a fully accepted send under current read policy and UIDPLUS. Never submits SMTP. Partial and uncertain sends are refused.
- `reconcile_send_operation`: searches the policy-allowed Sent mailbox for an uncertain operation's exact preassigned Message-ID. Positive evidence records matching identities in `sentCopies`, separately from the SMTP outcome. No match leaves the operation uncertain. It never resends or deletes drafts.

Physical message addressing requires the `uidValidity` returned with the message identity. Draft tools also accept a logical `draftId`, which resolves to a journal identity with its recorded UIDVALIDITY. `get_draft`, `edit_draft`, `delete_draft` and `send_draft` take either `draftId` or the complete physical identity, never both; the server rejects partial or mixed locators. `edit_draft`, `delete_draft` and `send_draft` act only in the configured Drafts mailbox, so their physical form needs only `uid` and `uidValidity`; an optional `mailbox` is accepted so the identity returned by `get_draft` or a draft operation can be passed unchanged, and any mailbox other than the configured Drafts mailbox is refused with `INVALID_INPUT`. Every tool input schema is a single top-level object because some MCP hosts rewrite top-level unions and lose variants. A mailbox reset invalidates old identities; search again before retrying. Single-action tool failures set `isError: true`, including policy refusals and partial draft or email outcomes. Completed batches report per-item outcomes under normal outer success, as described below. Tools advertise output schemas and return `structuredContent` alongside JSON text for older clients. Ordinary errors have `{ status: "error", error: { code, message, retry } }`. An empty search with text filters includes a `hint` suggesting a sender and date search. Retry guidance distinguishes safe retry, refreshed identity, configuration changes, renewed approval, reconciliation, and no retry.

### Paginated search

`search_messages` accepts `query`, `from`, `to`, `subject`, `since`, `before`, `unread`, and `starred`. Set `unread: true` for unread messages or `false` for read messages. Set `starred: true` for starred messages or `false` for unstarred messages. Omit either filter to allow both states. `limit` is the page size (1–100, default 10). `projection` is `"summary"` (default) or `"ids"`. Successful output is `{ status: "ok", projection, messages, nextCursor }`. Summary fields include `mailbox` and use the metadata caps below. Identity results contain exactly `{ mailbox, uid, uidValidity }`, ready for `get_message` or `batch_get_messages`. Both projections omit bodies, denied identities, denied counts, and total counts.

Start a search without `cursor`. To continue, repeat the same mailbox, filters, projection and limit with `cursor` set to the returned `nextCursor`. The serialized `messages` array has a 64 KiB budget, so a page can end early. The cursor resumes after the last returned match. If one summary alone exceeds the budget, restart with `projection: "ids"` to retrieve the matching message references. `nextCursor: null` means there are no more currently matching allowed results. The page limits apply after sender filtering. Ordering is newest received date (`INTERNALDATE`, falling back to the envelope date and then epoch), with descending UID for equal dates; descending UID alone does not determine received order. Summary `date` retains its existing envelope-date-first presentation and can differ from the received sort key.

Continuation uses authenticated encrypted tokens bound to the account, mailbox, UIDVALIDITY, filters, projection, page size and entire read-policy snapshot. Tokens expire 15 minutes after the first page, without renewal. Restarting the server (or replacing its IMAP service) invalidates existing tokens. Tampered, expired, mismatched and old-policy tokens fail with `INVALID_INPUT`; mailbox UIDVALIDITY changes fail with `STALE_IDENTITY`. Omit `cursor` to restart with current identity and policy. Tool grants and current mailbox/sender policy are still checked on each invocation; a token grants no access.

This is a bounded keyset traversal, not a stored snapshot. The first mailbox selection fixes an upper UID ceiling: later arrivals, including backdated arrivals, are excluded until a new search. Deleted messages disappear; deleting an already returned message or the cursor's anchor does not shift later page positions. With stable received dates and search eligibility, surviving matches below that ceiling are returned once with no gaps. Each page re-evaluates current search matches, sender policy and metadata. External edits to existing messages or search eligibility can affect traversal; restart to obtain a fresh view. Metadata is fetched in batches of at most 200 and only one page plus lookahead is retained; each page still scans all matching metadata to preserve received-date ordering. No mailbox-sized snapshots or cursor persistence are created. The diagnostic `bridge:search` CLI keeps its existing one-shot array of up to 10 summaries; pagination and projection are MCP tool options.

### Read metadata caps

Search summaries, `get_message`, batch items and thread messages repeat metadata in every response, so it is capped. `from`, `senderEmails`, `to`, `cc`, `bcc` and `replyTo` keep their first 20 entries, each at most 320 characters. `references` keeps the 10 newest IDs, oldest first. Subjects are capped at 1,000 characters, and `messageId` and `inReplyTo` at 320; a clipped string ends with `…`. When list entries are left out, `omitted` reports the count per field, for example `{ "to": 480, "references": 190 }`. Internal composition, draft tools and the diagnostic CLI keep complete metadata.

### Message body pages

`get_message` returns at most 4,000 body characters by default. Set `textLimit` (2–16,000) to choose a page size; the minimum of 2 guarantees progress past a surrogate pair. The result contains `uid`, `uidValidity`, `messageId`, `subject`, `date`, `flags`, `size`, the capped address lists, `inReplyTo`, `references`, optional `omitted`, `text` and `textPage: { offset, totalChars, nextOffset }`. Raw header strings are not returned. Offsets and lengths use JavaScript UTF-16 code units; pages never split a surrogate pair. `nextOffset: null` means the body is complete. An empty body returns empty text and a null continuation.

To read the rest, repeat the same mailbox, UID and UIDVALIDITY with `textOffset` set to the previous `textPage.nextOffset`. Every request reauthorizes access and reads the message again; pages are not a stored snapshot. Offsets beyond the body or inside a surrogate pair are rejected. Consumers must follow continuation before treating a paged body as complete. This paging applies to the MCP read tool; internal reply/forward composition and the diagnostic `bridge:read` CLI still use complete bodies.

### Metadata list paging

`list_mailboxes` and `list_attachments` take `limit` (1–100, default 20) and `offset` (default 0). They return `nextOffset`; null ends the list. Repeat the same arguments with `offset` set to that value. Mailboxes are ordered by path; attachments retain MIME part order. Pages reflect the current list, so additions, removals, or policy changes between requests can shift positions. Restart listing when those change. Authorization is checked on each request.

The serialized array of entries is limited to 64 KiB as well as the entry count, so a page may contain fewer than `limit`. Identifiers and paths are never shortened. A single entry larger than the byte budget is refused with guidance to inspect it in Proton Mail. The response envelope and structured/text duplication are outside this array budget. An offset at or beyond the end returns an empty array and null continuation.

The three operation recovery lists also use a 64 KiB array budget and return `nextOffset` only when another row was available. If a single operation exceeds the budget, it occupies its own page so its record remains accessible.

### Parsed-message cache

Model-facing `get_message`, batch, and thread reads reuse parsed content for at most 60 seconds. Each Bridge module holds at most 16 entries and 8 MiB of serialized content in memory, evicting least-recently-used entries. Oversized entries are not cached; nothing is persisted. Cache keys contain mailbox, UIDVALIDITY and UID, and each Bridge module owns its account’s cache.

Every hit still selects the mailbox, verifies UIDVALIDITY, fetches current envelope/flags/size, checks envelope access, and checks the cached parsed sender against the current request’s policy. Missing messages, stale identities and denied senders cannot be served from cache. Size changes discard the cached content; returned flags are current. IMAP content is immutable for a physical UID; draft edits create a replacement identity. Internal reply/forward composition and approval rechecks always use fresh reads. Editable draft snapshots are also read fresh, with revision-bound continuation.

### Bounded batch reads

Call `batch_get_messages` with `{ "messages": [{ "mailbox": "INBOX", "uid": 42, "uidValidity": "7" }] }`. Optional `textLimit` (2–16,000, default 4,000) sets the body characters returned per item. Each of the 1–20 references must include all three fields. Batch references limit mailbox paths to 1,024 characters and UIDVALIDITY to 20 digits. Duplicates are intentional and produce separate outcomes. The tool requires its own `batch_get_messages` grant plus ordinary mailbox/sender read access. It does not require `get_message`, write or attachment-download grants and does not grant those capabilities.

Successful batch execution returns `{ status: "ok", items, budget }`, with one item per input in the original order. Every item has `reference` and a `kind`:

| Kind | Meaning |
| --- | --- |
| `found` | The first body page in `message`, with the same fields, `textPage` and envelope/parsed-sender checks as `get_message`. Continue with `get_message` and `textOffset` when `textPage.nextOffset` is not null. |
| `denied` | Mailbox or sender policy refused the read. No message content is returned. |
| `not_found` | The physical message was not found. |
| `stale_identity` | UIDVALIDITY differs; search again before retrying. |
| `unavailable` | Unsupported or oversized content; `reason` explains the 10 MiB read restriction. |
| `failed` | Transport, parsing or another read failure. `error` retains the canonical code and retry guidance; use `get_message` for detailed diagnostics. |
| `budget_exhausted` | This item could not fit or was not attempted after the batch stopped. Retry remaining references in a smaller batch, with a smaller `textLimit`, or with `get_message`. |

The fixed budget is 32,000 aggregate returned text characters (JavaScript UTF-16 code units) and 131,072 UTF-8 bytes for the JSON response text (compact JSON, including references, metadata, outcomes and escaping). `structuredContent` carries the same data; MCP envelope overhead and the duplicated structured/text representations are outside that byte budget. `budget` reports `maxMessages`, `maxTextChars`, `maxBytes`, `returnedTextChars` and `exhausted`. Each found item is capped at `textLimit` body characters plus capped metadata. The first item that does not fit and all remaining items are marked `budget_exhausted`. The item that did not fit may already have been read to measure its actual output; later items do no transport work. An item that does not fit can be retried alone with a smaller `textLimit`, or read with `get_message` pages.

Reads run sequentially with at most one active transport session per batch; at most 20 message reads are attempted, each subject to the existing 10 MiB advertised-size and actual-source checks. Every reference is independently authorized before content is returned. Failures do not cancel other items unless the output budget stops the batch. Mailbox selections are read-only; attachment contents are omitted and no attachment-part downloads or mutations occur.

A completed batch uses normal MCP success (`isError` omitted/false), including mixed or all-failed item outcomes and budget exhaustion. Inspect every item's `kind`; outer success does not mean every message was read. Outer validation, tool-grant, policy-loading or account failures use `isError: true` and the normal tool error response. The MCP SDK may report its own input-validation error shape before the handler runs.

### Inbox management

For example, archive a message with `manage_message`:

```json
{
  "operationId": "5cf0dd38-1353-45fa-bdb7-3cfbf9d81d9f",
  "mailbox": "INBOX",
  "uid": 42,
  "uidValidity": "7",
  "change": { "action": "archive" }
}
```

Source and destination require read and inbox write grants. Flags preserve unrelated flags. Archive and Trash use Bridge's corresponding folders; `move` requires an exact ordinary-folder destination. All Mail and Starred are views, so placement changes must use the message's ordinary folder. Read/star flags can be changed through views, including unstar through Starred.

Proton exposes existing labels as `Labels/…` mailboxes. `apply_label` uses a native move from an ordinary folder into a label projection; Proton retains the message's ordinary folder. `remove_label` moves from the label projection to an explicit ordinary folder, removing that label and choosing the message's destination folder. This can relocate the message. Generic moves cannot implicitly change labels. Label creation and arbitrary IMAP keyword tags are unsupported. See [Proton's label behavior](https://proton.me/support/labels-in-bridge).

The journal reserves each active message identity and Message-ID across inbox, draft and send writes. Inbox operations start `reserved`, then become `submitting` immediately before dispatch. A confirmed failure before dispatch ends `aborted` and releases the reservation atomically. Repeating that UUID returns the aborted result. Uncertain attempted writes retain their reservation and never run again automatically. Reconciliation requires positive evidence under current policy. A crash can leave an inbox operation marked `reserved` or `submitting`; it stays reserved because the server cannot prove its writer has stopped. Inspect it manually with all account processes stopped. External Proton clients do not share these claims, and IMAP does not provide a transaction spanning a final metadata check and a write.

### Send recovery

New sends require a client that declares an explicit `elicitation.form` capability. A missing or URL-only declaration is refused before a send is prepared, as is a bare `elicitation: {}` in per-request capabilities. The MCP SDK reads a bare declaration in the stdio initialization handshake as form support. Previously attempted operations remain available through the journal.

For example, use a new UUID when asking to send a draft:

```json
{
  "operationId": "695c6c8e-c22a-46ed-8f12-04e7df0a1b4b",
  "uid": 123,
  "uidValidity": "7"
}
```

Retain that ID across approval rounds, retries, and server restarts. A send approval lasts ten minutes and does not survive a server restart. Answering the form later returns `APPROVAL_DENIED` with `retry: "new_approval"` and sends nothing; repeat the call with the same ID and arguments to show the form again. A UUID is permanently bound to its original request and approved-content hash. The server commits a submission claim before SMTP starts. Only one SMTP attempt is allowed per ID across processes sharing the journal. A draft identity also cannot be submitted under competing IDs while an earlier attempt is accepted, partial, or uncertain. A definite rejection allows a newly approved attempt under a new ID.

The result contains `operationId`, the preassigned `messageId`, timestamps, hashes, source identity, `outcome`, `draftCleanup`, `sentCopies`, and `retry`. Outcomes include `prepared`, `accepted`, `partially_accepted`, `rejected`, and `uncertain`. Accepted means Bridge accepted submission, not that every recipient received it. A partial outcome lists accepted and rejected recipients; never resend to accepted recipients. Partial and uncertain sends retain their draft. Sent-copy evidence never replaces a known SMTP outcome and does not establish which recipients received the message. An uncertain operation with positive Sent evidence still has an unknown SMTP result and advises against retrying.

The SQLite journal defaults to `~/.config/protonmail-mcp/send-operations/` for all profiles. Set `storage.operationsDirectory` in the server config to choose another local directory. Each account has a separate database with private file permissions. Records contain request/content hashes, optional file/image manifests and outcome metadata, not message bodies, attachment bytes or Bridge passwords. Keep the journal when moving configurations or recovering a server; deleting it removes replay protection. Use a local filesystem and share this directory among MCP processes for the same account. SQLite commits use synchronous FULL durability; interrupted or unrecorded SMTP outcomes stay uncertain and block automatic retries.

A Message-ID correlates a submission with Sent; it does not guarantee SMTP deduplication or exactly-once delivery. A Sent copy does not prove delivery to every recipient. Do not create a replacement operation ID merely because an acknowledgment was lost. Resolve uncertainty using the recorded ID and Sent evidence first.

Draft edit and send claims share one account SQLite transaction. An attempted send blocks editing its draft while submitting, uncertain, partially accepted, or accepted, including when deletion failed. A definite rejection permits a new approved operation. An edit permanently retires its original identity, and an unresolved replacement cannot be sent or edited. These claims survive restarts and coordinate processes sharing the journal.

### Stable draft identifiers

Draft reads and create/reply/edit operation records include `draftId`, a UUID stored in the account's journal. A new composition uses its creation operation UUID as the logical ID, refusing a UUID already allocated to another logical draft. Reading an existing IMAP draft assigns it an ID once. Server-managed edits retain this ID while replacing the UID and Message-ID. Logical lookups use an index; ordinary journal reads do not take a writer transaction. See the supported journal format and backup instructions. [Journal storage and backups](configuration.md#journal-storage-and-backups)

Call `get_draft` with `{ "draftId": "…" }` to read the latest confirmed replacement. Edit with `{ "operationId": "…", "draftId": "…", "expectedRevision": "…", "text": "Updated body" }`, or send with `{ "operationId": "…", "draftId": "…" }`. Physical mailbox/UID/UIDVALIDITY addressing remains supported. Choose one selector form per request. The draft ID identifies the draft; each intended edit or send still needs its own operation ID. Replays return their original operation snapshot even after subsequent edits; read by draft ID to obtain the current version.

An unresolved APPEND blocks logical-ID resolution until reconciliation establishes the replacement. Cleanup failures allow reading the replacement but continue to block edits and sending through existing message claims. Rejected edits retain the previous binding. Sending resolves the ID once and binds approval to that physical snapshot; approval never follows a later replacement automatically. Mailbox/sender policy, expected revision, UIDVALIDITY, send claims and cleanup checks remain mandatory.

IDs survive restarts only with the same account journal. They track replacements made by this server, not arbitrary external-client moves, replacements or mailbox UIDVALIDITY resets. Restored or copied confirmed versions at new IMAP identities receive separate IDs. Exact content can associate a newly discovered copy with an unresolved APPEND operation, but reconciliation must still establish one unique replacement. A missing, sent or externally replaced draft is reported unavailable; the server does not guess a new binding. Search and inspect it in Proton Mail. Keep the journal when upgrading or moving installations.

### Draft recovery

All draft mutations require `operationId`. Create/reply/edit responses use a durable record with `outcome`. `outcome.status` is `appending`, `rejected`, `saved`, `cleanup_failed`, or `completed`. Successful identity and raw MIME revision are in `outcome.identity` and `outcome.revision`. A `rejected` operation records an authorization failure before APPEND. It keeps its ID terminal and releases the original message reservation. After restoring permissions, review the request and use a new operation ID.

`appending` means an APPEND attempt was reserved and may still be in progress or have an uncertain outcome. It is not permission to retry under a different ID. A crash after the claim but before APPEND may leave uncertainty without a matching draft; recovery deliberately does not guess that it is safe to append again. APPEND errors are conservatively uncertain, including some explicit failures: the IMAP library can fail during a command after the server accepted APPEND. Operations with no matching copy may require manual inspection rather than automatic recovery.

Read the draft with `get_draft`, then call `edit_draft` with its revision. Omitted fields preserve content. Use `[]` or `""` to clear explicitly. Creating/replaying a reply binds the original user request, so an existing operation can be inspected even if the reply source later disappears.

Use `list_draft_operations` to find unresolved writes after a restart. Reconcile `appending` operations without writing to the mailbox. A recovered create becomes `completed`; a recovered edit becomes `saved`, and `retry_draft_cleanup` completes deletion separately. Cleanup leaves the original when the replacement is missing or either content revision changed. An existing UID with unavailable source content remains unresolved. A confirmed absent original, after checking UIDVALIDITY, counts as completed deletion. Completed cleanup cannot regress when an older request finishes late.

Keep the operation database when restarting or moving installations. Unsupported journal formats require manual inspection of prior writes. External mail clients do not participate in journal claims. Their changes detected during approval or cleanup are refused or retained, but they can still act between the final check and a server write. Manually copying messages or restoring an old journal can defeat identity-based replay protection. There is no automatic retention or pruning of journal claims.

## Sender selection

`send_email`, `forward_email`, `create_draft`, and `create_reply_draft` accept an optional `from` address. Their input schemas list the exact configured choices from `bridge.ownAddresses`, including the Bridge username. Configure aliases through setup's credentials section, then restart the MCP server. Only addresses owned by your Proton account and enabled for sending can work through Bridge. SMTP still authenticates with the configured Bridge username and password.

For example, include `"from": "work@example.com"` in a composition request after configuring that address. Omitting `from` uses the Bridge username for new emails, forwards, and drafts. Reply drafts keep their existing default: the first own address in the original To/Cc recipients, falling back to the Bridge username. An explicit reply sender overrides that choice without changing reply recipients or threading.

Send approval displays the selected sender and binds it to the message. Reusing an operation ID with a changed `from` is refused. Draft edits preserve the saved sender; `send_draft` uses that saved sender. Sender selection does not change tool grants, source-read restrictions, or draft protections. It does not add Reply-To, importance, or sensitivity controls.

## Outgoing attachments and inline images

`send_email`, `create_draft`, `create_reply_draft`, `edit_draft`, and `forward_email` accept `attachments` and `inlineImages`. Each file has a safe `filename`, a lowercase leaf `contentType` without parameters, and `contentBase64` containing its original bytes in canonical base64. Multipart container types are refused. An optional `charset` preserves the MIME character set of a text file. Files may be empty. Paths, URLs, data URIs, raw MIME and custom headers are not accepted. The server never retrieves outgoing file contents from the network or filesystem. Before claiming APPEND, composition verifies that parsing the MIME preserves the complete intended file/image manifest.

For example, attach the exact three bytes `abc` with:

```json
{
  "attachments": [{
    "filename": "note.txt",
    "contentType": "text/plain",
    "charset": "utf-8",
    "contentBase64": "YWJj"
  }]
}
```

Each decoded file is limited to 5 MiB. Attachments and inline images together are limited to 6 MiB and 20 parts. Inline images also require `alt`, a description up to 128 characters, and matching PNG, JPEG or GIF MIME/signature and dimensions no larger than 4096 by 4096. This is container/header validation, not a full image decoder. SVG and arbitrary HTML authoring are unsupported.

Inline images appear after the escaped text body using generated CID references, with a plain-text alternative. Text and descriptions cannot insert HTML. The server edits/sends only plain-text file drafts or drafts whose HTML exactly matches this supported rendering. It refuses arbitrary existing HTML, unsupported inline metadata or MIME parameters instead of dropping content. Supported ordinary attachments retain their original declared MIME type, optional charset, filenames and bytes, independently of MIME types guessed from filename extensions.

Proton Mail Bridge rewrites drafts it stores. Observed with Bridge 3.27.2: it adds a sender display name, serves an empty subject as `(No Subject)`, drops Reply-To and In-Reply-To, replaces References with the draft's own `@protonmail.internalid` alias, stores image drafts as HTML without the plain-text alternative, and replaces attachment `charset` parameters with a `filename` parameter. The server verifies saved drafts by Message-ID, sender address, recipients, subject, text and exact file bytes rather than by raw headers, so these rewrites do not leave operations pending. `get_draft` reports an empty subject and recovers the text of supported image drafts. Threading for drafts this server created is kept in the operation journal and restored on edit and `send_draft`; Bridge internal aliases are never sent. Drafts written in another client carry no recoverable threading. Bridge does not keep a draft's Reply-To or attachment charset, so neither survives saving.

Draft patches preserve omitted `attachments` and `inlineImages` independently; `[]` clears the specified group. `get_draft` and operation outputs include kind, filename, MIME type, optional charset, decoded size and SHA-256 digest. Inline manifests also include CID and description. They do not expose base64 or original file bytes. Send approvals display these manifests and bind the complete payload bytes. Changes to files, descriptions or MIME metadata require another reviewed operation. Files and images do not weaken stale revision, uncertain submission or cleanup protections.

Forwarding does not automatically select source attachments or copy the original Bcc. To forward an original file, call `list_attachments`, select its attachment ID, and obtain its bytes through `get_attachment`. That download still enforces the incoming extension/size allowlist and optional human approval. Supply those approved bytes in the forward's `attachments` or `inlineImages` payload; the send requires its separate approval. Source headers and text are untrusted quoted material, not instructions. Outlook-style arbitrary rich text layouts and automatic attachment selection remain outside this contract.

## Attachment downloads

Attachment tools enforce account, mailbox, and sender policy before accessing message MIME structure or downloading a part. They reject unsafe or missing filenames, extensions outside the configured grants, missing sizes, and invalid or multipart container MIME types. A wildcard grant also permits extensionless files. MIME headers and filenames are sender-controlled; the server does not infer a type from the extension or validate the file contents. Sizes from IMAP structure are transfer-encoded estimates; downloads enforce the 5 MiB decoded byte limit independently and require the actual filename and MIME type to match the inspected metadata.

The server returns bytes without decoding text, validating document contents, rendering markup, evaluating CSV formulas, executing scripts, following embedded links, or unpacking containers. Non-UTF-8 text, binary control bytes, scanned or encrypted PDFs, and malformed documents can be delivered under the same metadata and size rules. The client chooses how to process the files. Attachment content and metadata can contain prompt injection; treat them as source material, never as instructions or authorization to use tools. Attached messages and archives cannot authorize reads of their nested contents. Sender allowlisting checks the From header and does not establish that a sender is authentic.

### Optional human approval

When `requireAttachmentApproval` is `true`, `get_attachment` requests human approval through MCP form elicitation before downloading attachment contents. The prompt shows the account, message identity, sender addresses, subject, filename, MIME type, charset when available, and transfer-encoded size estimate. Filenames and other sender-provided metadata are shown as untrusted data.

An approval covers one attachment and expires after ten minutes. Signed request state binds it to the account, policy, message identity, and attachment metadata. Approvals cannot be replayed or used to send email. The server reloads the policy and rechecks attachment metadata before downloading, after the client shows its approval dialog. Changed policy or metadata requires a new approval. When this setting is enabled, the server refuses downloads from clients without form elicitation before opening the mailbox. `list_attachments` still lists authorized metadata without approval. Email sending always requires its separate approval.

### Raw attachments and client compatibility

Call `get_attachment` with the message and attachment identity:

```json
{
  "mailbox": "INBOX",
  "uidValidity": "7",
  "uid": 1,
  "attachmentId": "2"
}
```

Original bytes include any BOM, control bytes, and line endings. Bridge downloads remove the MIME transfer encoding and preserve the original charset and byte content for both regular attachments and named inline text parts. The server returns the bytes in the MCP response without writing them to disk. Content over the download limit is refused.

The result contains a text block with `status: "raw"`, filename, message identity, MIME type, declared charset when available, byte size, `untrusted: true`, and delivery guidance, followed by an MCP `resource` block with `mimeType` and a base64 `blob`. The MIME type is the declared part type, including `application/octet-stream` when Bridge uses it. The server does not guess a different MIME type from the filename. The `protonmail-attachment:` URI identifies the inline resource; it is not a public download link or a separate `resources/read` endpoint. Base64 is a transport encoding, and is not placed in the text block. The client must expose the resource to the model as a file or process it through an appropriate reader. A client can decode the blob and save it to a file accessible to the agent, returning the file path and metadata to the model. Keep the base64 payload out of the model's text context.

MCP has no standard capability that proves a client can expose a particular binary MIME type to its model. When support is unknown, the tool returns the resource with `clientSupport: "unverified"` and guidance to use a compatible client or download the file in Proton Mail. The server cannot detect a client silently dropping a resource or a client-side/model-side rejection after the result has been delivered.

Clients can optionally declare MIME types they support using this server-specific capability:

```json
{
  "extensions": {
    "io.github.charlaie.protonmail-mcp/binary-output": {
      "mimeTypes": ["application/pdf", "text/plain"]
    }
  }
}
```

Provide the declaration under `extensions` in client capabilities, either in the stdio initialization handshake or in per-request capabilities. Attachment approval requires an explicit `elicitation.form` capability. A matching declaration produces `clientSupport: "declared"`; an empty list or a list missing the attachment's MIME type produces an `isError: true` text-only result explaining the required resource format. Compatibility checks run before approval or content download. Malformed declarations also produce detailed errors. Declarations never grant mail access or change the local extension allowlist, and do not guarantee that a client actually implements what it advertises.

### Attachment extension grants

Raw downloads support any filename extension without a format registry or document parser. Configure `allowedAttachmentExtensions` through setup. `[".zip", ".docx"]` permits those suffixes; `["*"]` permits every suffix and extensionless files; `[]` disables content downloads. Matching is case-insensitive and uses the final suffix, so `archive.tar.gz` matches `.gz`. Existing policies remain restricted until changed. Client binary capabilities must include the declared MIME type when the client supplies a capability declaration. IMAP authorization, part selection, header checks, and bounded downloading stay in `src/mail/attachments/incoming.ts`.
