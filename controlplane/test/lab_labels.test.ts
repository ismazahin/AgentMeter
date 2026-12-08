// Phase 8 slice b: the leaderboard labels a lab setup by its input format and class scheme, and a
// lab run never pools with a public-dataset run (its settings fingerprint already differs).
import { describe, expect, it } from "vitest";
import { leaderboard } from "../../supabase/functions/agentmeter/src/analytics.ts";

const sess = (id: string, over: any) => ({
  session_id: id, input_type: "PCAP", n_flows: 10, labelled: true,
  metrics: { "m/a": { mean_latency_s: 1, n_flows: 10 }, "m/b": { mean_latency_s: 2, n_flows: 10 } },
  identity: { prepared_set_sha256: "set", gpu_label: "L4", settings_fingerprint: "fp" }, ...over,
});

describe("leaderboard labels lab setups and never mixes them with public runs", () => {
  it("carries input_format and class_scheme on a lab group, and keeps lab and public apart", () => {
    const labId = { prepared_set_sha256: "labset", gpu_label: "L4", settings_fingerprint: "fp-lab" };
    const lab1 = sess("l1", { input_format: "lab-v1", class_scheme: "lab-6", identity: labId });
    const lab2 = sess("l2", { input_format: "lab-v1", class_scheme: "lab-6", identity: labId });
    const pub = sess("p1", { input_format: null, class_scheme: "5-class",
                             identity: { prepared_set_sha256: "pubset", gpu_label: "L4", settings_fingerprint: "fp-pub" } });
    const lb = leaderboard([lab1, lab2, pub], "latency");
    expect(lb.groups.length).toBe(2);                                    // never pooled into one
    const labG = lb.groups.find((g: any) => g.input_format === "lab-v1");
    const pubG = lb.groups.find((g: any) => g.input_format !== "lab-v1");
    expect(labG.class_scheme).toBe("lab-6");
    expect(labG.sessions.slice().sort()).toEqual(["l1", "l2"]);          // both lab runs in one setup
    expect(pubG.class_scheme).toBe("5-class");
    expect(pubG.input_format).toBeNull();
    expect(pubG.sessions).toEqual(["p1"]);                               // the public run is its own setup
  });
});
