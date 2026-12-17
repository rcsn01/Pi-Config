import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["extensions/**/*.test.ts"],
		// update-skill/cache holds third-party skill checkouts with their own tests.
		exclude: [...configDefaults.exclude, "extensions/config-skill/update-skill/**"],
	},
});
