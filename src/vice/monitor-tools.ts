import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
    McpUtils,
    type FormattedArguments,
    type McpToolMetadata,
    type ToolArguments,
    type ToolField,
} from "../mcp-utils.js";
import { MonitorTimeoutError, type MonitorClient } from "./monitor-client.js";
import { ViceProcessManager, type ViceLaunchOptions, type ViceMachine } from "./vice-process.js";
import { CHAR_BYTES, parseMemoryDump, renderFontSheet, renderSpriteSheet, SPRITE_BYTES } from "./sprite-export.js";
import { encodeCommodoreText, type TextEncoding } from "./text-encoding.js";

type Tokens = FormattedArguments;
type DispatchMode = "reply" | "send" | "assemble";
type Field = ToolField;

export class ViceMonitorTools {
    private static readonly EMPTY_INPUT: Tool["inputSchema"] = {
        type: "object",
        properties: {},
        additionalProperties: false,
    };

    private static readonly START_SCHEMA = {
        type: "integer",
        minimum: 0,
        maximum: 65535,
        description: "Start address as a decimal JSON integer.",
    };

    private static readonly LENGTH_SCHEMA = {
        type: "integer",
        minimum: 1,
        maximum: 256,
        default: 64,
        description: "Number of bytes in the inclusive address range (not instruction count). No address wraparound.",
    };

    private static readonly RANGE_SCHEMA: Tool["inputSchema"] = {
        type: "object",
        properties: { start: this.START_SCHEMA, length: this.LENGTH_SCHEMA },
        required: ["start"],
        additionalProperties: false,
    };

    private static readonly CHECKPOINT_SCHEMA = {
        type: "integer",
        minimum: 1,
        maximum: 2147483647,
        description: "Checkpoint ID returned by VICE, not a memory address.",
    };

    private static readonly LABEL = /^\.[A-Za-z_][A-Za-z0-9_.]*$/;

    private static readonly ADDRESS = /^(?:\.[A-Za-z_][A-Za-z0-9_.]*|(?:(?:[Cc]|8|9|10|11):)?\$[0-9a-fA-F]{1,4})$/;

    private static readonly EXPRESSION = /^[A-Za-z0-9_.$%:@[\]()+\-*/&|!<>= \t]+$/;

    private static readonly number = McpUtils.numberField;

    private static readonly enumeration = McpUtils.enumerationField;

    private static readonly text = McpUtils.textField;

    private static readonly quoted = McpUtils.quotedField;

    private static readonly keyboardText = McpUtils.keyboardTextField;

    private static readonly optional = McpUtils.optionalField;

    private static readonly array = McpUtils.arrayField;

    private static readonly parts = McpUtils.joinArguments;

    private static readonly expression: Field = {
        schema: { type: "string", minLength: 1, maxLength: 1024 },
        format: this.formatExpression,
    };

    private static readonly space = this.enumeration(["C:", "8:", "9:", "10:", "11:"]);

    private static readonly identifier = this.text(/^[A-Za-z_][A-Za-z0-9_]*$/, "an identifier", 64);

    private static readonly label = this.text(this.LABEL, "a label beginning with a dot", 128);

    private static readonly path = this.quoted("a path on the VICE host");

    private static readonly checkpoint = this.number(1, 2147483647, true);

    private static readonly fileDevice = this.enumeration([0, 8, 9, 10, 11]);

    private static readonly mediaDevice = this.enumeration([1, 2, 8, 9, 10, 11, 32], true);

    private static readonly state = this.enumeration(["on", "off", "toggle"]);

    private static readonly bytes = this.array(this.number(0, 255));

    private static readonly range = { start: this.address(), end: this.optional(this.address()) };

    private static readonly fileInput = {
        path: this.path,
        device: this.fileDevice,
        address: this.optional(this.address()),
    };

    private static readonly instruction: Field = {
        schema: {
            type: "string",
            minLength: 1,
            maxLength: 256,
            description: "one assembly instruction, without colon or semicolon",
        },
        format: (value) => {
            if (typeof value !== "string" || !value.trim() || value.length > 256 || /[\r\n\0]/.test(value)) {
                throw new Error(
                    "Expected one assembly instruction, without colon or semicolon (maximum 256 characters).",
                );
            }

            if (value.includes(":") || value.includes(";")) {
                throw new Error("Expected one assembly instruction, without colon or semicolon.");
            }

            const [mnemonic, ...operandParts] = value.trim().split(/[ \t]+/);

            if (!/^[A-Za-z]{2,5}$/.test(mnemonic)) {
                throw new Error("Expected one assembly instruction, without colon or semicolon.");
            }

            const operand = operandParts.join(" ");
            const allowed = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_.$%#()+,\\-/<>=[] ' \t";

            if (operand && [...operand].some((character) => !allowed.includes(character))) {
                throw new Error("Expected one assembly instruction, without colon or semicolon.");
            }

            return value;
        },
    };

    constructor(
        private readonly monitor: MonitorClient,
        private readonly processes = new ViceProcessManager(monitor),
    ) {}

    private async fieldCommand(
        args: ToolArguments,
        fields: Record<string, Field>,
        command: (tokens: Tokens) => string,
        mode: DispatchMode = "reply",
    ): Promise<string> {
        const tokens = McpUtils.formatArguments(args, fields);
        const line = command(tokens);
        if (mode === "send") {
            await this.monitor.send(line);
            return "Command sent. Execution or command success is not acknowledged by VICE. Inspect again to synchronize.";
        }
        if (mode === "assemble") {
            return this.monitor.assemble(line);
        }
        return this.monitor.execute(line);
    }

    @McpUtils.tool({
        name: "vice_status",
        description: "Report local connection state and configured endpoint without contacting or pausing VICE.",
        inputSchema: ViceMonitorTools.EMPTY_INPUT,
        annotations: { readOnlyHint: true, openWorldHint: false },
    })
    status(): string {
        return JSON.stringify({ host: this.monitor.host, port: this.monitor.port, connected: this.monitor.connected });
    }

