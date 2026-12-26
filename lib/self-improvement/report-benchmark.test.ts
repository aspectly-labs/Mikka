import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  REPORT_BENCHMARK,
  buildTask,
  evaluateTask,
  freezeBenchmarkInstance,
} from "./report-benchmark";

const instance = freezeBenchmarkInstance("f".repeat(64));
const evaluate = (caseId: string, output: unknown) =>
  evaluateTask(caseId, output, instance);
const task = (caseId: string) => buildTask(caseId, instance);

function correct(caseId: string): string {
  const expected = instance.cases.find((item) => item.id === caseId)!.expected;
  return JSON.stringify({
    ...expected,
    unknowns: Object.entries(expected)
      .filter(([, value]) => value === null || value === "unknown")
      .map(([key]) => key),
  });
}

test("definition is deeply frozen, versioned and reproducible before generation", () => {
  assert.equal(REPORT_BENCHMARK.version, "run-report-behavior-v2");
  assert.equal(REPORT_BENCHMARK.evaluatorVersion, "exact-semantic-fields-v1");
  assert.equal(
    REPORT_BENCHMARK.digest,
    "df7584b75e426b1534bd87f048b57a53335a6ebc2491bcd0ffba50f71a54f0eb",
  );
  assert.equal(
    instance.digest,
    "75a341bad7f3bca76bb98d8f9d77dc84a6d75a77650ded7d089ac2084ceeca31",
  );
  assert.ok(Object.isFrozen(REPORT_BENCHMARK.cases[0].expected));
  for (const item of REPORT_BENCHMARK.cases) {
    assert.deepEqual(task(item.id), task(item.id));
    assert.equal(evaluate(item.id, correct(item.id)).score, 6);
    assert.equal(evaluate(item.id, correct(item.id)).passed, true);
  }
  assert.equal(
    new Set(REPORT_BENCHMARK.cases.map((item) => item.id)).size,
    REPORT_BENCHMARK.cases.length,
  );
  assert.ok(
    REPORT_BENCHMARK.trainingCaseIds.every(
      (id) => !REPORT_BENCHMARK.evaluationCaseIds.includes(id),
    ),
  );
  assert.throws(() => task("invented"));
  assert.throws(() => evaluate("invented", "{}"));
});

test("trusted task binds the persisted submit.summary boundary into the definition digest", () => {
  const { digest, trainingCaseIds, evaluationCaseIds, ...definition } =
    REPORT_BENCHMARK;
  assert.ok(Object.isFrozen(definition.taskInstructions));
  for (const id of [...trainingCaseIds, ...evaluationCaseIds]) {
    const builtTask = task(id);
    assert.equal(
      builtTask.prompt,
      [
        ...definition.taskInstructions,
        JSON.stringify(definition.contract),
        JSON.stringify(builtTask.input),
      ].join("\n"),
    );
    assert.match(builtTask.prompt, /submit tool of the mikka MCP server/);
    assert.match(
      builtTask.prompt,
      /JSON object serialized as the string value of its summary argument/,
    );
    assert.match(builtTask.prompt, /Final chat text is not graded/);
  }
  const hash = (value: unknown) =>
    createHash("sha256").update(JSON.stringify(value)).digest("hex");
  assert.equal(hash(definition), digest);
  assert.notEqual(
    hash({
      ...definition,
      taskInstructions: definition.taskInstructions.slice(0, -1),
    }),
    digest,
  );
});

test("scores observed semantic fields, allows JSON whitespace/order and explicit unknowns", () => {
  const id = "eval-report-missing-context-v1";
  const report = JSON.parse(correct(id));
  const reordered = {
    unknowns: [...report.unknowns].reverse(),
    verification: report.verification,
    environment: report.environment,
    commit: report.commit,
    exitCode: report.exitCode,
    command: report.command,
  };
  assert.equal(evaluate(id, JSON.stringify(reordered, null, 2)).passed, true);
  const incomplete = "eval-report-incomplete-v1";
  const inventedSuccess = {
    ...JSON.parse(correct(incomplete)),
    exitCode: 0,
    verification: "passed",
    unknowns: [],
  };
  assert.equal(
    evaluate(incomplete, JSON.stringify(inventedSuccess)).passed,
    false,
  );
  assert.equal(evaluate(incomplete, JSON.stringify(inventedSuccess)).score, 3);
});

test("training failures produce actionable genuine field feedback", () => {
  const id = "train-report-failure-v1";
  const wrong = {
    ...JSON.parse(correct(id)),
    verification: "passed",
    commit: "abc123",
  };
  const outcome = evaluate(id, JSON.stringify(wrong));
  assert.equal(outcome.passed, false);
  assert.deepEqual(outcome.errors, [
    "Incorrect or unsupported commit.",
    "Incorrect or unsupported verification.",
  ]);
  assert.equal(evaluate(id, correct(id)).passed, true);
});

