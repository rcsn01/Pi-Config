/**
 * session-naming: rename the current session with `/rename`.
 *
 * `/rename <name>` sets the name. `/rename` alone asks for one. Sessions are
 * never named automatically.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.registerCommand("rename", {
		description: "Rename the current session",
		handler: async (args, ctx) => {
			const name = args.trim() ||
				(await ctx.ui.input("Rename session", pi.getSessionName() ?? "New name"))?.trim();
			if (!name) return;
			pi.setSessionName(name);
			// Pi may normalize the name, so report what it stored.
			ctx.ui.notify(`Session renamed: ${pi.getSessionName() ?? name}`, "info");
		},
	});
}
