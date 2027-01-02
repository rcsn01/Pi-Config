import { expect, it, vi } from "vitest";
import { resolveGuardianModel } from "./guardian-runner.ts";

it("rejects a Guardian model spec with an empty provider rather than using the default", async () => {
	const registry = { find: vi.fn() };
	await expect(resolveGuardianModel("/id", registry, "test"))
		.rejects.toThrow('guardian model "/id" is not a valid model reference.');
	expect(registry.find).not.toHaveBeenCalled();
});
