import { afterEach, describe, expect, it, vi } from "vitest";
import { EC2Client, DescribeInstancesCommand, StartInstancesCommand } from "@aws-sdk/client-ec2";
import { isInsufficientCapacity, startInstanceAndWait } from "./aws.js";

const sel = { region: "us-east-1" } as Parameters<typeof startInstanceAndWait>[0];

type Snapshot = { state: string; reason?: string };

/** Stub EC2: StartInstances runs `onStart`, DescribeInstances returns `states` in order (last one repeats). */
function stubEc2(states: Snapshot[], onStart: () => void = () => {}) {
    let i = 0;
    vi.spyOn(EC2Client.prototype, "send").mockImplementation((async (cmd: unknown) => {
        if (cmd instanceof StartInstancesCommand) {
            onStart();

            return {};
        }
        if (cmd instanceof DescribeInstancesCommand) {
            const s = states[Math.min(i++, states.length - 1)]!;

            return {
                Reservations: [
                    {
                        Instances: [
                            {
                                InstanceId: "i-1",
                                State: { Name: s.state },
                                StateReason: s.reason ? { Code: s.reason } : undefined,
                            },
                        ],
                    },
                ],
            };
        }
        throw new Error("unexpected command");
    }) as never);
}

afterEach(() => vi.restoreAllMocks());

describe("startInstanceAndWait", () => {
    it("resolves once the instance is running", async () => {
        stubEc2([{ state: "pending" }, { state: "running" }]);
        await expect(startInstanceAndWait(sel, "i-1", 1000, 1)).resolves.toBeUndefined();
    });

    it("passes through a synchronous capacity error from StartInstances", async () => {
        const ice = Object.assign(new Error("no capacity"), { name: "InsufficientInstanceCapacity" });
        stubEc2([{ state: "stopped" }], () => {
            throw ice;
        });
        const err = await startInstanceAndWait(sel, "i-1", 1000, 1).catch((e) => e);
        expect(isInsufficientCapacity(err)).toBe(true);
    });

    it("reports a capacity error when the instance falls back to stopped after pending", async () => {
        stubEc2([{ state: "pending" }, { state: "stopped", reason: "Server.InsufficientInstanceCapacity" }]);
        const err = await startInstanceAndWait(sel, "i-1", 1000, 1).catch((e) => e);
        expect(isInsufficientCapacity(err)).toBe(true);
    });

    it("ignores a stale stopped + capacity reason seen before pending", async () => {
        stubEc2([
            { state: "stopped", reason: "Server.InsufficientInstanceCapacity" },
            { state: "pending" },
            { state: "running" },
        ]);
        await expect(startInstanceAndWait(sel, "i-1", 1000, 1)).resolves.toBeUndefined();
    });

    it("fails with a non-capacity error when stopped for another reason", async () => {
        stubEc2([{ state: "pending" }, { state: "stopped", reason: "Server.InternalError" }]);
        const err = await startInstanceAndWait(sel, "i-1", 1000, 1).catch((e) => e);
        expect(isInsufficientCapacity(err)).toBe(false);
        expect(String(err.message)).toContain("Server.InternalError");
    });
});
