import * as prompts from "@clack/prompts";
import type { AttachmentPermission } from "@/mail/attachments/formats.js";
import { MailboxCreationKindSchema } from "@/mail/inbox/creation.js";
import {
	InboxActionNameSchema,
	type InboxWritePolicy,
} from "@/mail/inbox/model.js";
import { findSpecialMailbox } from "@/mail/mailboxes.js";
import { createReadPolicy, type ReadPolicy } from "@/policy/schema.js";
import {
	parseAttachmentExtensions,
	parseSenderDomains,
	parseSenderEmails,
} from "@/policy/selection.js";
import {
	READ_ONLY_TOOLS,
	TOOL_DEFINITIONS,
	type ToolName,
	ToolNameSchema,
} from "@/policy/tools.js";
import { type BridgeMailboxes, inboxDestinations } from "./mailboxes.js";
import { chooseOutboundPolicy } from "./outbound.js";
import {
	answer,
	confirm,
	multiselect,
	section,
	validatedText,
} from "./prompts.js";

type InboxActionName = (typeof InboxActionNameSchema.options)[number];
type MailboxCreationKind = (typeof MailboxCreationKindSchema.options)[number];

type EnabledInboxWrites = Extract<InboxWritePolicy, { mode: "enabled" }>;

type ExistingPolicy = ReadPolicy | null;

type AccessMode = "full" | "readOnly" | "custom";
type AttachmentMode = "disabled" | "selected" | "all";

/** Mailbox path mapped to the reason an earlier choice requires it. */
type RequiredMailboxes = Map<string, string>;

const INBOX_ACTION_LABELS = {
	mark_read: "Mark as read",
	mark_unread: "Mark as unread",
	star: "Star",
	unstar: "Remove star",
	archive: "Archive",
	trash: "Move to Trash",
	move: "Move between folders",
	apply_label: "Apply existing labels",
	remove_label: "Remove labels and choose a destination folder",
} satisfies Record<InboxActionName, string>;

const MAILBOX_CREATION_LABELS = {
	folder: "Custom folders",
	label: "Labels",
} satisfies Record<MailboxCreationKind, string>;

const DRAFT_MAILBOX_TOOLS: readonly ToolName[] = [
	"create_draft",
	"create_reply_draft",
	"edit_draft",
	"delete_draft",
	"send_draft",
	"get_draft",
	"retry_draft_cleanup",
	"retry_send_cleanup",
	"reconcile_draft_operation",
];

/** Tool definitions are declared in display order, grouped by feature. */
const TOOL_ORDER = Object.keys(TOOL_DEFINITIONS) as ToolName[];

/** Read-only tools preselected for a new account in Custom mode. */
const STARTER_TOOLS = READ_ONLY_TOOLS.filter((name) =>
	["Reading", "Attachments"].includes(TOOL_DEFINITIONS[name].group),
);

/** Lists longer than this get type-to-filter search instead of select-all keys. */
const SEARCHABLE_MAILBOX_THRESHOLD = 12;

const NO_ATTACHMENTS = {
	allowedAttachmentExtensions: [],
	requireAttachmentApproval: false,
};

export async function configurePermissions(
	account: string,
	mailboxes: BridgeMailboxes,
	previous: ReadPolicy | null,
): Promise<ReadPolicy> {
	const existing = previous?.bridgeUser === account ? previous : null;

	section("Permissions: what the assistant may do");
	const selectedTools = await chooseTools(existing);
	const attachments = await chooseAttachments(existing, selectedTools);
	const allowedTools = attachments.allowedAttachmentExtensions.length
		? selectedTools
		: selectedTools.filter((name) => name !== "get_attachment");
	const inboxActions = await chooseInboxActions(existing, allowedTools);
	const mailboxCreation = await chooseMailboxCreation(existing, allowedTools);
	const sendsMail = allowedTools.some(
		(tool) => TOOL_DEFINITIONS[tool].group === "Sending",
	);
	const outbound = sendsMail
		? await chooseOutboundPolicy(existing?.outbound)
		: existing?.outbound;

	section("Permissions: which mail the assistant may access");
	const draftsPath = findSpecialMailbox(mailboxes, "drafts")?.path;
	const destinations = destinationRequirements(inboxActions, mailboxes);
	const readableMailboxes = await chooseMailboxes({
		message: "Which mailboxes may the assistant read?",
		mailboxes,
		initialValues: existing?.allowedMailboxes ?? ["INBOX"],
		required: new Map([
			...draftRequirements(selectedTools, draftsPath),
			...destinations,
		]),
	});
	const inbox = await chooseWritableMailboxes({
		existing,
		actions: inboxActions,
		readableMailboxes,
		mailboxes,
		draftsPath,
		destinations,
	});
	const senders = await chooseSenders(
		existing,
		draftsPath !== undefined && readableMailboxes.includes(draftsPath),
	);

	return createReadPolicy({
		bridgeUser: account,
		allowedTools,
		allowedMailboxes: readableMailboxes,
		inboxWrites: inbox,
		...senders,
		...attachments,
		mailboxCreation,
		outbound,
		createdAt: existing?.createdAt,
	});
}

