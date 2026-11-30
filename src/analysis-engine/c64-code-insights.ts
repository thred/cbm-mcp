import type {
    C64ControlFlowGraph,
    C64EntryPointSource,
    C64InterruptKind,
    C64ReferenceTarget,
} from "./c64-control-flow.js";

export interface C64CodeCaller {
    readonly from: number;
    readonly edge: "call" | "basic-sys";
}

export interface C64InterruptProvenance {
    readonly interrupt: C64InterruptKind;
    readonly vectorAddress: number;
    readonly handlerAddress: number;
    readonly path: readonly number[];
    readonly certainty: "conventional";
}

export interface C64SelfModificationSite {
    readonly from: number;
    readonly match: "direct" | "possible" | "unresolved";
    readonly target: C64ReferenceTarget;
    readonly affectedInstructions: readonly number[];
}

export interface C64CodeInsight {
    readonly address: number;
    readonly sources: readonly C64EntryPointSource[];
    readonly blockCount: number;
    readonly instructionCount: number;
    readonly staticCallSites: number;
    readonly basicSysCallSites: number;
    readonly callers: readonly C64CodeCaller[];
    readonly interrupts: readonly C64InterruptProvenance[];
    readonly selfModification: {
        readonly direct: number;
        readonly possible: number;
        readonly unresolved: number;
        readonly sites: readonly C64SelfModificationSite[];
        readonly sitesTruncated: boolean;
    };
}

export interface C64CodeInsightSummary {
    readonly routines: number;
    readonly interruptRoutines: number;
    readonly selfModifyingRoutines: number;
    readonly staticCallSites: number;
    readonly basicSysCallSites: number;
    readonly unresolvedWriteSites: number;
}

const insightCache = new WeakMap<C64ControlFlowGraph, readonly C64CodeInsight[]>();

function routineInstructions(graph: C64ControlFlowGraph, entry: number) {
    const entryAddresses = new Set(graph.entryPoints.map((item) => item.address));
    const blocks = new Map(graph.blocks.map((block) => [block.start, block]));
    const pending = [entry];
    const visited = new Set<number>();
    const instructions = new Set<number>();
    let blockCount = 0;

    for (let cursor = 0; cursor < pending.length; cursor++) {
        const start = pending[cursor];
        if (visited.has(start) || (start !== entry && entryAddresses.has(start))) {
            continue;
        }
        visited.add(start);
        const block = blocks.get(start);
        if (!block) {
            continue;
        }
        blockCount++;
        for (const instruction of block.instructions) {
            instructions.add(instruction.address);
        }
        for (const edge of block.outgoing) {
            if (
                edge.target !== undefined &&
                (edge.kind === "fallthrough" || edge.kind === "branch" || edge.kind === "jump") &&
                blocks.has(edge.target)
            ) {
                pending.push(edge.target);
            }
        }
    }

    return { blockCount, instructions };
}

function interruptPaths(
    graph: C64ControlFlowGraph,
    routines: readonly { address: number }[],
    memberships: ReadonlyMap<number, ReturnType<typeof routineInstructions>>,
): Map<string, C64InterruptProvenance[]> {
    const addresses = new Set(routines.map((routine) => routine.address));
    const transfers = new Map<number, number[]>();
    for (const edge of graph.edges) {
        if ((edge.kind === "call" || edge.kind === "jump") && edge.target !== undefined && addresses.has(edge.target)) {
            const list = transfers.get(edge.from) ?? [];
            list.push(edge.target);
            transfers.set(edge.from, list);
        }
    }
    const owners = new Map<number, number[]>();
    for (const routine of routines) {
        for (const instruction of memberships.get(routine.address)!.instructions) {
            const list = owners.get(instruction) ?? [];
            list.push(routine.address);
            owners.set(instruction, list);
        }
    }
    const callees = new Map<number, Set<number>>();
    for (const [from, targets] of transfers) {
        for (const caller of owners.get(from) ?? []) {
            const list = callees.get(caller) ?? new Set<number>();
            for (const target of targets) {
                list.add(target);
            }
            callees.set(caller, list);
        }
    }

    const result = new Map<string, C64InterruptProvenance[]>();
    for (const vector of graph.interruptVectors) {
        if (!addresses.has(vector.handlerAddress)) {
            continue;
        }
        const pending = [{ address: vector.handlerAddress, path: [vector.handlerAddress] }];
        const shortest = new Map<number, number[]>();
        for (let cursor = 0; cursor < pending.length; cursor++) {
            const current = pending[cursor];
            const prior = shortest.get(current.address);
            if (prior !== undefined && prior.length <= current.path.length) {
                continue;
            }
            shortest.set(current.address, current.path);
            for (const target of callees.get(current.address) ?? []) {
                pending.push({ address: target, path: [...current.path, target] });
            }
        }
        for (const [address, path] of shortest) {
            const key = `${address}:${vector.interrupt}:${vector.vectorAddress}`;
            result.set(key, [
                ...(result.get(key) ?? []),
                {
                    interrupt: vector.interrupt,
                    vectorAddress: vector.vectorAddress,
                    handlerAddress: vector.handlerAddress,
                    path,
                    certainty: vector.certainty,
                },
            ]);
        }
    }
    return result;
}

