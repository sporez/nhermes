// Available only in a project chat. A bot doesn't need access to its general memory to use a project.
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import type { LateServices } from "../app.ts";
import type { ProjectContext, ProjectRequest } from "../core/project-context.ts";

export function projectTools(late: LateServices, context: ProjectContext): ToolRegistration[] {
	const run = async (conversation: number, request: ProjectRequest) => {
		const chat = late.sessions().byConversation(conversation);
		if (!chat || chat.deleted) throw new Error("This chat no longer exists.");
		const answer = await context.ask(chat, request);
		return { output: [{ type: "text" as const, text: answer.text }] };
	};
	const page = Type.Optional(Type.Integer({ minimum: 1 }));
	return [
		defineTool({
			name: "project_search",
			description: "Find decisions and references across this project's shared conversations with all bots, files and notes. Omit query to browse. Follow the next page when present. Use project_read for details.",
			parameters: Type.Object({ query: Type.Optional(Type.String({ maxLength: 500 })), page }),
			replay: "safe",
			execute: (args, api) => run(api.conversationId as number, { action: "search", query: args.query, page: args.page }),
		}),
		defineTool({
			name: "project_read",
			description: "Read a shared project chat, document or note by id. Page 1 starts at the newest messages of a chat or the beginning of a file. Cite the source in your answer.",
			parameters: Type.Object({ id: Type.String(), page }),
			replay: "safe",
			execute: (args, api) => run(api.conversationId as number, { action: "read", ref: args.id, page: args.page }),
		}),
	];
}
