# Configuration

The version 1 server config contains `bridge` settings and optional `storage` paths. Unknown fields are rejected. Credentials are read only from this file.

```json
{
  "version": 1,
  "bridge": {
    "user": "you@example.com",
    "password": "your-bridge-password",
    "host": "127.0.0.1",
    "imapPort": 1143,
    "smtpPort": 1025,
    "imapConnectionMode": "starttls",
    "smtpConnectionMode": "starttls",
    "tlsRejectUnauthorized": false,
    "ownAddresses": []
  },
  "storage": {
    "policyFile": "read-policy.json",
    "operationsDirectory": "send-operations"
  },
  "sendApproval": "client",
  "credentialStore": "file"
}
```

`user` and `password` are required. Copy the full email address and generated password from Bridge's Mailbox details. Other Bridge values have the defaults shown. `ownAddresses` contains this account's sender aliases. The Bridge username is included automatically. These addresses are the allowed `from` choices for new emails, forwards, drafts, and reply drafts. They also exclude self from reply-all and validate draft senders. Configure addresses already enabled for sending on your Proton account. Restart the MCP server after changing aliases to refresh the advertised choices.

Additional sender addresses must be entered manually during setup. Bridge does not expose an address list over IMAP/SMTP. Its internal GUI gRPC API has an address list, but the GUI normally deletes the connection file after reading it, so it cannot support reliable discovery during a running GUI session. This limitation was confirmed with Bridge 3.27.1. Setup retains saved aliases when editing the same account and starts with an empty alias field when changing the Bridge username.

If the Bridge connection check fails during setup, editing the connection starts from the last attempted settings. You can keep the password when the username matches exactly, or replace it if Bridge changed it. Setup saves changes only after you confirm the settings review.

Relative storage paths resolve beside the config file. Default storage uses the platform's configuration directory: `$XDG_CONFIG_HOME/protonmail-mcp` (or `~/.config/protonmail-mcp`) on Linux, `~/Library/Application Support/protonmail-mcp` on macOS, and `%APPDATA%/protonmail-mcp` on Windows. The default profile uses `read-policy.json` in that directory. Additional profiles use `<config filename>.policy.json` beside their config: `accounts/work.json` uses `accounts/work.json.policy.json`. All profiles default to the `send-operations` directory under the platform configuration directory, where databases are keyed by account. Processes for the same account must share that directory to retain replay protection. Full setup writes explicit absolute paths and refuses to overwrite another account's policy.

The config and policy files use atomic replacement and owner-only file permissions on POSIX systems. They contain the Bridge password and permission grants respectively. On Windows, access follows the user's profile and filesystem ACLs. Client configurations contain no Bridge password.

Setup validates and stages both files before saving, locks their paths against other setup sessions, and refuses changes made since review. If saving the config fails, it restores the previous policy. The pair of files is not crash-atomic: after an interrupted save, inspect both files before restarting the server. A stale `.setup.lock` file should be removed only after confirming the previous setup process has stopped.

Client configuration installation uses the same path locks while checking the reviewed file, backing it up, and saving the merge. Concurrent installations cannot overwrite each other's reviewed changes. Each backup has a unique `.bak` filename so successive installations retain their separate originals. Other applications that edit the file do not participate in these locks.

## Journal storage and backups

The server supports config version 1, policy version 3, and journal schema version 1. Run setup to replace an unsupported policy and review all permissions again. The fields in the version 3 policy example are required. Unknown fields are rejected. [Policy example](../policy.example.json)

An unversioned journal from an earlier build is adopted in place only when it contains no records and every table and index matches a current definition; the server adds the missing definitions and the version. Other unversioned and unsupported journals are refused without rewriting their records. Preserve them for manual inspection of prior writes. After resolving pending operations, configure a separate `storage.operationsDirectory` for a fresh development state. A fresh, deleted, or stale-restored journal loses replay protection for earlier operations. Do not retry prior writes under new operation IDs just because a new journal has no record of them.

Saved absolute storage paths remain in effect, and setup reuses them. To change locations, edit `storage.policyFile` and `storage.operationsDirectory` directly in the config. Preserve prior journals for recovery; no files are moved automatically.

Every profile for an account should use the same exact Bridge username and the same operation directory. The SQLite filename is keyed by the configured username, so substituting an alias or changing its spelling selects a different journal. Configure additional sending addresses under `ownAddresses`.

1. Stop every MCP server using the operation directory before taking a backup. Run `protonmail-mcp doctor --config /absolute/path/config.json` and check its journal result.
2. Copy the operation directory as a unit along with the matching config and policy. Store the backup privately. The config contains a Bridge password, and the journal can contain recipient addresses, attachment metadata, message IDs, and operation outcomes.
3. Before restoring, preserve the current files. Check whether the backup includes every write attempt. If any attempt happened after the backup, keep mail-changing tools disabled while you inspect the current journal and reconcile the operation IDs with Proton Mail. An old backup can make a previously attempted operation look new.

