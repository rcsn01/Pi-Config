/**
 * Drives one child Pi in RPC mode for a single piece of work. Unlike `-p`, an
 * RPC child does not exit when it is done, so this module decides when the work
 * is over: the agent has settled and every message sent to it is accounted for.
 * It then closes stdin, which is Pi's request for an orderly exit.
 */
export interface RpcChildOptions {
	write(line: string): void;
	/** Close the child's stdin. Called at most once. */
	close(): void;
	/** Receives a sender while the child accepts messages, then `undefined`. */
	onSender(send: ((text: string) => void) | undefined): void;
}

export interface RpcChild {
	start(prompt: string): void;
	handleEvent(event: unknown): void;
	/** True once the agent settled and stdin was closed. */
	readonly completed: boolean;
	/** Why the first prompt was rejected, if it was. */
	readonly failure: string | undefined;
}

const DIALOGS = new Set(["select", "confirm", "input", "editor"]);

export function createRpcChild(options: RpcChildOptions): RpcChild {
	/** Request id → number of agent runs seen when it was sent. */
	const pending = new Map<string, number>();
	let nextId = 0;
	let runs = 0;
	let running = false;
	let closed = false;
	let completed = false;
	let failure: string | undefined;

	const write = (message: object): void => options.write(`${JSON.stringify(message)}\n`);
	const send = (text: string): void => {
		const id = `message-${nextId++}`;
		pending.set(id, runs);
		// "steer" queues during a run and starts one when idle, so a message that
		// crosses with the end of a run is never rejected.
		write({ id, type: "prompt", message: text, streamingBehavior: "steer" });
	};
	const closeWhenIdle = (): void => {
		if (closed || running || pending.size > 0) return;
		closed = true;
		completed = failure === undefined;
		options.onSender(undefined);
		options.close();
	};

	return {
		get completed() { return completed; },
		get failure() { return failure; },
		start(prompt) {
			send(prompt);
			options.onSender(send);
		},
		handleEvent(event) {
			if (typeof event !== "object" || event === null) return;
			const record = event as Record<string, any>;
			if (record.type === "agent_start") {
				runs++;
				running = true;
			} else if (record.type === "agent_settled") {
				running = false;
				closeWhenIdle();
			} else if (record.type === "response" && pending.has(record.id)) {
				const runsWhenSent = pending.get(record.id)!;
				pending.delete(record.id);
				if (record.success === false) {
					if (record.id === "message-0") failure = String(record.error ?? "The subagent rejected its task.");
				} else if (record.data?.disposition === "started" && runs === runsWhenSent) {
					// Accepted, but agent_start has not arrived yet.
					running = true;
				}
				closeWhenIdle();
			} else if (record.type === "extension_ui_request" && DIALOGS.has(record.method)) {
				// Nobody can answer a dialog here; leaving it open would hang the child.
				write({ type: "extension_ui_response", id: record.id, cancelled: true });
			}
		},
	};
}
