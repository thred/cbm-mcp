import { spawn, type ChildProcess } from "node:child_process";
import { createConnection } from "node:net";
import { access, readdir } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { homedir } from "node:os";
import type { MonitorClient } from "./monitor-client.js";

export type ViceMachine = "x64sc" | "x64" | "x128" | "xvic" | "xpet" | "xplus4" | "xscpu64";

export interface ViceLaunchOptions {
    machine?: ViceMachine;
    executable?: string;
    program?: string;
    workingDirectory?: string;
    connect?: boolean;
    warp?: boolean;
}

export interface ViceProcessStatus {
    running: boolean;
    pid: number | null;
    launchError: string | null;
    executable: string | null;
    machine: ViceMachine | null;
    program: string | null;
    host: string;
    port: number;
    monitorConnected: boolean;
    exitCode: number | null;
    signal: NodeJS.Signals | null;
}

export type ViceSpawn = (
    executable: string,
    args: readonly string[],
    options: { cwd?: string; stdio: "ignore"; detached: false },
) => ChildProcess;

export type ViceExecutableResolver = (machine: ViceMachine, explicitExecutable?: string) => Promise<string>;

async function firstExecutable(candidates: readonly string[]): Promise<string | undefined> {
    for (const candidate of candidates) {
        if (!candidate) {
            continue;
        }
        try {
            await access(candidate, constants.X_OK);
            return resolve(candidate);
        } catch {
            // Try the next candidate.
        }
    }
    return undefined;
}

async function viceDirectories(directory: string, machine: ViceMachine): Promise<string[]> {
    const candidates: string[] = [];
    try {
        const entries = await readdir(directory, { withFileTypes: true });
        for (const entry of entries) {
            if (entry.isDirectory() && /^vice/i.test(entry.name)) {
                candidates.push(
                    join(
                        directory,
                        entry.name,
                        "Contents",
                        "Resources",
                        "bin",
                        process.platform === "win32" ? `${machine}.exe` : machine,
                    ),
                );
                candidates.push(join(directory, entry.name, "Contents", "MacOS", machine));
                candidates.push(
                    join(directory, entry.name, "bin", process.platform === "win32" ? `${machine}.exe` : machine),
                );
            }
        }
    } catch {
        // The directory is optional.
    }
    return candidates;
}

export async function resolveViceExecutable(machine: ViceMachine, explicitExecutable?: string): Promise<string> {
    const explicit = explicitExecutable?.trim() || process.env.VICE_EXECUTABLE?.trim();
    const name = process.platform === "win32" ? `${machine}.exe` : machine;
    const candidates: string[] = [];

    if (explicit) {
        if (explicit.includes("/") || explicit.includes("\\") || /^[A-Za-z]:/.test(explicit)) {
            const resolved = await firstExecutable([explicit]);
            if (!resolved) {
                throw new Error(
                    `VICE executable not found at "${explicit}". Set executable, VICE_EXECUTABLE, or add VICE to PATH.`,
                );
            }
            return resolved;
        }
        candidates.push(...(process.env.PATH ?? "").split(delimiter).map((directory) => join(directory, explicit)));
        const foundByName = await firstExecutable(candidates);
        if (foundByName) {
            return foundByName;
        }
        throw new Error(
            `VICE executable "${explicit}" was not found in PATH. Set executable or VICE_EXECUTABLE to the correct VICE binary.`,
        );
    }

    const pathCandidates = (process.env.PATH ?? "").split(delimiter).map((directory) => join(directory, name));
    candidates.push(...pathCandidates);

    const viceHome = process.env.VICE_HOME?.trim();
    if (viceHome) {
        candidates.push(join(viceHome, "bin", name));
        candidates.push(join(viceHome, name));
    }

    if (process.platform === "darwin") {
        for (const directory of ["/Applications", join(homedir(), "Applications")]) {
            candidates.push(...(await viceDirectories(directory, machine)));
            candidates.push(join(directory, "VICE.app", "Contents", "MacOS", name));
        }
        candidates.push(join("/opt", "homebrew", "bin", name));
    } else if (process.platform === "linux") {
        candidates.push(
            join("/usr", "bin", name),
            join("/usr", "local", "bin", name),
            join("/snap", "bin", name),
            join("/opt", "vice", "bin", name),
            join(homedir(), ".local", "bin", name),
        );
    } else if (process.platform === "win32") {
        for (const directory of [
            process.env.ProgramFiles,
            process.env["ProgramFiles(x86)"],
            process.env.LOCALAPPDATA,
        ]) {
            if (directory) {
                candidates.push(join(directory, "VICE", "bin", name));
                candidates.push(join(directory, "VICE", name));
                candidates.push(...(await viceDirectories(directory, machine)));
            }
        }
    }

    const resolved = await firstExecutable(candidates);
    if (resolved) {
        return resolved;
    }
    throw new Error(
        `VICE executable "${machine}" was not found in PATH, VICE_HOME, or standard ${process.platform} locations. Provide the executable argument or set VICE_EXECUTABLE to the correct VICE binary.`,
    );
}