Keep the full journal as it grows. Deleting old operation rows or claims can undo replay protection.

Run `protonmail-mcp doctor --json` to monitor the journal. Doctor verifies the expected SQLite schema and runs a full integrity check. The journal result reports `storage.fileBytes` for the main SQLite file and `storage.availableBytes` for free space available on its filesystem. Track these values over time to budget space for the journal and its backups.

The journal result also reports `unresolved.drafts`, `unresolved.sends`, and `unresolved.inbox` using the same criteria as the recovery tools. A count indicates available recovery records. It can include sends waiting for approval and operations still running. Review the records before retrying a write.

Before recording a new operation or dispatch claim, the server verifies the journal schema inside the write transaction. It also checks the schema before deleting the original draft after an edit or send. A missing or changed schema stops cleanup, and a previously accepted send stays accepted. Existing operation records can still be inspected when their tables remain readable.

## What approval and policy protect

Send approval and the access policy constrain an agent that acts through this server's MCP tools. Each send needs a single-use approval bound to its exact content, and the server rechecks grants immediately before writing.

`sendApproval` chooses where you approve sends. Change it alone with `protonmail-mcp setup --section approval`:

- `"client"` (default): the MCP client shows an approval form. The server cannot see who answered it, so any program that can act as an MCP client can answer it, including one an agent writes. Use clients that show the form to you, and do not let agents write or run their own MCP clients against this server.
- `"desktop"`: the server opens a native dialog itself (AppleScript on macOS, `zenity` on Linux with a graphical session) and ignores approval forms from clients. The dialog shows the message summary; on macOS, **View full message** opens the complete text, and Linux shows it in full with a review checkbox. Deny is the default button, and the dialog counts as denied after five minutes. If the agent's tool call returns `APPROVAL_PENDING` before you answer, the agent repeats the identical call to collect your decision; each approval sends once. Only one dialog is open at a time. Stopping or disconnecting the server closes its open dialog, which counts as a denial. The server refuses to start in desktop mode where no dialog can be shown. Windows is not supported yet.

Desktop approval stops an MCP client from approving its own sends. It does not stop software that can control your desktop. On macOS, keep Accessibility permission away from terminals and apps that agents run in, because that permission lets a program click dialog buttons.

`credentialStore` chooses where the Bridge password lives. `"file"` (the default for existing configs) keeps it in `bridge.password`. `"keychain"` keeps it in the macOS login keychain or the Linux Secret Service (`secret-tool`) under the service `protonmail-mcp Bridge password` and your Bridge username, and the config file omits `bridge.password`. Setup offers the keychain where one is available, keeps an existing config's storage by default, and moves the password when you change the setting; switching back to the file leaves the keychain entry in place, because other configs for the same account may use it. If setup finds the keychain entry missing, it asks for the password again and keeps the other settings. Only credential setup writes the keychain. The password is passed to the keychain tools on standard input, never as a command-line argument. If the keychain entry is missing, the server refuses to start and names the setup command that restores it.

The keychain keeps the password out of files that file-reading agents, backups and sync tools can see. It does not stop software that can run commands as your OS user: such software can ask the keychain tool for the entry just as the server does. These controls therefore do not contain software that can run commands as your OS user. Such software can obtain the Bridge password and then read, send, move, or delete mail over IMAP and SMTP without this server. The Bridge password is separate from your Proton account password, cannot sign in to Proton's web or account settings, and Bridge accepts it only on the loopback interface. Resetting the account in Bridge revokes it.

If an agent on the same computer has shell or file access, deny it access to the protonmail-mcp configuration directory and operation directory in its sandbox or permission settings, and keep send tools and recipient restrictions as narrow as you need.

## Access policy

The [policy example](../policy.example.json) shows version 3. `allowedTools` is an exact allowlist; `[]` grants no tools while the policy is valid. The tool names are listed in the [tool reference](tool-reference.md).

For a new profile, setup preselects mailbox and message reads plus attachment metadata. It starts with Inbox where Bridge lists it. To enable a mail-changing tool, choose individual tools and select the specific grant. Setup loads existing grants when editing a profile.

`allowedMailboxes` contains exact Bridge paths. Both sender lists empty means all senders in those mailboxes. Otherwise a sender matches an exact email OR an exact domain. Sender restrictions also apply to draft reads and edits, so include your own sender address or domain when appropriate.

The separate `list_mailboxes` grant exposes folder names, flags, and available message counts across the Bridge account so the client can show which paths are readable. Mailbox and sender restrictions apply to message access. If there is no valid policy for the account, the server offers mailbox listing and local operation inspection to help with setup and recovery.