function selfModificationSites(graph: C64ControlFlowGraph): Map<number, C64SelfModificationSite[]> {
    const codeBytes = new Map<number, number[]>();
    for (const instruction of graph.instructions) {
        for (let offset = 0; offset < instruction.bytes.length; offset++) {
            const address = instruction.address + offset;
            const owners = codeBytes.get(address) ?? [];
            owners.push(instruction.address);
            codeBytes.set(address, owners);
        }
    }
    const sitesByInstruction = new Map<number, C64SelfModificationSite[]>();
    for (const reference of graph.references) {
        if (reference.access !== "write") {
            continue;
        }
        const affected = new Set<number>();
        if (reference.target.kind === "direct") {
            for (const instruction of codeBytes.get(reference.target.address) ?? []) {
                affected.add(instruction);
            }
            if (affected.size === 0) {
                continue;
            }
        } else if (reference.target.kind === "indexed") {
            for (let index = 0; index <= 0xff; index++) {
                const address =
                    reference.target.wrap === "zero-page"
                        ? (reference.target.base + index) & 0xff
                        : (reference.target.base + index) & 0xffff;
                for (const instruction of codeBytes.get(address) ?? []) {
                    affected.add(instruction);
                }
            }
            if (affected.size === 0) {
                continue;
            }
        }
        const site: C64SelfModificationSite = {
            from: reference.from,
            match:
                reference.target.kind === "direct"
                    ? "direct"
                    : reference.target.kind === "indexed"
                      ? "possible"
                      : "unresolved",
            target: reference.target,
            affectedInstructions: [...affected].sort((a, b) => a - b),
        };
        const list = sitesByInstruction.get(reference.from) ?? [];
        list.push(site);
        sitesByInstruction.set(reference.from, list);
    }
    return sitesByInstruction;
}

function selfModification(
    instructionAddresses: ReadonlySet<number>,
    sitesByInstruction: ReadonlyMap<number, readonly C64SelfModificationSite[]>,
): C64CodeInsight["selfModification"] {
    const sites: C64SelfModificationSite[] = [];
    for (const address of instructionAddresses) {
        for (const site of sitesByInstruction.get(address) ?? []) {
            sites.push(site);
        }
    }

    sites.sort((a, b) => a.from - b.from || a.match.localeCompare(b.match));
    return {
        direct: sites.filter((site) => site.match === "direct").length,
        possible: sites.filter((site) => site.match === "possible").length,
        unresolved: sites.filter((site) => site.match === "unresolved").length,
        sites: sites.slice(0, 25),
        sitesTruncated: sites.length > 25,
    };
}

export function analyzeC64CodeInsights(graph: C64ControlFlowGraph): readonly C64CodeInsight[] {
    const cached = insightCache.get(graph);
    if (cached) {
        return cached;
    }
    const blockStarts = new Set(graph.blocks.map((block) => block.start));
    const sources = new Map<number, Set<C64EntryPointSource>>();
    for (const entry of graph.entryPoints) {
        if (!blockStarts.has(entry.address)) {
            continue;
        }
        const list = sources.get(entry.address) ?? new Set<C64EntryPointSource>();
        list.add(entry.source);
        sources.set(entry.address, list);
    }
    const routines = [...sources.keys()].sort((a, b) => a - b).map((address) => ({ address }));
    const memberships = new Map(routines.map(({ address }) => [address, routineInstructions(graph, address)] as const));
    const interrupts = interruptPaths(graph, routines, memberships);
    const writes = selfModificationSites(graph);
    const basicSys = new Map<number, number[]>();
    for (const program of graph.basicPrograms) {
        for (const line of program.lines) {
            for (const reference of line.sysReferences) {
                if (reference.target !== undefined) {
                    const callers = basicSys.get(reference.target) ?? [];
                    callers.push(reference.address);
                    basicSys.set(reference.target, callers);
                }
            }
        }
    }

    const result = routines.map(({ address }) => {
        const routine = memberships.get(address)!;
        const callers = graph.callsTo(address).map((edge) => ({ from: edge.from, edge: "call" as const }));
        const basicSysCallers = (basicSys.get(address) ?? []).map((from) => ({
            from,
            edge: "basic-sys" as const,
        }));
        const allCallers = [...callers, ...basicSysCallers].sort(
            (a, b) => a.from - b.from || a.edge.localeCompare(b.edge),
        );
        const provenance = [...graph.interruptVectors]
            .flatMap((vector) => interrupts.get(`${address}:${vector.interrupt}:${vector.vectorAddress}`) ?? [])
            .sort(
                (a, b) =>
                    a.interrupt.localeCompare(b.interrupt) ||
                    a.vectorAddress - b.vectorAddress ||
                    a.path.length - b.path.length,
            );
        return {
            address,
            sources: [...sources.get(address)!].sort(),
            blockCount: routine.blockCount,
            instructionCount: routine.instructions.size,
            staticCallSites: callers.length,
            basicSysCallSites: basicSysCallers.length,
            callers: allCallers,
            interrupts: provenance,
            selfModification: selfModification(routine.instructions, writes),
        };
    });
    insightCache.set(graph, result);
    return result;
}

export function summarizeC64CodeInsights(items: readonly C64CodeInsight[]): C64CodeInsightSummary {
    return {
        routines: items.length,
        interruptRoutines: items.filter((item) => item.interrupts.length > 0).length,
        selfModifyingRoutines: items.filter(
            (item) => item.selfModification.direct > 0 || item.selfModification.possible > 0,
        ).length,
        staticCallSites: items.reduce((total, item) => total + item.staticCallSites, 0),
        basicSysCallSites: items.reduce((total, item) => total + item.basicSysCallSites, 0),
        unresolvedWriteSites: items.reduce((total, item) => total + item.selfModification.unresolved, 0),
    };
}
