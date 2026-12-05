import { type ChildProcess, execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type DialogOutcome =
	| { kind: "approved" }
	| { kind: "denied" }
	| { kind: "timed_out" }
	| { kind: "unavailable"; reason: string };

export type DesktopDialog = (request: {
	message: string;
	timeoutSeconds: number;
	/** Aborted when the server gives up on the dialog; the dialog must close. */
	signal?: AbortSignal;
}) => Promise<DialogOutcome>;

type Run = (
	file: string,
	args: string[],
	signal?: AbortSignal,
) => Promise<{ code: number; stdout: string }>;

const TITLE = "Proton Mail MCP: approve send";
const SUMMARY_LIMIT = 1500;
const VIEW = "View full message";
const SEND = "Send";
const DENY = "Deny";

// "Deny" is both the default and the cancel button, so Return and Escape never send.
const MAC_SCRIPT = `on run argv
activate
set theResult to display dialog (item 1 of argv) with title (item 2 of argv) buttons {"${DENY}", "${VIEW}", "${SEND}"} default button "${DENY}" cancel button "${DENY}" with icon caution giving up after ((item 3 of argv) as integer)
if gave up of theResult then return "timed_out"
return button returned of theResult
end run`;

const openDialogs = new Set<ChildProcess>();

/** Runs one dialog process and tracks it until it exits. */
export function runDialogProcess(
	file: string,
	args: string[],
	signal?: AbortSignal,
) {
	return new Promise<{ code: number; stdout: string }>((resolve, reject) => {
		const child = execFile(
			file,
			args,
			{ encoding: "utf8", ...(signal ? { signal } : {}) },
			(error, stdout) => {
				openDialogs.delete(child);
				if (error && typeof error.code !== "number") reject(error);
				else resolve({ code: error ? Number(error.code) : 0, stdout });
			},
		);
		openDialogs.add(child);
	});
}

/** Closes dialogs this process opened; a closed dialog counts as a denial. */
export function closeOpenDialogs() {
	for (const child of openDialogs) child.kill();
	openDialogs.clear();
}

/**
 * A dialog must not outlive its server: an orphaned dialog could still be
 * clicked, and its child process would keep a disconnected server alive.
 */
export function closeDialogsOnExit(
	target: Pick<NodeJS.Process, "once" | "exit" | "stdin"> = process,
) {
	target.stdin.once("close", closeOpenDialogs);
	target.once("exit", closeOpenDialogs);
	for (const [signal, code] of [
		["SIGTERM", 143],
		["SIGINT", 130],
		["SIGHUP", 129],
	] as const)
		target.once(signal, () => {
			closeOpenDialogs();
			target.exit(code);
		});
}

/** A dialog that fits on screen; the full message is one click away. */
export function dialogSummary(message: string) {
	if (message.length <= SUMMARY_LIMIT) return message;
	return `${message.slice(0, SUMMARY_LIMIT)}\n\n[Truncated: ${message.length - SUMMARY_LIMIT} more characters. Choose "${VIEW}" to read everything before sending.]`;
}

async function withMessageFile<T>(
	message: string,
	use: (path: string) => Promise<T>,
) {
	const directory = await mkdtemp(join(tmpdir(), "protonmail-mcp-approval-"));
	try {
		const path = join(directory, "message.txt");
		await writeFile(path, message, { mode: 0o600 });
		return await use(path);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

/** macOS: AppleScript dialog; "View full message" opens a read-only copy in TextEdit. */
export function macDialog(
	runner: Run = runDialogProcess,
	now = Date.now,
): DesktopDialog {
	return ({ message, timeoutSeconds, signal }) =>
		withMessageFile(message, async (path) => {
			const deadline = now() + timeoutSeconds * 1000;
			while (true) {
				const remaining = Math.ceil((deadline - now()) / 1000);
				if (remaining <= 0 || signal?.aborted) return { kind: "timed_out" };
				const { code, stdout } = await runner(
					"osascript",
					["-e", MAC_SCRIPT, dialogSummary(message), TITLE, String(remaining)],
					signal,
				);
				const answer = stdout.trim();
				if (code !== 0 || answer === DENY) return { kind: "denied" };
				if (answer === SEND) return { kind: "approved" };
				if (answer === "timed_out") return { kind: "timed_out" };
				if (answer !== VIEW) return { kind: "denied" };
				await runner("open", ["-e", path]);
			}
		});
}

/** Linux: zenity shows the full message; Send is enabled only after the checkbox. */
export function zenityDialog(runner: Run = runDialogProcess): DesktopDialog {
	return ({ message, timeoutSeconds, signal }) =>
		withMessageFile(message, async (path) => {
			const { code } = await runner(
				"zenity",
				[
					"--text-info",
					`--title=${TITLE}`,
					`--filename=${path}`,
					"--checkbox=I reviewed the recipients, body, and attachments",
					`--ok-label=${SEND}`,
					`--cancel-label=${DENY}`,
					`--timeout=${timeoutSeconds}`,
					"--width=720",
					"--height=640",
				],
				signal,
			);
			if (code === 0) return { kind: "approved" };
			if (code === 5) return { kind: "timed_out" };
			return { kind: "denied" };
		});
}

/** The platform dialog, or the reason this desktop cannot show one. */
export function platformDialog(
	platform = process.platform,
	env = process.env,
): DesktopDialog | string {
	if (platform === "darwin") return macDialog();
	if (platform === "linux") {
		if (!env.DISPLAY && !env.WAYLAND_DISPLAY)
			return "No graphical session is available (DISPLAY and WAYLAND_DISPLAY are unset).";
		return zenityDialog();
	}
	return `Desktop approval is not supported on ${platform}.`;
}