    @McpUtils.tool({
        name: "vice_launch",
        description:
            "Start a VICE emulator process with the text remote monitor enabled and connect to it. Requires a VICE executable.",
        inputSchema: {
            type: "object",
            properties: {
                machine: {
                    type: "string",
                    enum: ["x64sc", "x64", "x128", "xvic", "xpet", "xplus4", "xscpu64"],
                    default: "x64sc",
                },
                executable: { type: "string", minLength: 1, maxLength: 4096 },
                program: { type: "string", minLength: 1, maxLength: 4096 },
                workingDirectory: { type: "string", minLength: 1, maxLength: 4096 },
                connect: { type: "boolean", default: true },
                warp: { type: "boolean", default: false, description: "Enable warp before autostart." },
            },
            additionalProperties: false,
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    })
    async launch(args: ToolArguments): Promise<string> {
        const machine = McpUtils.choice(
            args,
            "machine",
            ["x64sc", "x64", "x128", "xvic", "xpet", "xplus4", "xscpu64"],
            "x64sc",
        ) as ViceMachine;
        for (const name of ["executable", "program", "workingDirectory"] as const) {
            if (args[name] !== undefined && typeof args[name] !== "string") {
                throw new Error(`${name} must be a string.`);
            }
        }
        if (args.connect !== undefined && typeof args.connect !== "boolean") {
            throw new Error("connect must be a boolean.");
        }
        if (args.warp !== undefined && typeof args.warp !== "boolean") {
            throw new Error("warp must be a boolean.");
        }
        const options: ViceLaunchOptions = {
            machine,
            executable: args.executable as string | undefined,
            program: args.program as string | undefined,
            workingDirectory: args.workingDirectory as string | undefined,
            connect: args.connect as boolean | undefined,
            warp: args.warp as boolean | undefined,
        };
        return JSON.stringify(await this.processes.launch(options));
    }

    @McpUtils.tool({
        name: "vice_process_status",
        description: "Report the VICE process launched by this MCP session and whether its text monitor is connected.",
        inputSchema: ViceMonitorTools.EMPTY_INPUT,
        annotations: { readOnlyHint: true, openWorldHint: false },
    })
    processStatus(): string {
        return JSON.stringify(this.processes.status());
    }

    @McpUtils.tool({
        name: "vice_stop",
        description: "Disconnect the text monitor and terminate the VICE process launched by this MCP session.",
        inputSchema: ViceMonitorTools.EMPTY_INPUT,
        annotations: { readOnlyHint: false, destructiveHint: true },
    })
    async stop(): Promise<string> {
        return JSON.stringify(await this.processes.stop());
    }

    @McpUtils.tool({
        name: "vice_keyboard_matrix",
        description:
            "Press or release a matrix key directly, or clear injected keys. Requires a VICE build with keymatrix support; resume to process input.",
        inputSchema: {
            type: "object",
            properties: {
                action: { type: "string", enum: ["press", "release", "clear"] },
                row: { type: "integer", minimum: 0, maximum: 10 },
                column: { type: "integer", minimum: 0, maximum: 7 },
            },
            required: ["action"],
            additionalProperties: false,
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    })
    async keyboardMatrix(args: ToolArguments): Promise<string> {
        const tokens = McpUtils.formatArguments(args, {
            action: ViceMonitorTools.enumeration(["press", "release", "clear"]),
            row: ViceMonitorTools.optional(ViceMonitorTools.number(0, 10)),
            column: ViceMonitorTools.optional(ViceMonitorTools.number(0, 7)),
        });
        if (tokens.action === "clear" ? tokens.row || tokens.column : !tokens.row || !tokens.column) {
            throw new Error("Specify row and column for press/release, and neither for clear.");
        }
        const help = await this.monitor.execute("help keymatrix");
        if (/no help available|unknown command|^error\b/im.test(help)) {
            throw new Error("This VICE build does not support the keymatrix monitor command.");
        }
        if (!/\bkeymatrix\b/i.test(help)) {
            throw new Error(`Could not determine VICE keymatrix support: ${help}`);
        }
        const command =
            tokens.action === "clear"
                ? "keymatrix clear"
                : `keymatrix ${tokens.row} ${tokens.column} ${tokens.action === "press" ? "on" : "off"}`;
        return this.monitor.execute(command);
    }

    @McpUtils.tool({
        name: "vice_wait",
        description:
            "Resume once and wait for a checkpoint or CPU-visible memory value. Stops on other checkpoints too; timeout pauses VICE.",
        inputSchema: {
            type: "object",
            properties: {
                mode: { type: "string", enum: ["checkpoint", "memory"] },
                checkpointId: { type: "integer", minimum: 1, maximum: 2147483647 },
                address: { type: "integer", minimum: 0, maximum: 65535 },
                value: { type: "integer", minimum: 0, maximum: 255 },
                timeoutMs: { type: "integer", minimum: 1000, maximum: 3600000, default: 300000 },
            },
            required: ["mode"],
            additionalProperties: false,
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    })
    async wait(args: ToolArguments): Promise<string> {
        const tokens = McpUtils.formatArguments(args, {
            mode: ViceMonitorTools.enumeration(["checkpoint", "memory"]),
            checkpointId: ViceMonitorTools.optional(ViceMonitorTools.number(1, 2147483647, true)),
            address: ViceMonitorTools.optional(ViceMonitorTools.number(0, 65535)),
            value: ViceMonitorTools.optional(ViceMonitorTools.number(0, 255)),
            timeoutMs: ViceMonitorTools.optional(ViceMonitorTools.number(1000, 3600000, true)),
        });
        if (
            (tokens.mode === "memory" && (!tokens.address || !tokens.value || tokens.checkpointId)) ||
            (tokens.mode === "checkpoint" && (tokens.address || tokens.value))
        ) {
            throw new Error("Memory mode requires address and value; checkpoint mode accepts only checkpointId.");
        }
        const timeoutMs = McpUtils.integer(args, "timeoutMs", 1000, 3600000, 300000);
        return this.monitor.withExclusiveSession(async (session) => {
            let temporaryId: string | undefined;
            if (tokens.mode === "memory") {
                const setup = await session.execute(
                    `break exec C:$0000 C:$ffff if @cpu:${tokens.address} == ${tokens.value}`,
                );
                const match = /(?:^|\n)\s*BREAK:\s*(\d+)\b/i.exec(setup);
                if (!match) {
                    throw new Error(`Could not create the memory-value checkpoint: ${setup}`);
                }
                temporaryId = match[1];
            }
            const target = temporaryId ?? (tokens.checkpointId || undefined);
            let result: { status: string; checkpointId?: number; output?: string } | undefined;
            let failure: Error | undefined;
            try {
                const output = await session.resumeAndWait(timeoutMs);
                if (/(?:^|\n)\s*(?:ERROR\b|Unknown command\b)/i.test(output)) {
                    throw new Error(`VICE rejected the wait: ${output}`);
                }
                const stopped = [...output.matchAll(/(?:^|\n)\s*#(\d+)\s*\(Stop on\b/gi)].map((match) => match[1]);
                const hit = target && stopped.includes(target) ? target : stopped[0];
                result = {
                    status: hit && (!target || target === hit) ? "hit" : "interrupted",
                    ...(hit ? { checkpointId: Number(hit) } : {}),
                    output,
                };
            } catch (error) {
                if (error instanceof MonitorTimeoutError) {
                    try {
                        await session.synchronize();
                        result = { status: "timeout" };
                    } catch (synchronizeError) {
                        failure = new Error(
                            `Wait timed out; could not pause VICE: ${synchronizeError instanceof Error ? synchronizeError.message : String(synchronizeError)}`,
                        );
                    }
                } else {
                    failure = error instanceof Error ? error : new Error(String(error));
                }
            }
            if (temporaryId) {
                if (!session.connected) {
                    throw new Error(
                        `${failure?.message ?? "Wait failed."} Temporary checkpoint #${temporaryId} may remain; VICE state is unknown.`,
                    );
                }
                try {
                    const cleanup = await session.execute(`delete ${temporaryId}`);
                    if (/(?:^|\n)\s*(?:ERROR\b|#\d+ not a valid checkpoint)/i.test(cleanup)) {
                        throw new Error(cleanup);
                    }
                } catch (cleanupError) {
                    throw new Error(
                        `${failure?.message ?? "Wait ended."} Failed to remove temporary checkpoint #${temporaryId}: ` +
                            `${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
                    );
                }
            }
            if (failure) {
                throw failure;
            }
            if (!result) {
                throw new Error("Wait ended without a result.");
            }
            return JSON.stringify(result);
        });
    }

    @McpUtils.tool({
        name: "vice_connect",
        description:
            "Connect to the configured VICE text monitor. Reads registers to synchronize and pauses emulation.",
        inputSchema: ViceMonitorTools.EMPTY_INPUT,
    })
    async connect(): Promise<string> {
        await this.monitor.connect();

        return `Connected to ${this.monitor.host}:${this.monitor.port}. Emulation is paused in the monitor.`;
    }

    @McpUtils.tool({
        name: "vice_disconnect",
        description: "Close the monitor socket without quitting VICE or explicitly resuming emulation.",
        inputSchema: ViceMonitorTools.EMPTY_INPUT,
    })
    async disconnect(): Promise<string> {
        await this.monitor.disconnect();

        return "Disconnected. No resume or quit command was sent.";
    }

    @McpUtils.tool({
        name: "vice_registers",
        description:
            "Display CPU registers in the current monitor address space. Auto-connects and may pause emulation.",
        inputSchema: ViceMonitorTools.EMPTY_INPUT,
    })
    registers(): Promise<string> {
        return this.monitor.execute("registers");
    }

    @McpUtils.tool({
        name: "vice_memory",
        description:
            "Read 1-256 computer-memory bytes as hex, PETSCII, or screen-code text. Auto-connects and pauses; respects sidefx.",
        inputSchema: {
            ...ViceMonitorTools.RANGE_SCHEMA,
            properties: {
                start: ViceMonitorTools.START_SCHEMA,
                length: ViceMonitorTools.LENGTH_SCHEMA,
                format: { type: "string", enum: ["hex", "petscii", "screen_codes"], default: "hex" },
            },
        },
    })
    memory(args: ToolArguments): Promise<string> {
        const start = McpUtils.integer(args, "start", 0, 65535);
        const length = McpUtils.integer(args, "length", 1, 256, 64);

        if (start + length > 65536) {
            throw new Error("The address range must not wrap past $ffff.");
        }

        const format = McpUtils.choice(args, "format", ["hex", "petscii", "screen_codes"], "hex");
        const command = format === "hex" ? "mem H" : format === "petscii" ? "i" : "ii";

        return this.monitor.execute(`${command} C:${McpUtils.hex(start)} C:${McpUtils.hex(start + length - 1)}`);
    }

    @McpUtils.tool({
        name: "vice_disassemble",
        description:
            "Disassemble the live computer view. Prefer analysis snapshot queries for program analysis; use this for current CPU-visible bytes. May pause.",
        inputSchema: ViceMonitorTools.RANGE_SCHEMA,
    })
    disassemble(args: ToolArguments): Promise<string> {
        const start = McpUtils.integer(args, "start", 0, 65535);
        const length = McpUtils.integer(args, "length", 1, 256, 64);

        if (start + length > 65536) {
            throw new Error("The address range must not wrap past $ffff.");
        }

        return this.monitor.execute(`disass C:${McpUtils.hex(start)} C:${McpUtils.hex(start + length - 1)}`);
    }

    @McpUtils.tool({
        name: "vice_step",
        description:
            "Advance the current CPU and return to the monitor: into uses step, over uses next. Changes machine state.",
        inputSchema: {
            type: "object",
            properties: {
                count: { type: "integer", minimum: 1, maximum: 1000, default: 1 },
                mode: { type: "string", enum: ["into", "over"], default: "into" },
            },
            additionalProperties: false,
        },
    })
    step(args: ToolArguments): Promise<string> {
        const count = McpUtils.integer(args, "count", 1, 1000, 1);
        const mode = args.mode === undefined ? "into" : args.mode;

        if (mode !== "into" && mode !== "over") {
            throw new Error("mode must be into or over.");
        }

        return this.monitor.execute(`${mode === "into" ? "step" : "next"} ${McpUtils.hex(count)}`);
    }

    @McpUtils.tool({
        name: "vice_breakpoints",
        description:
            "List VICE checkpoints, including breakpoints and watchpoints. Auto-connects and may pause emulation.",
        inputSchema: ViceMonitorTools.EMPTY_INPUT,
    })
    breakpoints(): Promise<string> {
        return this.monitor.execute("break");
    }

    @McpUtils.tool({
        name: "vice_breakpoint_set",
        description:
            "Create a computer-memory breakpoint for exec, load, and/or store. Returns its checkpoint ID. Does not resume.",
        inputSchema: {
            type: "object",
            properties: {
                start: ViceMonitorTools.START_SCHEMA,
                end: {
                    ...ViceMonitorTools.START_SCHEMA,
                    description: "Inclusive end address; defaults to start. No wraparound.",
                },
                operations: {
                    type: "array",
                    items: { type: "string", enum: ["exec", "load", "store"] },
                    minItems: 1,
                    maxItems: 3,
                    uniqueItems: true,
                    default: ["exec"],
                },
            },
            required: ["start"],
            additionalProperties: false,
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    })
    breakpointSet(args: ToolArguments): Promise<string> {
        const start = McpUtils.integer(args, "start", 0, 65535);
        const end = McpUtils.integer(args, "end", start, 65535, start);
        const operations = args.operations ?? ["exec"];

        if (
            !Array.isArray(operations) ||
            operations.length < 1 ||
            operations.length > 3 ||
            new Set(operations).size !== operations.length ||
            operations.some((operation) => !["exec", "load", "store"].includes(operation as string))
        ) {
            throw new Error("operations must contain 1-3 unique entries from exec, load, store.");
        }

        return this.monitor.execute(`break ${operations.join(" ")} C:${McpUtils.hex(start)} C:${McpUtils.hex(end)}`);
    }

    @McpUtils.tool({
        name: "vice_checkpoint_delete",
        description: "Delete exactly one checkpoint by ID. Never deletes all checkpoints implicitly.",
        inputSchema: {
            type: "object",
            properties: { id: ViceMonitorTools.CHECKPOINT_SCHEMA },
            required: ["id"],
            additionalProperties: false,
        },
        annotations: { readOnlyHint: false, destructiveHint: true },
    })
    checkpointDelete(args: ToolArguments): Promise<string> {
        return this.monitor.execute(`delete ${McpUtils.integer(args, "id", 1, 2147483647)}`);
    }

    @McpUtils.tool({
        name: "vice_checkpoint_toggle",
        description: "Enable or disable exactly one checkpoint by ID, without deleting it or resuming execution.",
        inputSchema: {
            type: "object",
            properties: { id: ViceMonitorTools.CHECKPOINT_SCHEMA, enabled: { type: "boolean" } },
            required: ["id", "enabled"],
            additionalProperties: false,
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    })
    checkpointToggle(args: ToolArguments): Promise<string> {
        const id = McpUtils.integer(args, "id", 1, 2147483647);

        if (typeof args.enabled !== "boolean") {
            throw new Error("enabled must be a boolean.");
        }

        return this.monitor.execute(`${args.enabled ? "enable" : "disable"} ${id}`);
    }

    @McpUtils.tool({
        name: "vice_register_set",
        description:
            "Set one 6502 register in the current address space. PC is 16-bit; A/X/Y/SP/FL are 8-bit. Changes CPU state without resuming.",
        inputSchema: {
            type: "object",
            properties: {
                register: { type: "string", enum: ["PC", "A", "X", "Y", "SP", "FL"] },
                value: { type: "integer", minimum: 0, maximum: 65535 },
            },
            required: ["register", "value"],
            additionalProperties: false,
        },
        annotations: { readOnlyHint: false, destructiveHint: true },
    })
    registerSet(args: ToolArguments): Promise<string> {
        const register = McpUtils.choice(args, "register", ["PC", "A", "X", "Y", "SP", "FL"]);
        const value = McpUtils.integer(args, "value", 0, register === "PC" ? 65535 : 255);

        return this.monitor.execute(`registers ${register} = ${McpUtils.hex(value)}`);
    }

    @McpUtils.tool({
        name: "vice_memory_write",
        description:
            "Write bytes or encoded text (exclusive) to computer memory. C64 text folds letters to uppercase. Can overwrite code or trigger I/O; does not resume.",
        inputSchema: {
            type: "object",
            properties: {
                start: ViceMonitorTools.START_SCHEMA,
                bytes: {
                    type: "array",
                    items: { type: "integer", minimum: 0, maximum: 255 },
                    minItems: 1,
                    maxItems: 256,
                },
                text: { type: "string", minLength: 1, maxLength: 256 },
                encoding: { type: "string", enum: ["ascii", "petscii", "screen_codes"], default: "petscii" },
            },
            required: ["start"],
            oneOf: [{ required: ["bytes"] }, { required: ["text"] }],
            additionalProperties: false,
        },
        annotations: { readOnlyHint: false, destructiveHint: true },
    })
    memoryWrite(args: ToolArguments): Promise<string> {
        const start = McpUtils.integer(args, "start", 0, 65535);

        if ((args.bytes === undefined) === (args.text === undefined)) {
            throw new Error("Supply bytes or text, not both.");
        }

        if (args.bytes !== undefined && args.encoding !== undefined) {
            throw new Error("encoding applies only to text.");
        }

        const values =
            args.text === undefined
                ? args.bytes
                : encodeCommodoreText(
                      args.text,
                      McpUtils.choice(
                          args,
                          "encoding",
                          ["ascii", "petscii", "screen_codes"],
                          "petscii",
                      ) as TextEncoding,
                  );

        if (
            !Array.isArray(values) ||
            values.length < 1 ||
            values.length > 256 ||
            values.some((byte) => typeof byte !== "number" || !Number.isInteger(byte) || byte < 0 || byte > 255)
        ) {
            throw new Error("bytes must contain 1-256 integer values from 0 to 255.");
        }

        if (start + values.length > 65536) {
            throw new Error("The address range must not wrap past $ffff.");
        }

        return this.monitor.execute(
            `> C:${McpUtils.hex(start)} ${values.map((byte: number) => McpUtils.hex(byte, 2)).join(" ")}`,
        );
    }

    @McpUtils.tool({
        name: "vice_help",
        description:
            "Show monitor help, optionally for one command. This is documentation, not arbitrary command execution. May pause emulation.",
        inputSchema: {
            type: "object",
            properties: { command: { type: "string", pattern: "^(?:[A-Za-z][A-Za-z0-9_]{0,31}|>)$" } },
            additionalProperties: false,
        },
    })
    help(args: ToolArguments): Promise<string> {
        if (args.command === undefined) {
            return this.monitor.execute("help");
        }

        if (typeof args.command !== "string" || !/^(?:[A-Za-z][A-Za-z0-9_]{0,31}|>)$/.test(args.command)) {
            throw new Error("command must be a single monitor command name or >.");
        }

        return this.monitor.execute(`help ${args.command}`);
    }

    @McpUtils.tool({
        name: "vice_backtrace",
        description:
            "Heuristic JSR chain, not a reliable source-level stack. Validate with disassembly. Auto-connects and may pause emulation.",
        inputSchema: ViceMonitorTools.EMPTY_INPUT,
    })
    backtrace(): Promise<string> {
        return this.monitor.execute("backtrace");
    }

    @McpUtils.tool({
        name: "vice_screen",
        description:
            "Text dump with screen address and history, not bitmap graphics; does not establish current CPU activity. Auto-connects and may pause emulation.",
        inputSchema: ViceMonitorTools.EMPTY_INPUT,
    })
    screen(): Promise<string> {
        return this.monitor.execute("screen");
    }

    @McpUtils.tool({
        name: "vice_sidefx",
        description:
            "Query monitor read side effects, or set them with enabled. Affects subsequent inspections, not CPU execution or writes.",
        inputSchema: {
            type: "object",
            properties: { enabled: { type: "boolean" } },
            additionalProperties: false,
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    })
    sideEffects(args: ToolArguments): Promise<string> {
        if (args.enabled === undefined) {
            return this.monitor.execute("sidefx");
        }

        if (typeof args.enabled !== "boolean") {
            throw new Error("enabled must be a boolean.");
        }

        return this.monitor.execute(`sidefx ${args.enabled ? "on" : "off"}`);
    }

    @McpUtils.tool({
        name: "vice_resume",
        description: "Resume execution with exit (not quit). The next inspection synchronizes and pauses VICE again.",
        inputSchema: ViceMonitorTools.EMPTY_INPUT,
    })
    async resume(): Promise<string> {
        await this.monitor.resume();

        return "Resume command sent. Monitor session is no longer synchronized.";
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "evaluate",
            "Evaluate a VICE expression. Numeric literals inside expressions follow VICE syntax/radix; use explicit prefixes.",
            { expression: ViceMonitorTools.expression },
            false,
        ),
    )
    evaluate(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            { expression: ViceMonitorTools.expression },
            (values) => `print ${values.expression}`,
        );
    }

    @McpUtils.tool({
        name: "vice_convert",
        description:
            "Convert a number via VICE (may pause), or locally encode text as ASCII/PETSCII/screen_codes. C64 text folds letters to uppercase; returns encoding and bytes.",
        inputSchema: {
            type: "object",
            properties: {
                value: { type: "integer", minimum: 0, maximum: 4294967295 },
                text: { type: "string", minLength: 1, maxLength: 256 },
                encoding: { type: "string", enum: ["ascii", "petscii", "screen_codes"], default: "petscii" },
            },
            oneOf: [{ required: ["value"] }, { required: ["text"] }],
            additionalProperties: false,
        },
        annotations: { readOnlyHint: false, destructiveHint: false },
    })
    async convert(args: ToolArguments): Promise<string> {
        if ((args.value === undefined) === (args.text === undefined)) {
            throw new Error("Supply value or text, not both.");
        }

        if (args.text !== undefined) {
            const encoding = McpUtils.choice(
                args,
                "encoding",
                ["ascii", "petscii", "screen_codes"],
                "petscii",
            ) as TextEncoding;
            return JSON.stringify({ encoding, bytes: encodeCommodoreText(args.text, encoding) });
        }

        if (args.encoding !== undefined) {
            throw new Error("encoding applies only to text.");
        }

        const value = McpUtils.integer(args, "value", 0, 4294967295);

        return this.monitor.execute(`~ ${McpUtils.hex(value, 1)}`);
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "device",
            "Select the current monitor CPU/address space. With no argument, VICE selects the computer.",
            {
                space: ViceMonitorTools.optional(ViceMonitorTools.space),
            },
        ),
    )
    device(args: ToolArguments): Promise<string> {
        return this.fieldCommand(args, { space: ViceMonitorTools.optional(ViceMonitorTools.space) }, (values) =>
            ViceMonitorTools.parts("device", values.space),
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool("bank", "List memory banks, or select a bank for the current address space.", {
            name: ViceMonitorTools.optional(ViceMonitorTools.identifier),
        }),
    )
    bank(args: ToolArguments): Promise<string> {
        return this.fieldCommand(args, { name: ViceMonitorTools.optional(ViceMonitorTools.identifier) }, (values) =>
            ViceMonitorTools.parts("bank", values.name),
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool("cpu", "Select the active CPU type; machine support varies.", {
            type: ViceMonitorTools.enumeration(["6502", "z80"]),
        }),
    )
    cpu(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            { type: ViceMonitorTools.enumeration(["6502", "z80"]) },
            (values) => `cpu ${values.type}`,
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "radix",
            "Query or change the default monitor radix. Expressions without prefixes follow this setting.",
            {
                radix: ViceMonitorTools.optional(ViceMonitorTools.enumeration(["H", "D", "O", "B"])),
            },
        ),
    )
    radix(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            { radix: ViceMonitorTools.optional(ViceMonitorTools.enumeration(["H", "D", "O", "B"])) },
            (values) => ViceMonitorTools.parts("radix", values.radix),
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "goto",
            "Set the current CPU's PC and continue execution. Returns after sending, not after a breakpoint.",
            {
                address: ViceMonitorTools.address(),
            },
        ),
    )
    goto(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            { address: ViceMonitorTools.address() },
            (values) => `goto ${values.address}`,
            "send",
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "step_out",
            "Run until RTS/RTI and return the stopped monitor output. Can time out if no return executes; timeout does not undo execution.",
            {},
        ),
    )
    stepOut(args: ToolArguments): Promise<string> {
        return this.fieldCommand(args, {}, () => "return");
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "run_until",
            "Run to an address with a temporary breakpoint. On timeout, reconnect and pause VICE to inspect whether the checkpoint remains.",
            {
                address: ViceMonitorTools.address(),
                timeoutMs: {
                    optional: true,
                    schema: {
                        type: "integer",
                        minimum: 1000,
                        maximum: 3600000,
                        default: 300000,
                        description: "Maximum time to wait for the target address.",
                    },
                    format: (value) => String(value),
                },
            },
        ),
    )
    runUntil(args: ToolArguments): Promise<string> {
        const tokens = McpUtils.formatArguments(args, {
            address: ViceMonitorTools.address(),
            timeoutMs: ViceMonitorTools.optional(ViceMonitorTools.number(1000, 3600000, true)),
        });
        const timeoutMs = McpUtils.integer(args, "timeoutMs", 1000, 3600000, 300000);
        return this.monitor.execute(`until ${tokens.address}`, timeoutMs, true);
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "io",
            "Decode I/O registers, optionally for one chip address. Reads follow the sidefx setting.",
            {
                address: ViceMonitorTools.optional(ViceMonitorTools.address()),
            },
            false,
        ),
    )
    io(args: ToolArguments): Promise<string> {
        return this.fieldCommand(args, { address: ViceMonitorTools.optional(ViceMonitorTools.address()) }, (values) =>
            ViceMonitorTools.parts("io", values.address),
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool("stopwatch", "Read the cycle counter, or reset it explicitly.", {
            action: ViceMonitorTools.optional(ViceMonitorTools.enumeration(["reset"])),
        }),
    )
    stopwatch(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            { action: ViceMonitorTools.optional(ViceMonitorTools.enumeration(["reset"])) },
            (values) => ViceMonitorTools.parts("stopwatch", values.action),
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "cpu_history",
            "Display instruction history; requires VICE CPU-history support.",
            {
                count: ViceMonitorTools.optional(ViceMonitorTools.number(1, 10000, true)),
                spaces: ViceMonitorTools.optional(ViceMonitorTools.array(ViceMonitorTools.space, 5, true)),
            },
            false,
        ),
    )
    cpuHistory(args: ToolArguments): Promise<string> {
        const fields = {
            count: ViceMonitorTools.optional(ViceMonitorTools.number(1, 10000, true)),
            spaces: ViceMonitorTools.optional(ViceMonitorTools.array(ViceMonitorTools.space, 5, true)),
        };
        return this.fieldCommand(args, fields, (values) =>
            ViceMonitorTools.parts("cpuhistory", values.count, values.spaces),
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "reset",
            "Reset/power-cycle the machine or reset a drive. No success acknowledgment; changes program state. Requires confirm=true.",
            {
                type: ViceMonitorTools.enumeration([0, 1, 8, 9, 10, 11], true),
                confirm: ViceMonitorTools.enumeration([true]),
            },
        ),
    )
    reset(args: ToolArguments): Promise<string> {
        const fields = {
            type: ViceMonitorTools.enumeration([0, 1, 8, 9, 10, 11], true),
            confirm: ViceMonitorTools.enumeration([true]),
        };
        return this.fieldCommand(args, fields, (values) => `reset ${values.type}`, "send");
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "quit",
            "Terminate the VICE emulator immediately. Requires confirm=true; does not merely disconnect.",
            {
                confirm: {
                    schema: { type: "boolean", const: true },
                    format: (value) => {
                        if (value !== true) {
                            throw new Error("confirm must be true.");
                        }
                        return "";
                    },
                },
            },
        ),
    )
    quit(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            {
                confirm: {
                    schema: { type: "boolean", const: true },
                    format: (value) => {
                        if (value !== true) {
                            throw new Error("confirm must be true.");
                        }
                        return "";
                    },
                },
            },
            () => "quit",
            "send",
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool("warp", "Query or change warp mode.", {
            state: ViceMonitorTools.optional(ViceMonitorTools.state),
        }),
    )
    warp(args: ToolArguments): Promise<string> {
        return this.fieldCommand(args, { state: ViceMonitorTools.optional(ViceMonitorTools.state) }, (values) =>
            ViceMonitorTools.parts("warp", values.state),
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "cartridge_freeze",
            "Trigger cartridge freeze, if the attached cartridge supports it.",
            {},
        ),
    )
    cartridgeFreeze(args: ToolArguments): Promise<string> {
        return this.fieldCommand(args, {}, () => "cartfreeze", "send");
    }

    @McpUtils.tool(ViceMonitorTools.fieldTool("expansions", "List attached expansion-port devices.", {}, false))
    expansions(args: ToolArguments): Promise<string> {
        return this.fieldCommand(args, {}, () => "export");
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "keyboard",
            "Queue exactly one input form: text or PETSCII codes, never both. submit:true appends Return. Resume to process input, then inspect before retrying; inspection may pause loading.",
            {
                text: ViceMonitorTools.optional(
                    ViceMonitorTools.keyboardText("literal keyboard text without control characters or backslashes"),
                ),
                codes: ViceMonitorTools.optional(ViceMonitorTools.array(ViceMonitorTools.number(0, 255))),
                submit: ViceMonitorTools.optional(ViceMonitorTools.enumeration([true, false])),
            },
        ),
    )
    keyboard(args: ToolArguments): Promise<string> {
        const fields = {
            text: ViceMonitorTools.optional(
                ViceMonitorTools.keyboardText("literal keyboard text without control characters or backslashes"),
            ),
            codes: ViceMonitorTools.optional(ViceMonitorTools.array(ViceMonitorTools.number(0, 255))),
            submit: ViceMonitorTools.optional(ViceMonitorTools.enumeration([true, false])),
        };

        return this.fieldCommand(args, fields, (values) => {
            if (values.text && values.codes) {
                throw new Error("Supply text or codes, not both.");
            }

            if (values.text) {
                return `keybuf ${values.text}${values.submit === "true" ? "\\x0d" : ""}`;
            }

            if (!values.codes) {
                throw new Error("Supply text or codes.");
            }

            const escaped = values.codes
                .split(" ")
                .map((code) => `\\x${parseInt(code.slice(1), 16).toString(16).padStart(2, "0")}`)
                .join("");

            return `keybuf ${escaped}${values.submit === "true" ? "\\x0d" : ""}`;
        });
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "memory_compare",
            "Compare a range with another memory location.",
            {
                ...ViceMonitorTools.range,
                destination: ViceMonitorTools.address(),
            },
            false,
        ),
    )
    memoryCompare(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            { ...ViceMonitorTools.range, destination: ViceMonitorTools.address() },
            (values) => `compare ${ViceMonitorTools.addresses(values)} ${values.destination}`,
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool("memory_move", "Copy a memory range to another address; regions may overlap.", {
            ...ViceMonitorTools.range,
            destination: ViceMonitorTools.address(),
        }),
    )
    memoryMove(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            { ...ViceMonitorTools.range, destination: ViceMonitorTools.address() },
            (values) => `move ${ViceMonitorTools.addresses(values)} ${values.destination}`,
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool("memory_fill", "Fill a memory range with a repeating byte pattern.", {
            ...ViceMonitorTools.range,
            bytes: ViceMonitorTools.bytes,
        }),
    )
    memoryFill(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            { ...ViceMonitorTools.range, bytes: ViceMonitorTools.bytes },
            (values) => `fill ${ViceMonitorTools.addresses(values)} ${values.bytes}`,
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "memory_hunt",
            "Search a memory range for bytes; use the string xx for a wildcard byte.",
            {
                ...ViceMonitorTools.range,
                bytes: ViceMonitorTools.array({
                    schema: { oneOf: [{ type: "integer", minimum: 0, maximum: 255 }, { const: "xx" }] },
                    format: (value) => (value === "xx" ? "xx" : ViceMonitorTools.number(0, 255).format(value)),
                }),
            },
            false,
        ),
    )
    memoryHunt(args: ToolArguments): Promise<string> {
        const fields = {
            ...ViceMonitorTools.range,
            bytes: ViceMonitorTools.array({
                schema: { oneOf: [{ type: "integer", minimum: 0, maximum: 255 }, { const: "xx" }] },
                format: (value) => (value === "xx" ? "xx" : ViceMonitorTools.number(0, 255).format(value)),
            }),
        };
        return this.fieldCommand(
            args,
            fields,
            (values) => `hunt ${ViceMonitorTools.addresses(values)} ${values.bytes}`,
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool("memory_petscii", "Display memory as PETSCII text.", ViceMonitorTools.range, false),
    )
    memoryPetscii(args: ToolArguments): Promise<string> {
        return this.fieldCommand(args, ViceMonitorTools.range, (values) => `i ${ViceMonitorTools.addresses(values)}`);
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "memory_screen_codes",
            "Display memory as screen-code text.",
            ViceMonitorTools.range,
            false,
        ),
    )
    memoryScreenCodes(args: ToolArguments): Promise<string> {
        return this.fieldCommand(args, ViceMonitorTools.range, (values) => `ii ${ViceMonitorTools.addresses(values)}`);
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "memory_characters",
            "Display memory as character graphics.",
            ViceMonitorTools.range,
            false,
        ),
    )
    memoryCharacters(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            ViceMonitorTools.range,
            (values) => `memchar ${ViceMonitorTools.addresses(values)}`,
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "memory_sprites",
            "Display memory as sprite graphics.",
            ViceMonitorTools.range,
            false,
        ),
    )
    memorySprites(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            ViceMonitorTools.range,
            (values) => `memsprite ${ViceMonitorTools.addresses(values)}`,
        );
    }

    @McpUtils.tool({
        name: "vice_export_sprites",
        description:
            "Export C64 sprite memory (64-byte blocks, RAM as seen by the VIC-II) to a host file, as a PNG sprite sheet or raw bytes. " +
            "Defaults to the whole active VIC bank. Sprite colors and hires/multicolor mode are not stored with the data: unless given, " +
            "the sheet is hires white on black. The result lists the current VIC sprite state (a snapshot; multiplexers change it per raster line). " +
            "Auto-connects and pauses; temporarily selects banks io/ram and restores bank default.",
        inputSchema: {
            type: "object",
            properties: {
                path: {
                    type: "string",
                    minLength: 1,
                    maxLength: 4096,
                    description: "Output file on the VICE host; .png for png.",
                },
                format: {
                    type: "string",
                    enum: ["png", "bin"],
                    default: "png",
                    description: "png sprite sheet or raw memory bytes.",
                },
                bank: {
                    type: "integer",
                    minimum: 0,
                    maximum: 3,
                    description:
                        "VIC bank 0-3 ($4000 each). Default: active bank from $dd00. Ignored when start is given.",
                },
                start: {
                    type: "integer",
                    minimum: 0,
                    maximum: 65535,
                    description: "First RAM address of the region. Default: start of the bank.",
                },
                count: {
                    type: "integer",
                    minimum: 1,
                    maximum: 1024,
                    description: "Number of sprites. Default: up to the end of the bank.",
                },
                perRow: {
                    type: "integer",
                    minimum: 1,
                    maximum: 64,
                    default: 8,
                    description: "Sprites per row in the sheet.",
                },
                multicolor: {
                    type: "boolean",
                    default: false,
                    description: "Decode as multicolor (12 double-wide pixels per line) instead of hires.",
                },
                background: {
                    type: "integer",
                    minimum: 0,
                    maximum: 15,
                    default: 0,
                    description: "Color index for transparent pixels.",
                },
                foreground: {
                    type: "integer",
                    minimum: 0,
                    maximum: 15,
                    default: 1,
                    description: "Sprite color ($d027+n).",
                },
                multicolor1: {
                    type: "integer",
                    minimum: 0,
                    maximum: 15,
                    default: 12,
                    description: "Multicolor 1 ($d025), bit pair 01.",
                },
                multicolor2: {
                    type: "integer",
                    minimum: 0,
                    maximum: 15,
                    default: 15,
                    description: "Multicolor 2 ($d026), bit pair 11.",
                },
                scale: { type: "integer", minimum: 1, maximum: 16, default: 1, description: "Pixel scale factor." },
            },
            required: ["path"],
            additionalProperties: false,
        },
    })
    async exportSprites(args: ToolArguments): Promise<string> {
        const format = McpUtils.choice(args, "format", ["png", "bin"], "png");
        const path = args.path;

        if (typeof path !== "string" || !path.trim() || path.length > 4096 || path.includes("\0")) {
            throw new Error("path must be a nonempty file path.");
        }

        if (format === "png" && !path.toLowerCase().endsWith(".png")) {
            throw new Error("path must end with .png for format png.");
        }

        const options = {
            perRow: McpUtils.integer(args, "perRow", 1, 64, 8),
            multicolor: args.multicolor === true,
            background: McpUtils.integer(args, "background", 0, 15, 0),
            foreground: McpUtils.integer(args, "foreground", 0, 15, 1),
            multicolor1: McpUtils.integer(args, "multicolor1", 0, 15, 12),
            multicolor2: McpUtils.integer(args, "multicolor2", 0, 15, 15),
            scale: McpUtils.integer(args, "scale", 1, 16, 1),
        };
        const explicitStart = args.start !== undefined;
        const explicitBank = args.bank !== undefined;
        let start = explicitStart ? McpUtils.integer(args, "start", 0, 65535) : 0;
        let bank = explicitBank ? McpUtils.integer(args, "bank", 0, 3) : 0;
        let count = args.count === undefined ? 0 : McpUtils.integer(args, "count", 1, 1024);
        let state: Record<string, unknown>;
        let data: number[] = [];

        try {
            await this.monitor.execute("bank io");
            const cia = parseMemoryDump(await this.monitor.execute("mem H $dd00 $dd00"));
            const vic = parseMemoryDump(await this.monitor.execute("mem H $d011 $d02e"));

            if (cia.length !== 1 || vic.length !== 0x1e) {
                throw new Error("Could not read the VIC-II/CIA2 registers.");
            }

            const activeBank = 3 - (cia[0] & 3);
            await this.monitor.execute("bank ram");

            const screenBase = activeBank * 0x4000 + (vic[0x18 - 0x11] >> 4) * 0x400;
            const pointers = parseMemoryDump(
                await this.monitor.execute(
                    `mem H ${McpUtils.hex(screenBase + 0x3f8)} ${McpUtils.hex(screenBase + 0x3ff)}`,
                ),
            );
            const register = (address: number) => vic[address - 0x11];
            state = {
                activeBank,
                screenBase: McpUtils.hex(screenBase),
                multicolor1: register(0x25) & 15,
                multicolor2: register(0x26) & 15,
                sprites: pointers.map((pointer, index) => ({
                    sprite: index,
                    enabled: !!(register(0x15) & (1 << index)),
                    multicolor: !!(register(0x1c) & (1 << index)),
                    color: register(0x27 + index) & 15,
                    pointer,
                    address: McpUtils.hex(activeBank * 0x4000 + pointer * SPRITE_BYTES),
                })),
            };

            if (!explicitBank) {
                bank = activeBank;
            }

            if (!explicitStart) {
                start = bank * 0x4000;
            }

            if (!count) {
                count = Math.max(1, Math.floor((0x4000 - (start % 0x4000)) / SPRITE_BYTES));
            }

            const length = count * SPRITE_BYTES;

            if (start + length > 0x10000) {
                throw new Error("The sprite range must not wrap past $ffff.");
            }

            for (let offset = 0; offset < length; offset += 4096) {
                const size = Math.min(4096, length - offset);
                const chunk = parseMemoryDump(
                    await this.monitor.execute(
                        `mem H ${McpUtils.hex(start + offset)} ${McpUtils.hex(start + offset + size - 1)}`,
                    ),
                );

                if (chunk.length !== size) {
                    throw new Error(`Expected ${size} bytes at ${McpUtils.hex(start + offset)}, got ${chunk.length}.`);
                }

                data = data.concat(chunk);
            }
        } finally {
            await this.monitor.execute("bank default").catch(() => undefined);
        }

        const target = resolve(path);
        await mkdir(dirname(target), { recursive: true });

        if (format === "bin") {
            await writeFile(target, Uint8Array.from(data));
        } else {
            await renderSpriteSheet(Uint8Array.from(data), options).write(target as `${string}.png`);
        }

        return JSON.stringify({
            path: target,
            format,
            start: McpUtils.hex(start),
            end: McpUtils.hex(start + data.length - 1),
            sprites: count,
            ...(format === "png" ? { ...options } : {}),
            vic: state,
            note: "Colors/mode are not stored with sprite data; vic reflects the paused instant only.",
        });
    }

    @McpUtils.tool({
        name: "vice_export_font",
        description:
            "Export C64 character-set data (8-byte characters, as seen by the VIC-II incl. character ROM) to a host file as PNG sheet or raw bytes. " +
            "Default: the font selected by $d018 in the active bank at this instant (raster effects and code-modified sets are not tracked); " +
            "scope bank exports the whole VIC bank. Colors/mode are unknown: hires white on black unless given. Auto-connects and pauses; restores bank default.",
        inputSchema: {
            type: "object",
            properties: {
                path: {
                    type: "string",
                    minLength: 1,
                    maxLength: 4096,
                    description: "Output file on the VICE host; .png for png.",
                },
                format: { type: "string", enum: ["png", "bin"], default: "png" },
                scope: {
                    type: "string",
                    enum: ["font", "bank"],
                    default: "font",
                    description: "font: the active 2 KiB set; bank: the whole 16 KiB VIC bank (use when in doubt).",
                },
                bank: {
                    type: "integer",
                    minimum: 0,
                    maximum: 3,
                    description: "VIC bank 0-3 for scope bank or for an offset. Default: active bank.",
                },
                offset: {
                    type: "integer",
                    minimum: 0,
                    maximum: 16383,
                    description:
                        "Offset within the VIC bank where the export starts (scope font: font base from $d018).",
                },
                count: {
                    type: "integer",
                    minimum: 1,
                    maximum: 2048,
                    description: "Number of characters. Default: 256 for scope font, up to the bank end for bank.",
                },
                perRow: { type: "integer", minimum: 1, maximum: 64, default: 16 },
                multicolor: {
                    type: "boolean",
                    default: false,
                    description: "Decode as multicolor characters (4 double-wide pixels per line).",
                },
                background: {
                    type: "integer",
                    minimum: 0,
                    maximum: 15,
                    default: 0,
                    description: "Background ($d021), pair 00.",
                },
                foreground: {
                    type: "integer",
                    minimum: 0,
                    maximum: 15,
                    default: 1,
                    description: "Character color (hires bit 1; multicolor pair 11).",
                },
                multicolor1: {
                    type: "integer",
                    minimum: 0,
                    maximum: 15,
                    default: 12,
                    description: "Multicolor 1 ($d022), pair 01.",
                },
                multicolor2: {
                    type: "integer",
                    minimum: 0,
                    maximum: 15,
                    default: 15,
                    description: "Multicolor 2 ($d023), pair 10.",
                },
                scale: { type: "integer", minimum: 1, maximum: 16, default: 1 },
            },
            required: ["path"],
            additionalProperties: false,
        },
    })
    async exportFont(args: ToolArguments): Promise<string> {
        const format = McpUtils.choice(args, "format", ["png", "bin"], "png");
        const scope = McpUtils.choice(args, "scope", ["font", "bank"], "font");
        const path = args.path;

        if (typeof path !== "string" || !path.trim() || path.length > 4096 || path.includes("\0")) {
            throw new Error("path must be a nonempty file path.");
        }

        if (format === "png" && !path.toLowerCase().endsWith(".png")) {
            throw new Error("path must end with .png for format png.");
        }

        const options = {
            perRow: McpUtils.integer(args, "perRow", 1, 64, 16),
            multicolor: args.multicolor === true,
            background: McpUtils.integer(args, "background", 0, 15, 0),
            foreground: McpUtils.integer(args, "foreground", 0, 15, 1),
            multicolor1: McpUtils.integer(args, "multicolor1", 0, 15, 12),
            multicolor2: McpUtils.integer(args, "multicolor2", 0, 15, 15),
            scale: McpUtils.integer(args, "scale", 1, 16, 1),
        };
        let state: Record<string, unknown>;
        let start: number;
        let count: number;
        let usesRom = false;
        const data: number[] = [];

        const read = async (bank: string, from: number, to: number) => {
            await this.monitor.execute(`bank ${bank}`);
            const chunk = parseMemoryDump(
                await this.monitor.execute(`mem H ${McpUtils.hex(from)} ${McpUtils.hex(to)}`),
            );

            if (chunk.length !== to - from + 1) {
                throw new Error(`Expected ${to - from + 1} bytes at ${McpUtils.hex(from)}, got ${chunk.length}.`);
            }

            data.push(...chunk);
        };

        try {
            await this.monitor.execute("bank io");
            const cia = parseMemoryDump(await this.monitor.execute("mem H $dd00 $dd00"));
            const vic = parseMemoryDump(await this.monitor.execute("mem H $d011 $d02e"));

            if (cia.length !== 1 || vic.length !== 0x1e) {
                throw new Error("Could not read the VIC-II/CIA2 registers.");
            }

            const activeBank = 3 - (cia[0] & 3);
            const bank = args.bank === undefined ? activeBank : McpUtils.integer(args, "bank", 0, 3);
            const fontOffset = (vic[0x18 - 0x11] & 0x0e) * 0x400;
            const offset =
                args.offset === undefined
                    ? scope === "bank"
                        ? 0
                        : fontOffset
                    : McpUtils.integer(args, "offset", 0, 16383);
            count =
                args.count === undefined
                    ? scope === "bank"
                        ? Math.floor((0x4000 - offset) / CHAR_BYTES)
                        : 256
                    : McpUtils.integer(args, "count", 1, 2048);

            if (offset + count * CHAR_BYTES > 0x4000) {
                throw new Error("The character range must not leave the 16 KiB VIC bank.");
            }

            start = bank * 0x4000 + offset;
            state = {
                activeBank,
                exportedBank: bank,
                charBase: McpUtils.hex(activeBank * 0x4000 + fontOffset),
                multicolorTextMode: !!(vic[0x16 - 0x11] & 0x10),
                bitmapMode: !!(vic[0x11 - 0x11] & 0x20),
                background: vic[0x21 - 0x11] & 15,
                multicolor1: vic[0x22 - 0x11] & 15,
                multicolor2: vic[0x23 - 0x11] & 15,
            };

            // The VIC sees character ROM instead of RAM at $1000-$1fff in banks 0 and 2.
            const end = start + count * CHAR_BYTES;

            for (const segment of ViceMonitorTools.vicSegments(bank, start, end)) {
                usesRom ||= segment.rom;

                for (let at = segment.from; at < segment.to; at += 4096) {
                    const to = Math.min(segment.to, at + 4096);
                    await (segment.rom
                        ? read("rom", 0xd000 + (at & 0xfff), 0xd000 + ((to - 1) & 0xfff))
                        : read("ram", at, to - 1));
                }
            }
        } finally {
            await this.monitor.execute("bank default").catch(() => undefined);
        }

        const target = resolve(path);
        await mkdir(dirname(target), { recursive: true });

        if (format === "bin") {
            await writeFile(target, Uint8Array.from(data));
        } else {
            await renderFontSheet(Uint8Array.from(data), options).write(target as `${string}.png`);
        }

        return JSON.stringify({
            path: target,
            format,
            scope,
            vicAddress: McpUtils.hex(start),
            characters: count,
            charRomUsed: usesRom,
            ...(format === "png" ? { ...options } : {}),
            vic: state,
            note: "Colors/mode are not stored with font data; vic reflects the paused instant only (raster splits and code-modified sets are not tracked).",
        });
    }

    /** Split a VIC-visible range into RAM and character-ROM segments (ROM replaces RAM at $1000-$1fff in banks 0 and 2). */
    private static vicSegments(bank: number, start: number, end: number) {
        const segments: Array<{ from: number; to: number; rom: boolean }> = [];
        const windowStart = bank === 0 ? 0x1000 : bank === 2 ? 0x9000 : -1;
        let from = start;

        while (from < end) {
            const inWindow = windowStart >= 0 && from >= windowStart && from < windowStart + 0x1000;
            let to = end;

            if (inWindow) {
                to = Math.min(end, windowStart + 0x1000);
            } else if (windowStart >= 0 && from < windowStart) {
                to = Math.min(end, windowStart);
            }

            segments.push({ from, to, rom: inWindow });
            from = to;
        }

        return segments;
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "memory_range",
            "Read an explicit memory range, supporting labels and drive address spaces.",
            ViceMonitorTools.range,
            false,
        ),
    )
    memoryRange(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            ViceMonitorTools.range,
            (values) => `mem H ${ViceMonitorTools.addresses(values)}`,
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "disassemble_range",
            "Disassemble the live memory view, including drive spaces. Prefer analysis snapshot queries for C64 program analysis.",
            ViceMonitorTools.range,
            false,
        ),
    )
    disassembleRange(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            ViceMonitorTools.range,
            (values) => `disass ${ViceMonitorTools.addresses(values)}`,
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "memmap_show",
            "Show memory-access history; requires a VICE build with CPU-history support.",
            {
                mask: ViceMonitorTools.optional(ViceMonitorTools.number(0, 255)),
                start: ViceMonitorTools.optional(ViceMonitorTools.address()),
                end: ViceMonitorTools.optional(ViceMonitorTools.address()),
            },
            false,
        ),
    )
    memoryMapShow(args: ToolArguments): Promise<string> {
        const fields = {
            mask: ViceMonitorTools.optional(ViceMonitorTools.number(0, 255)),
            start: ViceMonitorTools.optional(ViceMonitorTools.address()),
            end: ViceMonitorTools.optional(ViceMonitorTools.address()),
        };
        return this.fieldCommand(args, fields, (values) => {
            if ((values.start || values.end) && !values.mask) {
                throw new Error("mask is required when specifying a range.");
            }
            if (values.end && !values.start) {
                throw new Error("start is required with end.");
            }
            return ViceMonitorTools.parts(
                "memmapshow",
                values.mask,
                values.start ? ViceMonitorTools.addresses(values) : "",
            );
        });
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool("memmap_clear", "Clear the memory-access map; requires CPU-history support.", {}),
    )
    memoryMapClear(args: ToolArguments): Promise<string> {
        return this.fieldCommand(args, {}, () => "memmapzap");
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "memmap_save",
            "Save the memory-access map to a host image file; requires CPU-history support.",
            {
                path: ViceMonitorTools.path,
                format: ViceMonitorTools.enumeration([0, 1, 2, 3, 4], true),
            },
        ),
    )
    memoryMapSave(args: ToolArguments): Promise<string> {
        const fields = { path: ViceMonitorTools.path, format: ViceMonitorTools.enumeration([0, 1, 2, 3, 4], true) };
        return this.fieldCommand(args, fields, (values) => `memmapsave ${values.path} ${values.format}`);
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "assemble",
            "Assemble one instruction and leave interactive mode. Writes machine code; operands use VICE syntax. Repeat for further instructions.",
            { address: ViceMonitorTools.address(), instruction: ViceMonitorTools.instruction },
        ),
    )
    assemble(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            { address: ViceMonitorTools.address(), instruction: ViceMonitorTools.instruction },
            (values) => `a ${values.address} ${values.instruction}`,
            "assemble",
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "register_write",
            "Set one CPU-specific register, including Z80 registers. VICE checks validity/width for the selected CPU. Changes CPU state.",
            {
                register: ViceMonitorTools.text(/^(?:[A-Za-z][A-Za-z0-9]{0,7}'?|00|01)$/, "a CPU register name", 9),
                value: ViceMonitorTools.number(),
            },
        ),
    )
    registerWrite(args: ToolArguments): Promise<string> {
        const fields = {
            register: ViceMonitorTools.text(/^(?:[A-Za-z][A-Za-z0-9]{0,7}'?|00|01)$/, "a CPU register name", 9),
            value: ViceMonitorTools.number(),
        };
        return this.fieldCommand(args, fields, (values) => `registers ${values.register} = ${values.value}`);
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "tracepoint_set",
            "Create a checkpoint in the current or explicitly prefixed address space. Tracepoints log without stopping; watchpoints stop on memory access.",
            {
                ...ViceMonitorTools.range,
                operations: ViceMonitorTools.optional(
                    ViceMonitorTools.array(ViceMonitorTools.enumeration(["exec", "load", "store"]), 3, true),
                    "exec",
                ),
                condition: ViceMonitorTools.optional(ViceMonitorTools.expression),
            },
        ),
    )
    tracepointSet(args: ToolArguments): Promise<string> {
        const fields = {
            ...ViceMonitorTools.range,
            operations: ViceMonitorTools.optional(
                ViceMonitorTools.array(ViceMonitorTools.enumeration(["exec", "load", "store"]), 3, true),
                "exec",
            ),
            condition: ViceMonitorTools.optional(ViceMonitorTools.expression),
        };
        return this.fieldCommand(args, fields, (values) =>
            ViceMonitorTools.parts(
                "trace",
                values.operations,
                ViceMonitorTools.addresses(values),
                values.condition ? `if ${values.condition}` : "",
            ),
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "watchpoint_set",
            "Create a checkpoint in the current or explicitly prefixed address space. Tracepoints log without stopping; watchpoints stop on memory access.",
            {
                ...ViceMonitorTools.range,
                operations: ViceMonitorTools.optional(
                    ViceMonitorTools.array(ViceMonitorTools.enumeration(["exec", "load", "store"]), 3, true),
                    "load store",
                ),
                condition: ViceMonitorTools.optional(ViceMonitorTools.expression),
            },
        ),
    )
    watchpointSet(args: ToolArguments): Promise<string> {
        const fields = {
            ...ViceMonitorTools.range,
            operations: ViceMonitorTools.optional(
                ViceMonitorTools.array(ViceMonitorTools.enumeration(["exec", "load", "store"]), 3, true),
                "load store",
            ),
            condition: ViceMonitorTools.optional(ViceMonitorTools.expression),
        };
        return this.fieldCommand(args, fields, (values) =>
            ViceMonitorTools.parts(
                "watch",
                values.operations,
                ViceMonitorTools.addresses(values),
                values.condition ? `if ${values.condition}` : "",
            ),
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "checkpoint_condition",
            "Set a checkpoint condition. Use explicit numeric prefixes; VICE evaluates the expression.",
            {
                id: ViceMonitorTools.checkpoint,
                expression: ViceMonitorTools.expression,
            },
        ),
    )
    checkpointCondition(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            { id: ViceMonitorTools.checkpoint, expression: ViceMonitorTools.expression },
            (values) => `condition ${values.id} if ${values.expression}`,
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "checkpoint_ignore",
            "Ignore a checkpoint for a number of crossings; omitting count uses VICE's default of one.",
            {
                id: ViceMonitorTools.checkpoint,
                count: ViceMonitorTools.optional(ViceMonitorTools.number(0, 2147483647)),
            },
        ),
    )
    checkpointIgnore(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            {
                id: ViceMonitorTools.checkpoint,
                count: ViceMonitorTools.optional(ViceMonitorTools.number(0, 2147483647)),
            },
            (values) => ViceMonitorTools.parts("ignore", values.id, values.count),
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "checkpoint_command",
            "Attach a monitor command to a checkpoint. Powerful deferred execution: can change state or access host files when triggered. Empty command clears it.",
            { id: ViceMonitorTools.checkpoint, command: ViceMonitorTools.quoted("a deferred monitor command", true) },
        ),
    )
    checkpointCommand(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            { id: ViceMonitorTools.checkpoint, command: ViceMonitorTools.quoted("a deferred monitor command", true) },
            (values) => `command ${values.id} ${values.command}`,
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "checkpoint_dummy",
            "Query or configure whether checkpoints trigger on dummy CPU accesses.",
            {
                state: ViceMonitorTools.optional(ViceMonitorTools.state),
            },
        ),
    )
    checkpointDummy(args: ToolArguments): Promise<string> {
        return this.fieldCommand(args, { state: ViceMonitorTools.optional(ViceMonitorTools.state) }, (values) =>
            ViceMonitorTools.parts("dummy", values.state),
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool("label_add", "Bind a .label to an address; address may include a drive prefix.", {
            address: ViceMonitorTools.address(),
            label: ViceMonitorTools.label,
        }),
    )
    labelAdd(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            { address: ViceMonitorTools.address(), label: ViceMonitorTools.label },
            (values) => `add_label ${values.address} ${values.label}`,
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool("label_delete", "Delete a label; omitted space checks all label tables.", {
            label: ViceMonitorTools.label,
            space: ViceMonitorTools.optional(ViceMonitorTools.space),
        }),
    )
    labelDelete(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            { label: ViceMonitorTools.label, space: ViceMonitorTools.optional(ViceMonitorTools.space) },
            (values) => ViceMonitorTools.parts("delete_label", values.space, values.label),
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "labels",
            "Show labels from the current or specified address space.",
            {
                space: ViceMonitorTools.optional(ViceMonitorTools.space),
            },
            false,
        ),
    )
    labels(args: ToolArguments): Promise<string> {
        return this.fieldCommand(args, { space: ViceMonitorTools.optional(ViceMonitorTools.space) }, (values) =>
            ViceMonitorTools.parts("show_labels", values.space),
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool("labels_clear", "Clear labels from the current or specified address space.", {
            space: ViceMonitorTools.optional(ViceMonitorTools.space),
        }),
    )
    labelsClear(args: ToolArguments): Promise<string> {
        return this.fieldCommand(args, { space: ViceMonitorTools.optional(ViceMonitorTools.space) }, (values) =>
            ViceMonitorTools.parts("clear_labels", values.space),
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "labels_load",
            "Load a VICE/assembler label file. Treat input as trusted: VICE label files can contain monitor commands.",
            { path: ViceMonitorTools.path, space: ViceMonitorTools.optional(ViceMonitorTools.space) },
        ),
    )
    labelsLoad(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            { path: ViceMonitorTools.path, space: ViceMonitorTools.optional(ViceMonitorTools.space) },
            (values) => ViceMonitorTools.parts("load_labels", values.space, values.path),
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool("labels_save", "Save labels to a host file. Omitted space saves all label tables.", {
            path: ViceMonitorTools.path,
            space: ViceMonitorTools.optional(ViceMonitorTools.space),
        }),
    )
    labelsSave(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            { path: ViceMonitorTools.path, space: ViceMonitorTools.optional(ViceMonitorTools.space) },
            (values) => ViceMonitorTools.parts("save_labels", values.space, values.path),
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "snapshot_save",
            "Write a machine snapshot to a host file; ROM images are not included.",
            {
                path: ViceMonitorTools.path,
            },
        ),
    )
    snapshotSave(args: ToolArguments): Promise<string> {
        return this.fieldCommand(args, { path: ViceMonitorTools.path }, (values) => `dump ${values.path}`);
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "snapshot_load",
            "Restore a machine snapshot, replacing machine state. No execution-state acknowledgment.",
            { path: ViceMonitorTools.path },
        ),
    )
    snapshotLoad(args: ToolArguments): Promise<string> {
        return this.fieldCommand(args, { path: ViceMonitorTools.path }, (values) => `undump ${values.path}`, "send");
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool("directory_change", "Change VICE's host working directory.", {
            path: ViceMonitorTools.path,
        }),
    )
    directoryChange(args: ToolArguments): Promise<string> {
        return this.fieldCommand(args, { path: ViceMonitorTools.path }, (values) => `cd ${values.path}`);
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool("directory_create", "Create a directory on the VICE host.", {
            path: ViceMonitorTools.path,
        }),
    )
    directoryCreate(args: ToolArguments): Promise<string> {
        return this.fieldCommand(args, { path: ViceMonitorTools.path }, (values) => `mkdir ${values.path}`);
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool("directory_remove", "Remove a directory on the VICE host.", {
            path: ViceMonitorTools.path,
        }),
    )
    directoryRemove(args: ToolArguments): Promise<string> {
        return this.fieldCommand(args, { path: ViceMonitorTools.path }, (values) => `rmdir ${values.path}`);
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool("log_file", "Set the monitor's host log filename.", { path: ViceMonitorTools.path }),
    )
    logFile(args: ToolArguments): Promise<string> {
        return this.fieldCommand(args, { path: ViceMonitorTools.path }, (values) => `logname ${values.path}`);
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool("record", "Start recording monitor commands to a host file.", {
            path: ViceMonitorTools.path,
        }),
    )
    record(args: ToolArguments): Promise<string> {
        return this.fieldCommand(args, { path: ViceMonitorTools.path }, (values) => `record ${values.path}`);
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "playback",
            "Execute a trusted monitor script. May write files, resume, or terminate VICE. No success acknowledgment.",
            { path: ViceMonitorTools.path },
        ),
    )
    playback(args: ToolArguments): Promise<string> {
        return this.fieldCommand(args, { path: ViceMonitorTools.path }, (values) => `playback ${values.path}`, "send");
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "resources_load",
            "Load a host resource file; settings may change monitor availability.",
            {
                path: ViceMonitorTools.path,
            },
        ),
    )
    resourcesLoad(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            { path: ViceMonitorTools.path },
            (values) => `load_resources ${values.path}`,
            "send",
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool("resources_save", "Save VICE resources to a host file.", {
            path: ViceMonitorTools.path,
        }),
    )
    resourcesSave(args: ToolArguments): Promise<string> {
        return this.fieldCommand(args, { path: ViceMonitorTools.path }, (values) => `save_resources ${values.path}`);
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "directory_list",
            "List a directory on the VICE host.",
            { path: ViceMonitorTools.optional(ViceMonitorTools.path) },
            false,
        ),
    )
    directoryList(args: ToolArguments): Promise<string> {
        return this.fieldCommand(args, { path: ViceMonitorTools.optional(ViceMonitorTools.path) }, (values) =>
            ViceMonitorTools.parts("dir", values.path ? values.path.slice(1, -1) : ""),
        );
    }

    @McpUtils.tool(ViceMonitorTools.fieldTool("directory_current", "Show VICE's host working directory.", {}, false))
    directoryCurrent(args: ToolArguments): Promise<string> {
        return this.fieldCommand(args, {}, () => "pwd");
    }

    @McpUtils.tool(ViceMonitorTools.fieldTool("record_stop", "Stop monitor command recording.", {}))
    recordStop(args: ToolArguments): Promise<string> {
        return this.fieldCommand(args, {}, () => "stop");
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "comment",
            "Record a comment in the monitor command log.",
            {
                text: ViceMonitorTools.text(/^[^\r\n\0]+$/, "comment text", 1024),
            },
            false,
        ),
    )
    comment(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            { text: ViceMonitorTools.text(/^[^\r\n\0]+$/, "comment text", 1024) },
            (values) => `; ${values.text}`,
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool("log", "Query or configure monitor output logging to a host file.", {
            state: ViceMonitorTools.optional(ViceMonitorTools.state),
        }),
    )
    log(args: ToolArguments): Promise<string> {
        return this.fieldCommand(args, { state: ViceMonitorTools.optional(ViceMonitorTools.state) }, (values) =>
            ViceMonitorTools.parts("log", values.state),
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "resource_get",
            "Read raw name=value. Numeric enums require their documented mapping; values alone do not identify the machine.",
            { name: ViceMonitorTools.quoted("a VICE resource name") },
            false,
        ),
    )
    resourceGet(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            { name: ViceMonitorTools.quoted("a VICE resource name") },
            (values) => `resourceget ${values.name}`,
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "resource_set",
            "Set a VICE resource. Can affect host access or disable the remote monitor; no success acknowledgment.",
            {
                name: ViceMonitorTools.quoted("a VICE resource name"),
                value: ViceMonitorTools.quoted("a resource value", true),
            },
        ),
    )
    resourceSet(args: ToolArguments): Promise<string> {
        const fields = {
            name: ViceMonitorTools.quoted("a VICE resource name"),
            value: ViceMonitorTools.quoted("a resource value", true),
        };
        return this.fieldCommand(args, fields, (values) => `resourceset ${values.name} ${values.value}`, "send");
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "media_attach",
            "Attach a disk, tape (device 1), or cartridge (device 32) image from the VICE host.",
            {
                path: ViceMonitorTools.path,
                device: ViceMonitorTools.mediaDevice,
            },
        ),
    )
    mediaAttach(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            { path: ViceMonitorTools.path, device: ViceMonitorTools.mediaDevice },
            (values) => `attach ${values.path} ${values.device}`,
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool("media_detach", "Detach media from a device.", {
            device: ViceMonitorTools.mediaDevice,
        }),
    )
    mediaDetach(args: ToolArguments): Promise<string> {
        return this.fieldCommand(args, { device: ViceMonitorTools.mediaDevice }, (values) => `detach ${values.device}`);
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "autostart",
            "Autoload/autostart a host program or image. May reset/resume the machine; returns after sending only.",
            {
                path: ViceMonitorTools.path,
                index: ViceMonitorTools.optional(ViceMonitorTools.number(1, 65535)),
            },
        ),
    )
    autostart(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            { path: ViceMonitorTools.path, index: ViceMonitorTools.optional(ViceMonitorTools.number(1, 65535)) },
            (values) => ViceMonitorTools.parts("autostart", values.path, values.index),
            "send",
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "autoload",
            "Autoload/autostart a host program or image. May reset/resume the machine; returns after sending only.",
            {
                path: ViceMonitorTools.path,
                index: ViceMonitorTools.optional(ViceMonitorTools.number(1, 65535)),
            },
        ),
    )
    autoload(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            { path: ViceMonitorTools.path, index: ViceMonitorTools.optional(ViceMonitorTools.number(1, 65535)) },
            (values) => ViceMonitorTools.parts("autoload", values.path, values.index),
            "send",
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "program_load",
            "Load a program; optional address overrides its load address and skips the two-byte header.",
            ViceMonitorTools.fileInput,
        ),
    )
    programLoad(args: ToolArguments): Promise<string> {
        return this.fieldCommand(args, ViceMonitorTools.fileInput, (values) =>
            ViceMonitorTools.parts("load", values.path, values.device, values.address),
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "basic_load",
            "Load a BASIC program and set BASIC pointers.",
            ViceMonitorTools.fileInput,
        ),
    )
    basicLoad(args: ToolArguments): Promise<string> {
        return this.fieldCommand(args, ViceMonitorTools.fileInput, (values) =>
            ViceMonitorTools.parts("loadbasic", values.path, values.device, values.address),
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "program_verify",
            "Compare a program file with memory, respecting its load-address header.",
            ViceMonitorTools.fileInput,
            false,
        ),
    )
    programVerify(args: ToolArguments): Promise<string> {
        return this.fieldCommand(args, ViceMonitorTools.fileInput, (values) =>
            ViceMonitorTools.parts("verify", values.path, values.device, values.address),
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool("binary_load", "Load raw bytes without a load-address header.", {
            path: ViceMonitorTools.path,
            device: ViceMonitorTools.fileDevice,
            address: ViceMonitorTools.address(),
        }),
    )
    binaryLoad(args: ToolArguments): Promise<string> {
        const fields = {
            path: ViceMonitorTools.path,
            device: ViceMonitorTools.fileDevice,
            address: ViceMonitorTools.address(),
        };
        return this.fieldCommand(args, fields, (values) => `bload ${values.path} ${values.device} ${values.address}`);
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "binary_verify",
            "Compare raw file bytes with memory.",
            {
                path: ViceMonitorTools.path,
                device: ViceMonitorTools.fileDevice,
                address: ViceMonitorTools.address(),
            },
            false,
        ),
    )
    binaryVerify(args: ToolArguments): Promise<string> {
        const fields = {
            path: ViceMonitorTools.path,
            device: ViceMonitorTools.fileDevice,
            address: ViceMonitorTools.address(),
        };
        return this.fieldCommand(args, fields, (values) => `bverify ${values.path} ${values.device} ${values.address}`);
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "program_save",
            "Save a memory range to a file. program_save includes a two-byte load address; binary_save writes raw bytes.",
            {
                path: ViceMonitorTools.path,
                device: ViceMonitorTools.fileDevice,
                ...ViceMonitorTools.range,
            },
        ),
    )
    programSave(args: ToolArguments): Promise<string> {
        const fields = { path: ViceMonitorTools.path, device: ViceMonitorTools.fileDevice, ...ViceMonitorTools.range };
        return this.fieldCommand(
            args,
            fields,
            (values) => `save ${values.path} ${values.device} ${ViceMonitorTools.addresses(values)}`,
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "binary_save",
            "Save a memory range to a file. program_save includes a two-byte load address; binary_save writes raw bytes.",
            {
                path: ViceMonitorTools.path,
                device: ViceMonitorTools.fileDevice,
                ...ViceMonitorTools.range,
            },
        ),
    )
    binarySave(args: ToolArguments): Promise<string> {
        const fields = { path: ViceMonitorTools.path, device: ViceMonitorTools.fileDevice, ...ViceMonitorTools.range };
        return this.fieldCommand(
            args,
            fields,
            (values) => `bsave ${values.path} ${values.device} ${ViceMonitorTools.addresses(values)}`,
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "disk_list",
            "List disk contents from the selected virtual drive.",
            {
                device: ViceMonitorTools.optional(ViceMonitorTools.enumeration([8, 9, 10, 11])),
            },
            false,
        ),
    )
    diskList(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            { device: ViceMonitorTools.optional(ViceMonitorTools.enumeration([8, 9, 10, 11])) },
            (values) => ViceMonitorTools.parts("list", values.device),
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "disk_command",
            "Send a virtual drive-8 DOS command. Can rename, scratch, or format disk contents. No monitor-command separators allowed.",
            {
                command: ViceMonitorTools.text(/^[^;\r\n\0]+$/, "one virtual-drive DOS command", 256),
            },
        ),
    )
    diskCommand(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            { command: ViceMonitorTools.text(/^[^;\r\n\0]+$/, "one virtual-drive DOS command", 256) },
            (values) => `@${values.command}`,
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool("block_read", "Read a drive-8 disk block, optionally copying it into memory.", {
            track: ViceMonitorTools.number(1, 255),
            sector: ViceMonitorTools.number(0, 255),
            address: ViceMonitorTools.optional(ViceMonitorTools.address()),
        }),
    )
    blockRead(args: ToolArguments): Promise<string> {
        const fields = {
            track: ViceMonitorTools.number(1, 255),
            sector: ViceMonitorTools.number(0, 255),
            address: ViceMonitorTools.optional(ViceMonitorTools.address()),
        };
        return this.fieldCommand(args, fields, (values) =>
            ViceMonitorTools.parts("block_read", values.track, values.sector, values.address),
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool("block_write", "Write memory to a drive-8 disk block. Modifies disk contents.", {
            track: ViceMonitorTools.number(1, 255),
            sector: ViceMonitorTools.number(0, 255),
            address: ViceMonitorTools.address(),
        }),
    )
    blockWrite(args: ToolArguments): Promise<string> {
        const fields = {
            track: ViceMonitorTools.number(1, 255),
            sector: ViceMonitorTools.number(0, 255),
            address: ViceMonitorTools.address(),
        };
        return this.fieldCommand(
            args,
            fields,
            (values) => `block_write ${values.track} ${values.sector} ${values.address}`,
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "tape_control",
            "Control the datasette: 0 stop, 1 start, 2 forward, 3 rewind, 4 record, 5 reset, 6 reset counter.",
            {
                command: ViceMonitorTools.enumeration([0, 1, 2, 3, 4, 5, 6], true),
            },
        ),
    )
    tapeControl(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            { command: ViceMonitorTools.enumeration([0, 1, 2, 3, 4, 5, 6], true) },
            (values) => `tapectrl ${values.command}`,
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool("tape_offset", "Query or set the attached tape's offset.", {
            offset: ViceMonitorTools.optional(ViceMonitorTools.number(0, 2147483647)),
        }),
    )
    tapeOffset(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            { offset: ViceMonitorTools.optional(ViceMonitorTools.number(0, 2147483647)) },
            (values) => ViceMonitorTools.parts("tapeoffs", values.offset),
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "screenshot",
            "Save an emulator screenshot to a host file. Formats: 0 BMP, 1 PCX, 2 PNG, 3 GIF, 4 IFF.",
            {
                path: ViceMonitorTools.path,
                format: ViceMonitorTools.optional(ViceMonitorTools.enumeration([0, 1, 2, 3, 4], true)),
            },
        ),
    )
    screenshot(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            {
                path: ViceMonitorTools.path,
                format: ViceMonitorTools.optional(ViceMonitorTools.enumeration([0, 1, 2, 3, 4], true)),
            },
            (values) => ViceMonitorTools.parts("screenshot", values.path, values.format),
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "profile_control",
            "Enable profiling (clears existing data) or disable it. Requires profiling support in VICE.",
            {
                state: ViceMonitorTools.enumeration(["on", "off"]),
            },
        ),
    )
    profileControl(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            { state: ViceMonitorTools.enumeration(["on", "off"]) },
            (values) => `profile ${values.state}`,
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "profile_flat",
            "Show functions sorted by self time; requires VICE profiling support.",
            {
                count: ViceMonitorTools.optional(ViceMonitorTools.number(1, 1000, true)),
            },
            false,
        ),
    )
    profileFlat(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            { count: ViceMonitorTools.optional(ViceMonitorTools.number(1, 1000, true)) },
            (values) => ViceMonitorTools.parts("profile flat", values.count),
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "profile_graph",
            "Show a profiling call graph, optionally scoped to a context and depth.",
            {
                context: ViceMonitorTools.optional(ViceMonitorTools.number(0, 2147483647, true)),
                depth: ViceMonitorTools.optional(ViceMonitorTools.number(1, 100, true)),
            },
            false,
        ),
    )
    profileGraph(args: ToolArguments): Promise<string> {
        const fields = {
            context: ViceMonitorTools.optional(ViceMonitorTools.number(0, 2147483647, true)),
            depth: ViceMonitorTools.optional(ViceMonitorTools.number(1, 100, true)),
        };
        return this.fieldCommand(args, fields, (values) =>
            ViceMonitorTools.parts("profile graph", values.context, values.depth ? `depth ${values.depth}` : ""),
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "profile_function",
            "Show aggregate function profiling statistics.",
            { function: ViceMonitorTools.address() },
            false,
        ),
    )
    profileFunction(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            { function: ViceMonitorTools.address() },
            (values) => `profile func ${values.function}`,
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "profile_disassemble",
            "Disassemble a profiled function with instruction statistics.",
            { function: ViceMonitorTools.address() },
            false,
        ),
    )
    profileDisassemble(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            { function: ViceMonitorTools.address() },
            (values) => `profile disass ${values.function}`,
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool("profile_clear", "Clear profiling statistics for a function.", {
            function: ViceMonitorTools.address(),
        }),
    )
    profileClear(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            { function: ViceMonitorTools.address() },
            (values) => `profile clear ${values.function}`,
        );
    }

    @McpUtils.tool(
        ViceMonitorTools.fieldTool(
            "profile_context",
            "Show profiling data for a calling context.",
            {
                context: ViceMonitorTools.number(0, 2147483647, true),
            },
            false,
        ),
    )
    profileContext(args: ToolArguments): Promise<string> {
        return this.fieldCommand(
            args,
            { context: ViceMonitorTools.number(0, 2147483647, true) },
            (values) => `profile context ${values.context}`,
        );
    }

    private static fieldTool(
        name: string,
        description: string,
        fields: Record<string, Field>,
        destructive = true,
    ): McpToolMetadata {
        return McpUtils.toolMetadata(`vice_${name}`, `${description} Auto-connects and may pause emulation.`, fields, {
            readOnlyHint: false,
            destructiveHint: destructive,
        });
    }

    private static formatExpression(value: unknown): string {
        if (
            typeof value !== "string" ||
            !value.trim() ||
            value.length > 1024 ||
            /[\r\n]/.test(value) ||
            !ViceMonitorTools.EXPRESSION.test(value)
        ) {
            throw new Error(
                "Expected a single-line VICE expression without quotes or command separators (maximum 1024 characters).",
            );
        }
        return value.trim();
    }

    private static addresses(args: Tokens): string {
        const end = args.end || args.start;
        if (
            /^\$[0-9a-f]+$/i.test(args.start) &&
            /^\$[0-9a-f]+$/i.test(end) &&
            parseInt(end.slice(1), 16) < parseInt(args.start.slice(1), 16)
        ) {
            throw new Error("The end address must not precede the start address.");
        }
        return `${args.start} ${end}`;
    }

    private static address(): Field {
        return {
            schema: {
                oneOf: [
                    { type: "integer", minimum: 0, maximum: 65535 },
                    { type: "string", pattern: this.ADDRESS.source },
                ],
                description:
                    "Numeric address or .label in the current device; numeric strings may include C:/8:/9:/10:/11: prefixes.",
            },
            format: (value) => {
                if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 65535) {
                    return `$${value.toString(16).padStart(4, "0")}`;
                }
                if (typeof value === "string" && !/[\r\n]/.test(value) && this.ADDRESS.test(value)) {
                    return value;
                }
                throw new Error(
                    "Expected an address from 0 to 65535, a .label, or a space-qualified address such as 8:$1000.",
                );
            },
        };
    }
}