function draftRequirements(
	selectedTools: readonly ToolName[],
	draftsPath: string | undefined,
): RequiredMailboxes {
	if (!selectedTools.some((name) => DRAFT_MAILBOX_TOOLS.includes(name)))
		return new Map();
	if (!draftsPath)
		throw new Error(
			"Draft tools were selected, but Bridge did not return a Drafts mailbox. Check the account or disable those tools.",
		);
	return new Map([[draftsPath, "needed by draft tools"]]);
}

function destinationRequirements(
	actions: readonly InboxActionName[],
	mailboxes: BridgeMailboxes,
): RequiredMailboxes {
	return new Map(
		inboxDestinations(actions, mailboxes).map(({ action, path }) => [
			path,
			`needed by ${INBOX_ACTION_LABELS[action]}`,
		]),
	);
}

/**
 * Required mailboxes start selected. Deselecting one puts it back with a
 * warning, since dropping it means changing the earlier choice instead.
 */
async function chooseMailboxes(input: {
	message: string;
	mailboxes: { path: string; specialUse?: string }[];
	initialValues: string[];
	required: RequiredMailboxes;
}) {
	const { message, required } = input;
	const options = input.mailboxes.map((mailbox) => ({
		value: mailbox.path,
		label: mailbox.path,
		hint: required.get(mailbox.path) ?? mailbox.specialUse,
	}));
	const available = new Set(options.map((option) => option.value));
	const initialValues = [
		...new Set([...input.initialValues, ...required.keys()]),
	].filter((path) => available.has(path));

	const selected =
		options.length > SEARCHABLE_MAILBOX_THRESHOLD
			? await answer(
					prompts.autocompleteMultiselect({
						message: `${message} Type to filter.`,
						options,
						initialValues,
						required: true,
					}),
				)
			: await multiselect({ message, options, initialValues, required: true });
	const missing = [...required].filter(([path]) => !selected.includes(path));
	if (missing.length)
		prompts.log.warn(
			`Kept ${missing.map(([path, reason]) => `${path} (${reason})`).join(", ")}. To leave ${missing.length === 1 ? "it" : "them"} out, cancel and change the earlier choice.`,
		);
	return [...selected, ...missing.map(([path]) => path)];
}

async function chooseTools(existing: ExistingPolicy): Promise<ToolName[]> {
	const mode = await answer(
		prompts.select<AccessMode>({
			message: "How much access should the assistant have?",
			options: [
				{
					value: "readOnly",
					label: "Read-only",
					hint: "Search and read mail. No drafts, inbox changes, or sending.",
				},
				{
					value: "full",
					label: "Full access",
					hint: "Every tool. Sending always asks you to approve the complete message.",
				},
				{
					value: "custom",
					label: "Custom",
					hint: "Opt in to individual draft, sending, and inbox tools",
				},
			],
			initialValue: initialAccessMode(existing),
		}),
	);
	if (mode === "full") return [...ToolNameSchema.options];

	const choices = TOOL_ORDER.filter(
		(name) => mode === "custom" || !TOOL_DEFINITIONS[name].changesMail,
	);
	const saved = existing?.allowedTools.filter((name) => choices.includes(name));
	// New accounts opt in to tools that change mail.
	const defaults = mode === "readOnly" ? READ_ONLY_TOOLS : STARTER_TOOLS;

	// Option types distribute over literal unions, so collect strings and parse.
	const selected = await multiselect<string>({
		message: "Which tools may the assistant use?",
		options: choices.map((name) => ({
			value: name,
			label: `${TOOL_DEFINITIONS[name].group} · ${TOOL_DEFINITIONS[name].label}`,
			hint: name,
		})),
		initialValues: saved?.length ? saved : [...defaults],
		maxItems: 14,
		required: false,
	});
	return ToolNameSchema.array().parse(selected);
}

function initialAccessMode(existing: ExistingPolicy): AccessMode {
	if (!existing) return "readOnly";
	const allowed = new Set(existing.allowedTools);
	if (ToolNameSchema.options.every((name) => allowed.has(name))) return "full";
	const grantsMailChanges = existing.allowedTools.some(
		(name) => TOOL_DEFINITIONS[name].changesMail,
	);
	return grantsMailChanges ? "custom" : "readOnly";
}

