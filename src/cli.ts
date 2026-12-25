#!/usr/bin/env node
import { Command } from "commander";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { LlmrunError } from "./lib/errors.js";
import { error, dim } from "./lib/ui.js";
import type { GlobalFlags } from "./lib/context.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const packageJson = JSON.parse(readFileSync(join(__dirname, "../package.json"), "utf-8"));
const version = packageJson.version;

import { initCommand } from "./commands/init.js";
import { doctorCommand } from "./commands/doctor.js";
import { modelsCommand } from "./commands/models.js";
import { upCommand } from "./commands/up.js";
import { stopCommand } from "./commands/stop.js";
import { startCommand } from "./commands/start.js";
import { downCommand } from "./commands/down.js";
import { statusCommand } from "./commands/status.js";
import { connectCommand } from "./commands/connect.js";
import { disconnectCommand } from "./commands/disconnect.js";
import { sshCommand } from "./commands/ssh.js";
import { logsCommand } from "./commands/logs.js";
import { configCommand } from "./commands/config.js";
import { studioCommand } from "./commands/studio.js";
import { costCommand } from "./commands/cost.js";
import { historyCommand, historyExportCommand } from "./commands/history.js";

const program = new Command();

program
    .name("llmrun")
    .description("Run open-source LLMs on AWS EC2 — pick a model, get a local OpenAI-compatible endpoint.")
    .version(version)
    .option("--profile <name>", "AWS profile to use (overrides env/yaml/global config)")
    .option("--region <region>", "AWS region to use (overrides env/yaml/global config)");

/** Merge global options (from the root command) into a typed GlobalFlags object. */
function globals(cmd: Command): GlobalFlags {
    const opts = cmd.optsWithGlobals();

    return { profile: opts.profile, region: opts.region };
}

/** Tag a subcommand with a help group label (used by the custom formatter below). */
function inGroup(cmd: Command, name: string): Command {
    (cmd as any)._helpGroup = name;

    return cmd;
}

program.configureHelp({
    formatHelp(cmd, helper) {
        const pad = helper.padWidth(cmd, helper);
        const indent = "  ";
        const out: string[] = [];

        out.push(`Usage: ${helper.commandUsage(cmd)}\n`);

        const desc = helper.commandDescription(cmd);

        if (desc) out.push(`${desc}\n`);

        // The built-in `help` subcommand stays hidden to keep the grouping clean.
        const cmds = helper.visibleCommands(cmd).filter((c) => c.name() !== "help");
        const groups = new Map<string, Command[]>();

        for (const c of cmds) {
            const g: string = (c as any)._helpGroup ?? "Commands";

            if (!groups.has(g)) groups.set(g, []);
            groups.get(g)!.push(c);
        }

        const ordered = ["Basic", "Advanced"].filter((g) => groups.has(g));

        for (const g of groups.keys()) {
            if (g !== "Basic" && g !== "Advanced") ordered.push(g);
        }

        for (const groupName of ordered) {
            const list = groups.get(groupName);

            if (!list?.length) continue;
            out.push(groupName === "Commands" ? "Commands:" : `${groupName} Commands:`);

            for (const c of list) {
                out.push(`${indent}${helper.subcommandTerm(c).padEnd(pad)}  ${helper.subcommandDescription(c)}`);
            }
            out.push("");
        }

        const opts = helper.visibleOptions(cmd);

        if (opts.length) {
            out.push("Options:");

            for (const o of opts) {
                out.push(`${indent}${helper.optionTerm(o).padEnd(pad)}  ${helper.optionDescription(o)}`);
            }
            out.push("");
        }

        return out.join("\n");
    },
});

inGroup(
    program
        .command("init")
        .description("Scaffold an editable llmrun.yaml in the current folder")
        .option("-f, --force", "overwrite an existing llmrun.yaml")
        .action(async (opts, cmd) => {
            void globals(cmd);
            await initCommand({ force: opts.force });
        }),
    "Basic"
);

inGroup(
    program
        .command("models")
        .alias("catalog")
        .description("List models from the merged catalog with instance type and cost")
        .action(async (_opts, cmd) => {
            await modelsCommand(globals(cmd));
        }),
    "Basic"
);

inGroup(
    program
        .command("ls")
        .aliases(["status", "list"])
        .description("List deployments with state, local URL, and connection status")
        .action(async (_opts, cmd) => {
            await statusCommand(globals(cmd));
        }),
    "Basic"
);

inGroup(
    program
        .command("up")
        .description("Pick a model, preview cost, provision, and connect a local endpoint")
        .option("--name <instance>", "name for this deployment (defaults to the model alias)")
        .option("--port <port>", "local port to forward to (defaults to catalog base_port)", (v) => parseInt(v, 10))
        .option("-y, --yes", "skip the cost confirmation prompt")
        .action(async (opts, cmd) => {
            await upCommand(globals(cmd), { name: opts.name, port: opts.port, yes: opts.yes });
        }),
    "Basic"
);

