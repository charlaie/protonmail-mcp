import { z } from "zod";

function errorMessage(error: unknown): string {
	if (error instanceof z.ZodError) {
		return `Invalid configuration or input: ${z.prettifyError(error)}`;
	}

	if (error instanceof Error) {
		return error.message;
	}

	return String(error);
}

export function safeErrorMessage(error: unknown, secret?: string): string {
	const message = errorMessage(error);
	return secret ? message.replaceAll(secret, "[redacted]") : message;
}
