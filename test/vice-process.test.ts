import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { MonitorClient } from "../src/vice/monitor-client.js";
import { ViceProcessManager, type ViceExecutableResolver, type ViceSpawn } from "../src/vice/vice-process.js";

function fakeChild(pid = 1234): ChildProcess {
    const child = new EventEmitter() as ChildProcess;
    Object.assign(child, {
        pid,
        exitCode: null,
        signalCode: null,
        kill: vi.fn(() => true),
    });
    return child;
}

describe("VICE process manager", () => {
    it("launches the selected emulator with the documented text monitor options", async () => {
        const monitor = new MonitorClient({ host: "127.0.0.1", port: 6510 });
        const child = fakeChild();
        const spawn: ViceSpawn = vi.fn((_executable, _args, _options) => child) as unknown as ViceSpawn;
        const resolver: ViceExecutableResolver = vi.fn(async () => "/opt/vice/bin/x64sc");
        const processes = new ViceProcessManager(monitor, spawn, resolver);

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
            const processes = new ViceProcessManager(monitor, spawn, resolver);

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
        );

        await processes.launch({ connect: false });
        const status = await processes.stop();

        expect(child.kill).toHaveBeenCalledWith("SIGTERM");
        expect(status.running).toBe(true);
    });
});