inGroup(
    program
        .command("down [name]")
        .description("Destroy a deployment (terraform destroy)")
        .option("-y, --yes", "skip the confirmation prompt")
        .action(async (name, opts, cmd) => {
            await downCommand(globals(cmd), name, { yes: opts.yes });
        }),
    "Basic"
);

inGroup(
    program
        .command("studio")
        .description("Open the local dashboard (overview, metrics, logs, chat, history) at 127.0.0.1")
        .option("--port <port>", "port for the studio bridge (overrides studio_port)", (v) => parseInt(v, 10))
        .option("--no-browser", "don't open a browser automatically")
        .action(async (opts, cmd) => {
            await studioCommand(globals(cmd), { port: opts.port, browser: opts.browser });
        }),
    "Basic"
);

inGroup(
    program
        .command("start [name]")
        .description("Restart a stopped deployment and re-forward its endpoint")
        .option("--wait <duration>", 'how long to keep retrying while AWS has no capacity, e.g. "2h"', "30m")
        .option("--no-wait", "fail immediately instead of waiting for capacity")
        .action(async (name, opts, cmd) => {
            await startCommand(globals(cmd), name, { wait: opts.wait });
        }),
    "Basic"
);

inGroup(
    program
        .command("stop [name]")
        .description("Stop a deployment's instance (keeps disk + model cache)")
        .option("-w, --wait", "wait until the instance is fully stopped")
        .action(async (name, opts, cmd) => {
            await stopCommand(globals(cmd), name, { wait: opts.wait });
        }),
    "Basic"
);

inGroup(
    program
        .command("logs [name]")
        .description("Tail the model server's logs over SSM")
        .action(async (name, _opts, cmd) => {
            await logsCommand(globals(cmd), name);
        }),
    "Basic"
);

inGroup(
    program
        .command("cost")
        .description("Show compute + storage cost from the local usage ledger")
        .option("--since <range>", 'time range to cover, e.g. "30d", "12h", "90m" (default: all time)')
        .option("--model <alias>", "only this model alias")
        .action(async (opts, cmd) => {
            await costCommand(globals(cmd), { since: opts.since, model: opts.model });
        }),
    "Basic"
);

const history = program
    .command("history")
    .description("List every deployment recorded in the usage ledger (incl. destroyed)")
    .option("--clear", "delete the entire usage ledger (the only deletion path)")
    .action(async (opts, cmd) => {
        await historyCommand(globals(cmd), { clear: opts.clear });
    });
history
    .command("export <path>")
    .description("Export the ledger to a single-file .zip (laptop-replacement escape hatch)")
    .action(async (dest) => {
        await historyExportCommand(dest);
    });
inGroup(history, "Basic");

inGroup(
    program
        .command("doctor")
        .description("Check prerequisites (terraform, aws, SSM plugin, credentials, region)")
        .action(async (_opts, cmd) => {
            await doctorCommand(globals(cmd));
        }),
    "Advanced"
);

inGroup(
    program
        .command("connect [name]")
        .description("(Re)establish SSM port-forward(s) to local port(s)")
        .option("-a, --all", "connect every running deployment")
        .action(async (name, opts, cmd) => {
            await connectCommand(globals(cmd), name, { all: opts.all });
        }),
    "Advanced"
);

inGroup(
    program
        .command("disconnect [name]")
        .description("Tear down local port-forward(s) without stopping the instance")
        .option("-a, --all", "disconnect every deployment")
        .action(async (name, opts, cmd) => {
            await disconnectCommand(globals(cmd), name, { all: opts.all });
        }),
    "Advanced"
);

inGroup(
    program
        .command("ssh [name]")
        .description("Open an SSM shell on a deployment's instance")
        .action(async (name, _opts, cmd) => {
            await sshCommand(globals(cmd), name);
        }),
    "Advanced"
);

inGroup(
    program
        .command("config")
        .description("Show or edit global config (~/.llmrun/config.json)")
        .option("--set <key=value...>", "set a config value (profile, region, base_port, idle_timeout)")
        .action(async (opts, cmd) => {
            await configCommand(globals(cmd), { set: opts.set });
        }),
    "Advanced"
);

async function main(): Promise<void> {
    if (process.argv.length <= 2) {
        program.outputHelp();
        process.exit(0);
    }

    try {
        await program.parseAsync(process.argv);
    } catch (err) {
        // Inquirer throws this when the user Ctrl-C's a prompt.
        if (err instanceof Error && err.name === "ExitPromptError") {
            console.log("\nAborted.");
            process.exit(130);
        }
        if (err instanceof LlmrunError) {
            error(err.message);
            if (err.hint) console.error(dim("  " + err.hint));
            process.exit(1);
        }
        error((err as Error).message ?? String(err));
        process.exit(1);
    }
}

void main();
