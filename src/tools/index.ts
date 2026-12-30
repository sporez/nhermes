// Tool groups a profile can be given (config `tools:`). Each group is a list of Durable tool
// registrations; the agent's enabled tools are the union of its profile's groups.
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { createBashTool, createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import { images } from "../engine/images.ts";

export type ToolGroups = Map<string, ToolRegistration[]>;

export function coreToolGroups(): ToolGroups {
	const groups: ToolGroups = new Map();
	groups.set("files", [createReadTool({ images }) as ToolRegistration, createWriteTool() as ToolRegistration, createEditTool() as ToolRegistration]);
	groups.set("shell", [createBashTool() as ToolRegistration]);
	return groups;
}

export function toolsFor(groups: ToolGroups, names: readonly string[]): ToolRegistration[] {
	const out: ToolRegistration[] = [];
	const seen = new Set<string>();
	for (const g of names) {
		for (const t of groups.get(g) ?? []) {
			if (!seen.has(t.name)) {
				seen.add(t.name);
				out.push(t);
			}
		}
	}
	return out;
}

export const GROUP_LABELS: Record<string, { label: string; description: string }> = {
	files: { label: "File Operations", description: "read, write, edit" },
	shell: { label: "Shell", description: "bash (local or on the profile's host), run_with_secret (a command with a password you fill in)" },
	web: { label: "Web & HTTP", description: "web_fetch, http_request, request_secret (a password or code you fill in for a site)" },
	memory: { label: "Memory", description: "its memories and shared spaces: recall, memory_list, remember, memory_update, forget; its past chats: chat_search, chat_read" },
	skills: { label: "Skills", description: "skill (load a SKILL.md by name)" },
	self: { label: "Self-management", description: "self_info, self_models, nhermes_docs, change own setup" },
	gateway: { label: "Manage nHermes", description: "change other profiles, gateway settings, shared skills and software; each change asks the owner" },
	schedule: { label: "Scheduled Tasks", description: "schedule_create, schedule_list, …, wake_me (be woken later in the same chat)" },
	delegate: { label: "Delegation", description: "delegate to another profile" },
	notify: { label: "Notifications", description: "notify (push notifications to the owner)" },
	browser: { label: "Browser Automation", description: "Playwright: open, snapshot, click, type, screenshot; request_secret (a password or code you fill in for a site)" },
	desktop: { label: "Desktop Automation", description: "X11 desktop: screenshot, click, type, windows" },
	spaces: { label: "Spaces", description: "disposable desktops: space_open, space_close, space_list, space_shell, space_copy, plus the desktop tools inside a space" },
};
