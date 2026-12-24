/**
 * One background subagent running as a full Pi in a hidden terminal.
 *
 * `pty-host.py` provides the terminal. `terminal-bridge.ts` runs inside the
 * child and exchanges JSON lines with this module on fd 4: the child reports the
 * events an RPC child would, and the parent sends prompts and screen commands.
 * This module moves bytes and messages. It does not decide when work is done.
 */
import { execFile, type ChildProcess } from "node:child_process";
import * as path from "node:path";
import type { Duplex, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { createLineReader, terminateChildProcess } from "../_shared/child-process.ts";

const EXT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PTY_HOST = path.join(EXT_DIR, "pty-host.py");
const PYTHON = "python3";
/** The child's end of the message channel. fd 3 belongs to child observation. */
export const BRIDGE_FD = 4;
const SIZE_FD = 5;
/** Written by the child after its last screen output, so the parent knows when to stop showing it. */
export const HIDDEN_MARKER = "\x1b]7777;pi-agent-hidden\x07";
const TAIL_CHARS = 4000;

export interface TerminalSize { rows: number; columns: number }

export type TerminalEvent = { type: string } & Record<string, any>;

let support: Promise<boolean> | undefined;
/** Whether this machine can host hidden terminals. Checked once. */
export function hiddenTerminalSupport(): Promise<boolean> {
	return support ??= process.platform === "win32"
		? Promise.resolve(false)
		: new Promise((resolve) => execFile(PYTHON, ["-c", "import pty, termios, fcntl"], { timeout: 5000 }, (error) => resolve(!error)));
}

export function hostedCommand(size: TerminalSize, command: readonly string[]): { command: string; args: string[] } {
	return { command: PYTHON, args: [PTY_HOST, String(size.rows), String(size.columns), ...command] };
}

export class AgentTerminal {
	/** On screen now. Owned by the terminal switch. */
	visible = false;
	/** The child loaded and accepts messages. */
	ready = false;
	/** The process has exited. */
	closed = false;
	readonly exited: Promise<number>;
	private readonly listeners = new Set<(event: TerminalEvent) => void>();
	private readonly channel: Duplex;
	private readonly sizes: Writable;
	private output: ((chunk: Buffer) => void) | undefined;
	private tail = "";
	private stderr = "";
	private closing: Promise<void> | undefined;

	constructor(private readonly process: ChildProcess) {
		this.channel = process.stdio[BRIDGE_FD] as Duplex;
		// Node types stdio as five streams at most.
		this.sizes = (process.stdio as unknown as Writable[])[SIZE_FD];
		const reader = createLineReader((line) => {
			let event: TerminalEvent;
			try { event = JSON.parse(line); } catch { return; }
			this.emit(event);
		});
		this.channel.on("data", (chunk: Buffer) => reader.push(chunk));
		process.stdout!.on("data", (chunk: Buffer) => {
			if (!this.ready) this.tail = (this.tail + chunk.toString()).slice(-TAIL_CHARS);
			this.output?.(chunk);
		});
		process.stderr!.on("data", (chunk: Buffer) => { this.stderr = (this.stderr + chunk.toString()).slice(-TAIL_CHARS); });
		// The process can exit between a check and a write; its exit is reported below.
		for (const stream of [this.channel, this.sizes, process.stdin!]) stream.on("error", () => undefined);
		this.exited = new Promise((resolve) => {
			const exit = (code: number) => {
				if (this.closed) return;
				reader.end();
				this.closed = true;
				resolve(code);
				this.emit({ type: "terminal_exit", code });
				this.listeners.clear();
			};
			process.on("close", (code) => exit(code ?? 1));
			process.on("error", (error) => { this.stderr += error.message; exit(1); });
		});
	}

	/** Events from the child, plus `terminal_hidden` and `terminal_exit` from this side. */
	subscribe(listener: (event: TerminalEvent) => void): () => void {
		this.listeners.add(listener);
		return () => { this.listeners.delete(listener); };
	}

	emit(event: TerminalEvent): void {
		if (event.type === "terminal_ready") this.ready = true;
		for (const listener of [...this.listeners]) listener(event);
	}

	/** Resolves false when the child exits before it is ready. */
	whenReady(): Promise<boolean> {
		if (this.ready || this.closed) return Promise.resolve(!this.closed);
		return new Promise((resolve) => {
			const stop = this.subscribe((event) => {
				if (event.type !== "terminal_ready" && event.type !== "terminal_exit") return;
				stop();
				resolve(event.type === "terminal_ready");
			});
		});
	}

	post(message: object): void {
		if (!this.closed && this.channel.writable) this.channel.write(`${JSON.stringify(message)}\n`);
	}

	input(data: string | Buffer): void {
		if (!this.closed && this.process.stdin!.writable) this.process.stdin!.write(data);
	}

	resize(size: TerminalSize): void {
		if (!this.closed && this.sizes.writable) this.sizes.write(`${size.rows} ${size.columns}\n`);
	}

	/** Receive raw screen output until replaced. Hidden output is discarded. */
	show(output: ((chunk: Buffer) => void) | undefined): void {
		this.output = output;
	}

	/** Why the child exited, as far as its output tells. */
	exitDetail(): string {
		return (this.stderr.trim() || (this.ready ? "" : readable(this.tail))).slice(-1000);
	}

	/** Asked to exit, whether or not it has. */
	get ending(): boolean {
		return this.closed || this.closing !== undefined;
	}

	close(): Promise<void> {
		// SIGTERM reaches Pi through the host, so it also stops the commands it started.
		return this.closing ??= this.closed
			? Promise.resolve()
			: terminateChildProcess(this.process, { graceMs: 3000, killWaitMs: 1000, group: true });
	}
}

function readable(output: string): string {
	return output
		.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[P_][^\x1b]*\x1b\\|\x1b\[[0-?]*[ -/]*[@-~]|\x1b./g, "")
		.replace(/[^\S\n]*\r?\n\s*/g, "\n")
		.replace(/[\x00-\x09\x0b-\x1f]/g, "")
		.trim();
}
