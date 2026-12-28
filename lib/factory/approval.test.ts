import assert from "node:assert/strict";
import test from "node:test";
import { approvalRequest } from "./approval-contract";
import { redactArtifact } from "./evidence";

test("approval schema cannot accept a client-supplied human identity", () => {
  assert.equal(
    approvalRequest.safeParse({
      actor: { userId: "owner", sessionId: "human" },
    }).success,
    false,
  );
  assert.deepEqual(
    redactArtifact({
      token: "fixture-only",
      text: "Bearer fixture-only secret=fixture-only",
      nested: { apiKey: "fixture-only" },
    }),
    {
      token: "[REDACTED]",
      text: "[REDACTED] secret=[REDACTED]",
      nested: { apiKey: "[REDACTED]" },
    },
  );
});

test("evidence masks an installation token and a JWT whole (shared credential patterns)", () => {
  const b64url = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const jwt = `${b64url({ alg: "ES256", typ: "JWT" })}.${b64url({ aud: "fixture" })}.${"Ab_cD-ef".repeat(8)}`;
  const installation = ["ghs", "1234567", jwt].join("_");
  assert.deepEqual(redactArtifact({ log: `pushed with ${installation}`, list: [`jwt ${jwt}`] }), { log: "pushed with [REDACTED]", list: ["jwt [REDACTED]"] });
});