async function chooseSenders(existing: ExistingPolicy, readsDrafts: boolean) {
	const restrictSenders = await confirm(
		"Restrict readable messages to selected senders or domains?",
		Boolean(
			existing?.allowedSenderEmails.length ||
				existing?.allowedSenderDomains.length,
		),
	);
	if (!restrictSenders)
		return { allowedSenderEmails: [], allowedSenderDomains: [] };

	if (readsDrafts)
		prompts.note(
			"Sender restrictions also apply to drafts. Include your own sender addresses or domains if you want to read and edit drafts sent from them.",
			"Draft sender access",
		);
	while (true) {
		const allowedSenderEmails = parseSenderEmails(
			await validatedText(
				"Allowed sender email addresses, comma-separated",
				existing?.allowedSenderEmails.join(", ") ?? "",
				parseSenderEmails,
			),
		);
		const allowedSenderDomains = parseSenderDomains(
			await validatedText(
				"Allowed sender domains, comma-separated. Addresses OR exact domains match.",
				existing?.allowedSenderDomains.join(", ") ?? "",
				parseSenderDomains,
			),
		);
		if (allowedSenderEmails.length || allowedSenderDomains.length)
			return { allowedSenderEmails, allowedSenderDomains };

		prompts.log.error(
			"Enter at least one email address or domain to restrict senders.",
		);
	}
}

async function chooseAttachments(
	existing: ExistingPolicy,
	selectedTools: readonly ToolName[],
): Promise<{
	allowedAttachmentExtensions: AttachmentPermission[];
	requireAttachmentApproval: boolean;
}> {
	if (!selectedTools.includes("get_attachment")) return NO_ATTACHMENTS;

	const mode = await answer(
		prompts.select<AttachmentMode>({
			message: "Which attachments may be downloaded?",
			options: [
				{ value: "all", label: "All files, including extensionless files" },
				{ value: "selected", label: "Selected extensions" },
				{ value: "disabled", label: "None" },
			],
			initialValue: initialAttachmentMode(existing),
		}),
	);
	const allowedAttachmentExtensions = await chooseAttachmentExtensions(
		mode,
		existing,
	);
	if (!allowedAttachmentExtensions.length) return NO_ATTACHMENTS;

	const requireAttachmentApproval = await confirm(
		"Require approval before each attachment download?",
		existing?.requireAttachmentApproval ?? true,
	);
	return { allowedAttachmentExtensions, requireAttachmentApproval };
}

function initialAttachmentMode(existing: ExistingPolicy): AttachmentMode {
	if (!existing) return "selected";
	if (existing.allowedAttachmentExtensions.includes("*")) return "all";
	return existing.allowedAttachmentExtensions.length ? "selected" : "disabled";
}

async function chooseAttachmentExtensions(
	mode: AttachmentMode,
	existing: ExistingPolicy,
): Promise<AttachmentPermission[]> {
	switch (mode) {
		case "disabled":
			return [];
		case "all":
			return ["*"];
		case "selected":
			return parseAttachmentExtensions(
				await validatedText(
					"Extensions, comma-separated, for example .pdf,.txt,.zip",
					existing?.allowedAttachmentExtensions.join(",") || ".pdf,.txt",
					requireSelectedExtensions,
				),
			);
	}
}

function requireSelectedExtensions(value: string) {
	const extensions = parseAttachmentExtensions(value);
	if (!extensions.length || extensions.includes("*"))
		throw new Error(
			"Enter selected extensions with leading dots, or choose All files.",
		);
}

async function chooseMailboxCreation(
	existing: ExistingPolicy,
	allowedTools: readonly ToolName[],
): Promise<MailboxCreationKind[]> {
	if (!allowedTools.includes("create_mailbox")) return [];

	return multiselect({
		message:
			"Which kinds of mailboxes may the assistant create? Reading or moving mail into new mailboxes still requires separate grants.",
		options: MailboxCreationKindSchema.options.map((value) => ({
			value,
			label: MAILBOX_CREATION_LABELS[value],
		})),
		initialValues: existing?.mailboxCreation ?? [],
		required: true,
	});
}

async function chooseInboxActions(
	existing: ExistingPolicy,
	allowedTools: readonly ToolName[],
): Promise<InboxActionName[]> {
	if (!allowedTools.includes("manage_message")) return [];

	return multiselect({
		message: "Which inbox actions may run without a per-action approval?",
		options: InboxActionNameSchema.options.map((value) => ({
			value,
			label: INBOX_ACTION_LABELS[value],
		})),
		initialValues: savedInboxSelection(existing, (writes) => writes.actions),
		required: true,
	});
}

