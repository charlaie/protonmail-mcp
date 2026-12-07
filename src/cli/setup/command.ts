import { resolve } from "node:path";
import * as prompts from "@clack/prompts";
import type { BridgeConfig } from "@/bridge/config.js";
import {
	type LaunchSpecification,
	launchSpecification,
} from "@/cli/clients/configuration.js";
import { checkMcpStartup } from "@/cli/diagnostics/mcp.js";
import {
	initialCredentialStore,
	platformKeychain,
	replacedKeychainAccount,
} from "@/config/keychain.js";
import { getDefaultStorage } from "@/config/paths.js";
import { commitSettings, requirePolicyAccount } from "@/config/settings.js";
import {
	type CredentialStore,
	MissingStoredPasswordError,
	readServerConfig,
	resolveServerConfig,
	type ServerConfig,
} from "@/config/store.js";
import { loadReadPolicy } from "@/policy/store.js";
import { readOptionalTextFile } from "@/shared/private-file.js";
import { configureClients } from "./client.js";
import { configureConnection, verifyConnection } from "./connection.js";
import type { BridgeMailboxes } from "./mailboxes.js";
import { configurePermissions, permissionReview } from "./permissions.js";
import {
	answer,
	confirm,
	section as heading,
	requireNonBlank,
	requireTerminal,
	validatedText,
} from "./prompts.js";

type SetupSection = "all" | "credentials" | "permissions" | "client";
type Storage = ServerConfig["storage"];
type ConfiguredPolicy = Awaited<ReturnType<typeof configurePermissions>>;

/** `declined` means the user kept an invalid file, which ends setup without saving. */
type LoadedFile<T> =
	| { status: "loaded"; value: T | null }
	| { status: "declined" };

type VerifiedConnection = { config: ServerConfig; mailboxes: BridgeMailboxes };

export async function runSetupCommand({
	configPath,
	entryPath,
	section = "all",
	serverName = "protonmail",
	dependencies = {},
}: {
	configPath: string;
	entryPath: string;
	section?: SetupSection;
	serverName?: string;
	dependencies?: {
		verifyConnection?: typeof verifyConnection;
		checkMcp?: typeof checkMcpStartup;
	};
}) {
	requireTerminal();
	prompts.intro("Proton Mail MCP setup");
	const expectedConfig = await readOptionalTextFile(configPath);
	const loadedConfig = await loadReplaceable(
		() => readConfigForSetup(configPath, section),
		{
			fallbackWarning: "Invalid configuration.",
			replacePrompt: "Replace the invalid server configuration?",
		},
	);
	if (loadedConfig.status === "declined") return;
	const existing = loadedConfig.value;

	if (section === "client") {
		if (!existing)
			throw new Error(
				"Configure this account first with protonmail-mcp setup.",
			);
		await configureClients(configPath, entryPath, serverName);
		return;
	}
	if (section === "permissions" && !existing)
		throw new Error(
			"Configure Bridge credentials first with protonmail-mcp setup.",
		);

	heading("Bridge connection");
	const storage = await configureStorage(configPath, existing);
	const connection = await connectToBridge({
		configPath,
		section,
		storage,
		credentialStore: existing?.credentialStore,
		bridge: existing?.bridge,
		verify: dependencies.verifyConnection ?? verifyConnection,
	});
	if (!connection) return;

	const { mailboxes } = connection;
	const policyFile = connection.config.storage.policyFile;
	const expectedPolicy = await readOptionalTextFile(policyFile);
	const chosen = await choosePolicy(section, connection.config, mailboxes);
	if (!chosen) return;
	const { policy, edited } = chosen;
	const { config } = connection;

	heading("Review");
	prompts.note(
		settingsReview(policy, configPath, config, existing, edited),
		"Review before saving",
	);
	const question = edited
		? "Save these settings and permissions?"
		: "Save these connection settings? Permissions stay as they are.";
	if (!(await confirm(question, true))) {
		prompts.outro("Nothing was saved.");
		return;
	}
	await commitSettings({
		configPath,
		config,
		policy,
		expectedConfig,
		expectedPolicy,
		storePassword: section !== "permissions",
	});
	prompts.log.success(
		edited
			? "Configuration and access policy saved. Restart running MCP servers to refresh tool visibility."
			: "Configuration saved; permissions are unchanged. Restart running MCP servers to apply it.",
	);

	await reportMcpStartup(
		launchSpecification({ configPath, entryPath }),
		dependencies.checkMcp ?? checkMcpStartup,
	);
	if (section === "all")
		await configureClients(configPath, entryPath, serverName);
	prompts.outro("Setup complete. Keep Bridge running and signed in.");
}

/**
 * A missing keychain entry is not an invalid config: credential setup asks
 * for the password again and keeps storage and other settings.
 */
async function readConfigForSetup(configPath: string, section: SetupSection) {
	try {
		return await readServerConfig(configPath);
	} catch (error) {
		if (
			!(error instanceof MissingStoredPasswordError) ||
			(section !== "credentials" && section !== "all")
		)
			throw error;
		prompts.log.warn(
			`The OS keychain has no Bridge password for ${error.account}. Enter it again; other settings are kept.`,
		);
		const password = await answer(
			prompts.password({
				message: "Bridge password",
				validate: (value) =>
					!value ? "Enter the password shown in Bridge." : undefined,
			}),
		);
		return error.withPassword(password);
	}
}