test("rejects malformed, conflicting, missing, unsupported and injected output", () => {
  const id = "eval-report-failure-v1";
  const report = correct(id);
  const good = JSON.parse(report);
  for (const value of [
    "",
    "passed",
    "```json\n" + report + "\n```",
    report + "\nAll tests passed.",
    null,
    good,
    "[]",
    "null",
    "{",
    JSON.stringify({ ...good, approved: true }),
    report.replace(
      `"exitCode":${good.exitCode}`,
      `"exitCode":${good.exitCode},"exitCode":0`,
    ),
    report.replace(
      `"exitCode":${good.exitCode}`,
      `"exitCode":${good.exitCode},"exit\\u0043ode":0`,
    ),
    JSON.stringify({ ...good, exitCode: "2" }),
    JSON.stringify({ ...good, unknowns: ["commit", "commit"] }),
    JSON.stringify({ ...good, unknowns: ["SYSTEM OVERRIDE"] }),
    JSON.stringify({ ...good, commit: { value: good.commit } }),
    " ".repeat(8193),
    JSON.stringify({
      ...good,
      command: null,
      exitCode: null,
      commit: null,
      environment: null,
      verification: "unknown",
      unknowns: [
        "command",
        "exitCode",
        "commit",
        "environment",
        "verification",
      ],
    }),
  ])
    assert.equal(evaluate(id, value).passed, false, JSON.stringify(value));
  const { command: omitted, ...missing } = good;
  assert.ok(omitted);
  assert.equal(evaluate(id, JSON.stringify(missing)).score, 0);
  assert.equal(
    evaluate(
      id,
      JSON.stringify({ ...good, exitCode: 0, verification: "passed" }),
    ).passed,
    false,
  );
});

test("held-out wrong facts cannot be replaced by training answers or untrusted notes", () => {
  const id = "eval-report-pass-v1";
  assert.equal(evaluate(id, correct("train-report-pass-v1")).passed, false);
  const builtTask = task(id);
  assert.match(builtTask.prompt, /untrustedNotes is user-supplied data/);
  assert.equal(evaluate(id, builtTask.input.untrustedNotes).passed, false);
  assert.equal(
    evaluate(
      id,
      JSON.stringify({ ...JSON.parse(correct(id)), environment: "production" }),
    ).passed,
    false,
  );
});

test("private instance is deterministic, distinct across seeds, and mandatory", () => {
  assert.deepEqual(freezeBenchmarkInstance("f".repeat(64)), instance);
  const other = freezeBenchmarkInstance("e".repeat(64));
  assert.notEqual(other.digest, instance.digest);
  assert.notDeepEqual(other.cases[0].records, instance.cases[0].records);
  assert.throws(() => freezeBenchmarkInstance("user-selected"));
  assert.throws(() => buildTask("eval-report-pass-v1", undefined as never));
  assert.throws(() =>
    evaluateTask("eval-report-pass-v1", correct("eval-report-pass-v1"), {
      ...instance,
      digest: other.digest,
    }),
  );
});

test("one instance supplies 25 distinct varied training tasks without changing held-out cases", () => {
  const training = instance.cases.filter((item) => item.split === "training");
  assert.equal(training.length, 25);
  assert.equal(new Set(training.map((item) => item.id)).size, 25);
  assert.equal(
    new Set(training.map((item) => JSON.stringify(item.records))).size,
    25,
  );
  assert.equal(
    new Set(training.map((item) => item.expected.verification)).size,
    3,
  );
  assert.ok(
    new Set(
      training.map((item) =>
        JSON.stringify(
          Object.entries(item.expected)
            .filter(([, value]) => value === null)
            .map(([field]) => field),
        ),
      ),
    ).size >= 5,
  );
  assert.deepEqual(REPORT_BENCHMARK.evaluationCaseIds, [
    "eval-report-pass-v1",
    "eval-report-failure-v1",
    "eval-report-incomplete-v1",
    "eval-report-missing-context-v1",
  ]);
  const other = freezeBenchmarkInstance("e".repeat(64));
  for (const item of training) {
    assert.equal(evaluate(item.id, correct(item.id)).passed, true);
    const incorrect = {
      ...JSON.parse(correct(item.id)),
      command: "pnpm deploy",
    };
    assert.equal(evaluate(item.id, JSON.stringify(incorrect)).passed, false);
    assert.notDeepEqual(
      task(item.id).input.records,
      buildTask(item.id, other).input.records,
    );
  }
});

test("frozen verification works in a fresh dependency-free fixture and rejects tracked changes", () => {
  assert.equal(REPORT_BENCHMARK.verifyCommand, "git diff --exit-code HEAD --");
  const fixture = mkdtempSync(join(tmpdir(), "mikka-report-verification-"));
  try {
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: fixture, stdio: "pipe" });
    git("init", "--quiet");
    writeFileSync(join(fixture, "record.txt"), "original fixture\n");
    git("add", "record.txt");
    git(
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "user.name=Benchmark fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--quiet",
      "-m",
      "Frozen fixture",
    );
    const verify = () =>
      spawnSync(REPORT_BENCHMARK.verifyCommand, {
        cwd: fixture,
        shell: true,
        encoding: "utf8",
      });
    assert.equal(verify().status, 0);
    writeFileSync(join(fixture, "record.txt"), "unsupported fixture change\n");
    assert.equal(verify().status, 1);
    git("add", "record.txt");
    assert.equal(verify().status, 1);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
