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
	type SendApprovalMode,
	type ServerConfig,
} from "@/config/store.js";
import { platformDialog } from "@/mcp/protocol/desktop-dialog.js";
import { loadReadPolicy } from "@/policy/store.js";
import type { ToolName } from "@/policy/tools.js";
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

type SetupSection =
	| "all"
	| "credentials"
	| "permissions"
	| "approval"
	| "client";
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
	if (section === "approval") {
		if (!existing)
			throw new Error(
				"Configure this account first with protonmail-mcp setup.",
			);
		await configureApproval(configPath, existing, expectedConfig);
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
		sendApproval: existing?.sendApproval,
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
	const config = await chooseSendApproval(section, connection.config, policy);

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
 * for the password again and keeps storage, approval and other settings.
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
	sendApproval: SendApprovalMode | undefined;
	credentialStore: CredentialStore | undefined;
	bridge: BridgeConfig | undefined;
	verify: typeof verifyConnection;
}): Promise<VerifiedConnection | null> {
	const { configPath, section, storage, sendApproval, verify } = input;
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
			{ version: 1, bridge, storage, sendApproval, credentialStore },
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

const SEND_TOOLS: readonly ToolName[] = [
	"send_email",
	"send_draft",
	"forward_email",
];

const SEND_APPROVAL_LABELS: Record<SendApprovalMode, string> = {
	client: "approval form in the MCP client",
	desktop: "desktop dialog shown by this server",
};

/**
 * Client forms can be answered by any program that speaks MCP, including one
 * an agent writes. The desktop dialog is opened and read by the server itself.
 */
async function chooseSendApproval(
	section: SetupSection,
	config: ServerConfig,
	policy: ConfiguredPolicy,
): Promise<ServerConfig> {
	const sends = policy.allowedTools.some((tool) => SEND_TOOLS.includes(tool));
	if (section === "credentials" || !sends) return config;
	heading("Send approval");
	const dialog = platformDialog();
	const sendApproval = await answer(
		prompts.select<SendApprovalMode>({
			message: "Where should you approve each email before it is sent?",
			initialValue: config.sendApproval ?? "client",
			options: [
				{
					value: "client",
					label: "In the MCP client",
					hint: "The client shows an approval form. Any MCP client can answer it, including one an agent writes.",
				},
				...(typeof dialog === "string"
					? []
					: [
							{
								value: "desktop" as const,
								label: "Desktop dialog",
								hint: "This server opens a native dialog that MCP clients cannot answer. Recommended when agents can run code.",
							},
						]),
			],
		}),
	);
	return { ...config, sendApproval };
}

/** Changes only where sends are approved, without revisiting permissions. */
async function configureApproval(
	configPath: string,
	existing: ServerConfig,
	expectedConfig: string | null,
) {
	const policyFile = existing.storage.policyFile;
	const expectedPolicy = await readOptionalTextFile(policyFile);
	const policy = await loadReadPolicy(policyFile);
	requirePolicyAccount(policy, existing.bridge.user);
	if (!policy)
		throw new Error(
			"Configure permissions first with protonmail-mcp setup --section permissions.",
		);
	const config = await chooseSendApproval("approval", existing, policy);
	if (config === existing) {
		prompts.outro(
			"No sending tools are granted, so there is no send approval to configure.",
		);
		return;
	}
	if (config.sendApproval === existing.sendApproval) {
		prompts.outro("Send approval is unchanged. Nothing was saved.");
		return;
	}
	await commitSettings({
		configPath,
		config,
		policy,
		expectedConfig,
		expectedPolicy,
	});
	prompts.outro(
		`Send approval saved: ${SEND_APPROVAL_LABELS[config.sendApproval ?? "client"]}. Restart running MCP servers to apply it.`,
	);
}

function settingsReview(
	policy: ConfiguredPolicy,
	configPath: string,
	config: ServerConfig,
	previous: ServerConfig | null,
	permissionsEdited: boolean,
) {
	const { storage } = config;
	const sends = policy.allowedTools.some((tool) => SEND_TOOLS.includes(tool));
	return [
		...(permissionsEdited ? [] : ["Permissions (unchanged):"]),
		permissionReview(policy),
		...(sends
			? [
					`Send approval: ${SEND_APPROVAL_LABELS[config.sendApproval ?? "client"]}`,
				]
			: []),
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
