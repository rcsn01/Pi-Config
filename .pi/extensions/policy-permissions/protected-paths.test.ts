import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { protectedCommandTargets, protectedPathReason } from "./protected-paths.ts";

const CWD = "/workspace";
const HOME = "/home/me";
const OWN_DIR = path.dirname(fileURLToPath(import.meta.url));

describe("protectedPathReason", () => {
	it.each([
		[".git/hooks/pre-commit", "git internals (hooks and config run code)"],
		["sub/.git/config", "git internals (hooks and config run code)"],
		[".husky/pre-push", "git hooks"],
		[".pi/settings.json", "project pi configuration"],
		[".pi/pi-config.json", "project pi configuration"],
		[".pi/SYSTEM.md", "project pi configuration"],
		["~/.pi/agent/settings.json", "pi agent configuration"],
		["/home/me/.pi/agent/extensions/x.ts", "pi agent configuration"],
		["~/.zshrc", "shell startup file"],
		["~/.config/fish/config.fish", "shell startup file"],
		["~/.ssh/authorized_keys", "credentials"],
		[".npmrc", "tool configuration that can run code or hold credentials"],
		["~/.gitconfig", "tool configuration that can run code or hold credentials"],
		[".vscode/tasks.json", "editor configuration that can run tasks"],
	])("protects %s", (input, reason) => {
		const resolved = input.startsWith("~") ? input.replace(/^~/, HOME) : input;
		expect(protectedPathReason(resolved, CWD, HOME)).toBe(reason);
	});

	it("protects the permission system's own code", () => {
		expect(protectedPathReason(path.join(OWN_DIR, "guardian.md"), CWD, HOME)).toBe("the permission system's own code");
		expect(protectedPathReason(path.join(OWN_DIR, "../_shared/security.ts"), CWD, HOME)).toBe("the permission system's own code");
	});

	it.each(["README.md", "src/index.ts", ".pi/extensions/ui-footer/index.ts", ".pi/notes.md", ".gitignore", ".github/workflows/ci.yml"])(
		"does not protect %s",
		(input) => {
			expect(protectedPathReason(input, CWD, HOME)).toBeUndefined();
		},
	);

	describe("symlinks", () => {
		let root: string | undefined;
		afterEach(() => {
			if (root) fs.rmSync(root, { recursive: true, force: true });
			root = undefined;
		});

		it("protects a workspace path that links into a protected location", () => {
			root = fs.mkdtempSync(path.join(os.tmpdir(), "protected-paths-"));
			const workspace = path.join(root, "workspace");
			const hooks = path.join(workspace, ".git", "hooks");
			fs.mkdirSync(hooks, { recursive: true });
			fs.symlinkSync(hooks, path.join(workspace, "tools"));
			expect(protectedPathReason("tools/pre-commit", workspace, HOME)).toBe("git internals (hooks and config run code)");
		});
	});
});

describe("protectedCommandTargets", () => {
	it.each([
		["echo '{}' > .pi/settings.json", [".pi/settings.json"]],
		["echo x >> ~/.zshrc", ["~/.zshrc"]],
		["printf x >.git/hooks/pre-commit", [".git/hooks/pre-commit"]],
		["cat > .git/hooks/pre-commit <<'X'\nexit 0\nX", [".git/hooks/pre-commit"]],
		["echo x | tee -a .npmrc", [".npmrc"]],
		["sed -i '' 's/a/b/' .pi/settings.json", [".pi/settings.json"]],
		["cp hook.sh .git/hooks/pre-commit", [".git/hooks/pre-commit"]],
		["mv .pi/settings.json /tmp/x", [".pi/settings.json"]],
		["chmod +x .husky/pre-push", [".husky/pre-push"]],
		["dd if=/dev/zero of=.git/config", [".git/config"]],
	])("finds writes in %s", (command, paths) => {
		expect(protectedCommandTargets(command, CWD, HOME).map((target) => target.path)).toEqual(paths);
	});

	it.each([
		"cat .pi/settings.json",
		"cat .pi/settings.json 2>/dev/null",
		"cp .git/config backup.txt",
		"grep -n hooks .git/config >/dev/null 2>&1",
		"cd .pi && npx vitest run extensions/policy-permissions 2>&1 | tail",
		"echo $HOME > \"$TARGET\"",
	])("ignores reads and unresolvable targets in %s", (command) => {
		expect(protectedCommandTargets(command, CWD, HOME)).toEqual([]);
	});
});
