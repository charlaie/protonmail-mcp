import { createImapService, type ImapService } from "@/bridge/imap/service.js";
import { verifySmtpConnection } from "@/bridge/smtp/submission.js";
import type { LaunchSpecification } from "@/cli/clients/configuration.js";
import type { ServerConfig } from "@/config/store.js";
import { platformDialog } from "@/mcp/protocol/desktop-dialog.js";
import { createOperationJournal } from "@/operations/journal.js";
import { readPolicyStatus } from "@/policy/enforcement.js";
import { loadReadPolicy } from "@/policy/store.js";
import { safeErrorMessage } from "@/shared/errors.js";
import { checkMcpStartup } from "./mcp.js";

type DiagnosticDetails = {
	message: string;
	storage?: { fileBytes: number; availableBytes: number };
	unresolved?: { drafts: number; sends: number; inbox: number };
};
type DiagnosticOperation = () => Promise<string | DiagnosticDetails>;

export type DiagnosticResult =
	| ({ check: string; status: "passed" } & DiagnosticDetails)
	| { check: string; status: "failed"; message: string; fix: string }
	| { check: string; status: "unverified"; message: string };

type Mailboxes = Awaited<ReturnType<ImapService["listMailboxes"]>>;

const CONNECTION_FAILURE_HINTS: { pattern: RegExp; hint: string }[] = [
	{
		pattern: /ECONNREFUSED|connect.*refused/i,
		hint: "Bridge is not accepting connections. Open Bridge, sign in, and check the configured ports.",
	},
	{
		pattern: /EAUTH|authentication|login.*fail|invalid.*credential/i,
		hint: "Bridge rejected the credentials. Copy the username and password from Bridge's account settings, not your Proton account password.",
	},
	{
		pattern: /certificate|self.signed/i,
		hint: "Bridge certificate verification failed. Check the host and TLS settings in this configuration.",
	},
	{
		pattern:
			/STARTTLS|wrong version number|SSL routines|greeting never received/i,
		hint: "Check that the configuration's Bridge connection mode and ports match Proton Mail Bridge. Bridge calls implicit TLS SSL.",
	},
	{
		pattern: /timeout|timed out/i,
		hint: "Bridge did not respond in time. Check that it is running and that the host and ports are correct.",
	},
];

export function connectionFailureMessage(error: unknown, password: string) {
	const message = safeErrorMessage(error, password);
	const known = CONNECTION_FAILURE_HINTS.find(({ pattern }) =>
		pattern.test(message),
	);
	return known?.hint ?? message;
}

export async function diagnoseServer(
	config: ServerConfig,
	launch: LaunchSpecification,
	dependencies: {
		imap?: Pick<ImapService, "listMailboxes">;
		verifySmtp?: () => Promise<unknown>;
		checkMcp?: () => Promise<string>;
	} = {},
): Promise<DiagnosticResult[]> {
	const imap = dependencies.imap ?? createImapService(config.bridge);
	const verifySmtp =
		dependencies.verifySmtp ?? (() => verifySmtpConnection(config.bridge));
	const checkMcp = dependencies.checkMcp ?? (() => checkMcpStartup(launch));
	const password = config.bridge.password;
	let mailboxes: Mailboxes | undefined;

	const results: DiagnosticResult[] = [
		{
			check: "configuration",
			status: "passed",
			message: "Versioned configuration loaded and validated.",
		},
	];
	async function check(
		name: string,
		fix: string,
		operation: DiagnosticOperation,
	) {
		results.push(await runCheck(name, fix, password, operation));
	}

	await check(
		"imap",
		"Open Bridge and check bridge.user, bridge.password, bridge.host, bridge.imapPort, and bridge.imapConnectionMode.",
		async () => {
			mailboxes = await imap.listMailboxes();
			return `Authenticated; ${mailboxes.length} mailboxes found.`;
		},
	);
	await check(
		"smtp",
		"Check bridge.smtpPort, bridge.smtpConnectionMode, and Bridge credentials.",
		async () => {
			await verifySmtp();
			return "Authenticated without sending a message. Sender acceptance and delivery remain untested.";
		},
	);
	await check(
		"permissions",
		"Run protonmail-mcp setup --section permissions with this configuration.",
		() => checkPolicy(config, mailboxes),
	);
	await check(
		"journal",
		"Restore access to storage.operationsDirectory. Keep the existing journal when repairing configuration.",
		async () => {
			const { unresolved, ...storage } = await createOperationJournal(
				config.bridge.user,
				config.storage.operationsDirectory,
			).checkIntegrity();
			return {
				message: `Journal schema and SQLite integrity checks passed. The journal is ${storage.fileBytes} bytes. The filesystem has ${storage.availableBytes} bytes available. Unresolved operations: ${unresolved.drafts} drafts, ${unresolved.sends} sends, ${unresolved.inbox} inbox.`,
				storage,
				unresolved,
			};
		},
	);
	await check(
		"mcp",
		"Regenerate the client configuration and verify its absolute executable and config paths.",
		checkMcp,
	);
	results.push(credentialCheck(config));
	results.push(sendApprovalCheck(config));
	results.push({
		check: "client compatibility",
		status: "unverified",
		message:
			config.sendApproval === "desktop"
				? "In your selected client, confirm that attachment approval forms display and attachments are exposed as files. Sends are approved in a desktop dialog. This command cannot verify the app's UI."
				: "In your selected client, confirm that approval forms display complete messages and that attachments are exposed as files. This command cannot verify the app's UI.",
	});
	return results;
}

