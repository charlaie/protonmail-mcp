import { strict as assert } from "node:assert";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { testConfig } from "@/bridge/testing/fixtures.js";
import {
	getConfigDirectory,
	getConfigFilePath,
	getDefaultPolicyFilePath,
} from "./paths.js";
import {
	MissingStoredPasswordError,
	readServerConfig,
	requireServerConfig,
	resolveServerConfig,
	saveServerConfig,
} from "./store.js";

test("additional profiles get distinct policies and share account-keyed replay journals", () => {
	const value = { version: 1, bridge: testConfig };
	const personal = resolveServerConfig(
		value,
		join(tmpdir(), "accounts", "personal.json"),
	);
	const work = resolveServerConfig(
		value,
		join(tmpdir(), "accounts", "work.json"),
	);
	const standard = resolveServerConfig(value, getConfigFilePath());
	assert.notEqual(personal.storage.policyFile, work.storage.policyFile);
	assert.equal(
		personal.storage.policyFile,
		join(tmpdir(), "accounts", "personal.json.policy.json"),
	);
	assert.equal(standard.storage.policyFile, getDefaultPolicyFilePath());
	assert.equal(
		standard.storage.policyFile,
		join(getConfigDirectory(), "read-policy.json"),
	);
	assert.equal(
		standard.storage.operationsDirectory,
		join(getConfigDirectory(), "send-operations"),
	);
	assert.equal(
		personal.storage.operationsDirectory,
		standard.storage.operationsDirectory,
	);
	assert.equal(
		work.storage.operationsDirectory,
		standard.storage.operationsDirectory,
	);
	assert.throws(
		() =>
			resolveServerConfig(
				{
					...value,
					storage: {
						policyFile: "personal.json",
						operationsDirectory: "journal",
					},
				},
				join(tmpdir(), "accounts", "personal.json"),
			),
		/separate files/,
	);
});

test("JSON configuration has private atomic persistence and resolves paths beside the file", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "protonmail-config-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const path = join(directory, "config.json");
	const config = resolveServerConfig(
		{
			version: 1,
			bridge: testConfig,
			storage: { policyFile: "access.json", operationsDirectory: "journal" },
		},
		path,
	);
	assert.equal(config.storage.policyFile, join(directory, "access.json"));
	assert.equal(config.storage.operationsDirectory, join(directory, "journal"));
	await saveServerConfig(config, path);
	if (process.platform !== "win32")
		assert.equal((await stat(path)).mode & 0o777, 0o600);
	assert.deepEqual(await requireServerConfig(path), config);
	const contents = await readFile(path, "utf8");
	await assert.rejects(
		saveServerConfig(
			{ ...config, bridge: { ...config.bridge, password: "" } },
			path,
		),
	);
	assert.equal(await readFile(path, "utf8"), contents);
});

test("missing or invalid config gives repair instructions without disclosing credential values", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "protonmail-config-errors-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const path = join(directory, "config.json");
	assert.equal(await readServerConfig(path), null);
	await writeFile(
		join(directory, ".env"),
		"PROTONMAIL_BRIDGE_USER=ignored@example.com\nPROTONMAIL_BRIDGE_PASSWORD=ignored-secret\n",
	);
	await assert.rejects(requireServerConfig(path), /setup.*--config/);
	await writeFile(
		path,
		JSON.stringify({
			version: 1,
			bridge: {
				user: "me@example.com",
				password: "secret-value",
				host: "remote.example",
			},
		}),
	);
	await assert.rejects(requireServerConfig(path), (error: unknown) => {
		assert.ok(error instanceof Error);
		assert.match(error.message, /Invalid configuration/);
		assert.ok(!error.message.includes("secret-value"));
		return true;
	});
});

test("send approval mode persists and rejects unknown channels", async (t) => {
	const directory = await mkdtemp(
		join(tmpdir(), "protonmail-config-approval-"),
	);
	t.after(() => rm(directory, { recursive: true, force: true }));
	const path = join(directory, "config.json");
	const config = resolveServerConfig(
		{ version: 1, bridge: testConfig, sendApproval: "desktop" },
		path,
	);
	await saveServerConfig(config, path);
	assert.equal((await requireServerConfig(path)).sendApproval, "desktop");
	assert.equal(
		resolveServerConfig({ version: 1, bridge: testConfig }, path).sendApproval,
		undefined,
	);
	assert.throws(() =>
		resolveServerConfig(
			{ version: 1, bridge: testConfig, sendApproval: "auto" },
			path,
		),
	);
});

function memoryKeychain() {
	const entries = new Map<string, string>();
	const keychain = {
		read: async (account: string) => entries.get(account),
		write: async (account: string, password: string) => {
			entries.set(account, password);
		},
	};
	return { entries, provider: () => keychain };
}

test("keychain-backed configs keep the password out of the file and restore it on load", async (t) => {
	const directory = await mkdtemp(
		join(tmpdir(), "protonmail-config-keychain-"),
	);
	t.after(() => rm(directory, { recursive: true, force: true }));
	const path = join(directory, "config.json");
	const { entries, provider } = memoryKeychain();
	const config = resolveServerConfig(
		{
			version: 1,
			bridge: testConfig,
			credentialStore: "keychain",
			sendApproval: "desktop",
		},
		path,
	);
	await saveServerConfig(config, path, provider);
	const contents = await readFile(path, "utf8");
	assert.ok(!contents.includes(testConfig.password));
	assert.ok(!("password" in JSON.parse(contents).bridge));
	assert.equal(entries.get(testConfig.user), testConfig.password);
	assert.deepEqual(await requireServerConfig(path, provider), config);

	entries.clear();
	await assert.rejects(
		requireServerConfig(path, provider),
		/No Bridge password for bridge@example\.com is in the OS keychain/,
	);
	const missing = await readServerConfig(path, provider).catch(
		(error: unknown) => error,
	);
	assert.ok(missing instanceof MissingStoredPasswordError);
	const recovered = missing.withPassword("re-entered");
	assert.equal(recovered.bridge.password, "re-entered");
	assert.deepEqual(
		{ ...recovered, bridge: { ...recovered.bridge, password: "" } },
		{ ...config, bridge: { ...config.bridge, password: "" } },
		"recovery keeps every other setting",
	);
	await assert.rejects(
		requireServerConfig(path, () => "OS keychain storage is not supported."),
		/Set credentialStore to "file"/,
	);
	const both = JSON.parse(contents);
	both.bridge.password = "duplicate";
	await writeFile(path, JSON.stringify(both));
	await assert.rejects(
		requireServerConfig(path, provider),
		/also contains bridge\.password/,
	);
});

test("file-backed configs never consult the keychain", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "protonmail-config-file-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const path = join(directory, "config.json");
	const unavailable = () => {
		throw new Error("The keychain must not be used.");
	};
	const config = resolveServerConfig({ version: 1, bridge: testConfig }, path);
	await saveServerConfig(config, path, unavailable);
	assert.equal(
		(await requireServerConfig(path, unavailable)).bridge.password,
		testConfig.password,
	);
});
