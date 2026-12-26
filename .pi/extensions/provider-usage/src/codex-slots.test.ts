import { describe, expect, it, vi } from "vitest";
import type {
	CodexCredentialRequestAuth,
	CodexCredentialSlotInfo,
	CodexCredentialSlotInspection,
} from "../../provider-codex/credential-slots.ts";
import {
	CodexSlotUsageClient,
	formatCodexAuthStatus,
	formatCodexProbeResults,
	type CodexSlotQuotaBatch,
} from "./codex-slots.ts";
import type { CodexQuotaRequestHeaders } from "./quota-client.ts";
import type { QuotaProbeResult } from "./types.ts";

const headersA: CodexQuotaRequestHeaders = {
	Authorization: "Bearer SECRET_ACCESS_A",
	"chatgpt-account-id": "account-a",
};
const headersB: CodexQuotaRequestHeaders = {
	Authorization: "Bearer SECRET_ACCESS_B",
	"chatgpt-account-id": "account-b",
};

function slot(id: string, name: string, active: boolean, hasCredential: boolean, legacy = hasCredential): CodexCredentialSlotInfo {
	return { id, name, active, hasCredential, hasLegacyAccountId: legacy ? true : undefined, status: active ? "active" : hasCredential ? "saved" : "empty" };
}

function inspection(slots: CodexCredentialSlotInfo[]): CodexCredentialSlotInspection {
	const active = slots.find((entry) => entry.active)!;
	return {
		revision: "revision-without-secrets",
		activeSlotId: active.id,
		activeSlotName: active.name,
		slots,
	};
}

function auth(headers: CodexQuotaRequestHeaders, cacheIdentity: string): CodexCredentialRequestAuth {
	return { headers, cacheIdentity };
}

function okResult(fetchedAt: string, usedPercent = 20): QuotaProbeResult {
	return {
		state: "ok",
		fetchedAt,
		snapshot: {
			plan: "Plus",
			session: { usedPercent, windowMinutes: 300, resetsAt: "2026-08-17T15:00:00.000Z" },
			weekly: { usedPercent: 40, windowMinutes: 10_080, resetsAt: "2026-08-24T14:30:00.000Z" },
			fetchedAt,
		},
	};
}

function fakeStore(
	currentInspection: CodexCredentialSlotInspection,
	authBySlot: Record<string, CodexCredentialRequestAuth>,
) {
	return {
		inspect: vi.fn(() => currentInspection),
		withRequestAuth: vi.fn(async <T>(slotId: string, fn: (value: CodexCredentialRequestAuth) => Promise<T>) => {
			const value = authBySlot[slotId];
			if (!value) throw new Error("credential is unavailable");
			return fn(value);
		}),
	} as any;
}

