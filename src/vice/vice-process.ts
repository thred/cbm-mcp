import { spawn, type ChildProcess } from "node:child_process";
import { access, open, readdir } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, delimiter, dirname, join, resolve } from "node:path";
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
    options: { cwd?: string; stdio: "ignore"; detached: false; env?: NodeJS.ProcessEnv },
) => ChildProcess;

export type ViceExecutableResolver = (machine: ViceMachine, explicitExecutable?: string) => Promise<string>;

export interface ViceLaunchExecutable {
    executable: string;
    args: string[];
    env?: NodeJS.ProcessEnv;
}

export async function prepareViceExecutable(
    executable: string,
    machine: ViceMachine,
    platform: NodeJS.Platform = process.platform,
): Promise<ViceLaunchExecutable> {
    const file = await open(executable, "r");
    const header = Buffer.alloc(2);
    try {
        await file.read(header, 0, header.length, 0);
    } finally {
        await file.close();
    }

    let binary = executable;
    if (header.toString() === "#!") {
        const bundleBinary = resolve(dirname(executable), "..", "VICE.app", "Contents", "Resources", "bin", machine);
        if (platform !== "darwin" || basename(executable) !== machine || !(await firstExecutable([bundleBinary]))) {
            throw new Error(
                `VICE executable "${executable}" is a launcher script. Select the actual VICE executable so its process can be tracked and stopped.`,
            );
        }
        binary = bundleBinary;
    }

    const bin = dirname(binary);
    const resources = dirname(bin);
    if (
        platform !== "darwin" ||
        basename(bin) !== "bin" ||
        basename(resources) !== "Resources" ||
        basename(dirname(resources)) !== "Contents" ||
        basename(dirname(dirname(resources))) !== "VICE.app"
    ) {
        return { executable: binary, args: [] };
    }
    return {
        executable: binary,
        args: ["-directory", join(resources, "share", "vice")],
        env: {
            ...process.env,
            XDG_CONFIG_DIRS: join(resources, "etc", "xdg"),
            XDG_DATA_DIRS: join(resources, "share"),
            GTK_DATA_PREFIX: resources,
            GTK_EXE_PREFIX: resources,
            GTK_PATH: resources,
            GDK_PIXBUF_MODULE_FILE: join(resources, "lib", "gdk-pixbuf-2.0", "2.10.0", "loaders.cache"),
            GTK_IM_MODULE_FILE: join(resources, "lib", "gtk-3.0", "3.0.0", "immodules.cache"),
        },
    };
}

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
                ...(options.env === undefined ? {} : { env: options.env }),
            }),
        private readonly executableResolver: ViceExecutableResolver = resolveViceExecutable,
        private readonly prepareExecutable: typeof prepareViceExecutable = prepareViceExecutable,
    ) {
        this.spawnVice = spawnVice;
    }

    async launch(options: ViceLaunchOptions = {}): Promise<ViceProcessStatus> {
        if (this.running) {
            throw new Error("A VICE process launched by this MCP session is already running.");
        }

        const machine = options.machine ?? "x64sc";
        const resolvedExecutable = await this.executableResolver(machine, options.executable);
        this.validateHostArgument("executable", resolvedExecutable);
        const prepared = await this.prepareExecutable(resolvedExecutable, machine);
        const executable = prepared.executable;
        this.validateWorkingDirectory(options.workingDirectory);
        if (options.program !== undefined) {
            this.validateHostArgument("program", options.program);
        }

        const args = [
            ...prepared.args,
            "-remotemonitoraddress",
            `ip4://${this.monitor.host}:${this.monitor.port}`,
            "-remotemonitor",
        ];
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
                ...(prepared.env === undefined ? {} : { env: prepared.env }),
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
        await this.monitor.disconnect();
        const child = this.child;
        if (child && this.running) {
            await new Promise<void>((resolve, reject) => {
                const timer = setTimeout(() => {
                    child.off("exit", onExit);
                    reject(new Error(`VICE process ${child.pid} did not exit after SIGTERM.`));
                }, 5000);
                const onExit = () => {
                    clearTimeout(timer);
                    resolve();
                };
                child.once("exit", onExit);
                if (!child.kill("SIGTERM")) {
                    clearTimeout(timer);
                    child.off("exit", onExit);
                    reject(new Error(`Failed to send SIGTERM to VICE process ${child.pid}.`));
                }
            });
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
}
