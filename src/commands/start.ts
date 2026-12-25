import { selectionForDeployment, type GlobalFlags } from "../lib/context.js";
import { loadDeployment, updateDeployment } from "../lib/state.js";
import { resolveDeploymentName } from "../lib/select.js";
import { assertPreflight } from "./doctor.js";
import { isInsufficientCapacity, startInstanceAndWait, waitForSsmOnline } from "../lib/aws.js";
import { establishPortForward, isForwardAlive } from "../lib/ssm.js";
import { flushInstanceUsage, reconcileLifecycle } from "../lib/history.js";
import { waitForModelHealthy } from "../lib/health.js";
import { LlmrunError, formatDuration, parseDuration } from "../lib/errors.js";
import { heading, info, warn, keyValues, spinner, bold } from "../lib/ui.js";

export interface StartOptions {
    /** Capacity-retry budget: a duration string (CLI default "30m"), or false for --no-wait. */
    wait?: string | false;
}

const RETRY_INTERVAL_MS = 30_000;

/**
 * Start the instance and wait for `running`, retrying while EC2 has no capacity.
 *
 * A stopped instance is pinned to its AZ (its EBS volume lives there), so
 * there is nothing to fail over to — waiting is the only in-place option, and
 * capacity usually returns within the hour. Any other error fails immediately.
 */
async function startWithCapacityRetry(
    sel: ReturnType<typeof selectionForDeployment>,
    state: ReturnType<typeof loadDeployment>,
    instanceId: string,
    waitSeconds: number
): Promise<void> {
    const startedAt = Date.now();
    const deadline = startedAt + waitSeconds * 1000;
    const waitedSeconds = () => Math.round((Date.now() - startedAt) / 1000);
    const spin = spinner("Starting the instance and waiting for 'running'");
    let attempts = 0;

    for (;;) {
        try {
            await startInstanceAndWait(sel, instanceId);
            spin.succeed(
                attempts > 0
                    ? `Instance running — capacity available after ${formatDuration(waitedSeconds())}`
                    : "Instance running"
            );

            return;
        } catch (err) {
            if (!isInsufficientCapacity(err)) {
                spin.stop();
                throw err;
            }

            const remainingMs = deadline - Date.now();

            if (remainingMs <= 0) {
                spin.fail(
                    attempts > 0
                        ? `Still no ${state.instanceType} capacity after ${formatDuration(waitedSeconds())}`
                        : `No ${state.instanceType} capacity`
                );
                throw new LlmrunError(
                    `No capacity for ${state.instanceType} in ${sel.region} right now.`,
                    [
                        `Options:`,
                        `  • Keep waiting: llmrun start ${state.name} --wait 2h`,
                        `  • Use a different instance type: edit instance_type in llmrun.yaml, then`,
                        `    llmrun down ${state.name} && llmrun up`,
                        `  • Move region (nothing is lost — the ledger is local and the model`,
                        `    re-downloads): llmrun down ${state.name} && llmrun up --region <region>`,
                    ].join("\n")
                );
            }

            attempts++;
            if (attempts === 1) {
                // Pause the spinner so the warning isn't overwritten by its next frame.
                spin.stop();
                warn(`No ${state.instanceType} capacity in ${sel.region} yet — retrying (Ctrl-C to stop).`);
                spin.start();
            }
            spin.text = `Waiting for capacity — attempt ${attempts}, ${formatDuration(Math.ceil(remainingMs / 1000))} left`;
            await new Promise((r) => setTimeout(r, Math.min(RETRY_INTERVAL_MS, remainingMs)));
            spin.text = `Starting the instance — attempt ${attempts + 1}`;
        }
    }
}

/** Restart a stopped deployment and re-establish its port-forward. */
export async function startCommand(
    flags: GlobalFlags,
    nameArg: string | undefined,
    opts: StartOptions = {}
): Promise<void> {
    const name = await resolveDeploymentName(nameArg);
    const state = loadDeployment(name);
    const sel = selectionForDeployment(state, flags);

    if (!state.instanceId) {
        throw new LlmrunError(`Deployment "${name}" has no instance.`, "It may never have finished `up`.");
    }

    // Parsed before preflight so a bad --wait fails without touching AWS.
    // Waiting out a capacity shortage is the default: it is the only in-place
    // fix, and failing fast just makes the user run `start` in a loop by hand.
    const waitSeconds = opts.wait === false ? 0 : parseDuration(opts.wait ?? "30m");

    await assertPreflight(sel);

    await startWithCapacityRetry(sel, state, state.instanceId, waitSeconds);

    // Open the new running window in the ledger (EC2 ground truth).
    await reconcileLifecycle(sel, state).catch(() => {
        // Best-effort — the next llmrun ls/stop/down reconciles.
    });

    // Re-establish the forward only when no live one exists — the check must cover
    // the plugin child outliving its recorded parent, or a healthy tunnel gets killed.
    if (!isForwardAlive(state.forwardPid)) {
        const ssmSpin = spinner("Waiting for the SSM agent to register");
        const online = await waitForSsmOnline(sel, state.instanceId);

        if (!online) {
            ssmSpin.fail("Instance did not register with SSM in time");
            throw new LlmrunError(
                "The instance never connected to SSM.",
                `Retry with \`llmrun connect ${name}\` once it's registered.`
            );
        }
        ssmSpin.succeed("SSM agent online");
        const pid = await establishPortForward(sel, state);
        updateDeployment(name, { forwardPid: pid });
    }

    // Best-effort: pull usage lines the instance monitor has staged so far.
    if (state.deploymentId) {
        try {
            await flushInstanceUsage(sel, state.instanceId, state.deploymentId);
            updateDeployment(name, { lastFlushAt: new Date().toISOString() });
        } catch {
            // Instance may be briefly unreachable — the next lifecycle command pulls it.
        }
    }

    const healthSpin = spinner(`Waiting for the model to be ready on localhost:${state.localPort}`);
    const healthy = await waitForModelHealthy(state.localPort);

    if (healthy) healthSpin.succeed("Model is ready");
    else {
        healthSpin.fail("Model did not become healthy in time");
        warn(`The port-forward is up, so the model may simply still be loading — check \`llmrun logs ${name}\`.`);
        warn(`Once it's ready, \`llmrun connect ${name}\` re-waits for readiness.`);
    }

    heading(`"${name}" is up`);
    keyValues([
        ["Endpoint", bold(`http://localhost:${state.localPort}/v1`)],
        ["Model name", state.hf_repo],
        ["Instance", `${state.instanceId} (${state.instanceType})`],
    ]);
    info(`Manage it: llmrun ls · llmrun logs ${name} · llmrun stop ${name}`);
}
