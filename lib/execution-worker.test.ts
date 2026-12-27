import test from "node:test";
import assert from "node:assert/strict";
import {
  apiKeyWorkerDefinition,
  freezeWorkerDefinition,
  retryWorkerDefinition,
} from "./agent-kit/worker";
const base = {
  harness: "codex" as const,
  instructions: "",
  prompt: "task",
  parent: null,
  executionId: null,
};
test("subscription workers retain CLI auto unless a provider model is explicitly selected", () => {
  const subscription = {
    id: "10000000-0000-4000-8000-000000000001",
    modelId: "bound-model",
    route: "codex_cli",
  };
  const frozen = freezeWorkerDefinition({ ...base, subscription });
  assert.equal(Object.hasOwn(frozen, "model"), false);
  assert.equal(frozen.cliModelSelection, "auto");
  const selected = freezeWorkerDefinition({ ...base, subscription, model: subscription.modelId });
  assert.equal(selected.model, subscription.modelId);
  assert.equal(selected.cliModelSelection, "explicit");
  assert.equal(Object.hasOwn(freezeWorkerDefinition(base), "model"), false);
  assert.throws(() => freezeWorkerDefinition({ ...base, subscription, model: "slot-alias" }), /agentWorkerSubscriptionMismatch/);
});
test("explicit model and device stay frozen through retries", () => {
  const pinnedDeviceId = "10000000-0000-4000-8000-000000000002";
  const snapshot = freezeWorkerDefinition({
    ...base,
    model: "chosen-model",
    pinnedDeviceId,
  });
  const retry = retryWorkerDefinition(snapshot, "retry task")!;
  assert.equal(retry.model, "chosen-model");
  assert.equal(retry.pinnedDeviceId, pinnedDeviceId);
  assert.notEqual(retry.promptDigest, snapshot.promptDigest);
  assert.notEqual(
    snapshot.definitionDigest,
    freezeWorkerDefinition(base).definitionDigest,
  );
});

test("a fallback uses the newly admitted route's Pro and Daybreak settings", async () => {
  const { providerContinuationDefinition } = await import("./run-provider-fallback");
  const apiKey = { keyId: "10000000-0000-4000-8000-000000000002", model: "gpt-6.2-astra" };
  const entry = { id: "initial", model: apiKey.model, harness: "codex" as const, source: { kind: "api_key" as const, keyId: apiKey.keyId } };
  const source = freezeWorkerDefinition({ ...base, apiKey, modelDispatch: { mode: "preference", entry, pro: true, cyberAccessProgram: "daybreak_blue" } });
  const next = apiKeyWorkerDefinition(source, base.prompt, { ...apiKey, model: "other" });
  assert.equal(next.modelDispatch?.pro, undefined);
  assert.equal(next.modelDispatch?.cyberAccessProgram, undefined);
  assert.equal(providerContinuationDefinition(source, next, base.prompt).modelDispatch?.pro, undefined);
  assert.equal(providerContinuationDefinition(source, next, base.prompt).modelDispatch?.cyberAccessProgram, undefined);
  assert.equal(providerContinuationDefinition(next, source, base.prompt).modelDispatch?.pro, true);
  assert.equal(providerContinuationDefinition(next, source, base.prompt).modelDispatch?.cyberAccessProgram, "daybreak_blue");
});

test("quota retries keep the model and leave old route options on the original run", () => {
  const model = "reported-model";
  const key = { keyId: "10000000-0000-4000-8000-000000000002", model };
  const subscription = { id: "10000000-0000-4000-8000-000000000001", modelId: model, route: "codex_cli" };
  const entry = { id: "bound", model, harness: base.harness, source: { kind: "subscription" as const, connectionId: "connection" } };
  for (const shape of [{ version: 1, difficulty: "hard" }, { version: 2, required: "strongest" }] as const) {
    const routing = { ...shape, model, harness: base.harness, tier: "strongest", effort: "xhigh", reason: "difficulty_fit" } as const;
    const source = freezeWorkerDefinition({ ...base, model, subscription, modelDispatch: { mode: "preference", entry, routing, effort: "high", serviceTier: "fast" } });
    const before = structuredClone(source);
    const next = apiKeyWorkerDefinition(source, "resume", key);
    assert.equal(next.modelDispatch?.routing, undefined);
    assert.equal(next.modelDispatch?.effort, undefined);
    assert.equal(next.modelDispatch?.serviceTier, undefined);
    assert.equal(next.modelDispatch?.entry?.source.kind, "api_key");
    assert.equal(apiKeyWorkerDefinition(source, "replay", key).definitionDigest, next.definitionDigest);
    const other = { ...key, model: "other-model" };
    assert.throws(() => apiKeyWorkerDefinition(source, "resume", other), /agentWorkerApiKeyMismatch/);
    assert.throws(() => freezeWorkerDefinition({ ...base, apiKey: other, modelDispatch: { mode: "preference", routing } }), /agentWorkerApiKeyMismatch/);
    assert.deepEqual(source, before);
  }
});
