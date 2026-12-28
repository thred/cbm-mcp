import { createServer, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { MonitorClient } from "../src/vice/monitor-client.js";

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((close) => close()));
});

async function monitor(onCommand: (command: string, socket: Socket) => void, timeoutMs = 500) {
    const sockets = new Set<Socket>();
    const commands: string[] = [];
    const server = createServer((socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
        let buffer = "";
        let first = true;
        socket.on("data", (chunk) => {
            buffer += chunk.toString();
            let newline: number;
            while ((newline = buffer.indexOf("\n")) >= 0) {
                const command = buffer.slice(0, newline);
                buffer = buffer.slice(newline + 1);
                commands.push(command);
                if (first) {
                    first = false;
                    socket.write("(C:$e5cf) \nregister data\n(C:$e5cf) ");
                } else {
                    onCommand(command, socket);
                }
            }
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address.");
    const client = new MonitorClient({ port: address.port, timeoutMs });
    cleanup.push(async () => {
        await client.disconnect();
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    });
    return { client, commands };
}

describe("MonitorClient", () => {
    it("retries the TCP connection until a paused VICE monitor becomes available", async () => {
        const server = createServer((socket) => {
            socket.once("data", () => {
                socket.write("register data\n(C:$1234) ");
            });
        });
        const port = await new Promise<number>((resolve, reject) => {
            const probe = createServer();
            probe.listen(0, "127.0.0.1", () => {
                const address = probe.address();
                if (!address || typeof address === "string") {
                    probe.close();
                    reject(new Error("Expected TCP address."));
                    return;
                }
                const reservedPort = address.port;
                probe.close((error) => {
                    if (error) reject(error);
                    else resolve(reservedPort);
                });
            });
        });
        const client = new MonitorClient({ port, timeoutMs: 500 });
        setTimeout(() => {
            server.listen(port, "127.0.0.1");
        }, 100);
        cleanup.push(async () => {
            await client.disconnect();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        });

        await client.connect(1000);
        expect(client.connected).toBe(true);
    });

    it("does not reconnect after an exclusive session loses its connection", async () => {
        const { client, commands } = await monitor((command, socket) => {
            if (command === "close") socket.destroy();
            else socket.write("ok\n(C:$1234) ");
        });
        await client.withExclusiveSession(async (session) => {
            expect(await session.execute("first")).toBe("ok");
            await expect(session.execute("close")).rejects.toThrow("closed");
            await expect(session.execute("later")).rejects.toThrow("disconnected during inspection");
        });
        expect(commands).toEqual(["registers", "first", "close"]);
    });

    it("serializes an exclusive multi-command session and rejects use after it ends", async () => {
        const { client, commands } = await monitor((command, socket) => {
            setImmediate(() => socket.write(`${command}\n(C:$1234) `));
        });
        let finished: (() => void) | undefined;
        const gate = new Promise<void>((resolve) => {
            finished = resolve;
        });
        let started: (() => void) | undefined;
        const ready = new Promise<void>((resolve) => {
            started = resolve;
        });
        let expired: (() => Promise<string>) | undefined;
        const session = client.withExclusiveSession(async (exclusive) => {
            expired = () => exclusive.execute("late");
            expect(await exclusive.execute("first")).toBe("first");
            started?.();
            await gate;
            expect(await exclusive.execute("second")).toBe("second");
        });
        await ready;
        const queued = client.execute("outside");
        finished?.();
        await session;
        expect(await queued).toBe("outside");
        expect(commands).toEqual(["registers", "first", "second", "outside"]);
        await expect(expired?.()).rejects.toThrow();
    });

    it("consumes the greeting and assembles fragmented replies and drive prompts", async () => {
        const { client } = await monitor((_command, socket) => {
            socket.write("first\r\nsecond\r\n(8:$");
            setImmediate(() => socket.write("1234) "));
        });
        expect(await client.execute("registers")).toBe("first\r\nsecond");
        expect(client.connected).toBe(true);
    });

    it("serializes concurrent commands and accepts empty replies", async () => {
        const { client, commands } = await monitor((command, socket) => {
            setImmediate(() => socket.write(`${command === "step" ? "" : `${command}\n`}(C:$1234) `));
        });
        expect(await Promise.all([client.execute("step"), client.execute("registers")])).toEqual(["", "registers"]);
        expect(commands).toEqual(["registers", "step", "registers"]);
    });

    it("keeps consecutive reads aligned without sending extra lines", async () => {
        const { client, commands } = await monitor((command, socket) => {
            socket.write(`${command}\n(C:$1234) `);
        });
        for (const command of ["registers", "screen", "d $f13e $f15d", "registers"]) {
            expect(await client.execute(command)).toBe(command);
        }
        expect(commands).toEqual(["registers", "registers", "screen", "d $f13e $f15d", "registers"]);
    });

    it("invalidates timed-out sessions and reconnects for the next request", async () => {
        const { client } = await monitor((command, socket) => {
            if (command !== "stall") socket.write("recovered\n(C:$1234) ");
        }, 100);
        await expect(client.execute("stall")).rejects.toThrow("timed out");
        expect(client.connected).toBe(false);
        expect(await client.execute("registers")).toBe("recovered");
    });

    it.each([
        ["UNTIL: 7  C:$1000  (Stop on exec)\n", "remains"],
        ["No breakpoints are set\n", "does not remain"],
    ])("inspects temporary checkpoints after a timeout", async (listing, expected) => {
        const { client, commands } = await monitor((command, socket) => {
            if (command === "until $1000") socket.write("UNTIL: 7  C:$1000  (Stop on exec)\n");
            else if (command === "registers") socket.write("register data\n(C:$1234) ");
            else if (command === "break") socket.write(`${listing}(C:$1234) `);
        });
        await expect(client.execute("until $1000", 40, true)).rejects.toThrow(
            `Temporary breakpoint #7 ${expected}. VICE was paused`,
        );
        expect(commands).toEqual(["registers", "until $1000", "registers", "break"]);
    });

    it("reports unknown checkpoint status when VICE did not send its ID", async () => {
        const { client } = await monitor((command, socket) => {
            if (command === "registers") socket.write("register data\n(C:$1234) ");
            if (command === "break") socket.write("No breakpoints are set\n(C:$1234) ");
        });
        await expect(client.execute("until $1000", 40, true)).rejects.toThrow("Temporary breakpoint status is unknown");
    });

    it("honors a per-command timeout instead of the default timeout", async () => {
        const { client } = await monitor((_command, socket) => {
            setTimeout(() => socket.write("ok\n(C:$1234) "), 80);
        }, 40);
        expect(await client.execute("slow", 250)).toBe("ok");
    });

    it("rejects a closed connection and recovers", async () => {
        const { client } = await monitor((command, socket) => {
            if (command === "close") socket.destroy();
            else socket.write("ok\n(C:$1234) ");
        });
        await expect(client.execute("close")).rejects.toThrow("closed");
        expect(await client.execute("registers")).toBe("ok");
    });

    it("resumes without waiting for a prompt and reuses the connection", async () => {
        const { client, commands } = await monitor((command, socket) => {
            if (command === "registers") socket.write("register data\n(C:$1234) ");
        });
        await client.resume();
        expect(client.connected).toBe(false);
        await client.connect();
        expect(client.connected).toBe(true);
        expect(commands).toEqual(["registers", "exit", "registers"]);
    });

    it("resynchronizes on the same socket after autostart", async () => {
        const { client, commands } = await monitor((command, socket) => {
            if (command === "registers") socket.write("register data\n(C:$1234) ");
        });
        await client.send('autostart "/tmp/test.prg"');
        await client.connect();
        expect(commands).toEqual(["registers", 'autostart "/tmp/test.prg"', "registers"]);
        expect(client.connected).toBe(true);
    });

    it("waits for a checkpoint without reconnecting or repeatedly interrupting execution", async () => {
        const { client, commands } = await monitor((command, socket) => {
            if (command === "exit") setTimeout(() => socket.write("#3 (Stop on exec 1000)\n(C:$1000) "), 30);
            else socket.write("ok\n(C:$1000) ");
        });
        const result = await client.withExclusiveSession((session) => session.resumeAndWait(500));
        expect(result).toContain("#3 (Stop on exec");
        expect(commands).toEqual(["registers", "exit"]);
        expect(client.connected).toBe(true);
    });

    it("resynchronizes after a continuous wait times out", async () => {
        const { client, commands } = await monitor((command, socket) => {
            if (command === "registers") socket.write("register data\n(C:$1234) ");
        });
        await client.withExclusiveSession(async (session) => {
            await expect(session.resumeAndWait(40)).rejects.toThrow("timed out");
            await session.synchronize();
            expect(session.connected).toBe(true);
        });
        expect(commands).toEqual(["registers", "exit", "registers"]);
    });

    it("rejects multi-line commands and invalid settings", async () => {
        const client = new MonitorClient();
        await expect(client.execute("registers\nquit")).rejects.toThrow("one nonempty");
        expect(() => new MonitorClient({ port: 0 })).toThrow("port");
        expect(() => new MonitorClient({ timeoutMs: NaN })).toThrow("timeout");
    });

    it("sends non-prompt-returning commands and reconnects", async () => {
        const { client, commands } = await monitor((_command, socket) => socket.end());
        await client.send("goto C:$1000");
        expect(client.connected).toBe(false);
        await client.connect();
        expect(commands.slice(0, 2)).toEqual(["registers", "goto C:$1000"]);
        expect(commands.at(-1)).toBe("registers");
        expect(client.connected).toBe(true);
        await expect(client.send("exit\nquit")).rejects.toThrow("one nonempty");
    });

    it("terminates interactive assembly before executing the next queued command", async () => {
        const { client, commands } = await monitor((command, socket) => {
            if (command.startsWith("a ")) socket.write(".C:1001  ");
            else if (command === "") socket.write("\n(C:$1001) ");
            else socket.write("register data\n(C:$1001) ");
        });
        const [assembled, registers] = await Promise.all([
            client.assemble("a C:$1000 NOP"),
            client.execute("registers"),
        ]);
        expect(assembled).toContain(".C:1001");
        expect(registers).toBe("register data");
        expect(commands).toEqual(["registers", "a C:$1000 NOP", "", "registers"]);
        await expect(client.assemble("a $1000 NOP\nquit")).rejects.toThrow("single-line");
    });

    it("does not send an empty command after an assembly syntax error", async () => {
        const { client, commands } = await monitor((command, socket) => {
            if (command.startsWith("a ")) socket.write("ERROR -- Invalid instruction\n(C:$1000) ");
            else socket.write("register data\n(C:$1000) ");
        });
        expect(await client.assemble("a C:$1000 INVALID")).toContain("ERROR");
        expect(await client.execute("registers")).toBe("register data");
        expect(commands).toEqual(["registers", "a C:$1000 INVALID", "registers"]);
    });

    it("bounds reply size", async () => {
        const { client } = await monitor((_command, socket) => socket.write("a".repeat(1024 * 1024 + 1)));
        await expect(client.execute("registers")).rejects.toThrow("1 MiB");
    });
});
