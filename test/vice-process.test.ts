import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MonitorClient } from "../src/vice/monitor-client.js";
import {
    prepareViceExecutable,
    ViceProcessManager,
    type ViceExecutableResolver,
    type ViceSpawn,
} from "../src/vice/vice-process.js";

const prepare = async (executable: string) => ({ executable, args: [] });

function fakeChild(pid = 1234): ChildProcess {
    const child = new EventEmitter() as ChildProcess;
    Object.assign(child, {
        pid,
        exitCode: null,
        signalCode: null,
        kill: vi.fn(() => {
            queueMicrotask(() => {
                Object.assign(child, { signalCode: "SIGTERM" });
                child.emit("exit", null, "SIGTERM");
            });
            return true;
        }),
    });
    return child;
}

describe("VICE process manager", () => {
    it("launches the selected emulator with the documented text monitor options", async () => {
        const monitor = new MonitorClient({ host: "127.0.0.1", port: 6510 });
        const child = fakeChild();
        const spawn: ViceSpawn = vi.fn((_executable, _args, _options) => child) as unknown as ViceSpawn;
        const resolver: ViceExecutableResolver = vi.fn(async () => "/opt/vice/bin/x64sc");
        const processes = new ViceProcessManager(monitor, spawn, resolver, prepare);

        const status = await processes.launch({
            machine: "x64sc",
            program: "/tmp/test.prg",
            workingDirectory: "/tmp",
            connect: false,
            warp: true,
        });

        expect(spawn).toHaveBeenCalledWith(
            "/opt/vice/bin/x64sc",
            [
                "-remotemonitoraddress",
                "ip4://127.0.0.1:6510",
                "-remotemonitor",
                "-warp",
                "-chdir",
                "/tmp",
                "-autostart",
                "/tmp/test.prg",
            ],
            { cwd: "/tmp", stdio: "ignore", detached: false },
        );
        expect(status).toMatchObject({
            running: true,
            pid: 1234,
            executable: "/opt/vice/bin/x64sc",
            machine: "x64sc",
            program: "/tmp/test.prg",
            host: "127.0.0.1",
            port: 6510,
            monitorConnected: false,
        });
    });

    it("uses VICE_EXECUTABLE or a custom executable and rejects launch while running", async () => {
        const oldExecutable = process.env.VICE_EXECUTABLE;
        process.env.VICE_EXECUTABLE = "/opt/vice/x64sc";
        try {
            const monitor = new MonitorClient();
            const child = fakeChild();
            const spawn: ViceSpawn = vi.fn(() => child);
            const resolver: ViceExecutableResolver = vi.fn(async () => "/opt/vice/x64sc");
            const processes = new ViceProcessManager(monitor, spawn, resolver, prepare);

            await processes.launch({ connect: false });
            await expect(processes.launch({ connect: false })).rejects.toThrow("already running");
            expect(spawn).toHaveBeenCalledTimes(1);
        } finally {
            if (oldExecutable === undefined) {
                delete process.env.VICE_EXECUTABLE;
            } else {
                process.env.VICE_EXECUTABLE = oldExecutable;
            }
        }
    });

    it("terminates the owned process without resuming", async () => {
        const monitor = new MonitorClient();
        const child = fakeChild();
        const processes = new ViceProcessManager(
            monitor,
            (() => child) as ViceSpawn,
            (async () => "/opt/vice/bin/x64sc") as ViceExecutableResolver,
            prepare,
        );

        await processes.launch({ connect: false });
        const status = await processes.stop();

        expect(child.kill).toHaveBeenCalledWith("SIGTERM");
        expect(status.running).toBe(false);
    });

    it("resolves a macOS distribution launcher to the bundled executable", async () => {
        const directory = await mkdtemp(join(tmpdir(), "vice-process-test-"));
        try {
            const launcher = join(directory, "bin", "x64sc");
            const resources = join(directory, "VICE.app", "Contents", "Resources");
            const binary = join(resources, "bin", "x64sc");
            await mkdir(join(directory, "bin"), { recursive: true });
            await mkdir(join(resources, "bin"), { recursive: true });
            await writeFile(launcher, "#!/bin/sh\n");
            await writeFile(binary, "binary");
            await chmod(binary, 0o755);
            const result = await prepareViceExecutable(launcher, "x64sc", "darwin");
            expect(result.executable).toBe(binary);
            expect(result.args).toEqual(["-directory", join(resources, "share", "vice")]);
            expect(result.env?.GTK_PATH).toBe(resources);
            await expect(prepareViceExecutable(launcher, "x64sc", "linux")).rejects.toThrow("launcher script");
        } finally {
            await rm(directory, { recursive: true });
        }
    });
});
