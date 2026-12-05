import { access, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname } from "node:path";
import * as prompts from "@clack/prompts";
import {
	CLIENTS,
	type ClientName,
	ClientNameSchema,
	clientConfigSavedMessage,
	defaultClientConfigPath,
	installClientConfig,
	type LaunchSpecification,
	launchSpecification,
	prepareClientInstallation,
	renderClientConfig,
} from "@/cli/clients/configuration.js";
import { clipboardAvailable, copyToClipboard } from "./clipboard.js";
import {
	answer,
	confirm,
	multiselect,
	requireNonBlank,
	section,
	validatedText,
} from "./prompts.js";

type ClientAction = "install" | "clipboard" | "print" | "save";
type ClientOutcome = { client: ClientName; installed: boolean };

export async function configureClients(
	configPath: string,
	entryPath: string,
	serverName = "protonmail",
) {
	section("MCP clients");
	const detected = await detectClients();
	const clients = await multiselect({
		message: "Which MCP clients should use this account?",
		options: ClientNameSchema.options.map((value) => ({
			value,
			label: CLIENTS[value].label,
			hint: detected.includes(value) ? "detected" : undefined,
		})),
		initialValues: detected,
		required: false,
	});
	if (!clients.length) {
		prompts.log.info(
			`Connect a client later with: protonmail-mcp setup --section client --config ${JSON.stringify(configPath)}`,
		);
		return;
	}

	const launch = launchSpecification({ configPath, entryPath });
	const outcomes: ClientOutcome[] = [];
	for (const client of clients)
		outcomes.push(await configureClient(client, launch, serverName));
	prompts.note(nextSteps(outcomes), "Next steps");
}

/** A client counts as detected when its default configuration directory exists. */
async function detectClients() {
	const detected: ClientName[] = [];
	for (const client of ClientNameSchema.options) {
		const path = defaultClientConfigPath(client);
		if (!path) continue;
		try {
			await access(dirname(path));
			detected.push(client);
		} catch {}
	}
	return detected;
}

async function configureClient(
	client: ClientName,
	launch: LaunchSpecification,
	serverName: string,
): Promise<ClientOutcome> {
	const { label } = CLIENTS[client];
	const snippet = renderClientConfig(client, launch, serverName);
	const defaultPath = defaultClientConfigPath(client);
	const canCopy = clipboardAvailable();

	while (true) {
		const action = await answer(
			prompts.select<ClientAction>({
				message: `How should ${label} be configured?`,
				options: [
					{
						value: "install",
						label: "Add it to the client's configuration file",
						hint: defaultPath
							? `${displayPath(defaultPath)}, with preview and backup`
							: "Preview and backup first",
					},
					...(canCopy
						? [
								{
									value: "clipboard" as const,
									label: "Copy the configuration to the clipboard",
								},
							]
						: []),
					{ value: "print", label: "Print the configuration to copy" },
					{ value: "save", label: "Save the configuration to a new file" },
				],
				initialValue: defaultPath || !canCopy ? "install" : "clipboard",
			}),
		);
		try {
			switch (action) {
				case "install":
					if (await installIntoClient(client, launch, serverName))
						return { client, installed: true };
					break;
				case "clipboard":
					if (await copyToClipboard(snippet)) {
						prompts.log.success(
							`Copied the ${label} configuration to the clipboard.`,
						);
					} else {
						prompts.log.warn(
							"The clipboard is unavailable. Copy it from here:",
						);
						printBlock(`${label} configuration`, snippet);
					}
					return { client, installed: false };
				case "print":
					printBlock(`${label} configuration`, snippet);
					return { client, installed: false };
				case "save":
					await saveSnippet(snippet);
					return { client, installed: false };
			}
		} catch (error) {
			prompts.log.error(
				error instanceof Error ? error.message : `${label} was not configured.`,
			);
		}
	}
}

/**
 * Writes raw text outside clack's guide rails so it can be selected and
 * copied without box characters or wrapped lines.
 */
function printBlock(title: string, body: string) {
	prompts.log.step(title);
	process.stdout.write(`\n${body.trimEnd()}\n\n`);
}

function displayPath(path: string) {
	const home = homedir();
	return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

async function saveSnippet(snippet: string) {
	const destination = await validatedText(
		"New snippet file path",
		"",
		requireNonBlank("Enter a file path."),
	);
	await writeFile(destination, snippet, { flag: "wx", mode: 0o600 });
	prompts.log.success(`Snippet saved to ${destination}.`);
}

/** Returns false when the user declines the previewed change. */
async function installIntoClient(
	client: ClientName,
	launch: LaunchSpecification,
	serverName: string,
) {
	const path = await validatedText(
		"Client configuration file path",
		defaultClientConfigPath(client) ?? "",
		requireNonBlank(
			"Enter the path shown by the client's configuration editor.",
		),
	);
	const plan = await prepareClientInstallation(
		client,
		path,
		launch,
		serverName,
	);
	printBlock(`Preview of ${plan.path}`, plan.updated);

	const backupNotice =
		plan.original === null ? "" : " and back up the previous file";
	if (!(await confirm(`Save this configuration${backupNotice}?`, true)))
		return false;
	const backup = await installClientConfig(plan);
	prompts.log.success(clientConfigSavedMessage(backup));
	return true;
}

function nextSteps(outcomes: ClientOutcome[]) {
	return [
		...outcomes.map(({ client, installed }) => {
			const { label, instructions, restart } = CLIENTS[client];
			return `${label}: ${installed ? restart : instructions}`;
		}),
		"",
		"Then ask the assistant to list your allowed mailboxes. Send approval and attachment downloads have not been verified in every client.",
	].join("\n");
}
