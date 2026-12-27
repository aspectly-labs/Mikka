import assert from "node:assert/strict";
import test from "node:test";
import { deploymentSwitch, overrideDeploymentSwitch } from "../deployment-switches";
import { FactoryError } from "./contract";
import { handleFactoryPost } from "./http";

const origin = "https://app.example";
const request = (headers: HeadersInit = { origin }, body = "{}") =>
  new Request(origin + "/api/factory/tasks/route", { method: "POST", headers, body });

test("Factory write gates reject before reading JSON or touching the store", async () => {
  const route = async () => { throw new Error("unexpected write"); };
  async function refused(req: Request, userId: string | null, status: number, error: string) {
    const result = await handleFactoryPost(req, userId, { route });
    assert.equal(result.status, status);
    assert.deepEqual(await result.json(), { error });
    assert.equal(result.headers.get("cache-control"), "private, no-store");
    assert.equal(req.bodyUsed, false);
  }
  await refused(request(), null, 401, "authRequired");
  await refused(request({}), "owner", 403, "originRejected");
  await refused(request({ origin: "https://other.example" }), "owner", 403, "originRejected");
  for (const name of ["issueTools", "factoryRouting", "factoryLifecycle"] as const) {
    const body = request({ origin }, name === "factoryLifecycle" ? "{" : "{}");
    const pending = handleFactoryPost(body, "owner", { route });
    assert.equal(body.bodyUsed, true);
    overrideDeploymentSwitch(name, false);
    try {
      const stopped = await pending;
      assert.equal(stopped.status, 404);
      assert.deepEqual(await stopped.json(), { error: "factoryLifecycleUnavailable" });
      await refused(request(), "owner", 404, "factoryLifecycleUnavailable");
    } finally {
      overrideDeploymentSwitch(name, undefined);
    }
  }
  assert.equal(deploymentSwitch("factoryRouting", { MIKKA_FACTORY_ROUTING_ENABLED: "true" }), false);
  assert.equal(deploymentSwitch("factoryLifecycle", { MIKKA_FACTORY_LIFECYCLE_ENABLED: "0" }), false);
});

test("invalid JSON and known Factory errors have stable responses, unexpected failures propagate", async () => {
  const fail = async () => { throw new Error("boom"); };
  const invalid = await handleFactoryPost(request({ origin }, "{"), "owner", { route: fail });
  assert.equal(invalid.status, 422);
  assert.deepEqual(await invalid.json(), { error: "factoryInvalid" });
  for (const [code, status] of [
    ["factoryNotFound", 404], ["factoryLifecycleUnavailable", 404], ["factoryInvalid", 422],
    ["factorySourceMismatch", 409], ["factoryRouteExists", 409], ["factoryReplayMismatch", 409],
    ["factoryStopped", 409], ["factoryStale", 409],
  ] as const) {
    const response = await handleFactoryPost(request(), "owner", { route: async () => { throw new FactoryError(code); } });
    assert.equal(response.status, status, code);
    assert.deepEqual(await response.json(), { error: code });
  }
  await assert.rejects(handleFactoryPost(request(), "owner", { route: fail }), /boom/);
});

test("routing masks both human lists and leaves invalid shapes for the strict store schema", async () => {
  const rationale = "use ghp_fixtureFixture1234";
  const mixed = { rationale, missingInformation: [rationale, 3], missingPermissions: [rationale] };
  for (const value of [null, [1], mixed]) {
    const result = await handleFactoryPost(request({ origin }, JSON.stringify(value)), "owner", {
      async route(_, input) {
        if (value === mixed) {
          const masked = input as typeof mixed;
          assert.match(masked.rationale, /REDACTED/);
          assert.deepEqual(masked.missingInformation, [masked.rationale, 3]);
          assert.deepEqual(masked.missingPermissions, [masked.rationale]);
        } else assert.deepEqual(input, value);
        throw new FactoryError("factoryInvalid");
      },
    });
    assert.equal(result.status, 422);
  }
});
