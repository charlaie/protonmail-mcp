import { strict as assert } from "node:assert";
import { EventEmitter } from "node:events";
import { readFile, stat } from "node:fs/promises";
import { test } from "node:test";
import {
	closeDialogsOnExit,
	closeOpenDialogs,
	dialogSummary,
	macDialog,
	platformDialog,
	runDialogProcess,
	zenityDialog,
} from "./desktop-dialog.js";

type Call = { file: string; args: string[] };

function runner(results: { code: number; stdout?: string }[]) {
	const calls: Call[] = [];
	const run = async (file: string, args: string[]) => {
		calls.push({ file, args });
		const result = results.shift() ?? { code: 0 };
		return { code: result.code, stdout: result.stdout ?? "" };
	};
	return { calls, run };
}

const request = {
	message: "To: recipient@example.com\nBody",
	timeoutSeconds: 60,
};

test("macOS dialog sends only on the Send button and passes the message as an argument", async () => {
	for (const [result, expected] of [
		[{ code: 0, stdout: "Send\n" }, "approved"],
		[{ code: 0, stdout: "Deny\n" }, "denied"],
		[{ code: 1 }, "denied"],
		[{ code: 0, stdout: "timed_out\n" }, "timed_out"],
		[{ code: 0, stdout: "unexpected\n" }, "denied"],
	] as const) {
		const { calls, run } = runner([result]);
		assert.deepEqual(await macDialog(run)(request), { kind: expected });
		const [call] = calls;
		assert.equal(call?.file, "osascript");
		assert.equal(call?.args[2], request.message);
		assert.doesNotMatch(call?.args[1] ?? "", /recipient@example\.com/);
		assert.match(
			call?.args[1] ?? "",
			/default button "Deny" cancel button "Deny"/,
		);
	}
});

test("macOS View full message opens a private copy and asks again", async () => {
	const answers = ["View full message\n", "Send\n"];
	let viewed: { text: string; mode: number } | undefined;
	const dialog = macDialog(async (file, args) => {
		if (file === "osascript") return { code: 0, stdout: answers.shift() ?? "" };
		const path = args[1] ?? "";
		viewed = {
			text: await readFile(path, "utf8"),
			mode: (await stat(path)).mode & 0o777,
		};
		return { code: 0, stdout: "" };
	});
	assert.deepEqual(await dialog(request), { kind: "approved" });
	assert.deepEqual(viewed, { text: request.message, mode: 0o600 });
	assert.deepEqual(answers, []);
});

test("macOS dialog counts the remaining time across views", async () => {
	let clock = 0;
	const { run } = runner([]);
	const dialog = macDialog(
		async (file, args) => {
			if (file === "osascript") clock += 61_000;
			return file === "osascript"
				? { code: 0, stdout: "View full message\n" }
				: run(file, args);
		},
		() => clock,
	);
	assert.deepEqual(await dialog(request), { kind: "timed_out" });
});

test("long messages are summarized with a pointer to the full text", () => {
	const summary = dialogSummary(`Header\n${"x".repeat(3000)}`);
	assert.ok(summary.length < 1700);
	assert.match(
		summary,
		/Truncated: \d+ more characters\. Choose "View full message"/,
	);
	assert.equal(dialogSummary("short"), "short");
});

test("zenity dialog maps exit codes and requires the review checkbox", async () => {
	for (const [code, expected] of [
		[0, "approved"],
		[1, "denied"],
		[5, "timed_out"],
		[-1, "denied"],
	] as const) {
		const { calls, run } = runner([{ code }]);
		assert.deepEqual(await zenityDialog(run)(request), { kind: expected });
		assert.ok(calls[0]?.args.some((arg) => arg.startsWith("--checkbox=")));
		assert.ok(calls[0]?.args.includes("--timeout=60"));
	}
});

test("platform support is explicit", () => {
	assert.equal(typeof platformDialog("darwin", {}), "function");
	assert.equal(typeof platformDialog("linux", { DISPLAY: ":0" }), "function");
	assert.match(String(platformDialog("linux", {})), /No graphical session/);
	assert.match(String(platformDialog("win32", {})), /not supported on win32/);
});

test("open dialog processes are closed when the server stops", async () => {
	const started = Date.now();
	const dialog = runDialogProcess("sleep", ["30"]);
	closeOpenDialogs();
	await assert.rejects(dialog);
	assert.ok(Date.now() - started < 5000);

	const events = new EventEmitter();
	const stdin = new EventEmitter();
	const exits: number[] = [];
	closeDialogsOnExit({
		once: events.once.bind(events),
		exit: (code?: number) => {
			exits.push(code ?? 0);
		},
		stdin,
	} as unknown as Parameters<typeof closeDialogsOnExit>[0]);
	const signalled = runDialogProcess("sleep", ["30"]);
	events.emit("SIGTERM");
	assert.deepEqual(exits, [143]);
	await assert.rejects(signalled);
	const disconnected = runDialogProcess("sleep", ["30"]);
	stdin.emit("close");
	await assert.rejects(disconnected);
});

test("aborting a dialog closes its process", async () => {
	const close = new AbortController();
	const dialog = runDialogProcess("sleep", ["30"], close.signal);
	close.abort();
	await assert.rejects(dialog);
	const answers: string[] = [];
	const aborted = new AbortController();
	aborted.abort();
	assert.deepEqual(
		await macDialog(async () => {
			answers.push("shown");
			return { code: 0, stdout: "Send\n" };
		})({ ...request, signal: aborted.signal }),
		{ kind: "timed_out" },
	);
	assert.deepEqual(answers, [], "an aborted dialog never opens");
});
