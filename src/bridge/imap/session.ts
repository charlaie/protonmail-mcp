import { ImapFlow } from "imapflow";
import type { BridgeConfig } from "@/bridge/config.js";
import { safeErrorMessage } from "@/shared/errors.js";
import { MailError } from "@/shared/mail-error.js";

export type ImapClient = Pick<
	ImapFlow,
	| "list"
	| "mailboxCreate"
	| "mailboxOpen"
	| "search"
	| "fetchAll"
	| "fetchOne"
	| "download"
	| "append"
	| "messageDelete"
	| "messageMove"
	| "messageFlagsAdd"
	| "messageFlagsRemove"
	| "capabilities"
>;

export type ImapSession = <T>(
	operation: (client: ImapClient) => Promise<T>,
) => Promise<T>;

export const MAX_CONCURRENT_IMAP_SESSIONS = 8;
/** Agents issue reads in parallel, so a burst waits its turn before it is refused. */
export const MAX_WAITING_IMAP_OPERATIONS = 64;
const MAX_IMAP_WAIT_MS = 20_000;

type Connection = ImapClient &
	Pick<ImapFlow, "connect" | "logout" | "close"> & {
		on(event: "error", listener: (error: Error) => void): void;
	};

function createClient(config: BridgeConfig): Connection {
	const secure = config.imapConnectionMode === "tls";
	return new ImapFlow({
		host: config.host,
		port: config.imapPort,
		secure,
		auth: { user: config.user, pass: config.password },
		tls: { rejectUnauthorized: config.tlsRejectUnauthorized },
		doSTARTTLS: !secure,
		logger: false,
		connectionTimeout: 10_000,
		greetingTimeout: 10_000,
		socketTimeout: 30_000,
	});
}

function sessionError(
	error: unknown,
	connected: boolean,
	connectionLost: boolean,
	password: string,
) {
	const message = safeErrorMessage(error, password);
	if (error instanceof MailError)
		return error.message === message
			? error
			: new MailError(error.code, message, error.retry, { cause: error });

	const code =
		connected && !connectionLost ? "OPERATION_FAILED" : "CONNECTION_FAILED";
	// Once connected, a command may already have reached Bridge.
	const retry = connected ? "never" : "safe";
	return new MailError(code, message, retry, { cause: error });
}

async function endSession(client: Connection, healthy: boolean) {
	if (healthy) await client.logout().catch(() => client.close());
	else client.close();
}

export function createImapSession(
	config: BridgeConfig,
	factory = createClient,
	maxWaitMs = MAX_IMAP_WAIT_MS,
): ImapSession {
	let active = 0;
	const waiting: (() => void)[] = [];
	const busy = () =>
		new MailError(
			"OPERATION_BUSY",
			"Too many Bridge IMAP operations are active. Wait for one to finish and retry.",
			"safe",
		);
	/** Takes a free slot, or queues until a finishing operation hands its slot over. */
	function acquire() {
		if (active < MAX_CONCURRENT_IMAP_SESSIONS) {
			active++;
			return;
		}
		if (waiting.length >= MAX_WAITING_IMAP_OPERATIONS) throw busy();
		return new Promise<void>((resolve, reject) => {
			const proceed = () => {
				clearTimeout(timer);
				resolve();
			};
			const timer = setTimeout(() => {
				waiting.splice(waiting.indexOf(proceed), 1);
				reject(busy());
			}, maxWaitMs);
			waiting.push(proceed);
		});
	}
	function release() {
		const next = waiting.shift();
		if (next) next();
		else active--;
	}
	const run: ImapSession = async (operation) => {
		const client = factory(config);
		let connectionError: Error | undefined;
		let connected = false;
		const failed = new Promise<never>((_, reject) => {
			client.on("error", (error) => {
				connectionError = error;
				// Closing rejects outstanding commands. Let the operation settle so
				// known mutations can return their recovery details.
				client.close();
				reject(error);
			});
		});

		try {
			await Promise.race([client.connect(), failed]);
			connected = true;
			return await operation(client);
		} catch (error) {
			throw sessionError(
				error,
				connected,
				connectionError !== undefined,
				config.password,
			);
		} finally {
			await endSession(client, connected && !connectionError);
		}
	};
	return async (operation) => {
		await acquire();
		try {
			return await run(operation);
		} finally {
			release();
		}
	};
}
