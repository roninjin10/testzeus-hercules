// smithers-source: authored
// smithers-display-name: Run Hercules Feature
// smithers-description: Wrap one Gherkin feature run as durable, checkpointed tasks (planner → nav agent → executor → assertion) with a HumanTask gate before SecNavAgent and a Signal resume after trace upload. Lets reviewers `smithers fork <runId>` from the planner frame and `smithers replay` a flaky executor step instead of rerunning all of `make test`.
// smithers-tags: testing, gherkin, hercules
/** @jsxImportSource smithers-orchestrator */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createSmithers } from "smithers-orchestrator";
import { z } from "zod/v4";

const inputSchema = z.object({
  featurePath: z
    .string()
    .default("tests/future_test_features/productSearch/productSearch.feature")
    .describe("Path to the .feature file to run."),
  navAgent: z
    .enum(["browser", "api", "sec", "sql"])
    .default("browser")
    .describe("Which Hercules nav agent should drive the steps."),
  approveSec: z
    .boolean()
    .default(false)
    .describe("When navAgent='sec', a HumanTask gate must approve before SecNavAgent runs."),
});

const plannerSchema = z.object({
  feature: z.string(),
  scenarios: z.array(z.string()),
  navAgent: z.enum(["browser", "api", "sec", "sql"]),
  steps: z.array(z.string()),
  riskNotes: z.string().default(""),
});

const navSchema = z.object({
  agent: z.enum(["browser", "api", "sec", "sql"]),
  plan: z.string(),
  toolPlan: z.array(z.string()),
});

const executorSchema = z.object({
  ran: z.boolean(),
  exitCode: z.number().int().default(0),
  junitPath: z.string().default(""),
  tracePath: z.string().default(""),
  stdoutTail: z.string().default(""),
  durationMs: z.number().int().default(0),
});

const traceSchema = z.object({
  tracePath: z.string(),
  uploaded: z.boolean(),
  uploadUrl: z.string().default(""),
});

const assertSchema = z.object({
  passed: z.boolean(),
  failingScenarios: z.array(z.string()).default([]),
  summary: z.string(),
});

const SecApprovalGate = z.object({
  approved: z.boolean(),
  reviewer: z.string().default(""),
  reason: z.string().default(""),
});

function readFeature(path: string): string {
  const abs = resolve(process.cwd(), path);
  if (!existsSync(abs)) return "";
  try {
    return readFileSync(abs, "utf8");
  } catch {
    return "";
  }
}

function runPytest(featurePath: string): { exitCode: number; stdoutTail: string; durationMs: number } {
  const start = Date.now();
  try {
    const out = execFileSync(
      "uv",
      [
        "run",
        "pytest",
        "-v",
        "--maxfail=1",
        "--tb=short",
        "--junit-xml=tests/test_output.xml",
        featurePath,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    return { exitCode: 0, stdoutTail: out.split("\n").slice(-40).join("\n"), durationMs: Date.now() - start };
  } catch (err) {
    const e = err as { status?: number; stdout?: Buffer | string; stderr?: Buffer | string };
    const stdout = typeof e.stdout === "string" ? e.stdout : e.stdout?.toString() ?? "";
    const stderr = typeof e.stderr === "string" ? e.stderr : e.stderr?.toString() ?? "";
    return {
      exitCode: e.status ?? 1,
      stdoutTail: `${stdout}\n${stderr}`.split("\n").slice(-40).join("\n"),
      durationMs: Date.now() - start,
    };
  }
}

export default createSmithers({
  input: inputSchema,
  async *run(ctx) {
    const { featurePath, navAgent, approveSec } = ctx.input;

    // 1) PLANNER — read the .feature, extract scenarios + ordered Gherkin steps.
    const plan = yield ctx.task("planner", {
      schema: plannerSchema,
      run: () => {
        const text = readFeature(featurePath);
        const scenarios = text
          .split("\n")
          .filter((l) => /^\s*Scenario(?: Outline)?:/.test(l))
          .map((l) => l.replace(/^\s*Scenario(?: Outline)?:\s*/, "").trim());
        const steps = text
          .split("\n")
          .filter((l) => /^\s*(Given|When|Then|And|But)\s+/.test(l))
          .map((l) => l.trim());
        return {
          feature: featurePath,
          scenarios,
          navAgent,
          steps,
          riskNotes:
            navAgent === "sec"
              ? "SecNavAgent can probe authenticated endpoints; require human approval before run."
              : "",
        };
      },
    });

    // 2) (optional) APPROVAL GATE — only when SecNavAgent is on the path.
    if (navAgent === "sec" && !approveSec) {
      const gate = yield ctx.humanTask("approve-sec-nav", {
        schema: SecApprovalGate,
        prompt: `Approve SecNavAgent for ${plan.feature}? Plan: ${plan.steps.length} steps across ${plan.scenarios.length} scenario(s).`,
      });
      if (!gate.approved) {
        return { passed: false, reason: "sec-nav-agent rejected at approval gate", reviewer: gate.reviewer };
      }
    }

    // 3) NAV AGENT — translate steps → tool calls for the chosen Hercules agent.
    const nav = yield ctx.task("nav-agent", {
      schema: navSchema,
      run: () => ({
        agent: navAgent,
        plan: `Drive ${plan.steps.length} Gherkin steps via the ${navAgent} nav agent.`,
        toolPlan: plan.steps.map((s) => `${navAgent}.exec(${JSON.stringify(s)})`),
      }),
    });

    // 4) EXECUTOR — actually run pytest for this one feature. Checkpointed so
    //    a flaky executor frame can be `smithers replay`-ed without rerunning
    //    the whole `make test`.
    const exec = yield ctx.task("executor", {
      schema: executorSchema,
      run: () => {
        const r = runPytest(featurePath);
        return {
          ran: true,
          exitCode: r.exitCode,
          junitPath: "tests/test_output.xml",
          tracePath: "log_files/trace.zip",
          stdoutTail: r.stdoutTail,
          durationMs: r.durationMs,
        };
      },
    });

    // 5) TRACE UPLOAD — fire-and-wait. Resume via `smithers signal trace-uploaded`.
    yield ctx.signal("trace-uploaded", {
      schema: traceSchema,
      timeoutMs: 5 * 60 * 1000,
      defaultValue: { tracePath: exec.tracePath, uploaded: false, uploadUrl: "" },
    });

    // 6) ASSERTION — last durable frame; cheap to replay.
    const result = yield ctx.task("assertion", {
      schema: assertSchema,
      run: () => {
        const passed = exec.exitCode === 0;
        return {
          passed,
          failingScenarios: passed ? [] : plan.scenarios,
          summary: passed
            ? `${plan.scenarios.length} scenario(s) passed in ${exec.durationMs}ms`
            : `pytest exited ${exec.exitCode}. Tail:\n${exec.stdoutTail}`,
        };
      },
    });

    return result;
  },
});
