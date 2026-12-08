import { MailError } from "@/shared/mail-error.js";
import { readPolicyStatus, requireAllowedRecipients } from "./enforcement.js";
import type { ReadPolicy } from "./schema.js";
import { loadReadPolicy, loadReadPolicySync } from "./store.js";
import {
	isCompanionTool,
	isPolicyIndependentTool,
	type ServerToolName,
	toolGrants,
} from "./tools.js";

type PolicyStatus = ReturnType<typeof readPolicyStatus>;

function canUseTool(
	policy: ReadPolicy | null,
	account: string,
	name: ServerToolName,
) {
	if (!policy || policy.bridgeUser !== account)
		return !isCompanionTool(name) && isPolicyIndependentTool(name);
	return toolGrants(name).some((grant) => policy.allowedTools.includes(grant));
}

function toolDeniedCode(status: PolicyStatus) {
	switch (status) {
		case "not_configured":
			return "POLICY_NOT_CONFIGURED";
		case "account_mismatch":
			return "ACCOUNT_MISMATCH";
		default:
			return "POLICY_DENIED";
	}
}

export function requireToolPermission(
	policy: ReadPolicy | null,
	account: string,
	name: ServerToolName,
) {
	if (canUseTool(policy, account, name)) return;

	const status = readPolicyStatus(policy, account);
	const statusDetail = status === "ok" ? "" : ` (${status})`;
	const grants = isCompanionTool(name)
		? `, which follows ${toolGrants(name).join(", ")},`
		: "";
	throw new MailError(
		toolDeniedCode(status),
		`Tool ${name}${grants} is disabled by the local access policy${statusDetail}. Run protonmail-mcp setup --section permissions for this configuration.`,
		"configure",
	);
}

// Tool visibility is advisory; an unreadable policy hides every policy-dependent tool.
function loadVisibilityPolicy(policyFile: string | undefined) {
	try {
		return loadReadPolicySync(policyFile);
	} catch {
		return null;
	}
}

export function createToolAccess(account: string, policyFile?: string) {
	const visibilityPolicy = loadVisibilityPolicy(policyFile);

	async function loadAllowedPolicy(name: ServerToolName) {
		let policy: ReadPolicy | null;
		try {
			policy = await loadReadPolicy(policyFile);
		} catch (error) {
			if (!isCompanionTool(name) && isPolicyIndependentTool(name)) return null;
			throw error;
		}
		requireToolPermission(policy, account, name);
		return policy;
	}

	return {
		visible: (name: ServerToolName) =>
			canUseTool(visibilityPolicy, account, name),
		async require(name: ServerToolName) {
			await loadAllowedPolicy(name);
		},
		async requireSendEmail(
			message: Parameters<typeof requireAllowedRecipients>[1],
		) {
			const policy = await loadAllowedPolicy("send_email");
			if (policy) requireAllowedRecipients(policy, message);
		},
	};
}

export type ToolAccess = ReturnType<typeof createToolAccess>;