/** Reports where the Bridge password is kept; it was already read to load this config. */
export function credentialCheck(
	config: Pick<ServerConfig, "credentialStore">,
): DiagnosticResult {
	return {
		check: "credentials",
		status: "passed",
		message:
			config.credentialStore === "keychain"
				? "The Bridge password is read from the OS keychain, not the config file."
				: "The Bridge password is stored in the config file. Run protonmail-mcp setup --section credentials to move it to the OS keychain.",
	};
}

/** Reports where sends are approved; the dialog itself is never shown here. */
export function sendApprovalCheck(
	config: Pick<ServerConfig, "sendApproval">,
	dialog: ReturnType<typeof platformDialog> = platformDialog(),
): DiagnosticResult {
	if (config.sendApproval !== "desktop")
		return {
			check: "send approval",
			status: "passed",
			message:
				'Sends are approved in MCP client forms. Any MCP client can answer them; set sendApproval to "desktop" if agents can run code.',
		};
	if (typeof dialog === "string")
		return {
			check: "send approval",
			status: "failed",
			message: dialog,
			fix: 'Run the server in a desktop session or set sendApproval to "client".',
		};
	return {
		check: "send approval",
		status: "passed",
		message:
			"Sends are approved in a desktop dialog opened by the server. The dialog itself was not shown.",
	};
}

async function runCheck(
	check: string,
	fix: string,
	password: string,
	operation: DiagnosticOperation,
): Promise<DiagnosticResult> {
	try {
		const result = await operation();
		return {
			check,
			status: "passed",
			...(typeof result === "string" ? { message: result } : result),
		};
	} catch (error) {
		return {
			check,
			status: "failed",
			message: connectionFailureMessage(error, password),
			fix,
		};
	}
}

/** Mailbox existence is checked only when the IMAP check listed mailboxes. */
async function checkPolicy(
	config: ServerConfig,
	mailboxes: Mailboxes | undefined,
) {
	const policy = await loadReadPolicy(config.storage.policyFile);
	const status = readPolicyStatus(policy, config.bridge.user);
	if (!policy || status !== "ok")
		throw new Error(`Access policy status: ${status}.`);

	const grants = `${policy.allowedTools.length} tool grants; policy matches this Bridge account.`;
	if (!mailboxes) return `${grants} Mailbox existence could not be verified.`;

	const selectable = new Set(
		mailboxes
			.filter((mailbox) => !mailbox.flags.includes("\\Noselect"))
			.map((mailbox) => mailbox.path),
	);
	const missing = policy.allowedMailboxes.filter(
		(mailbox) => !selectable.has(mailbox),
	);
	if (missing.length)
		throw new Error(
			`Configured mailboxes no longer exist: ${missing.join(", ")}.`,
		);
	return `${grants} Mailboxes verified.`;
}