export class ViceProcessManager {
    private child?: ChildProcess;
    private executable: string | null = null;
    private machine: ViceMachine | null = null;
    private program: string | null = null;
    private launchError: string | null = null;
    private readonly spawnVice: ViceSpawn;

    constructor(
        private readonly monitor: MonitorClient,
        spawnVice: ViceSpawn = (executable, args, options) =>
            spawn(executable, [...args], {
                cwd: options.cwd,
                stdio: options.stdio,
                detached: options.detached,
            }),
        private readonly executableResolver: ViceExecutableResolver = resolveViceExecutable,
    ) {
        this.spawnVice = spawnVice;
    }

    async launch(options: ViceLaunchOptions = {}): Promise<ViceProcessStatus> {
        if (this.running) {
            throw new Error("A VICE process launched by this MCP session is already running.");
        }

        const machine = options.machine ?? "x64sc";
        const executable = await this.executableResolver(machine, options.executable);
        this.validateHostArgument("executable", executable);
        this.validateWorkingDirectory(options.workingDirectory);
        if (options.program !== undefined) {
            this.validateHostArgument("program", options.program);
        }

        const args = ["-remotemonitor", "-remotemonitoraddress", `ip4://${this.monitor.host}:${this.monitor.port}`];
        if (options.warp) {
            args.push("-warp");
        }
        if (options.workingDirectory !== undefined) {
            args.push("-chdir", options.workingDirectory);
        }
        if (options.program !== undefined) {
            args.push("-autostart", options.program);
        }

        let child: ChildProcess;
        try {
            child = this.spawnVice(executable, args, {
                ...(options.workingDirectory === undefined ? {} : { cwd: options.workingDirectory }),
                stdio: "ignore",
                detached: false,
            });
        } catch (error) {
            throw new Error(`Failed to start VICE: ${error instanceof Error ? error.message : String(error)}`);
        }

        this.child = child;
        this.executable = executable;
        this.machine = machine;
        this.program = options.program ?? null;
        this.launchError = null;
        child.once("error", (error) => {
            this.launchError = error instanceof Error ? error.message : String(error);
        });
        const connect = options.connect ?? true;
        if (connect) {
            await this.waitForMonitor();
            await this.monitor.connect();
        }

        return this.status();
    }

    status(): ViceProcessStatus {
        const child = this.child;
        return {
            running: this.running,
            pid: child?.pid ?? null,
            launchError: this.launchError,
            executable: this.executable,
            machine: this.machine,
            program: this.program,
            host: this.monitor.host,
            port: this.monitor.port,
            monitorConnected: this.monitor.connected,
            exitCode: child?.exitCode ?? null,
            signal: child?.signalCode ?? null,
        };
    }

    async stop(): Promise<ViceProcessStatus> {
        if (this.monitor.connected) {
            await this.monitor.disconnect();
        }
        const child = this.child;
        if (child && this.running) {
            child.kill("SIGTERM");
        }
        return this.status();
    }

    private get running(): boolean {
        const child = this.child;
        return !!child && typeof child.pid === "number" && child.exitCode === null && child.signalCode === null;
    }

    private validateHostArgument(name: string, value: string): void {
        if (!value || value.length > 4096 || /[\r\n\0]/.test(value)) {
            throw new Error(`${name} must be a nonempty single-line host path or value.`);
        }
    }

    private validateWorkingDirectory(value: string | undefined): void {
        if (value !== undefined) {
            this.validateHostArgument("workingDirectory", value);
        }
    }

    private async waitForMonitor(timeoutMs = 30000): Promise<void> {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            if (!this.running) {
                throw new Error("VICE exited before the remote text monitor became available.");
            }
            if (await this.canConnect()) {
                return;
            }
            await new Promise((resolve) => setTimeout(resolve, 200));
        }
        throw new Error(
            `Timed out after ${timeoutMs} ms waiting for the VICE text monitor at ${this.monitor.host}:${this.monitor.port}.`,
        );
    }

    private canConnect(): Promise<boolean> {
        return new Promise((resolve) => {
            const socket = createConnection({ host: this.monitor.host, port: this.monitor.port });
            const finish = (connected: boolean) => {
                socket.removeAllListeners();
                socket.destroy();
                resolve(connected);
            };
            socket.setTimeout(500);
            socket.once("connect", () => finish(true));
            socket.once("timeout", () => finish(false));
            socket.once("error", () => finish(false));
        });
    }
}