async function chooseWritableMailboxes(input: {
	existing: ExistingPolicy;
	actions: InboxActionName[];
	readableMailboxes: string[];
	mailboxes: BridgeMailboxes;
	draftsPath: string | undefined;
	destinations: RequiredMailboxes;
}): Promise<InboxWritePolicy> {
	const { existing, actions, draftsPath } = input;
	if (!actions.length) return { mode: "disabled" };

	const writable = input.mailboxes.filter(
		(mailbox) =>
			mailbox.path !== draftsPath &&
			input.readableMailboxes.includes(mailbox.path),
	);
	if (!writable.length)
		throw new Error(
			"Inbox actions require at least one readable non-Drafts mailbox.",
		);

	const mailboxes = await chooseMailboxes({
		message: "Which mailboxes may inbox actions change?",
		mailboxes: writable,
		required: input.destinations,
		initialValues: savedInboxSelection(existing, (writes) => writes.mailboxes),
	});
	return { mode: "enabled", actions, mailboxes };
}

/** Existing accounts keep their saved inbox grants; new accounts opt in. */
function savedInboxSelection<T>(
	existing: ExistingPolicy,
	saved: (writes: EnabledInboxWrites) => T[],
): T[] {
	if (existing?.inboxWrites.mode === "enabled")
		return saved(existing.inboxWrites);
	return [];
}

export function permissionReview(policy: ReadPolicy) {
	return [
		`Account: ${policy.bridgeUser}`,
		`Readable mailboxes: ${policy.allowedMailboxes.join(", ")}`,
		`Senders: ${describeSenders(policy)}`,
		`Attachments: ${describeAttachments(policy)}`,
		`Inbox changes: ${describeInboxWrites(policy.inboxWrites)}`,
		`Mailbox creation: ${describeMailboxCreation(policy)}`,
		`Outbound recipients: ${describeOutbound(policy.outbound)}`,
		"",
		"Enabled tools:",
		...describeTools(policy.allowedTools),
		"",
		"All unlisted tools are disabled. Sending always requires approval of the complete message.",
	].join("\n");
}

function describeOutbound(outbound: ReadPolicy["outbound"]) {
	if (!outbound) return "No recipient restrictions";
	const allowlist = [
		...outbound.allowedRecipientEmails,
		...outbound.allowedRecipientDomains,
	];
	return [
		allowlist.length ? allowlist.join(", ") : "Any address",
		outbound.maxRecipients === undefined
			? "no recipient count limit"
			: `maximum ${outbound.maxRecipients} total To, Cc, and Bcc entries`,
	].join(" | ");
}

function describeSenders(policy: ReadPolicy) {
	const senders = [
		...policy.allowedSenderEmails,
		...policy.allowedSenderDomains,
	];
	return senders.length
		? senders.join(", ")
		: "All senders in selected mailboxes";
}

function describeAttachments(policy: ReadPolicy) {
	const extensions = policy.allowedAttachmentExtensions;
	if (!extensions.length) return "Disabled";
	const scope = extensions.includes("*") ? "All files" : extensions.join(", ");
	const approval = policy.requireAttachmentApproval
		? "approval for every download"
		: "no approval";
	return `${scope}, ${approval}`;
}

function describeInboxWrites(inboxWrites: InboxWritePolicy) {
	if (inboxWrites.mode === "disabled") return "Disabled";
	const actions = inboxWrites.actions.map(
		(action) => INBOX_ACTION_LABELS[action],
	);
	return `${actions.join(", ")} in ${inboxWrites.mailboxes.join(", ")}`;
}

function describeMailboxCreation(policy: ReadPolicy) {
	if (!policy.mailboxCreation.length) return "Disabled";
	const kinds = policy.mailboxCreation.map(
		(kind) => MAILBOX_CREATION_LABELS[kind],
	);
	return `${kinds.join(", ")}. New mailboxes need separate read and write grants.`;
}

/** One line per tool group keeps the review readable when most tools are enabled. */
function describeTools(allowedTools: readonly ToolName[]) {
	if (!allowedTools.length) return ["  None"];
	if (TOOL_ORDER.every((name) => allowedTools.includes(name)))
		return ["  All tools"];
	const groups = new Map<string, string[]>();
	for (const name of TOOL_ORDER) {
		if (!allowedTools.includes(name)) continue;
		const { group, label } = TOOL_DEFINITIONS[name];
		groups.set(group, [...(groups.get(group) ?? []), label]);
	}
	return [...groups].map(
		([group, labels]) => `  ${group}: ${labels.join(", ")}`,
	);
}
