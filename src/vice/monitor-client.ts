import { Socket } from "node:net";

/** Connection settings for VICE's text remote monitor, not its binary monitor. */
export interface MonitorOptions {
    host?: string;
    port?: number;
    timeoutMs?: number;
}

interface PendingReply {
    resolve: (reply: string) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
    requireOutput: boolean;
    assembly?: boolean;
}

export interface MonitorExclusiveSession {
    execute(command: string): Promise<string>;
    resume(): Promise<void>;
    resumeAndWait(timeoutMs: number): Promise<string>;
    synchronize(): Promise<void>;
    readonly connected: boolean;
}

const PROMPT = /(?:^|\r?\n)\((?:C|8|9|10|11):\$[0-9a-f]{4,8}\) ?/i;
const MAX_REPLY_BYTES = 1024 * 1024;

export class MonitorTimeoutError extends Error {
    constructor(
        message: string,
        readonly partialReply: string,
    ) {
        super(message);
    }
}

/**
 * Owns one TCP session. Operations are serialized because text monitor replies
 * have no request IDs. A failed request destroys the session so late bytes can
 * never be attributed to the next request. No output is written to stdout.
 */
export class MonitorClient {
    readonly host: string;
    readonly port: number;

    private readonly timeoutMs: number;

    private socket?: Socket;
    private ready = false;
    private buffer = "";
    private pending?: PendingReply;
    private queue: Promise<unknown> = Promise.resolve();
    private failure?: { phase: "connection" | "command"; message: string; time: string };

