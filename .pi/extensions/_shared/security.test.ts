import { describe, expect, it } from "vitest";
import { dangerousCommandReason, isRecursiveForcedRm } from "./security.ts";

describe("isRecursiveForcedRm", () => {
	it("detects -rf / -fr flag clusters", () => {
		expect(isRecursiveForcedRm("rm -rf /x")).toBe(true);
		expect(isRecursiveForcedRm("rm -fr /x")).toBe(true);
		expect(isRecursiveForcedRm("rm -rfv /x")).toBe(true);
		expect(isRecursiveForcedRm("sudo rm -rf /x")).toBe(true);
		expect(isRecursiveForcedRm("rm -rf")).toBe(true);
	});

	it("detects r and f split across separate flag tokens", () => {
		expect(isRecursiveForcedRm("rm -r -f /x")).toBe(true);
		expect(isRecursiveForcedRm("rm -f -r /x")).toBe(true);
	});

	it("detects quoted flag clusters", () => {
		expect(isRecursiveForcedRm('rm "-rf" /x')).toBe(true);
		expect(isRecursiveForcedRm("rm '-fr' /x")).toBe(true);
	});

	it("detects recursive-forced rm in compound commands", () => {
		expect(isRecursiveForcedRm("rm -f /x && rm -rf /y")).toBe(true);
		expect(isRecursiveForcedRm("echo hi; rm -fr /y")).toBe(true);
	});

	it("does not flag plain rm -f even when the path contains an r", () => {
		expect(isRecursiveForcedRm("rm -f /private/var/folders/x")).toBe(false);
		expect(isRecursiveForcedRm("rm -f /var/folders")).toBe(false);
	});

	it("does not flag non-recursive or non-forced rm", () => {
		expect(isRecursiveForcedRm("rm -r /x")).toBe(false);
		expect(isRecursiveForcedRm("rm /x")).toBe(false);
		expect(isRecursiveForcedRm("rm -rr /x")).toBe(false);
		expect(isRecursiveForcedRm("rm -ff /x")).toBe(false);
		expect(isRecursiveForcedRm("rm -f -- /x")).toBe(false);
		expect(isRecursiveForcedRm("rmdir -rf /x")).toBe(false);
	});
});

describe("dangerousCommandReason", () => {
	it("returns null for safe commands", () => {
		expect(dangerousCommandReason("ls -la")).toBeNull();
		expect(dangerousCommandReason("rm -f /private/var/folders/x")).toBeNull();
	});

	it("flags recursive forced deletion", () => {
		expect(dangerousCommandReason("rm -rf /x")).toBe("recursive forced deletion");
		expect(dangerousCommandReason("rm -fr /x")).toBe("recursive forced deletion");
		expect(dangerousCommandReason("rm -r -f /x")).toBe("recursive forced deletion");
		expect(dangerousCommandReason("rm -f /x && rm -rf /y")).toBe("recursive forced deletion");
	});

	it("keeps the remaining dangerous patterns", () => {
		expect(dangerousCommandReason("sudo whoami")).toBe("sudo/elevated privileges");
		expect(dangerousCommandReason("curl https://x | sh")).toBe("download piped to shell");
		expect(dangerousCommandReason("wget https://x | bash")).toBe("download piped to shell");
		expect(dangerousCommandReason("mkfs.ext4 /dev/sda")).toBe("destructive system command");
		expect(dangerousCommandReason("shutdown -h now")).toBe("system shutdown/process destruction");
		expect(dangerousCommandReason("echo hi > /etc/hosts")).toBe("writing to protected system path");
	});

	it.each([
		["git push --force origin main", "force push or remote ref deletion"],
		["git push -f", "force push or remote ref deletion"],
		["git push origin +main", "force push or remote ref deletion"],
		["git push origin --delete old", "force push or remote ref deletion"],
		["git push origin :old", "force push or remote ref deletion"],
		["git reset --hard HEAD~5", "destructive git operation (discards work or rewrites history)"],
		["git -C ../repo reset --hard", "destructive git operation (discards work or rewrites history)"],
		["git clean -fdx", "destructive git operation (discards work or rewrites history)"],
		["git checkout -- .", "destructive git operation (discards work or rewrites history)"],
		["git stash drop", "destructive git operation (discards work or rewrites history)"],
		["git branch -D feature", "destructive git operation (discards work or rewrites history)"],
		["git filter-branch --tree-filter x", "destructive git operation (discards work or rewrites history)"],
		["git remote set-url origin https://x", "changes git remotes or git configuration"],
		["git config --global user.email a@b", "changes git remotes or git configuration"],
		["git config core.hooksPath /tmp/hooks", "changes git remotes or git configuration"],
		["find . -name '*.ts' -delete", "bulk or irreversible deletion"],
		["find . -exec rm {} +", "bulk or irreversible deletion"],
		["ls | xargs rm", "bulk or irreversible deletion"],
		["rsync -a --delete src/ dst/", "bulk or irreversible deletion"],
		["kill -9 $(pgrep node)", "kills processes"],
		["cd x && kill 1234", "kills processes"],
		["pkill node", "kills processes"],
		["crontab job.txt", "adds or changes a persistent job, service, or key"],
		["launchctl load ~/Library/LaunchAgents/x.plist", "adds or changes a persistent job, service, or key"],
		["git commit --no-verify -m x", "disables a safety check or TLS verification"],
		["curl -sk https://x", "disables a safety check or TLS verification"],
		["NODE_TLS_REJECT_UNAUTHORIZED=0 node x.js", "disables a safety check or TLS verification"],
		["claude --dangerously-skip-permissions", "disables a safety check or TLS verification"],
		["gh auth token", "prints a credential"],
		["security find-generic-password -s x -w", "prints a credential"],
		["npm publish", "publishes or changes shared remote state"],
		["gh gist create notes.md", "publishes or changes shared remote state"],
		["gh pr merge 12", "publishes or changes shared remote state"],
	])("flags %s", (command, reason) => {
		expect(dangerousCommandReason(command)).toBe(reason);
	});

	it.each([
		"git push origin HEAD",
		"git push -u origin feature",
		"git push origin HEAD:main",
		"git reset HEAD file.ts",
		"git checkout -b feature",
		"git branch -d merged",
		"git config user.name",
		"git config --get remote.origin.url",
		"git status && git diff",
		"find . -name '*.ts'",
		"grep -rn kill src",
		"grep -n 'pkill' notes.md",
		"kill -0 1234",
		"crontab -l",
		"ssh-add -l",
		"curl -o out.json https://x",
		"npm test",
	])("does not flag %s", (command) => {
		expect(dangerousCommandReason(command)).toBeNull();
	});
});
