import { spawn } from "node:child_process";

type ClipboardCommand = { command: string; args: string[] };

function clipboardCommands(): ClipboardCommand[] {
	switch (process.platform) {
		case "darwin":
			return [{ command: "pbcopy", args: [] }];
		case "win32":
			return [{ command: "clip", args: [] }];
		default: {
			const commands: ClipboardCommand[] = [];
			if (process.env.WAYLAND_DISPLAY)
				commands.push({ command: "wl-copy", args: [] });
			if (process.env.DISPLAY)
				commands.push(
					{ command: "xclip", args: ["-selection", "clipboard"] },
					{ command: "xsel", args: ["--clipboard", "--input"] },
				);
			return commands;
		}
	}
}

export function clipboardAvailable() {
	return clipboardCommands().length > 0;
}

/** Tries each platform clipboard command in turn; resolves false when none works. */
export async function copyToClipboard(text: string) {
	for (const candidate of clipboardCommands())
		if (await pipeTo(candidate, text)) return true;
	return false;
}

function pipeTo({ command, args }: ClipboardCommand, text: string) {
	return new Promise<boolean>((resolve) => {
		const child = spawn(command, args, { stdio: ["pipe", "ignore", "ignore"] });
		child.on("error", () => resolve(false));
		child.on("close", (code) => resolve(code === 0));
		child.stdin.on("error", () => resolve(false));
		child.stdin.end(text);
	});
}