`allowedAttachmentExtensions` contains extensions with leading dots, such as `.pdf` or `.zip`; `*` permits all files, including extensionless files. Downloads also require `get_attachment` in `allowedTools`. Attachment metadata is independent of download permission. The wizard defaults new download grants to requiring approval.

`inboxWrites` is disabled by default. An enabled policy grants individual actions and exact writable mailbox paths, each of which must already be readable. Inbox changes also require `manage_message` in `allowedTools`. These actions have no per-action human approval. Sending always has a separate mandatory approval.

### Outbound recipients

Use `setup --section permissions` to set optional restrictions when you grant sending tools. To configure them manually, add an `outbound` field to the policy.

```json
{
  "outbound": {
    "allowedRecipientEmails": ["billing@vendor.example"],
    "allowedRecipientDomains": ["example.com"],
    "maxRecipients": 5
  }
}
```

When either allowlist is populated, each recipient must match an exact listed email address or domain, case-insensitively. Domain grants cover the listed domain only. With both lists empty, the count limit can still apply. `maxRecipients` counts every To, Cc, and Bcc entry, including duplicates. Set at least one restriction or omit `outbound`. Existing policies without the field retain their current behavior.

The restriction applies to new messages, drafts at send time, and forwards. Draft editing can save a recipient list for the user to review. The server checks the current restriction before eliciting approval and again before SMTP submission. A recipient grant still requires the send tool grant and a separate approval.

### Mailbox and draft changes

Folder and label creation requires `create_mailbox` in `allowedTools` and the corresponding kind in `mailboxCreation`, such as `["folder", "label"]`. The policy constructor defaults this field to `[]`. Setup offers these grants separately from message actions. Creation applies to custom mailboxes under Bridge's advertised `Folders` and `Labels` namespaces. It does not grant read or message-write access to the resulting path. Add those exact paths through setup before reading or organizing mail in them. Creation has no per-action approval once granted.

Draft creation and editing require their individual tool grants and readable Drafts access. Sending a draft includes deletion of its unchanged snapshot after full acceptance; editing a draft includes deletion of its unchanged original. Cleanup retry tools have separate grants. Read-only mode excludes all of these mail-changing tools.

Tool grants are reloaded at invocation and immediately before mail writes, including after approval, preflight, and journal claims. Revocation stops writes that have not yet been dispatched; it cannot undo a command already sent to Bridge. Inbox reconciliation requires its own tool grant and mailbox/sender read access, so uncertain prior writes can be inspected after switching to read-only mode.

When authorization fails before a command is sent, draft operations become `rejected` and inbox operations become `aborted`. Their IDs stay terminal, but their message reservations are released. After restoring permissions, a newly reviewed request can use a new operation ID. Commands whose acknowledgments were lost retain their uncertain outcomes and reservations.

## Advanced connection settings

Match `bridge.imapConnectionMode` and `bridge.smtpConnectionMode` to the respective modes in Proton Mail Bridge. Each defaults to `"starttls"`. Use `"tls"` when Bridge shows SSL for that protocol. Setup offers both under advanced connection settings. Copy both port numbers from Bridge. TLS is required in either mode.

Certificate verification can be disabled only for literal loopback IPs or `localhost`, which is pinned to `127.0.0.1`. Remote hosts require `bridge.tlsRejectUnauthorized: true` and a trusted certificate. A remote self-signed certificate must be explicitly trusted, for example through Node's `NODE_EXTRA_CA_CERTS`.

Each running MCP server allows eight active IMAP sessions, including connections being opened or closed. A request that would open a ninth session returns a retryable `OPERATION_BUSY` before connecting. Wait for an active request to finish and retry using the same operation ID for a write.

## Client integration

Client generators currently support Claude Desktop, Codex, VS Code, and Cursor. They produce native client formats with absolute Node, entry point, and config paths. For persistent npm/PNPM installations with a public `node_modules/protonmail-mcp` entry, generators verify that it resolves to the running server and retain that public path. PNPM can replace the package-store version behind its link during an update without invalidating the client configuration. The generated command invokes Node directly on every platform, including Windows, without requiring shell wrappers or a desktop application's `PATH`.

Source checkouts retain their checkout path. If no matching public package entry can be verified, generators retain the supplied entry path. This fallback keeps setup and doctor usable on other layouts, but temporary `npx`/`pnpm dlx` caches and unlinked package-store paths do not provide an enduring client entry. Use a persistent installation before saving client entries. Restart MCP servers after updating. Existing entries that point into a versioned package store need a one-time refresh using `protonmail-mcp setup --section client` with the same `--config` path. If you replace or move Node, move the installation, or change package managers, regenerate the entries. Account configuration, policy, and the operation journal remain in their configured locations.

MCP defines the communication protocol; hosts still use different local configuration and installation formats. The generators handle those differences. Generated configuration does not establish compatibility with every client version. Full approval presentation and original-byte attachment handling require live client checks.