    constructor(options: MonitorOptions = {}) {
        this.host = options.host ?? "127.0.0.1";
        this.port = options.port ?? 6510;
        this.timeoutMs = options.timeoutMs ?? 5000;

        if (!this.host.trim()) {
            throw new Error("Monitor host must not be empty.");
        }

        if (!Number.isInteger(this.port) || this.port < 1 || this.port > 65535) {
            throw new Error("Monitor port must be an integer from 1 to 65535.");
        }

        if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 2147483647) {
            throw new Error("Monitor timeout must be an integer from 1 to 2147483647 milliseconds.");
        }
    }

    get connected(): boolean {
        return this.ready && !!this.socket && !this.socket.destroyed;
    }

    get lastFailure(): { phase: "connection" | "command"; message: string; time: string } | undefined {
        return this.failure;
    }

    /** Establish a session and consume VICE's initial prompt and register reply. */
    connect(timeoutMs = 30000): Promise<void> {
        if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) {
            return Promise.reject(new Error("Monitor connection timeout must be an integer from 1 to 2147483647 ms."));
        }
        return this.enqueue(() => this.open(timeoutMs));
    }

    /** Close the socket only; this does not send quit or resume the emulator. */
    disconnect(): Promise<void> {
        return this.enqueue(async () => this.fail(new Error("Monitor disconnected.")));
    }

    /** Execute one prompt-returning command. Callers must construct safe commands. */
    execute(command: string, timeoutMs?: number, inspectUntilTimeout = false): Promise<string> {
        if (!command.trim() || /[\r\n\0]/.test(command)) {
            return Promise.reject(new Error("Expected one nonempty monitor command without line breaks or NUL bytes."));
        }
        if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647)) {
            return Promise.reject(new Error("Monitor command timeout must be an integer from 1 to 2147483647 ms."));
        }

        return this.enqueue(async () => {
            await this.open();
            try {
                return await this.request(command, timeoutMs, inspectUntilTimeout);
            } catch (error) {
                if (!(error instanceof MonitorTimeoutError) || !inspectUntilTimeout) {
                    throw error;
                }
                const match = /(?:^|\n)\s*UNTIL:\s*(\d+)\b/i.exec(error.partialReply);
                const id = match?.[1];
                let checkpoints: string;
                try {
                    await this.open();
                    checkpoints = await this.request("break");
                    if (!/(?:^|\n)\s*(?:UNTIL|BREAK|WATCH|TRACE):\s*\d+\b|No breakpoints are set/i.test(checkpoints)) {
                        throw new Error(`Unrecognized checkpoint list: ${checkpoints}`);
                    }
                } catch (inspectionError) {
                    throw new Error(
                        `${error.message} Temporary breakpoint${id ? ` #${id}` : ""} status is unknown: inspection failed: ` +
                            `${inspectionError instanceof Error ? inspectionError.message : String(inspectionError)}.`,
                    );
                }
                if (!id) {
                    throw new Error(
                        `${error.message} Temporary breakpoint status is unknown: VICE did not report its ID. ` +
                            "VICE was paused to inspect checkpoints.",
                    );
                }
                const remains = new RegExp(`(?:^|\\n)\\s*UNTIL:\\s*${id}\\b`, "i").test(checkpoints);
                throw new Error(
                    `${error.message} Temporary breakpoint #${id} ${remains ? "remains" : "does not remain"}. ` +
                        "VICE was paused to inspect checkpoints.",
                );
            }
        });
    }

    /** Serialize a multi-command inspection against all other monitor operations. */
    withExclusiveSession<T>(operation: (session: MonitorExclusiveSession) => Promise<T>): Promise<T> {
        return this.enqueue(async () => {
            let active = true;
            let busy = false;
            let opened = false;
            const isConnected = () => this.connected;
            const run = async <R>(action: () => Promise<R>): Promise<R> => {
                if (!active || busy) {
                    throw new Error("Monitor inspection session is closed or busy.");
                }
                busy = true;
                try {
                    return await action();
                } finally {
                    busy = false;
                }
            };
            try {
                return await operation({
                    get connected() {
                        return active && isConnected();
                    },
                    execute: (command) => {
                        return run(async () => {
                            if (!command.trim() || /[\r\n\0]/.test(command)) {
                                throw new Error(
                                    "Expected one nonempty monitor command without line breaks or NUL bytes.",
                                );
                            }
                            if (opened && !this.connected) {
                                throw new Error(
                                    "Monitor disconnected during inspection; VICE execution state is unknown.",
                                );
                            }
                            await this.open();
                            opened = true;
                            return this.request(command);
                        });
                    },
                    resume: () => {
                        return run(async () => {
                            if (!this.connected) {
                                throw new Error("Monitor is disconnected; VICE execution state is unknown.");
                            }
                            await this.sendConnected("exit");
                        });
                    },
                    resumeAndWait: (timeoutMs) => {
                        return run(async () => {
                            if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) {
                                throw new Error("Monitor wait timeout must be an integer from 1 to 2147483647 ms.");
                            }
                            if (opened && !this.connected) {
                                throw new Error(
                                    "Monitor disconnected during inspection; VICE execution state is unknown.",
                                );
                            }
                            await this.open();
                            opened = true;
                            const reply = this.waitForReply(false, timeoutMs, true);
                            this.ready = false;
                            this.socket!.write("exit\n");
                            const output = await reply;
                            this.ready = true;
                            return output;
                        });
                    },
                    synchronize: () => {
                        return run(async () => {
                            await this.open();
                            opened = true;
                        });
                    },
                });
            } finally {
                active = false;
            }
        });
    }

    /** VICE's exit command resumes execution without a reply prompt. */
    resume(): Promise<void> {
        return this.send("exit");
    }

    /** Send a command that may leave the monitor; acknowledgment is TCP delivery only. */
    send(command: string): Promise<void> {
        if (!command.trim() || /[\r\n\0]/.test(command)) {
            return Promise.reject(new Error("Expected one nonempty monitor command without line breaks or NUL bytes."));
        }

        return this.enqueue(async () => {
            await this.open();
            await this.sendConnected(command);
        });
    }

    private async sendConnected(command: string): Promise<void> {
        const socket = this.socket!;
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                const error = new Error("Timed out sending command to VICE.");
                this.fail(error, true);
                reject(error);
            }, this.timeoutMs);
            socket.write(`${command}\n`, (error) => {
                clearTimeout(timer);
                if (error) {
                    this.fail(error, true);
                    reject(error);
                } else {
                    resolve();
                }
            });
        });
        this.ready = false;
        this.buffer = "";
    }

    /** Assemble one instruction and terminate VICE's interactive assembly mode atomically. */
    assemble(command: string): Promise<string> {
        if (!/^a\s/i.test(command) || /[\r\n\0]/.test(command)) {
            return Promise.reject(new Error("Expected a single-line assembly command."));
        }

        return this.enqueue(async () => {
            await this.open();
            const reply = this.waitForReply(false);
            this.pending!.assembly = true;
            this.socket!.write(`${command}\n`);
            return reply;
        });
    }

    private enqueue<Result>(operation: () => Promise<Result>): Promise<Result> {
        const result = this.queue.then(operation);
        this.queue = result.catch(() => undefined);
        return result;
    }

    private async open(timeoutMs = 30000): Promise<void> {
        if (this.connected) {
            return;
        }

        const deadline = Date.now() + timeoutMs;
        let lastError: Error | undefined;
        while (Date.now() < deadline) {
            try {
                await this.openOnce();
                this.ready = true;
                this.failure = undefined;
                return;
            } catch (error) {
                lastError = error instanceof Error ? error : new Error(String(error));
                const remaining = deadline - Date.now();
                if (remaining > 0) {
                    await new Promise((resolve) => setTimeout(resolve, Math.min(100, remaining)));
                }
            }
        }
        throw lastError ?? new Error(`Timed out connecting to the VICE monitor at ${this.host}:${this.port}.`);
    }

    private async openOnce(): Promise<void> {
        if (this.socket && !this.socket.destroyed) {
            this.buffer = "";
            const handshake = this.waitForReply(true);
            this.socket.write("registers\n");
            await handshake;
            return;
        }
        const socket = new Socket();
        this.socket = socket;
        this.buffer = "";
        socket.setEncoding("utf8");
        socket.setNoDelay(true);
        socket.on("data", (chunk: string) => {
            if (this.socket === socket) {
                this.receive(chunk);
            }
        });
        socket.on("error", (error) => {
            if (this.socket === socket) {
                this.fail(error, true);
            }
        });
        socket.on("close", () => {
            if (this.socket === socket) {
                this.fail(new Error("VICE closed the monitor connection."), true);
            }
        });
        const handshake = this.waitForReply(true);
        socket.connect({ host: this.host, port: this.port }, () => socket.write("registers\n"));
        await handshake;
    }

    private request(command: string, timeoutMs?: number, preserveOnTimeout = false): Promise<string> {
        const reply = this.waitForReply(false, timeoutMs, preserveOnTimeout);
        this.socket!.write(`${command}\n`);
        return reply;
    }

    private waitForReply(
        requireOutput: boolean,
        timeoutMs = this.timeoutMs,
        preserveOnTimeout = false,
    ): Promise<string> {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                const phase = requireOutput ? "connection handshake" : "command";
                const error = new MonitorTimeoutError(
                    `VICE monitor ${phase} timed out after ${timeoutMs} ms (${this.host}:${this.port}). ` +
                        (requireOutput
                            ? "Check for another client or a stale VICE monitor session."
                            : "The command may have executed; do not blindly retry state-changing operations."),
                    this.buffer,
                );
                if (preserveOnTimeout) {
                    this.pending = undefined;
                    this.ready = false;
                    this.failure = { phase: "command", message: error.message, time: new Date().toISOString() };
                    reject(error);
                } else {
                    this.fail(error, true);
                }
            }, timeoutMs);
            this.pending = { resolve, reject, timer, requireOutput };
        });
    }

    private receive(chunk: string): void {
        this.buffer += chunk;
        if (Buffer.byteLength(this.buffer) > MAX_REPLY_BYTES) {
            this.fail(new Error("VICE monitor reply exceeded the 1 MiB limit."), true);
            return;
        }

        if (this.pending?.assembly && /(?:^|\r?\n)\.?(?:C|8|9|10|11):\$?[0-9a-f]{4,8}[ \t]*$/i.test(this.buffer)) {
            this.pending.assembly = false;
            this.socket!.write("\n");
        }

        let match: RegExpExecArray | null;
        while ((match = PROMPT.exec(this.buffer))) {
            const reply = this.buffer.slice(0, match.index).trim();
            this.buffer = this.buffer.slice(match.index + match[0].length).trimStart();
            const pending = this.pending;
            if (!pending || (pending.requireOutput && !reply)) {
                continue;
            }

            clearTimeout(pending.timer);
            this.pending = undefined;
            pending.resolve(reply);
        }
    }

    private fail(error: Error, record = false): void {
        if (record) {
            this.failure = {
                phase: this.ready ? "command" : "connection",
                message: error.message,
                time: new Date().toISOString(),
            };
        }
        const socket = this.socket;
        this.socket = undefined;
        this.ready = false;
        this.buffer = "";
        const pending = this.pending;
        this.pending = undefined;
        if (pending) {
            clearTimeout(pending.timer);
            pending.reject(error);
        }

        socket?.destroy();
    }
}
