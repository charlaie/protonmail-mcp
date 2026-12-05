import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
	initialCredentialStore,
	macKeychain,
	platformKeychain,
	replacedKeychainAccount,
	secretToolKeychain,
} from "./keychain.js";

type Call = { file: string; args: string[]; input?: string };

function runner(result: { code: number; stdout?: string }) {
	const calls: Call[] = [];
	const run = async (file: string, args: string[], input?: string) => {
		calls.push({ file, args, input });
		return { code: result.code, stdout: result.stdout ?? "" };
	};
	return { calls, run };
}

const secret = 'pa"ss\\word with spaces';

test("macOS keychain writes the password on stdin with security -i quoting", async () => {
	const { calls, run } = runner({ code: 0 });
	await macKeychain(run).write("bridge@example.com", secret);
	const [call] = calls;
	assert.deepEqual(call?.args, ["-i"]);
	assert.ok(!call?.args.join(" ").includes("word"), "never in argv");
	assert.match(call?.input ?? "", /-a "bridge@example\.com"/);
	assert.ok(call?.input?.includes('-w "pa\\"ss\\\\word with spaces"'));
	assert.ok(call?.input?.endsWith("\n"));
	await assert.rejects(
		macKeychain(run).write("bridge@example.com", "line\nbreak"),
		/line breaks/,
	);
	await assert.rejects(
		macKeychain(runner({ code: 45 }).run).write("bridge@example.com", "x"),
		/did not save/,
	);
});

test("macOS keychain reads one entry, treats exit 44 as missing and refuses other failures", async () => {
	const found = runner({ code: 0, stdout: `${secret}\n` });
	assert.equal(await macKeychain(found.run).read("bridge@example.com"), secret);
	assert.ok(found.calls[0]?.args.includes("-w"));
	assert.equal(
		await macKeychain(runner({ code: 44 }).run).read("bridge@example.com"),
		undefined,
	);
	await assert.rejects(
		macKeychain(runner({ code: 51 }).run).read("bridge@example.com"),
		/refused access/,
	);
});

test("secret-tool stores on stdin and reads by service and account", async () => {
	const store = runner({ code: 0 });
	await secretToolKeychain(store.run).write("bridge@example.com", secret);
	assert.equal(store.calls[0]?.input, secret);
	assert.ok(store.calls[0]?.args.includes("bridge@example.com"));
	assert.ok(!store.calls[0]?.args.includes(secret));
	const lookup = runner({ code: 0, stdout: secret });
	assert.equal(
		await secretToolKeychain(lookup.run).read("bridge@example.com"),
		secret,
	);
	assert.equal(
		await secretToolKeychain(runner({ code: 1 }).run).read(
			"bridge@example.com",
		),
		undefined,
	);
});

test("keychain support is explicit per platform", () => {
	assert.equal(typeof platformKeychain("darwin"), "object");
	assert.equal(typeof platformKeychain("linux"), "object");
	assert.match(String(platformKeychain("win32")), /not supported on win32/);
});

test("keychain deletion tolerates an absent entry and reports real failures", async () => {
	const removed = runner({ code: 0 });
	await macKeychain(removed.run).delete("bridge@example.com");
	assert.deepEqual(removed.calls[0]?.args.slice(0, 1), [
		"delete-generic-password",
	]);
	await macKeychain(runner({ code: 44 }).run).delete("bridge@example.com");
	await assert.rejects(
		macKeychain(runner({ code: 51 }).run).delete("bridge@example.com"),
		/did not remove/,
	);
	const cleared = runner({ code: 0 });
	await secretToolKeychain(cleared.run).delete("bridge@example.com");
	assert.equal(cleared.calls[0]?.args[0], "clear");
});

test("setup keeps existing storage by default and removes only keychain copies it stops using", () => {
	assert.equal(initialCredentialStore(undefined, true), "keychain");
	assert.equal(initialCredentialStore(undefined, false), "file");
	assert.equal(initialCredentialStore("keychain", false), "keychain");

	const keychain = {
		credentialStore: "keychain",
		bridge: { user: "a@example.com" },
	};
	const file = { credentialStore: "file", bridge: { user: "a@example.com" } };
	assert.equal(replacedKeychainAccount(keychain, file), "a@example.com");
	assert.equal(
		replacedKeychainAccount(keychain, {
			...keychain,
			bridge: { user: "b@example.com" },
		}),
		"a@example.com",
	);
	assert.equal(replacedKeychainAccount(keychain, keychain), undefined);
	assert.equal(replacedKeychainAccount(file, keychain), undefined);
	assert.equal(replacedKeychainAccount(null, file), undefined);
});