describe("CodexSlotUsageClient", () => {
	it("queries every slot, coalesces duplicate accounts, and keeps empty or failed slots visible", async () => {
		const currentInspection = inspection([
			slot("default", "default", true, true),
			slot("work", "work", false, true),
			slot("broken", "broken", false, true),
			slot("empty", "empty", false, false),
		]);
		const store = fakeStore(currentInspection, {
			default: auth(headersA, "hash-a"),
			work: auth(headersA, "hash-a"),
			broken: auth(headersB, "hash-b"),
		});
		const probe = vi.fn(async ({ headers }: { headers: CodexQuotaRequestHeaders; signal?: AbortSignal }) => {
			if (headers["chatgpt-account-id"] === "account-b") {
				return { state: "unavailable", message: "ChatGPT usage is unavailable." } satisfies QuotaProbeResult;
			}
			return okResult("2026-08-17T12:00:00.000Z");
		});
		const client = new CodexSlotUsageClient({ store, probe });

		const result = await client.query({ cache: "bypass" });

		expect(probe).toHaveBeenCalledTimes(2);
		expect(result.anySuccess).toBe(true);
		expect(result.slots.map((entry) => [entry.slot.name, entry.result.state])).toEqual([
			["default", "ok"],
			["work", "ok"],
			["broken", "unavailable"],
			["empty", "auth-required"],
		]);
		expect(JSON.stringify(result)).not.toContain("SECRET_ACCESS");
		expect(JSON.stringify(result)).not.toContain("account-a");
	});

	it("shows active and inactive ChatGPT sign-ins without resolving or probing their tokens", async () => {
		const store = fakeStore(inspection([
			slot("default", "default", false, false),
			slot("saved", "saved", false, true, false),
			slot("active", "active", true, true, false),
			slot("legacy", "legacy", false, true),
		]), { legacy: auth(headersA, "hash-a") });
		const probe = vi.fn(async () => okResult("2026-08-17T12:00:00.000Z"));
		const result = await new CodexSlotUsageClient({ store, probe }).query({ cache: "refresh" });
		expect(store.withRequestAuth).toHaveBeenCalledExactlyOnceWith("legacy", expect.any(Function), { signal: undefined });
		expect(probe).toHaveBeenCalledOnce();
		expect(result.slots.map(({ result }) => result.state)).toEqual(["auth-required", "unavailable", "unavailable", "ok"]);
		const output = formatCodexProbeResults(result);
		expect(output).toContain("Slot: default (empty)");
		expect(output).toContain("Slot: saved (saved)");
		expect(output).toContain("Slot: active (active)");
		expect(output).toContain("Slot: legacy (saved)");
		expect(output).toContain("Quota is not available for this Pi sign-in.");
	});

	it("reads separate linked quota for each modern slot without using Pi's OAuth credentials", async () => {
		const saved = { ...slot("saved", "saved", false, true, false), quotaLinkKey: "a".repeat(64) };
		const active = { ...slot("active", "active", true, true, false), quotaLinkKey: "b".repeat(64) };
		const store = fakeStore(inspection([saved, active]), {});
		const probe = vi.fn();
		const probeLinked = vi.fn(async (key: string) => ({
			state: "ok" as const,
			quota: { session: { usedPercent: key === saved.quotaLinkKey ? 80 : 40 } },
		}));
		const client = new CodexSlotUsageClient({ store, probe, probeLinked });
		const result = await client.query();
		await client.query();
		expect(store.withRequestAuth).not.toHaveBeenCalled();
		expect(probe).not.toHaveBeenCalled();
		expect(probeLinked.mock.calls.map(([key]) => key)).toEqual([saved.quotaLinkKey, active.quotaLinkKey, saved.quotaLinkKey, active.quotaLinkKey]);
		const output = formatCodexProbeResults(result);
		expect(output).toMatch(/Slot: saved \(saved\)\nSource: Codex login linked to this slot\n5-hour session limit: \[█{4}░{16}\] 20% remaining/);
		expect(output).toMatch(/Slot: active \(active\)\nSource: Codex login linked to this slot\n5-hour session limit: \[█{12}░{8}\] 60% remaining/);
		expect(output).not.toContain(saved.quotaLinkKey);
	});

	it("gives each unlinked or failing slot its own safe setup hint", async () => {
		const saved = { ...slot("saved", "saved", false, true, false), quotaLinkKey: "a".repeat(64) };
		const active = { ...slot("active", "active", true, true, false), quotaLinkKey: "b".repeat(64) };
		const store = fakeStore(inspection([saved, active]), {});
		const probeLinked = vi.fn(async (key: string) => {
			if (key === active.quotaLinkKey) throw new Error("private output");
			return { state: "unlinked" as const };
		});
		const result = await new CodexSlotUsageClient({ store, probeLinked }).query();
		const output = formatCodexProbeResults(result);
		expect(output).toContain("No quota login linked. Run /usage codex setup saved.");
		expect(output).toContain("sign in again via /usage codex setup active.");
		expect(output).not.toContain("private output");
	});

	it("does not send a credential that lost its legacy account claim after inspection", async () => {
		const store = fakeStore(inspection([slot("default", "default", true, true)]), {
			default: auth({ Authorization: "Bearer SECRET_ACCESS" }, "hash-changed"),
		});
		const probe = vi.fn();
		const result = await new CodexSlotUsageClient({ store, probe }).query();
		expect(probe).not.toHaveBeenCalled();
		expect(result.slots[0]?.result).toMatchObject({ state: "unavailable" });
	});

	it("implements prefer, refresh, and bypass cache policies with a stale check", async () => {
		const currentInspection = inspection([slot("default", "default", true, true)]);
		const store = fakeStore(currentInspection, { default: auth(headersA, "hash-a") });
		let now = new Date("2026-08-17T12:00:00.000Z");
		let call = 0;
		const probe = vi.fn(async () => {
			call++;
			return okResult(`2026-08-17T12:0${call}:00.000Z`, call);
		});
		const client = new CodexSlotUsageClient({ store, probe, now: () => now });

		await client.query({ cache: "prefer" });
		await client.query({ cache: "prefer" });
		expect(probe).toHaveBeenCalledOnce();

		await client.query({ cache: "refresh" });
		await client.query({ cache: "bypass" });
		expect(probe).toHaveBeenCalledTimes(3);
		const afterBypass = await client.query({ cache: "prefer" });
		expect(afterBypass.slots[0]?.result).toMatchObject({ state: "ok", snapshot: { session: { usedPercent: 2 } } });
		expect(probe).toHaveBeenCalledTimes(3);

		now = new Date("2026-08-17T12:20:00.000Z");
		await client.query({ cache: "prefer" });
		expect(probe).toHaveBeenCalledTimes(4);
	});

	it("renders an independent named block for each slot without exposing slot IDs or auth data", () => {
		const batch: CodexSlotQuotaBatch = {
			slots: [
				{ slot: slot("default", "default", true, true), result: okResult("2026-08-17T12:00:00.000Z") },
				{ slot: slot("work-id-secret", "work", false, true), result: { state: "auth-required", message: "Select this slot and sign in." } },
				{ slot: slot("empty-id", "empty", false, false), result: { state: "auth-required", message: "This slot is empty." } },
			],
			anySuccess: true,
		};

		const output = formatCodexProbeResults(batch, new Date("2026-08-17T12:00:00.000Z"));
		expect(output).toContain("ChatGPT Codex · Slot: default (active)");
		expect(output).toContain("ChatGPT Codex · Slot: work");
		expect(output).toContain("ChatGPT Codex · Slot: empty");
		expect(output).toContain("5-hour session limit");
		expect(output).not.toContain("work-id-secret");
		expect(output).not.toContain("SECRET_ACCESS");

		const status = formatCodexAuthStatus(inspection(batch.slots.map((entry) => entry.slot)));
		expect(status).toContain("default (active)");
		expect(status).toContain("work (saved)");
		expect(status).toContain("empty (empty)");
		expect(status).not.toContain("work-id-secret");
	});

	it("maps a per-slot auth failure to a safe result while preserving successful slots", async () => {
		const currentInspection = inspection([
			slot("default", "default", true, true),
			slot("failed", "failed", false, true),
		]);
		const store = fakeStore(currentInspection, {
			default: auth(headersA, "hash-a"),
			failed: auth(headersB, "hash-b"),
		});
		store.withRequestAuth.mockImplementation(async (slotId: string, fn: (value: CodexCredentialRequestAuth) => Promise<unknown>) => {
			if (slotId === "failed") throw new Error("refresh token SECRET_REFRESH");
			return fn(auth(headersA, "hash-a"));
		});
		const client = new CodexSlotUsageClient({
			store,
			probe: async () => okResult("2026-08-17T12:00:00.000Z"),
		});

		const result = await client.query({ cache: "bypass" });
		expect(result.anySuccess).toBe(true);
		expect(result.slots[0]?.result.state).toBe("ok");
		expect(result.slots[1]?.result).toMatchObject({ state: "auth-required" });
		expect(JSON.stringify(result)).not.toContain("SECRET_REFRESH");
	});
});
