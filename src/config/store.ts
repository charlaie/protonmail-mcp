import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { ConfigSchema } from "@/bridge/config.js";
import { isMissingFile, writePrivateFile } from "@/shared/private-file.js";
import { type Keychain, platformKeychain } from "./keychain.js";
import { getConfigFilePath, getDefaultStorage } from "./paths.js";

const StorageSchema = z.strictObject({
	policyFile: z.string().trim().min(1),
	operationsDirectory: z.string().trim().min(1),
});

/** `file` keeps the Bridge password in this config; `keychain` uses the OS secret store. */
export const CredentialStoreSchema = z.enum(["file", "keychain"]);
export type CredentialStore = z.infer<typeof CredentialStoreSchema>;

const ServerConfigSchema = z.strictObject({
	version: z.literal(1),
	bridge: ConfigSchema,
	storage: StorageSchema.optional(),
	credentialStore: CredentialStoreSchema.optional(),
});

export type KeychainProvider = () => Keychain | string;

const KeychainReferenceSchema = z.looseObject({
	credentialStore: z.literal("keychain"),
	bridge: z.looseObject({
		user: z.string(),
		password: z.unknown().optional(),
	}),
});

function requireKeychain(provider: KeychainProvider) {
	const keychain = provider();
	if (typeof keychain === "string")
		throw new Error(
			`${keychain} Set credentialStore to "file" or run the server where a keychain is available.`,
		);
	return keychain;
}

/**
 * A keychain-backed config whose entry is gone. Setup keeps the rest of the
 * config and only asks for the password again.
 */
export class MissingStoredPasswordError extends Error {
	constructor(
		private readonly stored: z.infer<typeof KeychainReferenceSchema>,
		private readonly path: string,
	) {
		super(
			`No Bridge password for ${stored.bridge.user} is in the OS keychain. Run protonmail-mcp setup --section credentials --config ${JSON.stringify(path)}.`,
		);
		this.name = "MissingStoredPasswordError";
	}

	get account() {
		return this.stored.bridge.user;
	}

	/** The saved config with a newly entered password. */
	withPassword(password: string) {
		return resolveServerConfig(
			{ ...this.stored, bridge: { ...this.stored.bridge, password } },
			this.path,
		);
	}
}

/** Fills in the password of a keychain-backed config before validation. */
async function withStoredPassword(
	value: unknown,
	path: string,
	provider: KeychainProvider,
) {
	const reference = KeychainReferenceSchema.safeParse(value);
	if (!reference.success) return value;
	const { bridge } = reference.data;
	if (bridge.password !== undefined)
		throw new Error(
			`The configuration at ${path} stores its Bridge password in the keychain but also contains bridge.password. Remove one of them.`,
		);
	const password = await requireKeychain(provider).read(bridge.user);
	if (password === undefined)
		throw new MissingStoredPasswordError(reference.data, path);
	return { ...reference.data, bridge: { ...bridge, password } };
}

/** Saves a keychain-backed password before the file that refers to it. */
export async function storeCredentials(
	config: ServerConfig,
	provider: KeychainProvider = platformKeychain,
) {
	if (config.credentialStore !== "keychain") return;
	await requireKeychain(provider).write(
		config.bridge.user,
		config.bridge.password,
	);
}

/** File contents for a config; keychain-backed configs omit the password. */
export function serializeServerConfig(config: ServerConfig) {
	const { password: _password, ...bridge } = config.bridge;
	const stored =
		config.credentialStore === "keychain" ? { ...config, bridge } : config;
	return `${JSON.stringify(stored, null, 2)}\n`;
}

/** Relative storage paths resolve beside the configuration file. */
function resolveStorage(
	storage: z.infer<typeof StorageSchema> | undefined,
	configPath: string,
) {
	if (!storage) return getDefaultStorage(configPath);
	const directory = dirname(configPath);
	return {
		policyFile: resolve(directory, storage.policyFile),
		operationsDirectory: resolve(directory, storage.operationsDirectory),
	};
}

/** Names the settings at fault and never their values, which may be secrets. */
function configProblems(error: unknown) {
	if (!(error instanceof z.ZodError))
		return error instanceof Error ? error.message : undefined;
	const problems = error.issues.flatMap((issue) =>
		issue.code === "unrecognized_keys"
			? issue.keys.map(
					(key) => `unknown setting ${[...issue.path, key].join(".")}`,
				)
			: [`invalid ${issue.path.join(".") || "structure"}`],
	);
	return [...new Set(problems)].join("; ");
}

export function resolveServerConfig(value: unknown, path: string) {
	const parsed = ServerConfigSchema.parse(value);
	const storage = resolveStorage(parsed.storage, path);
	if (storage.policyFile === resolve(path))
		throw new Error(
			"The server configuration and access policy must use separate files.",
		);
	return { ...parsed, storage };
}

export type ServerConfig = ReturnType<typeof resolveServerConfig>;

export async function readServerConfig(
	path = getConfigFilePath(),
	keychain: KeychainProvider = platformKeychain,
): Promise<ServerConfig | null> {
	const absolutePath = resolve(path);
	let contents: string;
	try {
		contents = await readFile(path, "utf8");
	} catch (error) {
		if (isMissingFile(error)) return null;
		throw error;
	}

	const invalid = (problems = "it is not valid JSON") =>
		new Error(
			`Invalid configuration at ${absolutePath}: ${problems}. Fix the file, or run protonmail-mcp setup --config ${JSON.stringify(absolutePath)}.`,
		);
	let value: unknown;
	try {
		value = JSON.parse(contents);
	} catch {
		throw invalid();
	}
	const complete = await withStoredPassword(value, absolutePath, keychain);
	try {
		return resolveServerConfig(complete, absolutePath);
	} catch (error) {
		throw invalid(configProblems(error));
	}
}

export async function requireServerConfig(
	path = getConfigFilePath(),
	keychain: KeychainProvider = platformKeychain,
) {
	const config = await readServerConfig(path, keychain);
	if (!config) {
		const absolutePath = resolve(path);
		throw new Error(
			`No configuration at ${absolutePath}. Run protonmail-mcp setup --config ${JSON.stringify(absolutePath)} in a terminal. Credentials in .env files and PROTONMAIL_* environment variables are no longer loaded.`,
		);
	}
	return config;
}

export async function saveServerConfig(
	config: ServerConfig,
	path = getConfigFilePath(),
	keychain: KeychainProvider = platformKeychain,
) {
	const validated = resolveServerConfig(config, resolve(path));
	await storeCredentials(validated, keychain);
	await writePrivateFile(path, serializeServerConfig(validated));
}
