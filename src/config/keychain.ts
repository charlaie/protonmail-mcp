import { spawn } from "node:child_process";

/** Where the Bridge password lives: the config file or the OS secret store. */
export type Keychain = {
	read(account: string): Promise<string | undefined>;
	write(account: string, password: string): Promise<void>;
	/** Removes the entry; an absent entry is not an error. */
	delete(account: string): Promise<void>;
};

type Run = (
	file: string,
	args: string[],
	input?: string,
) => Promise<{ code: number; stdout: string }>;

const SERVICE = "protonmail-mcp Bridge password";

/** Secrets travel on stdin, never in argv where other processes can list them. */
function run(file: string, args: string[], input?: string) {
	return new Promise<{ code: number; stdout: string }>((resolve, reject) => {
		const child = spawn(file, args, { stdio: ["pipe", "pipe", "ignore"] });
		let stdout = "";
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.on("error", reject);
		child.on("close", (code) => resolve({ code: code ?? 1, stdout }));
		child.stdin.end(input ?? "");
	});
}

/** Quotes one argument for `security -i`, which splits lines like a shell. */
function securityArgument(value: string) {
	if (/[\r\n\0]/.test(value))
		throw new Error("Keychain values cannot contain line breaks.");
	return `"${value.replace(/["\\]/g, "\\$&")}"`;
}

function stripFinalNewline(value: string) {
	return value.endsWith("\n") ? value.slice(0, -1) : value;
}

/** macOS login keychain through the `security` tool. */
export function macKeychain(runner: Run = run): Keychain {
	return {
		async read(account) {
			const { code, stdout } = await runner("security", [
				"find-generic-password",
				"-s",
				SERVICE,
				"-a",
				account,
				"-w",
			]);
			if (code === 44) return undefined;
			if (code !== 0)
				throw new Error(`The macOS keychain refused access (exit ${code}).`);
			return stripFinalNewline(stdout);
		},
		async write(account, password) {
			const command = [
				"add-generic-password",
				"-U",
				"-s",
				securityArgument(SERVICE),
				"-a",
				securityArgument(account),
				"-w",
				securityArgument(password),
			].join(" ");
			const { code } = await runner("security", ["-i"], `${command}\n`);
			if (code !== 0)
				throw new Error(
					`The macOS keychain did not save the password (exit ${code}).`,
				);
		},
		async delete(account) {
			const { code } = await runner("security", [
				"delete-generic-password",
				"-s",
				SERVICE,
				"-a",
				account,
			]);
			if (code !== 0 && code !== 44)
				throw new Error(
					`The macOS keychain did not remove the password (exit ${code}).`,
				);
		},
	};
}

/** Linux Secret Service through libsecret's `secret-tool`. */
export function secretToolKeychain(runner: Run = run): Keychain {
	const attributes = (account: string) => [
		"service",
		SERVICE,
		"account",
		account,
	];
	return {
		async read(account) {
			const { code, stdout } = await runner("secret-tool", [
				"lookup",
				...attributes(account),
			]);
			if (code !== 0 || stdout === "") return undefined;
			return stripFinalNewline(stdout);
		},
		async write(account, password) {
			const { code } = await runner(
				"secret-tool",
				["store", `--label=${SERVICE}`, ...attributes(account)],
				password,
			);
			if (code !== 0)
				throw new Error(
					`The Secret Service did not save the password (exit ${code}).`,
				);
		},
		async delete(account) {
			const { code } = await runner("secret-tool", [
				"clear",
				...attributes(account),
			]);
			if (code !== 0)
				throw new Error(
					`The Secret Service did not remove the password (exit ${code}).`,
				);
		},
	};
}

/** The keychain entry a saved config no longer uses, if any. */
export function replacedKeychainAccount(
	previous: { credentialStore?: string; bridge: { user: string } } | null,
	next: { credentialStore?: string; bridge: { user: string } },
) {
	if (previous?.credentialStore !== "keychain") return undefined;
	if (
		next.credentialStore === "keychain" &&
		next.bridge.user === previous.bridge.user
	)
		return undefined;
	return previous.bridge.user;
}

/** Existing configs keep their storage by default; new ones start in the keychain. */
export function initialCredentialStore(
	current: "file" | "keychain" | undefined,
	isNewConfig: boolean,
) {
	return current ?? (isNewConfig ? "keychain" : "file");
}

/** The platform secret store, or the reason this system has none. */
export function platformKeychain(
	platform = process.platform,
): Keychain | string {
	if (platform === "darwin") return macKeychain();
	if (platform === "linux") return secretToolKeychain();
	return `OS keychain storage is not supported on ${platform}.`;
}
