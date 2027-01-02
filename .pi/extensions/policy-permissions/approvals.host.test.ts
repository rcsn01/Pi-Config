import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { runGuardianReview } from "./approvals.ts";

it("reviews with a model discovered by the host provider and sends only Guardian's prompt, evidence, and tool", async () => {
	const provider = "guardian-catalog-fixture";
	const modelId = "deepseek-v4.1-flash:1214";
	const faux = fauxProvider({
		provider,
		models: [{ id: "bundled" }, { id: modelId, contextWindow: 524_288, reasoning: true }],
	});
	const runtime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false,
	});
	const refreshedModel = faux.getModel(modelId)!;
	const request = vi.fn((...args: Parameters<typeof faux.provider.streamSimple>) => faux.provider.streamSimple(...args));
	let discovered = false;
	runtime.registerProvider(provider, {
		baseUrl: refreshedModel.baseUrl,
		api: faux.api,
		apiKey: "fixture-only",
		models: [faux.getModel()],
		streamSimple: request,
		refreshModels: async () => discovered ? [refreshedModel] : [faux.getModel()],
	});
	expect(runtime.getModel(provider, modelId)).toBeUndefined();
	discovered = true;
	await runtime.refresh({ allowNetwork: false, providers: [provider] });
	// Only the host runtime has the discovered model. A new runtime restores the bundled list.
	discovered = false;
	const modelRegistry = new ModelRegistry(runtime);
	expect(modelRegistry.find(provider, modelId)).toBeDefined();
	faux.setResponses([fauxAssistantMessage(fauxToolCall("guardian_classification", {
		risk_level: "low", user_authorization: "high", exact_confirmation: false, rationale: "Read-only review fixture",
	}), { stopReason: "toolUse" })]);

	const ctx = { cwd: process.cwd(), modelRegistry } as ExtensionContext;
	const result = await runGuardianReview(ctx, {
		provider, modelId, thinkingLevel: "high", contextWindow: 256_000,
	}, {
		conversation: { messages: [], askUserInteractions: [] },
		action: { title: "Review", description: "Fixture action", descriptionTruncated: false, triggers: ["external-path"] },
	});

	expect(result).toMatchObject({ allowed: true, model: `${provider}/${modelId}` });
	expect(request).toHaveBeenCalledOnce();
	const [model, { messages }, options] = request.mock.calls[0]!;
	expect(model).toMatchObject({ id: modelId, contextWindow: 256_000 });
	expect(options).toMatchObject({ apiKey: "fixture-only", reasoning: "high" });
	expect(messages.map(({ role }) => role)).toEqual(["system", "user"]);
	const [system, user] = messages;
	expect(system).toMatchObject({ content: expect.stringContaining("You are a safety classifier"), toolsAdded: [expect.objectContaining({
		name: "guardian_classification", constrainedSampling: { type: "json_schema", strict: "prefer" },
	})] });
	expect(user).toMatchObject({ content: expect.stringContaining("Fixture action") });
	expect(modelRegistry.find(provider, modelId)?.contextWindow).toBe(524_288);
});
