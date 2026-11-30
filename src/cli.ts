#!/usr/bin/env node

if (process.argv.length === 2) {
    await import("./stdio.js");
} else if (
    process.argv.length >= 3 &&
    process.argv.slice(2).includes("--http") &&
    process.argv
        .slice(2)
        .every((argument) => argument === "--http" || argument === "--verbose" || argument === "--debug")
) {
    await import("./http.js");
} else {
    console.error("Usage: cbm-mcp [--http [--verbose] [--debug]]");
    process.exitCode = 1;
}