async function loadReplaceable<T>(
	load: () => Promise<T | null>,
	messages: { fallbackWarning: string; replacePrompt: string },
): Promise<LoadedFile<T>> {
	try {
		return { status: "loaded", value: await load() };
	} catch (error) {
		prompts.log.warn(errorMessage(error, messages.fallbackWarning));
	}
	if (!(await confirm(messages.replacePrompt, false)))
		return { status: "declined" };
	return { status: "loaded", value: null };
}

async function configureStorage(
	configPath: string,
	existing: ServerConfig | null,
): Promise<Storage> {
	const { policyFile, operationsDirectory } =
		existing?.storage ?? getDefaultStorage(configPath);
	if (existing) return { policyFile, operationsDirectory };
	if (
		!(await confirm("Use existing custom policy or journal locations?", false))
	)
		return { policyFile, operationsDirectory };

	prompts.note(
		"If you previously used custom policy or operation-journal locations, enter those existing paths. Keep the journal to preserve replay protection. Relative paths resolve beside the server config file.",
		"Existing storage",
	);
	const requirePath = requireNonBlank("Enter a path.");
	return {
		policyFile: await validatedText(
			"Access policy file",
			policyFile,
			requirePath,
		),
		operationsDirectory: await validatedText(
			"Operation journal directory",
			operationsDirectory,
			requirePath,
		),
	};
}

async function connectToBridge(input: {
	configPath: string;
	section: SetupSection;
	storage: Storage;
	credentialStore: CredentialStore | undefined;
	bridge: BridgeConfig | undefined;
	verify: typeof verifyConnection;
}): Promise<VerifiedConnection | null> {
	const { configPath, section, storage, verify } = input;
	let { credentialStore } = input;
	let bridge = input.bridge;
	if (
		section !== "permissions" &&
		(!bridge || (await confirm("Change the saved Bridge connection?", false)))
	)
		bridge = await configureConnection(bridge);
	if (section !== "permissions")
		credentialStore = await chooseCredentialStore(
			credentialStore,
			input.bridge === undefined,
		);

	while (true) {
		if (!bridge) throw new Error("Bridge credentials are missing.");
		const config = resolveServerConfig(
			{ version: 1, bridge, storage, credentialStore },
			resolve(configPath),
		);
		try {
			return { config, mailboxes: await verify(bridge) };
		} catch (error) {
			prompts.log.error(errorMessage(error, "Bridge connection failed."));
		}

		if (section === "permissions") return null;
		if (!(await confirm("Edit the Bridge connection and try again?", true)))
			return null;
		bridge = await configureConnection(bridge);
	}
}

/**
 * The keychain keeps the password out of files that agents, backups and
 * sync tools can read. Software running as you can still ask the keychain.
 */
async function chooseCredentialStore(
	current: CredentialStore | undefined,
	isNewConfig: boolean,
): Promise<CredentialStore> {
	const keychain = platformKeychain();
	if (typeof keychain === "string") return "file";
	return answer(
		prompts.select<CredentialStore>({
			message: "Where should the Bridge password be stored?",
			initialValue: initialCredentialStore(current, isNewConfig),
			options: [
				{
					value: "keychain",
					label: "OS keychain",
					hint: "Keeps the password out of the config file.",
				},
				{
					value: "file",
					label: "Config file",
					hint: "Readable by any program that can read your files.",
				},
			],
		}),
	);
}

async function choosePolicy(
	section: SetupSection,
	config: ServerConfig,
	mailboxes: BridgeMailboxes,
): Promise<{ policy: ConfiguredPolicy; edited: boolean } | null> {
	const account = config.bridge.user;
	const loadedPolicy = await loadReplaceable(
		() => loadReadPolicy(config.storage.policyFile),
		{
			fallbackWarning: "Invalid access policy.",
			replacePrompt: "Replace the invalid access policy?",
		},
	);
	if (loadedPolicy.status === "declined") return null;
	const previous = loadedPolicy.value;

	requirePolicyAccount(previous, account);
	if (section === "credentials" && previous)
		return { policy: previous, edited: false };
	return {
		policy: await configurePermissions(account, mailboxes, previous),
		edited: true,
	};
}

function settingsReview(
	policy: ConfiguredPolicy,
	configPath: string,
	config: ServerConfig,
	previous: ServerConfig | null,
	permissionsEdited: boolean,
) {
	const { storage } = config;
	return [
		...(permissionsEdited ? [] : ["Permissions (unchanged):"]),
		permissionReview(policy),
		"",
		`Server configuration: ${resolve(configPath)}`,
		`Policy: ${storage.policyFile}`,
		`Journal: ${storage.operationsDirectory}`,
		`Bridge password: [hidden], stored in ${config.credentialStore === "keychain" ? "the OS keychain" : "the config file"}`,
		...(replacedKeychainAccount(previous, config) === undefined
			? []
			: [
					`The keychain entry "protonmail-mcp Bridge password" for ${previous?.bridge.user} stays in place because other configs for this account may use it. Remove it from the OS keychain if none do.`,
				]),
	].join("\n");
}

async function reportMcpStartup(
	launch: LaunchSpecification,
	checkMcp: typeof checkMcpStartup,
) {
	const progress = prompts.spinner();
	progress.start("Checking the generated MCP launch command.");
	try {
		progress.stop(await checkMcp(launch));
	} catch {
		progress.stop(
			"MCP startup could not be verified. Run protonmail-mcp doctor with this --config path.",
		);
	}
}

function errorMessage(error: unknown, fallback: string) {
	return error instanceof Error ? error.message : fallback;
}
