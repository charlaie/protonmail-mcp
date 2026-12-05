<h1 align="center">Proton Mail MCP</h1>

<p align="center"><strong>Search Proton Mail and draft replies from your MCP client.</strong></p>

<p align="center">
  <a href="https://github.com/charlaie/protonmail-mcp/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/charlaie/protonmail-mcp/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://nodejs.org/"><img alt="Node.js 22.16+" src="https://img.shields.io/badge/Node.js-22.16%2B-339933"></a>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-6d4aff"></a>
</p>

Give your assistant access to the Proton Mail folders you choose. Ask it to catch you up on unread messages, reconstruct a conversation, or save a reply to Drafts. The MCP server runs on your computer and connects through Proton Mail Bridge. New profiles start read-only. If you enable sending, each message requires a separate approval.

## Get started

1. Install **Node.js 22.16 or newer**, **pnpm**, and **Proton Mail Bridge**. Sign in to Bridge with a paid Proton Mail account. Setup defaults to STARTTLS for IMAP and SMTP. If either uses SSL in Bridge, select SSL for that protocol under advanced settings. [Install Proton Mail Bridge](https://proton.me/support/protonmail-bridge-install) · [Bridge connection settings](https://proton.me/support/comprehensive-guide-to-bridge-settings)
2. Clone the repository and start the setup wizard in an interactive terminal.

   ```sh
   git clone https://github.com/charlaie/protonmail-mcp.git
   cd protonmail-mcp
   pnpm install --frozen-lockfile
   pnpm run setup
   ```

3. Copy the username and generated password from **Mailbox details** in Bridge. Choose the mailboxes and tools the assistant may use. Setup can generate or merge a configuration for **Claude Desktop, Codex, VS Code, or Cursor**, with a backup before it edits an existing file. [Find the Bridge credentials](https://proton.me/support/invalid-password-error-setting-email-client)
4. Restart the MCP client and keep Bridge running. Try asking it to summarize the five newest unread messages in your inbox.

The terminal wizard checks your Bridge credentials over IMAP and SMTP without sending mail. Choose read-only access, full access, or a custom set of tools grouped into Reading, Attachments, Drafts, Sending, Inbox, and Recovery. New accounts start read-only; tools that change mail, inbox actions, and mailbox creation are opt-in. In any checklist, press `a` to toggle all options and `i` to invert the selection. After choosing what the assistant may do, choose the mailboxes it can access. Mailboxes that earlier choices depend on, such as Drafts for draft tools or Archive and Trash for those inbox actions, are preselected and kept. Setup preserves existing permissions when you run it again. It also asks about sender restrictions, outbound recipient restrictions when sending is enabled, and attachment approvals. Sending always requires message approval. Review the permissions before saving.

Choose your MCP clients at the end; clients found on this computer are preselected. For each client you can merge the entry into its configuration file after a preview, copy it to the clipboard, print it as plain text, or save it to a file. Setup backs up client files before changing them. For VS Code, use its MCP configuration editor to find the file for your user profile.

Run `pnpm run doctor` to check connectivity, permissions, the SQLite operation journal, and the MCP handshake.

## What you can ask

| Task | Example prompt |
| --- | --- |
| Search mail | “Find unread messages from billing this month and list the subjects.” |
| Catch up on a thread | “Summarize this thread and pull out anything I still need to answer.” |
| Draft a reply | “Save a reply in Proton Drafts asking for an updated delivery date.” |
| Organize mail | “Star the message with the final invoice and archive the earlier reminder.” |
| Use an attachment | “List the attachments on the signed agreement and ask before downloading the PDF.” |
| Send from an alias | “Send this draft from my work address and show me the full message for approval.” |

Search supports pagination and read and starred filters. Drafts have stable IDs across edits. Sending supports new mail, drafts, and forwards, with attachments and PNG, JPEG, or GIF inline images. Folder, label, flag, and placement actions depend on the grants you choose and the capabilities Bridge reports. [Explore the tools](docs/tool-reference.md)

## Access and approvals

- **Mailboxes and tools.** Choose the folders and actions the client can use. Draft changes, inbox actions, attachment downloads, and sends each have their own grants. You can also filter readable messages by their From header.
- **Outgoing mail.** Optionally restrict recipient addresses, exact domains, or the total across To, Cc, and Bcc. The server checks current grants again before submission.
- **Where you approve sends.** By default the MCP client shows an approval form. If agents on your computer can run code, choose the desktop dialog in setup: the server opens a native macOS or Linux dialog that no MCP client can answer. [Details](docs/configuration.md#what-approval-and-policy-protect)
- **Client support.** Configuration generation covers server startup. Before enabling sends, verify that your client shows every recipient and the entire message in its approval UI. Attachment downloads require a client that can handle embedded binary resources.
- **Local storage.** The server stores the Bridge password in the OS keychain (macOS and Linux) or in the account config, and recovery records in SQLite. Your MCP client and its model provider can receive any mail content you expose through the tools. Treat message bodies and files as untrusted input.

## Configure and troubleshoot

| I want to… | Command |
| --- | --- |
| Change permissions | `pnpm run setup --section permissions` |
| Change where you approve sends | `pnpm run setup --section approval` |
| Update Bridge credentials or aliases | `pnpm run setup --section credentials` |
| Add another client | `pnpm run setup --section client` |
| Diagnose connection or startup issues | `pnpm run doctor` |
| Set up another account | `pnpm run setup --config /absolute/path/work.json --name protonmail-work` |
| Check the installed server version | `node build/index.js --version` |

Restart the MCP server after changing grants so the client refreshes its tool list. Keep the same Bridge username and operation directory for all profiles that share an account. If a send is uncertain, inspect the recorded operation ID before trying again. SMTP acceptance means Bridge accepted the submission, and delivery to each recipient is a separate outcome. [Configuration and journal backups](docs/configuration.md) · [Operation recovery](docs/tool-reference.md)

## Development

```sh
pnpm check
pnpm test
pnpm pack
```

The test suite uses temporary files, simulated IMAP responses, and a local SMTP fixture. The live checklist covers Proton web and mobile synchronization, desktop clients, and approval presentation. [Architecture](docs/architecture.md) · [Live release checklist](docs/draft-send-release-checklist.md)

CI also installs the release archive in a temporary directory, generates a client configuration, and uses it to start the server and complete an MCP handshake.

Independent project. [MIT license](LICENSE)
