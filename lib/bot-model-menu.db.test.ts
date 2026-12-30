import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { assertE2eTarget } from "../tests/helpers/e2e-target.mjs";
import { gatewayCatalog } from "../tests/support/gateway-catalog";
// Subscription chats answer only on validated routes (lib/subscription-routes.ts); these tests run with both on.
process.env.MIKKA_EDITION = 'cloud'
process.env.MIKKA_BYOS_VALIDATED_MODEL_ROUTES = 'claude_cpa,codex_cpa'

/*
 * The composer's model picker against real Postgres (decision 2026-10-31-2330):
 * only usable credentials are listed, the choice is saved per bot, the
 * Coordinator's menu holds models only, a credential that went away shows as
 * unavailable, and the next run freezes the model the person picked.
 */
const databaseURL = process.env.E2E_DATABASE_URL;
if (databaseURL || process.env.REQUIRE_DB === "1") assertE2eTarget(databaseURL);

const FUTURE = "2099-01-01T00:00:00.000Z";
const quota = (used: number, resetsAt: string, provider = "claude") =>
  JSON.stringify({ vendor: provider === "codex" ? "codex" : "claude_code", source: "official", status: "ok", plan: provider === "codex" ? "Pro" : "Max", windows: [{ kind: "five_hour", used, resetsAt }], observedAt: new Date().toISOString() });

test("bot model menu: usable credentials, per-bot choice, Coordinator, unavailable, next run", { skip: !databaseURL }, async t => {
  const admin = new Pool({ connectionString: databaseURL });
  const schema = `bot_menu_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: databaseURL, options: `-c search_path=${schema}` });
  try {
    await pool.query(`CREATE TABLE "user" (id text PRIMARY KEY); INSERT INTO "user" VALUES ('alice'),('bob');
      CREATE TABLE devices (id uuid PRIMARY KEY,"ownerId" text,kind text,"removedAt" timestamptz,"lastSeenAt" timestamptz,"sessionOpenedAt" timestamptz,"sessionClosedAt" timestamptz,enabled boolean,"deviceType" text,name text,harnesses jsonb,"createdAt" timestamptz DEFAULT now());
      CREATE TABLE bot_device_models (device_id uuid REFERENCES devices(id) ON DELETE CASCADE);
      CREATE TABLE bots (id uuid PRIMARY KEY,"ownerId" text,"workspaceId" uuid,"createdAt" timestamptz DEFAULT now());
      CREATE TABLE mikka_workspaces (id uuid PRIMARY KEY,kind text NOT NULL DEFAULT 'team' CHECK (kind IN ('personal','team')),name text NOT NULL DEFAULT 'Team', "requireTwoFactor" boolean, "twoFactorRequiredAt" timestamptz);
      CREATE TABLE mikka_workspace_members ("workspaceId" uuid,"userId" text,name text,status text);
      CREATE TABLE byos_connections (id uuid PRIMARY KEY,"ownerId" text,"workspaceId" text,epoch bigint,state text,provider text,"accountLabel" text,quota jsonb,"removedAt" timestamptz,paused boolean NOT NULL DEFAULT false,"modelSettings" jsonb);
      CREATE TABLE byos_bindings (id uuid PRIMARY KEY,"ownerId" text,"workspaceId" text,"consumerId" text,"connectionId" uuid,"connectionRevision" bigint,"modelId" text,route text,"createdAt" timestamptz DEFAULT now())`);
    for (const file of ["20261101140000_coordinator_bots.sql", "20261030193000_device_enrollment_management.sql", "20261030200610_execution_rules.sql", "20261030233002_byos_model_catalog.sql", "20261101001200_bot_model_hosted_choice.sql", "20261101001200_bot_model_hosted_choice.sql", "20261101020201_workspace_personal_policies.sql", "20261101020202_bot_archive.sql", "20261101021000_model_api_keys.sql", "20261101021100_bot_api_key_choice.sql", "20261102120000_model_api_key_models_error.sql", "20261102190000_model_api_key_responses_api.sql", "20261115175552_bot_model_choices_credits_model.sql", "20261115204738_model_gateway_tokens.sql", "20261120044916_bot_settings.sql", "20261108120101_enabled_models.sql", "20261031050732_workspace_deletion_guards.sql", "20261125212629_bot_model_choices_service_tier.sql", "20261125234000_chat_model_modes_and_preferred_routes.sql"])
      await pool.query(await readFile(new URL(`../drizzle/${file}`, import.meta.url), "utf8"));
    await pool.query(await readFile(new URL("../drizzle/20261127230400_api_key_web_search_preference.sql", import.meta.url), "utf8"));
    const preserveChoices = await readFile(new URL("../drizzle/20261230043322_preserve_bot_model_choices.sql", import.meta.url), "utf8");
    await pool.query(preserveChoices);
    await pool.query(preserveChoices);
    const daybreakSql = await readFile(new URL("../drizzle/20261126165656_daybreak_access_and_choice.sql", import.meta.url), "utf8");
    await pool.query(daybreakSql);
    await pool.query(daybreakSql);
    // Decision 2026-11-27-1740: keys are a person's or a workspace's. The migration also reads these two tables.
    await pool.query(`CREATE TABLE IF NOT EXISTS agent_runs (id uuid PRIMARY KEY,"userId" text,status text,"agentDefinition" jsonb,"stopRequestedAt" timestamptz,"leaseExpiresAt" timestamptz,"updatedAt" timestamptz);
      CREATE TABLE IF NOT EXISTS model_order_entries (id uuid PRIMARY KEY,"ownerId" text,"workspaceId" uuid,"sourceKind" text,"sourceId" uuid)`);
    await pool.query(await readFile(new URL("../drizzle/20261127173719_model_api_keys_personal_or_workspace.sql", import.meta.url), "utf8"));
    const protocolsAndHeadersSql = await readFile(new URL("../drizzle/20261201134506_model_api_key_protocols_and_custom_headers.sql", import.meta.url), "utf8");
    await pool.query(protocolsAndHeadersSql);
    await pool.query(protocolsAndHeadersSql);
    // Resource policy still runs against real non-Org rows in this isolated schema.
    await pool.query(await readFile(new URL("../drizzle/20261109035020_organization_governance.sql", import.meta.url), "utf8"));
    await pool.query(await readFile(new URL("../drizzle/20261206210000_member_outbox_seat_sync_recovery.sql", import.meta.url), "utf8"));

    mock.module(new URL("./db/index.ts", import.meta.url).href, { namedExports: { pool } });
    mock.module(new URL("./workspace-db.ts", import.meta.url).href, { namedExports: { workspaceDb: drizzle(pool), workspacePool: pool } });
    const offer = { name: "Remote label", type: "language", tags: ["tool-use"], pricing: { input: "0.000001", output: "0.000002" } };
    const catalogue = [
      { ...offer, id: "anthropic/claude-sonnet-5.5", owned_by: "anthropic" },
      { ...offer, id: "openai/gpt-6-luna", owned_by: "openai", service_tiers: ["priority"], capabilities: { pro: { supported: true } } },
    ];
    let readCatalogue = async () => catalogue;
    gatewayCatalog(t, () => readCatalogue());
    // Controls the balance and the default for a Bot without a saved choice.
    let hostedPoints = 98;
    let hostedRefusal: import("./billing/hosted-usage").HostedRefusal | undefined;
    let initialKey: { keyId: string; model: string } | null = null;
    const initialBotKey = (await import("./points-fallback")).initialBotKey;
    let readInitialKey: typeof initialBotKey = async () => initialKey;
    mock.module(new URL("./points-fallback.ts", import.meta.url).href, { namedExports: { hostedPointsRefusal: async () => hostedRefusal ?? (hostedPoints > 0 ? null : "points_exhausted"), initialBotKey: (...args: Parameters<typeof initialBotKey>) => readInitialKey(...args), hostedPointsHere: async () => ({ points: hostedPoints, refusal: hostedRefusal }) } });
    const { ExecutionSettings } = await import("./execution-settings");
    const { botModelMenu } = await import("./bot-model-menu");
    const { botModelPreference, confirmBotModel } = await import("./bot-model-choice");
    const { creditsOptionId } = await import("./bot-model-menu-view");
    const CREDITS_MODEL = "anthropic/claude-sonnet-5.5", CREDITS = creditsOptionId(CREDITS_MODEL);
    const { freezeBotModel } = await import("./bot-model-selection");
    const { SubscriptionRepository } = await import("./subscription-repository");
    const dependencies = { service: () => ({ repository: new SubscriptionRepository(pool) }) as never, workspace: async () => {} };

    const settings = new ExecutionSettings(pool);
    const workspace = randomUUID(), elsewhere = randomUUID();
    await pool.query('INSERT INTO mikka_workspaces(id) VALUES ($1),($2)', [workspace, elsewhere]);
    const alice = { ownerId: "alice", workspaceId: workspace };
    const [botA, botB, bobBot] = [randomUUID(), randomUUID(), randomUUID()];
    await pool.query(`INSERT INTO mikka_workspace_members VALUES ($1,'alice','Alice','active'),($1,'bob','Bob','active')`, [workspace]);
    await pool.query(`INSERT INTO bots VALUES ($1,'alice',$4),($2,'alice',$4),($3,'bob',$4)`, [botA, botB, bobBot, workspace]);
    const defaultBot = randomUUID();
    await pool.query('INSERT INTO bots (id,"ownerId","workspaceId") VALUES ($1,$2,$3)', [defaultBot, alice.ownerId, workspace]);
    await pool.query('INSERT INTO coordinator_bots ("botId","ownerId","workspaceId") VALUES ($1,$2,$3)', [defaultBot, alice.ownerId, workspace]);
    // A team workspace uses a member's subscriptions only once they share them there (decision 2026-10-31-2225).
    const connection = async (owner: string, ws: string, provider: string, state = "connected", q: string | null = null) => {
      const id = randomUUID();
      await pool.query(`INSERT INTO byos_connections VALUES ($1,$2,$3,1,$4,$5,NULL,$6::jsonb)`, [id, owner, ws, state, provider, q ?? quota(0.2, FUTURE, provider)]);
      return id;
    };
    const binding = async (owner: string, ws: string, conn: string, model: string, route: string) => {
      const id = randomUUID();
      await pool.query(`INSERT INTO byos_bindings (id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision","modelId",route) VALUES ($1,$2,$3,$7,$4,1,$5,$6)`, [id, owner, ws, conn, model, route, id]);
      return id;
    };
    const claude = await connection("alice", workspace, "claude", "connected", quota(0.2, FUTURE));
    const codex = await connection("alice", workspace, "codex");
    const gone = await connection("alice", workspace, "claude", "disconnected");
    const bobs = await connection("bob", workspace, "claude");
    await pool.query(`UPDATE byos_connections SET "accountLabel"='alice-claude@example.test' WHERE id IN ($1,$2)`, [claude, bobs]);
    const otherWs = await connection("alice", elsewhere, "claude");
    const sonnet = await binding("alice", workspace, claude, "claude-sonnet-fixture", "claude_cpa");
    const opus = await binding("alice", workspace, claude, "claude-opus-fixture", "claude_cpa");
    const gpt = await binding("alice", workspace, codex, "gpt-fixture", "codex_cpa");
    const stale = await binding("alice", workspace, gone, "claude-stale-fixture", "claude_cpa");
    const bobsModel = await binding("bob", workspace, bobs, "claude-bob-fixture", "claude_cpa");
    const elsewhereModel = await binding("alice", elsewhere, otherWs, "claude-Sonnet.fixture", "claude_cpa");

    // 1. Only credentials usable here: Mikka 额度, then Claude, then ChatGPT; never another person's or a disconnected one.
    // A subscription is the person's own from any workspace once shared here (decision 2026-10-31-2130), so the
    // Claude account first connected elsewhere is listed too, after this workspace's.
    const menu = await botModelMenu(pool, settings, alice, botA);
    assert.deepEqual(menu.groups.map((group) => [group.kind, group.provider ?? null]), [["subscription", "claude"], ["subscription", "claude"], ["subscription", "codex"], ["hosted", null]]);
    assert.equal(menu.groups[0].plan, "Max");
    assert.equal(menu.groups[0].credentialLabel, "alice-claude@example.test");
    assert.notEqual(menu.groups[0].credentialLabel, menu.groups[1].credentialLabel, "same-provider connections remain identifiable");
    assert.equal(menu.current.credentialLabel, "alice-claude@example.test");
    const listed = menu.groups.flatMap((group) => group.options.map((option) => option.id));
    const credits = menu.groups.find((group) => group.kind === "hosted")!.options;
    assert.deepEqual(credits.map((option) => option.modelId), catalogue.map((model) => model.id), "Mikka 额度 offers the catalogue");
    assert.deepEqual(new Set(listed.filter((id) => !id.startsWith("credits:"))), new Set([sonnet, opus, gpt, elsewhereModel]));
    for (const id of [stale, bobsModel]) assert.ok(!listed.includes(id));
    // Nothing picked: the chip shows what the resolver gives the next run (Claude first), not a saved choice.
    assert.equal(menu.current.provider, "claude");
    assert.equal(menu.current.chosen, false);
    assert.equal(menu.current.available, true);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM bot_model_choices")).rows[0].n, 0, "reading the menu saves nothing");
    const calls: unknown[][] = [];
    const countedPool = { query: new Proxy(pool.query, { apply(target, _receiver, args) { calls.push(args); return Reflect.apply(target, pool, args) } }) };
    await botModelMenu(countedPool, settings, alice, botA);
    assert.equal(calls.filter(([sql]) => typeof sql === "string" && /FROM bot_model_choices\b/.test(sql)).length, 1,
      "one menu reads the scoped preference row once");
    assert.deepEqual(Object.keys(menu).sort(), ["chat", "current", "groups", "models", "preferredRoutes"], "ordinary menu exposes additive picker fields without favorites");
    await t.test("an empty menu reuses raw credential reads to derive the initial key", async () => {
      await pool.query(`CREATE TABLE model_order_settings ("ownerId" text,"workspaceId" uuid,location text,customized boolean,"preferredHarness" text,"autoModelRouting" boolean)`);
      await pool.query(`INSERT INTO "user" VALUES ('empty')`);
      const emptyScope = { ownerId: "empty", workspaceId: workspace };
      const reads: string[] = [];
      const snapshotPool = { query: new Proxy(pool.query, { apply(target, _receiver, args) { reads.push(String(args[0])); return Reflect.apply(target, pool, args) } }) } as Pool;
      readInitialKey = initialBotKey;
      try {
        const empty = await botModelMenu(snapshotPool, new ExecutionSettings(snapshotPool), emptyScope, null);
        assert.equal(empty.current.kind, "none");
        assert.deepEqual(empty.groups.map(group => group.kind), ["hosted"]);
        assert.equal(reads.filter(sql => sql.includes("WITH choices AS")).length, 1);
        // One read for the person's own keys and the workspace's own (decision 2026-11-27-1740); no share table.
        assert.equal(reads.filter(sql => /FROM model_api_keys\s+WHERE/.test(sql)).length, 1);
        assert.equal(reads.filter(sql => /model_api_key_shares/.test(sql)).length, 0);
        assert.equal(reads.filter(sql => /FROM model_order_settings/.test(sql)).length, 1);
      } finally { readInitialKey = async () => initialKey; }
    });
    await t.test("preference and credential reads finish while the hosted catalogue is pending", async () => {
      const preferenceRead = Promise.withResolvers<void>();
      const pendingPool = { query: new Proxy(pool.query, { apply(target, _receiver, args) {
        const result = Reflect.apply(target, pool, args);
        if (/FROM bot_model_choices\b/.test(String(args[0]))) void result.then(() => preferenceRead.resolve(), preferenceRead.reject);
        return result;
      } }) } as Pool;
      readCatalogue = async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([preferenceRead.promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("preference was serialized behind catalogue")), 2000); })]);
          return catalogue;
        } finally { clearTimeout(timer); }
      };
      try { assert.deepEqual(await botModelMenu(pendingPool, new ExecutionSettings(pendingPool), alice, botA), menu); }
      finally { readCatalogue = async () => catalogue; }
    });
    await t.test("empty Gateway response offers no hosted models", async () => {
      readCatalogue = async () => [];
      try { assert.ok(!(await botModelMenu(pool, settings, alice, botA)).groups.some(group => group.kind === "hosted")); }
      finally { readCatalogue = async () => catalogue; }
    });
    const { chooseBotModel, setPreferredRoute, setChatModelSettings } = await import("./bot-model-menu");
    await t.test("two devices validate independent routes without changing the account or the chat", async () => {
      const second = await binding("alice", elsewhere, otherWs, "claude-sonnet-fixture", "claude_cpa");
      const modelKey = menu.models!.find(model => model.routes.some(route => route.id === sonnet))!.key;
      try {
        const secondEntry = (await botModelMenu(pool, settings, alice, botA)).models!.find(model => model.key === modelKey)!.routes.find(route => route.id === second)!;
        const [deviceA, deviceB] = await Promise.all([
          setPreferredRoute(pool, settings, alice, botA, modelKey, sonnet),
          setPreferredRoute(pool, settings, alice, botA, modelKey, secondEntry.entryId!),
        ]);
        assert.deepEqual(deviceA.preferredRoutes, { [modelKey]: sonnet });
        assert.deepEqual(deviceB.preferredRoutes, { [modelKey]: second });
        await assert.rejects(setPreferredRoute(pool, settings, alice, botA, modelKey, bobsModel), /executionModelUnknown/);
        await assert.rejects(setPreferredRoute(pool, settings, alice, botA, modelKey, opus), /executionModelUnknown/);
        const other = menu.groups.flatMap(group => group.options).find(option => option.id === elsewhereModel)!;
        await assert.rejects(setPreferredRoute(pool, settings, alice, botA, modelKey, other.entryId!), /executionModelUnknown/);
        assert.equal(other.modelKey, "anthropic/claude-Sonnet.fixture");
        const next = await botModelMenu(pool, settings, alice, botA);
        assert.deepEqual(next.preferredRoutes, {});
        assert.equal(next.current.id, menu.current.id);
        assert.equal("favorites" in next, false);
      } finally {
        await pool.query('DELETE FROM byos_bindings WHERE id=$1', [second]);
      }
    });
    await t.test("Mikka credits lists every authorized catalogue model without featured subset filtering", async () => {
      const extra = {
        id: "acme/unfeatured-credit-model",
        owned_by: "different-owner",
        name: "Unfeatured Credit Model",
        type: "language",
        context_window: 128000,
        max_tokens: 16384,
        pricing: { input: "0.0000015", output: "0.000003" },
        tags: ["tool-use"],
        reasoning_options: [{ values: ["low", "high"] }],
      };
      const bot = randomUUID();
      await pool.query('INSERT INTO bots (id,"ownerId","workspaceId") VALUES ($1,$2,$3)', [bot, alice.ownerId, workspace]);
      readCatalogue = async () => [...catalogue, extra];
      try {
        const listedMenu = await botModelMenu(pool, settings, alice, bot);
        const hosted = listedMenu.groups.find(group => group.kind === "hosted");
        assert.ok(hosted);
        assert.equal(hosted.options.length, catalogue.length + 1);
        const extraOption = hosted.options.find(option => option.modelId === extra.id);
        assert.ok(extraOption, "the newly advertised model is selectable");
        assert.equal(extraOption.modelKey, extraOption.id, "a mismatched owner cannot identify the native model");
        assert.equal(hosted.options.every(option => !("featured" in option)), true,
          "Mikka-credit options omit the removed featured property");
        assert.ok(listedMenu.models?.some(model => model.routes.some(route => route.id === extraOption.id)));
        const chosen = await chooseBotModel(pool, settings, alice, bot, extraOption.id);
        assert.equal(chosen.current.id, extraOption.id);
        assert.equal("featured" in chosen.current, false);
        const freeze = () => freezeBotModel({ ...alice, botId: bot }, dependencies);
        await setChatModelSettings(pool, alice, bot, { effort: "high" });
        assert.deepEqual(await freeze(), { harness: "ai_sdk", model: extra.id, effort: "high" });
        readCatalogue = async () => [...catalogue, { ...extra, reasoning_options: [] }];
        assert.deepEqual(await freeze(), { harness: "ai_sdk", model: extra.id });
        await pool.query('UPDATE "user" SET "hostedModelEnabled"=false WHERE id=$1', [alice.ownerId]);
        await assert.rejects(freeze(), { code: "executionModelUnknown" });
        await pool.query('UPDATE "user" SET "hostedModelEnabled"=true WHERE id=$1', [alice.ownerId]);
        readCatalogue = async () => [];
        const unavailable = await botModelMenu(pool, settings, alice, bot);
        assert.equal(unavailable.current.available, false);
        assert.ok(!unavailable.groups.some(group => group.kind === "hosted"));
        await assert.rejects(freeze(), { code: "executionModelUnknown" });
      } finally {
        readCatalogue = async () => catalogue;
      }
    });
    await t.test("known subscription health is visible on saved picks and stale writes only to the owner", async () => {
      const bot = randomUUID();
      await pool.query('INSERT INTO bots (id,"ownerId","workspaceId") VALUES ($1,$2,$3)', [bot, alice.ownerId, workspace]);
      const route = menu.groups.flatMap(group => group.options).find(option => option.id === sonnet)!;
      await chooseBotModel(pool, settings, alice, bot, route.entryId!);
      try {
        await pool.query('UPDATE byos_connections SET paused=true WHERE id=$1', [claude]);
        const paused = { reason: "turned_off", action: "turn_on" };
        assert.deepEqual((await botModelMenu(pool, settings, alice, bot)).unavailableSelection, paused);
        await assert.rejects(chooseBotModel(pool, settings, alice, bot, route.entryId!), { code: "executionModelUnknown", health: paused });
        await assert.rejects(chooseBotModel(pool, settings, alice, bot, route.id), (error: unknown) => {
          assert.ok(error instanceof Error && error.cause instanceof Error && "health" in error);
          assert.equal(error.cause.message, "executionModelUnknown");
          assert.deepEqual(error.health, paused);
          return true;
        });
        const bob = { ownerId: "bob", workspaceId: workspace };
        await assert.rejects(chooseBotModel(pool, settings, bob, bobBot, route.entryId!), error =>
          error instanceof Error && error.message === "executionModelUnknown" && !("health" in error));
        await pool.query("UPDATE byos_connections SET paused=false,state='reconnect_required' WHERE id=$1", [claude]);
        assert.deepEqual((await botModelMenu(pool, settings, alice, bot)).unavailableSelection, { reason: "signed_out", action: "reconnect" });
      } finally {
        await pool.query("UPDATE byos_connections SET paused=false,state='connected' WHERE id=$1", [claude]);
      }
    });
    await t.test("Cloud credits refuse advertised Pro and keep a saved Pro pick unavailable until explicitly replaced", async () => {
      const bot = randomUUID();
      await pool.query('INSERT INTO bots (id,"ownerId","workspaceId") VALUES ($1,$2,$3)', [bot, alice.ownerId, workspace]);
      const { creditsModels } = await import("./credits-models");
      const model = (await creditsModels()).find(item => item.pro)?.id;
      assert.ok(model, "the priced Gateway offer advertises Pro");
      const route = credits.find(item => item.modelId === model)!;
      assert.equal(route.capabilities?.pro, false);
      const pick = () => chooseBotModel(pool, settings, alice, bot, route.id);
      const freeze = () => freezeBotModel({ ...alice, botId: bot }, dependencies);
      const modes = { fast: false, ultrafast: false, pro: true, daybreak: false };
      const { capabilities } = (await pick()).current;
      await assert.rejects(setChatModelSettings(pool, alice, bot, { modes }, capabilities), { code: "validationGeneric" });
      assert.equal((await botModelPreference(pool, alice, bot)).chat.modes.pro, false);
      await setChatModelSettings(pool, alice, bot, { serviceTier: "fast" }, capabilities);
      assert.deepEqual(await freeze(), { harness: "ai_sdk", model, serviceTier: "fast" });

      const restorePro = () => pool.query(`UPDATE bot_model_choices SET pro=true,"serviceTier"='standard'
        WHERE "ownerId"=$1 AND "workspaceId"=$2 AND "botKey"=$3`, [alice.ownerId, workspace, bot]);
      try {
        for (const supported of [false, true]) {
          readCatalogue = async () => catalogue.map(item => item.id === model ? { ...item, capabilities: { pro: { supported } } } : item);
          await restorePro();
          const { current } = await botModelMenu(pool, settings, alice, bot);
          assert.deepEqual([current.kind, current.chosen, current.available], ["none", true, false]);
          await assert.rejects(freeze(), { code: "executionModelUnknown" });
          const saved = await botModelPreference(pool, alice, bot);
          assert.deepEqual([saved.selected, saved.chat.modes.pro], [route.id, true]);
          assert.equal((await pick()).current.id, route.id);
          assert.equal((await botModelPreference(pool, alice, bot)).chat.modes.pro, false);
          assert.deepEqual(await freeze(), { harness: "ai_sdk", model, serviceTier: "standard" });
        }
        await restorePro();
        hostedPoints = 0;
        readInitialKey = async () => { throw new Error("an existing credits pick cannot select an initial key"); };
        await assert.rejects(freeze(), { code: "executionModelUnknown" });
      } finally {
        hostedPoints = 98;
        readInitialKey = async () => initialKey;
        readCatalogue = async () => catalogue;
      }
      assert.equal((await botModelPreference(pool, alice, bot)).chat.modes.pro, true);
      await settings.setBotModel(alice, bot, gpt);
      assert.equal((await botModelPreference(pool, alice, bot)).chat.modes.pro, false, "saving the subscription clears Pro immediately");
      await restorePro();
      await assert.rejects(freeze(), { code: "executionModelUnknown" });
      await settings.setBotModel(alice, bot, gpt);
      assert.equal((await freeze()).model, "gpt-fixture", "reselecting the same subscription clears stale Pro");
      const seat = await botModelMenu(pool, settings, alice, bot);
      assert.equal(seat.current.kind, "subscription");
      await assert.rejects(setChatModelSettings(pool, alice, bot, { modes }, seat.current.capabilities), { code: "validationGeneric" });
      assert.equal(seat.chat?.modes?.pro, false);
      await setChatModelSettings(pool, alice, bot, { effort: "high" }, seat.current.capabilities);
      assert.equal((await botModelMenu(pool, settings, alice, bot)).chat?.effort, "high");
    });
    await t.test("a stable subscription entry selects the same route after a bot binding rotates", async () => {
      const bot = randomUUID();
      await pool.query('INSERT INTO bots (id,"ownerId","workspaceId") VALUES ($1,$2,$3)', [bot, alice.ownerId, workspace]);
      const source = await botModelMenu(pool, settings, alice, bot);
      const route = source.groups.flatMap(group => group.options).find(item => item.route?.connectionId === codex)!;
      const selected = await chooseBotModel(pool, settings, alice, bot, route.entryId!);
      assert.notEqual(selected.current.id, route.id);
      assert.equal(selected.current.entryId, route.entryId);
      assert.deepEqual(selected.preferredRoutes, {});
      const frozen = await freezeBotModel({ ...alice, botId: bot }, dependencies);
      assert.equal(frozen.model, selected.current.modelId);
      assert.equal(frozen.modelSelection?.type === "subscription" && frozen.modelSelection.connectionId, codex);
    });
    // Another person's bot is not this person's to pick for.
    await assert.rejects(settings.setBotModel(alice, bobBot, gpt), { code: "botNotFound" });
    await assert.rejects(settings.setBotModel(alice, botA, bobsModel), { code: "executionModelUnknown" });
    await assert.rejects(settings.setBotModel(alice, botA, stale), { code: "executionModelUnknown" });

    // 2. Saved per bot: bot A takes GPT, bot B stays on the default, the Coordinator takes a Mikka 额度 model.
    await settings.setBotModel(alice, botA, gpt);
    await settings.setBotModel(alice, defaultBot, CREDITS);
    await assert.rejects(settings.setBotModel(alice, defaultBot, "credits:acme/not-in-the-catalogue"), { code: "executionModelUnknown" });
    await assert.rejects(settings.setBotModel(alice, defaultBot, "00000000-0000-0000-0000-000000000000"), { code: "executionModelUnknown" }, "the retired 「Mikka 默认」 id is no pick");
    const a = await botModelMenu(pool, settings, alice, botA);
    const optionFor = (menu: Awaited<ReturnType<typeof botModelMenu>>, model: string) => menu.groups.flatMap((group) => group.options).find((option) => option.modelId === model)?.id;
    // The bot runs on its own copy of the binding; the menu ticks the one option for that account and model.
    assert.deepEqual([a.current.id, a.current.modelId, a.current.chosen, a.current.available], [optionFor(a, "gpt-fixture"), "gpt-fixture", true, true]);
    assert.equal(a.groups.flatMap((group) => group.options).filter((option) => option.modelId === "gpt-fixture").length, 1);
    const b = await botModelMenu(pool, settings, alice, botB);
    assert.deepEqual([b.current.provider, b.current.chosen], ["claude", false]);
    const coordinator = await botModelMenu(pool, settings, alice, defaultBot);
    assert.deepEqual([coordinator.current.id, coordinator.current.kind, coordinator.current.chosen, coordinator.current.name], [CREDITS, "hosted", true, "Remote label"]);

    // 3. The Coordinator's picker chooses a model only: no Agent (harness) in its menu.
    assert.ok(!JSON.stringify(coordinator).includes("harness"));
    for (const group of coordinator.groups) for (const option of group.options) {
      assert.ok(option.modelKey && option.name && option.capabilities);
      assert.equal(option.route?.kind, group.kind === "hosted" ? "credits" : "plan");
    }
    // Every option names its route (#2938): what pays, which connection, and the connection's own label.
    assert.deepEqual([...new Set(coordinator.groups.flatMap((group) => group.options.map((option) => `${group.kind}:${option.route?.source}`)))],
      ["subscription:subscription", "hosted:credits"]);
    for (const group of coordinator.groups.filter((item) => item.kind === "subscription"))
      for (const option of group.options) assert.deepEqual([option.route?.label, option.route?.service, typeof option.route?.connectionId], [group.credentialLabel, group.provider, "string"]);
    assert.ok(coordinator.groups.filter((group) => group.kind === "hosted").every((group) => group.options.every((option) => option.route?.connectionId === null)), "Mikka 额度 has no connection");

    // 4. The next run freezes the pick; a run already frozen keeps its model.
    const runA = await freezeBotModel({ ownerId: "alice", botId: botA, workspaceId: workspace }, dependencies);
    assert.equal(runA.model, "gpt-fixture");
    assert.equal((runA.modelSelection as { connectionId?: string } | undefined)?.connectionId, codex);
    assert.deepEqual(await freezeBotModel({ ownerId: "alice", botId: null, workspaceId: workspace }, dependencies), { harness: "ai_sdk", model: CREDITS_MODEL });
    await settings.setBotModel(alice, botA, opus);
    assert.equal(runA.model, "gpt-fixture", "the frozen run is not switched");
    const nextA = await freezeBotModel({ ownerId: "alice", botId: botA, workspaceId: workspace }, dependencies);
    assert.equal(nextA.model, "claude-opus-fixture");
    // The menu ticks the listed option even though the bot keeps its own copy of the binding.
    const picked = await botModelMenu(pool, settings, alice, botA);
    assert.equal(picked.current.id, optionFor(picked, "claude-opus-fixture"));
    assert.equal(picked.current.chosen, true);

    await t.test("matching subscription names distinguish every route and the current account", async () => {
      await pool.query(`UPDATE byos_connections SET "accountLabel"='alice-claude@example.test' WHERE id=$1`, [otherWs]);
      try {
        const { groups, current } = await botModelMenu(pool, settings, alice, botA);
        const [first, second] = groups;
        assert.notEqual(first.credentialLabel, second.credentialLabel);
        for (const [group, id] of [[first, claude], [second, otherWs]] as const) {
          assert.ok(group.credentialLabel?.startsWith("alice-claude@example.test …"));
          assert.ok(group.credentialLabel?.endsWith(id.slice(-6)));
          for (const option of group.options) assert.equal(option.route?.label, group.credentialLabel);
        }
        assert.equal(current.credentialLabel, first.credentialLabel);
        assert.equal(current.route?.label, first.credentialLabel);
        // A saved binding resolves independently even if no model from that connection is listed.
        await pool.query(`UPDATE byos_connections SET "modelCatalog"='{"revision":"1","models":[]}' WHERE id=$1`, [claude]);
        const unlisted = await botModelMenu(pool, settings, alice, botA);
        assert.ok(!unlisted.groups.some(group => group.options.some(option => option.route?.connectionId === claude)));
        assert.equal(unlisted.current.credentialLabel, first.credentialLabel);
        assert.equal(unlisted.current.route?.label, first.credentialLabel);
      } finally {
        await pool.query('UPDATE byos_connections SET "modelCatalog"=NULL WHERE id=$1', [claude]);
        await pool.query('UPDATE byos_connections SET "accountLabel"=NULL WHERE id=$1', [otherWs]);
      }
    });

    // 5. A disconnected account remains selected until the owner picks another.
    await settings.setBotModel(alice, botB, gpt);
    const savedB = await botModelPreference(pool, alice, botB);
    await pool.query(`UPDATE byos_connections SET state='disconnected' WHERE id=$1`, [codex]);
    const lost = await botModelMenu(pool, settings, alice, botB);
    await assert.rejects(freezeBotModel({ ...alice, botId: botB }, dependencies), { code: "executionModelUnknown" });
    assert.deepEqual([lost.current.kind, lost.current.chosen, lost.current.available], ["none", true, false]);
    assert.ok(lost.groups.some(group => group.provider === "claude"));
    assert.deepEqual(await botModelPreference(pool, alice, botB), savedB);
    assert.ok(!lost.groups.some((group) => group.provider === "codex"), "the gone account is no longer offered");
    // Out of quota: a fully used account window that has not reset.
    await pool.query(`UPDATE byos_connections SET quota=$2::jsonb WHERE id=$1`, [claude, quota(1, FUTURE)]);
    assert.equal((await botModelMenu(pool, settings, alice, botA)).current.available, false);
    await pool.query(`UPDATE byos_connections SET quota=$2::jsonb WHERE id=$1`, [claude, JSON.stringify({ ...JSON.parse(quota(1, new Date(Date.now() - 1000).toISOString())), observedAt: new Date(Date.now() - 2000).toISOString() })]);
    const awaitingCheck = await botModelMenu(pool, settings, alice, botA);
    assert.equal(awaitingCheck.current.available, false);
    assert.equal(awaitingCheck.current.availability, "checking", "a local reset time does not confirm allowance");

    // 6. 刷新模型列表: a subscription connected since the menu was read, never asked for its models (no catalogue,
    // no binding: production, 2026-11-02), and a model its provider now offers, show at once.
    const { refreshBotModelMenu } = await import("./bot-model-menu");
    const fresh = await connection("alice", workspace, "claude", "connected");
    assert.ok(!(await botModelMenu(pool, settings, alice, botA)).groups.some((group) => group.options.some((option) => option.modelId === "claude-fresh-fixture")));
    const discovering = {
      botModels: settings.botModels.bind(settings),
      chatModels: settings.chatModels.bind(settings),
      chatBinding: settings.chatBinding.bind(settings),
      connectedSubscriptions: settings.connectedSubscriptions.bind(settings),
      refreshBotModels: (scope: typeof alice, connectionId: string) =>
        settings.refreshBotModels(scope, connectionId, async () => connectionId === claude ? [{ id: "claude-sonnet-fixture" }, { id: "claude-opus-fixture" }, { id: "claude-new-fixture" }] : connectionId === fresh ? [{ id: "claude-fresh-fixture" }] : []),
    };
    const quotaReads: string[] = [];
    const refreshQuota = async (_owner: string, connectionId: string) => {
      quotaReads.push(connectionId);
      await pool.query('UPDATE byos_connections SET quota=$2::jsonb WHERE id=$1', [connectionId, quota(0.2, FUTURE)]);
    };
    const refreshed = await refreshBotModelMenu(pool, discovering, alice, botA, 8000, refreshQuota);
    assert.ok(quotaReads.includes(claude));
    assert.equal(refreshed.current.availability, "available", "refresh checks a stale allowance as well as models");
    const models = refreshed.groups.flatMap((group) => group.options.map((option) => option.modelId));
    for (const model of ["claude-new-fixture", "claude-fresh-fixture"]) assert.ok(models.includes(model), model);
    // A provider that does not answer keeps its catalogue; the menu is still read.
    const hanging = { ...discovering, refreshBotModels: () => new Promise<never>(() => {}) };
    const started = Date.now();
    const kept = await refreshBotModelMenu(pool, hanging, alice, botA, 50, refreshQuota);
    assert.ok(Date.now() - started < 2000);
    assert.deepEqual(kept.groups.flatMap((group) => group.options.map((option) => option.modelId)).sort(), models.sort());
    // A provider that refuses (signed out, backend down) is skipped the same way.
    const refusing = { ...discovering, refreshBotModels: async () => { throw new Error("provider down"); } };
    assert.ok((await refreshBotModelMenu(pool, refusing, alice, botA, 8000, refreshQuota)).groups.length > 1);

    // 7. Opening the menu asks a connected subscription that was never asked for its models (no 刷新 needed),
    // once per revision; a paused one is not asked.
    const unasked = await connection("alice", workspace, "claude", "connected");
    const pausedOne = await connection("alice", workspace, "claude", "connected");
    await pool.query("UPDATE byos_connections SET paused=true WHERE id=$1", [pausedOne]);
    const asked: string[] = [];
    await settings.ensureCatalogues(alice, 1000, async (_owner, connectionId) => { asked.push(connectionId); return connectionId === unasked ? [{ id: "claude-unasked-fixture" }] : []; });
    assert.ok(asked.includes(unasked));
    assert.ok(!asked.includes(pausedOne));
    assert.ok((await botModelMenu(pool, settings, alice, botA)).groups.some((group) => group.options.some((option) => option.modelId === "claude-unasked-fixture")));
    await settings.ensureCatalogues(alice, 1000, async (_owner, connectionId) => { throw new Error(`asked again: ${connectionId}`); });
    await pool.query("UPDATE byos_connections SET epoch=epoch+1 WHERE id=$1", [unasked]);
    const again: string[] = [];
    await settings.ensureCatalogues(alice, 1000, async (_owner, connectionId) => { again.push(connectionId); return []; });
    assert.deepEqual(again, [unasked], "a reconnect (new revision) is asked again");

    // C22: an API key's models are a menu group, and the Coordinator saved on one runs on it.
    const { addApiKey, setBotApiKeyChoice } = await import("./model-api-keys");
    const { apiKeyOptionId } = await import("./bot-model-menu-view");
    const env = { WORKSPACE_SECRETS_KEY: randomBytes(32).toString("hex") };
    const listing = (async () => new Response(JSON.stringify({ data: [{ id: "deepseek-v4-pro" }] }), { status: 200 })) as unknown as typeof fetch;
    const key = await addApiKey(pool, "alice", { provider: "deepseek", apiKey: `test-${randomUUID()}` }, { env, fetch: listing });
    const keyOption = apiKeyOptionId(key.id, "deepseek-v4-pro");
    let keyMenu = await botModelMenu(pool, settings, alice, defaultBot);
    assert.equal(keyMenu.groups.find((group) => group.kind === "apiKey")?.credentialLabel, `····${key.last4}`);
    assert.deepEqual(keyMenu.groups.find((group) => group.kind === "apiKey")?.options.map(({ id, modelId, provider, route }) => ({ id, modelId, provider, route })), [{ id: keyOption, modelId: "deepseek-v4-pro", provider: "deepseek",
      route: { source: "byok", kind: "key", connectionId: key.id, label: `····${key.last4}` } }]);
    // 刷新 re-reads the person's own keys' model lists too (the provider's free /models read), then the menu.
    const { refreshApiKeyModels } = await import("./model-api-keys");
    const reread: string[] = [];
    const relisted = await refreshBotModelMenu(pool, discovering, alice, defaultBot, 8000, async () => {}, async (owner, keyId) => {
      reread.push(`${owner}:${keyId}`);
      await refreshApiKeyModels(pool, owner, keyId, { env, fetch: (async () => Response.json({ data: [{ id: "deepseek-v4-pro" }, { id: "deepseek-r1" }] })) as unknown as typeof fetch });
    });
    assert.deepEqual(reread, [`alice:${key.id}`], "only the person's own keys are re-read");
    // The re-read took: a model new to the key is listed, and off until the person turns it on (enabled_models).
    assert.deepEqual((await pool.query('SELECT models FROM model_api_keys WHERE id=$1', [key.id])).rows[0].models, ["deepseek-v4-pro", "deepseek-r1"]);
    assert.deepEqual(relisted.groups.find((group) => group.kind === "apiKey")?.options.map((option) => option.modelId), ["deepseek-v4-pro"]);
    // Picked by its option id, as the web's action and the iOS app's PUT /api/mobile/model both send it.
    keyMenu = await chooseBotModel(pool, settings, alice, defaultBot, keyOption);
    assert.deepEqual([keyMenu.current.id, keyMenu.current.kind, keyMenu.current.chosen, keyMenu.current.available], [keyOption, "apiKey", true, true]);
    const keyTurn = await freezeBotModel({ ...alice, botId: null }, dependencies);
    assert.deepEqual(keyTurn, {
      harness: "ai_sdk", model: "deepseek-v4-pro",
      modelSelection: { consumerId: defaultBot, type: "api_key", keyId: key.id, ownerId: "alice", workspaceId: workspace, modelId: "deepseek-v4-pro" },
    });
    await t.test("deleting an authorized subscription leaves no implicit replacement", async () => {
      const botId = randomUUID();
      const scope = { ...alice, botId };
      await pool.query('INSERT INTO bots (id,"ownerId","workspaceId") VALUES ($1,$2,$3)', [botId, alice.ownerId, workspace]);
      await settings.setBotModel(alice, botId, opus);
      const { selected } = await botModelPreference(pool, alice, botId);
      assert.ok(selected && selected !== opus);
      await pool.query('DELETE FROM byos_bindings WHERE id=$1', [selected]);
      assert.equal((await botModelPreference(pool, alice, botId)).unavailable, true);
      const menu = await botModelMenu(pool, settings, alice, botId);
      assert.deepEqual([menu.current.kind, menu.current.chosen], ["none", true]);
      await assert.rejects(freezeBotModel(scope, dependencies), { code: "account_unavailable" });
      await chooseBotModel(pool, settings, alice, botId, keyOption);
      await confirmBotModel(settings, scope, keyOption);
    });
    await t.test("shared Bot submissions pin the displayed account and reject a stale tab", async () => {
      const scope = { ...alice, botId: defaultBot };
      await confirmBotModel(settings, scope, keyOption);
      await chooseBotModel(pool, settings, alice, defaultBot, CREDITS);
      await assert.rejects(confirmBotModel(settings, scope, keyOption), { code: "threadModelUnavailable" });
      await confirmBotModel(settings, scope, CREDITS);
      assert.deepEqual(await freezeBotModel(scope, dependencies, { id: keyOption }), keyTurn,
        "the previously admitted message keeps its authorized source");
      await chooseBotModel(pool, settings, alice, defaultBot, keyOption);
    });
    const { resolveFrozenHostedModel } = await import("./subscription-model-snapshot");
    for (const scope of [{ ...alice, botId: defaultBot, ownerId: "bob" }, { ...alice, botId: botA }])
      await assert.rejects(resolveFrozenHostedModel(scope, keyTurn, dependencies), { code: "binding_mismatch" });
    await t.test("the first reservation checks the full preference saved concurrently", async st => {
      for (const id of [keyOption, CREDITS, bobsModel]) {
        const botId = randomUUID();
        await pool.query('INSERT INTO bots (id,"ownerId","workspaceId") VALUES ($1,$2,$3)', [botId, alice.ownerId, workspace]);
        // Commit the other device's pick between reading an empty preference and saving the default.
        const read = st.mock.method(pool, "query", new Proxy(pool.query, { apply(query, receiver, args) {
          const result = Reflect.apply(query, receiver, args);
          if (!/FROM bot_model_choices\b/.test(String(args[0]))) return result;
          read.mock.restore();
          return result.then(async (rows: unknown) => {
            if (id === bobsModel) {
              await pool.query('INSERT INTO bot_model_choices ("ownerId","workspaceId","botKey","bindingId") VALUES ($1,$2,$3,$4)', [alice.ownerId, workspace, botId, id]);
              return rows;
            }
            await chooseBotModel(pool, settings, alice, botId, id);
            await setChatModelSettings(pool, alice, botId, { serviceTier: "standard" });
            return rows;
          });
        } }));
        if (id === bobsModel) {
          await assert.rejects(freezeBotModel({ ...alice, botId }, dependencies), { code: "account_unavailable" });
          assert.equal((await botModelMenu(pool, settings, alice, botId)).current.kind, "none");
          assert.equal((await chooseBotModel(pool, settings, alice, botId, keyOption)).current.id, keyOption);
          continue;
        }
        await assert.rejects(freezeBotModel({ ...alice, botId }, dependencies), { code: "threadModelUnavailable" });
        await confirmBotModel(settings, { ...alice, botId }, id);
        const turn = await freezeBotModel({ ...alice, botId }, dependencies);
        assert.equal(turn.model, id === keyOption ? keyTurn.model : CREDITS_MODEL);
        assert.equal(turn.serviceTier, "standard");
        assert.equal((await botModelMenu(pool, settings, alice, botId)).current.id, id);
      }
    });
    await t.test("an authorized key's known rejection is shown and blocks another pick", async () => {
      await pool.query('UPDATE model_api_keys SET "modelsError"=$2 WHERE id=$1', [key.id, "invalid"]);
      try {
        const expected = { reason: "key_rejected", action: "replace_key" };
        const menu = await botModelMenu(pool, settings, alice, defaultBot);
        assert.deepEqual(menu.unavailableSelection, expected);
        assert.deepEqual(menu.groups.flatMap(group => group.options).find(option => option.id === keyOption)?.health, expected);
        await assert.rejects(chooseBotModel(pool, settings, alice, defaultBot, keyOption), { code: "executionModelUnknown", health: expected });
      } finally {
        await pool.query('UPDATE model_api_keys SET "modelsError"=NULL WHERE id=$1', [key.id]);
      }
    });
    // A Mikka 额度 model picked after a key model: it is what the chip shows and what the next turn runs on, not the key
    // (production, 2026-11-02: the pick saved, but the old key choice won on read and the chip went back to the key).
    const hostedChoice = CREDITS;
    const hostedMenu = await chooseBotModel(pool, settings, alice, defaultBot, hostedChoice);
    assert.deepEqual([hostedMenu.current.id, hostedMenu.current.kind, hostedMenu.current.chosen, hostedMenu.current.available], [hostedChoice, "hosted", true, true]);
    assert.notEqual((await freezeBotModel({ ownerId: "alice", botId: null, workspaceId: workspace }, dependencies)).modelSelection?.type, "api_key");
    assert.equal(hostedMenu.groups.find((group) => group.kind === "hosted")?.points, 98, "the points it can spend in this workspace");
    // No points in this workspace: still listed (the picker shows no balance, decision 2026-11-15-1900); the pick stays, named and unavailable.
    hostedPoints = 0;
    const noPoints = await botModelMenu(pool, settings, alice, defaultBot);
    assert.equal(noPoints.groups.some((group) => group.kind === "hosted"), true);
    assert.deepEqual([noPoints.current.id, noPoints.current.chosen, noPoints.current.available], [hostedChoice, true, false]);
    initialKey = { keyId: key.id, model: "deepseek-v4-pro" };
    const pointsMenu = await botModelMenu(pool, settings, alice, defaultBot);
    assert.equal(pointsMenu.current.id, hostedChoice);
    assert.deepEqual(pointsMenu.current.unavailable, { reason: "points" });
    await assert.rejects(freezeBotModel({ ...alice, botId: null }, dependencies), { code: "threadModelUnavailable" });
    initialKey = null;
    hostedPoints = 98;
    for (const reason of ["usage_budget_exhausted", "platform_paused", "billing_authorization_revoked", "usage_cost_unavailable"] as const) {
      hostedRefusal = reason;
      const { current } = await botModelMenu(pool, settings, alice, defaultBot);
      assert.deepEqual(current.unavailable, { reason });
      assert.equal(current.available, false);
      assert.equal(current.health, undefined);
      const rejection = { code: "threadModelUnavailable", params: { reason } };
      await assert.rejects(freezeBotModel({ ...alice, botId: null }, dependencies), rejection);
      await assert.rejects(confirmBotModel(settings, { ...alice, botId: defaultBot }, hostedChoice), rejection);
    }
    hostedRefusal = undefined;
    // Picking the key again moves back to it.
    keyMenu = await chooseBotModel(pool, settings, alice, defaultBot, keyOption);
    assert.equal(keyMenu.current.id, keyOption);
    // An exhausted subscription cannot charge a different source, even for the same model.
    await pool.query(`UPDATE byos_connections SET quota=$2::jsonb WHERE id=$1`, [claude, quota(1, FUTURE)]);
    const noSameModel = await botModelMenu(pool, settings, alice, botA);
    assert.equal(noSameModel.current.kind, "subscription", "an unrelated Key cannot replace the frozen subscription model");
    assert.deepEqual(noSameModel.current.unavailable, { reason: "quota", resetsAt: FUTURE });
    const rejectedFallback = await addApiKey(pool, "alice", { provider: "openai", apiKey: `fixture-rejected-${randomUUID()}` }, {
      env, fetch: (async () => Response.json({ data: [{ id: "claude-opus-fixture" }] })) as unknown as typeof fetch,
    });
    await pool.query('UPDATE model_api_keys SET "modelsError"=$2 WHERE id=$1', [rejectedFallback.id, "invalid"]);
    const sameModelKey = await addApiKey(pool, "alice", { provider: "anthropic", apiKey: `fixture-compatible-${randomUUID()}` }, {
      env, fetch: (async () => Response.json({ data: [{ id: "claude-opus-fixture" }] })) as unknown as typeof fetch,
    });
    calls.length = 0;
    const out = await botModelMenu(countedPool, settings, alice, botA);
    assert.equal(calls.filter(([sql]) => /FROM model_api_keys\s+WHERE/.test(String(sql))).length, 1, "quota uses this menu's authorized key list");
    assert.deepEqual([out.current.modelId, out.current.kind, out.current.available], ["claude-opus-fixture", "subscription", false]);
    assert.deepEqual(out.current.quota, { subscription: "claude", plan: "Max", resetsAt: FUTURE });
    assert.deepEqual(out.current.health, { reason: "out_of_usage", resetsAt: FUTURE });
    await assert.rejects(freezeBotModel({ ...alice, botId: botA }, dependencies), { code: "quota_exhausted" });
    await t.test("the first turn saves the selected subscription even when only the key has quota", async () => {
      const botId = randomUUID();
      await pool.query('INSERT INTO bots (id,"ownerId","workspaceId") VALUES ($1,$2,$3)', [botId, alice.ownerId, workspace]);
      await pool.query('UPDATE byos_bindings SET "createdAt"=now() WHERE id=$1', [opus]);
      await setChatModelSettings(pool, alice, botId, { serviceTier: "standard" });
      const menu = await botModelMenu(pool, settings, alice, botId);
      assert.deepEqual([menu.current.kind, menu.current.chosen, menu.current.available], ["subscription", false, false]);
      assert.equal((await botModelPreference(pool, alice, botId)).selected, undefined);
      await assert.rejects(freezeBotModel({ ...alice, botId }, dependencies), { code: "quota_exhausted" });
      const { selected } = await botModelPreference(pool, alice, botId);
      assert.ok(selected && selected !== opus);
      const saved = await settings.botBinding(alice, selected);
      assert.deepEqual([saved.consumerId, saved.connectionId, saved.modelId], [botId, claude, "claude-opus-fixture"]);
      const explicit = apiKeyOptionId(sameModelKey.id, saved.modelId);
      await chooseBotModel(pool, settings, alice, botId, explicit);
      const run = await freezeBotModel({ ...alice, botId }, dependencies);
      assert.deepEqual(run.modelSelection, { consumerId: botId, type: "api_key", keyId: sameModelKey.id,
        ownerId: "alice", workspaceId: workspace, modelId: saved.modelId });
    });
    await t.test("an exhausted subscription also refuses when every matching key is rejected", async () => {
      await pool.query('UPDATE model_api_keys SET "modelsError"=$2 WHERE id=$1', [sameModelKey.id, "invalid"]);
      try {
        const spent = await botModelMenu(pool, settings, alice, botA);
        assert.equal(spent.current.entryId, out.current.entryId);
        assert.deepEqual([spent.current.route?.connectionId, spent.current.modelId], [claude, "claude-opus-fixture"]);
        assert.deepEqual(spent.current.health, { reason: "out_of_usage", resetsAt: FUTURE });
        await assert.rejects(freezeBotModel({ ...alice, botId: botA }, dependencies), { code: "quota_exhausted" });
      } finally {
        await pool.query('UPDATE model_api_keys SET "modelsError"=NULL WHERE id=$1', [sameModelKey.id]);
      }
    });
    // A workspace's key cannot be used unless selected either.
    const { usableApiKeys, removeApiKey } = await import("./model-api-keys");
    const teamKey = await addApiKey(pool, { workspaceId: workspace }, { provider: "deepseek", name: "Team", apiKey: `test-team-${randomUUID()}` }, { env, fetch: listing, addedBy: "alice" });
    assert.deepEqual((await usableApiKeys(pool, "bob", workspace)).filter((row) => !row.mine).map((row) => [row.id, row.workspace]), [[teamKey.id, true]]);
    assert.ok(!(await usableApiKeys(pool, "bob", workspace)).some((row) => row.id === key.id), "Alice's own key is hers alone");
    await pool.query(`UPDATE byos_connections SET quota=$2::jsonb WHERE id=$1`, [bobs, quota(1, FUTURE)]);
    await assert.rejects(freezeBotModel({ ownerId: "bob", botId: bobBot, workspaceId: workspace }, dependencies), { code: "quota_exhausted" });
    // Fresh provider allowance after reset: the subscription runs again.
    await pool.query(`UPDATE byos_connections SET quota=$2::jsonb WHERE id=$1`, [claude, quota(0.2, FUTURE)]);
    assert.equal((await freezeBotModel({ ownerId: "alice", botId: botA, workspaceId: workspace }, dependencies)).modelSelection?.type, "subscription");

    // The workspace's key is labelled with the workspace's name and its masked key, then disappears when removed.
    const teamOption = apiKeyOptionId(teamKey.id, "deepseek-v4-pro");
    const sharedMenu = await botModelMenu(pool, settings, { ownerId: "bob", workspaceId: workspace }, bobBot);
    assert.deepEqual(sharedMenu.groups.filter(group => group.kind === "shared").map(group => [group.owner, group.credentialLabel]), [["Team", `Team ····${teamKey.last4}`]]);
    await chooseBotModel(pool, settings, { ownerId: "bob", workspaceId: workspace }, bobBot, teamOption);
    const pickedTeamKey = await botModelMenu(pool, settings, { ownerId: "bob", workspaceId: workspace }, bobBot);
    assert.equal(pickedTeamKey.current.credentialLabel, `Team · Team ····${teamKey.last4}`, "the current workspace credential identifies who pays");
    await removeApiKey(pool, { workspaceId: workspace }, teamKey.id);
    const removedTeam = await botModelMenu(pool, settings, { ownerId: "bob", workspaceId: workspace }, bobBot);
    assert.equal(removedTeam.groups.some(group => group.kind === "shared"), false);
    assert.deepEqual([removedTeam.current.kind, removedTeam.current.chosen, removedTeam.current.credentialLabel], ["none", true, undefined]);
    assert.equal((await botModelPreference(pool, { ownerId: "bob", workspaceId: workspace }, bobBot)).key?.keyId, teamKey.id);
    await assert.rejects(freezeBotModel({ ownerId: "bob", botId: bobBot, workspaceId: workspace }, dependencies), { code: "executionModelUnknown" });
    // Same model from two keys remains two identifiable credentials.
    const secondKey = await addApiKey(pool, "alice", { provider: "kimi", apiKey: `test-second-${randomUUID()}-${key.last4}` }, { env, fetch: listing });
    const twoKeys = (await botModelMenu(pool, settings, alice, defaultBot)).groups.filter(group => group.kind === "apiKey" && group.options.some(option => option.modelId === "deepseek-v4-pro"));
    assert.equal(twoKeys.length, 2);
    assert.deepEqual(new Set(twoKeys.map(group => group.options[0].modelKey)), new Set(["deepseek/deepseek-v4-pro", "moonshotai/deepseek-v4-pro"]));
    assert.notEqual(twoKeys[0].credentialLabel, twoKeys[1].credentialLabel);
    for (const group of twoKeys) {
      const route = group.options[0].route!;
      assert.ok(group.credentialLabel?.startsWith(`····${key.last4} …`));
      assert.ok(group.credentialLabel?.endsWith(route.connectionId!.slice(-6)));
      assert.equal(route.label, group.credentialLabel);
    }
    // A saved key no longer offering this model blocks the turn, even with another matching key.
    const { current } = await chooseBotModel(pool, settings, alice, defaultBot, keyOption);
    assert.equal(current.credentialLabel, twoKeys.find(group => group.options[0].route?.connectionId === key.id)!.credentialLabel);
    assert.equal(current.route?.label, current.credentialLabel);
    await pool.query(`UPDATE model_api_keys SET models='[]'::jsonb WHERE id=$1`, [key.id]);
    const lostKeyMenu = await botModelMenu(pool, settings, alice, defaultBot);
    assert.deepEqual([lostKeyMenu.current.kind, lostKeyMenu.current.chosen, lostKeyMenu.current.available], ["none", true, false]);
    await assert.rejects(freezeBotModel({ ...alice, botId: null }, dependencies), { code: "executionModelUnknown" });
    await chooseBotModel(pool, settings, alice, defaultBot, apiKeyOptionId(secondKey.id, "deepseek-v4-pro"));
    const selectedKey = (await freezeBotModel({ ...alice, botId: null }, dependencies)).modelSelection;
    assert.equal(selectedKey?.type === "api_key" && selectedKey.keyId, secondKey.id);

    // A subscription serves its owner only (decision 2026-11-17): a teammate's is neither listed nor choosable.
    const bob = { ownerId: "bob", workspaceId: workspace };
    await pool.query(`UPDATE byos_connections SET state='connected', paused=false, epoch=1, "removedAt"=NULL WHERE id=ANY($1::uuid[])`, [[claude, codex]]);
    const luna = await binding("alice", workspace, codex, "gpt-6-luna", "codex_cpa");
    await pool.query(`UPDATE byos_connections SET quota=$3::jsonb,
      "modelCatalog"=jsonb_build_object('revision','1','models',jsonb_build_array($2::text)) WHERE id=$1`, [codex, "gpt-6-luna", quota(0.2, FUTURE, "codex")]);
    const bobMenu = await botModelMenu(pool, settings, bob, bobBot);
    assert.ok(!bobMenu.groups.some(group => group.kind === "subscription" && group.options.some(option => option.id === luna)), "no teammate subscription is offered");
    await assert.rejects(chooseBotModel(pool, settings, bob, bobBot, luna), { code: "executionModelUnknown" });

    // 团队权限 › 订阅与 API Key off (decision 2026-11-27-1740): Alice's own subscriptions are neither offered nor bound here.
    await pool.query(`INSERT INTO workspace_personal_policies ("workspaceId",subscriptions) VALUES ($1,false)
      ON CONFLICT ("workspaceId") DO UPDATE SET subscriptions=false`, [workspace]);
    assert.deepEqual(await settings.botModels(alice), [], "off: no own subscription is a candidate here");
    calls.length = 0;
    readInitialKey = initialBotKey;
    const blocked = await botModelMenu(countedPool, settings, alice, botA);
    assert.equal(blocked.groups.some(group => group.kind === "subscription"), false);
    assert.equal(blocked.current.kind, "none");
    assert.equal(blocked.current.chosen, true);
    assert.equal(calls.filter(([sql]) => /FROM model_order_settings/.test(String(sql))).length, 0, "a stale choice never consults other sources");
    await assert.rejects(freezeBotModel({ ...alice, botId: defaultBot }, dependencies), { code: "executionModelUnknown" });
    readInitialKey = async () => initialKey;
    assert.ok((await settings.botModels({ ownerId: "alice", workspaceId: elsewhere })).length > 0, "another workspace keeps them");
    await pool.query('UPDATE workspace_personal_policies SET subscriptions=true WHERE "workspaceId"=$1', [workspace]);
    assert.ok((await settings.botModels(alice)).length > 0, "on: her own subscriptions serve again");
    // #3315 Daybreak: Codex subscription & OpenAI BYOK only, never Mikka Credits; freezes cyberAccessProgram and resets when entitlement lapses.
    await t.test("Daybreak selection, persistence, freeze, and revocation on Codex subscription and OpenAI BYOK", async () => {
      await chooseBotModel(pool, settings, alice, botA, CREDITS);
      const creditsMenu = await botModelMenu(pool, settings, alice, botA);
      await assert.rejects(
        setChatModelSettings(pool, alice, botA, { modes: { fast: false, ultrafast: false, pro: false, daybreak: true } }, creditsMenu.current.capabilities),
        { code: "validationGeneric" },
        "Mikka Credits never permits Daybreak",
      );
      assert.equal((await freezeBotModel({ ...alice, botId: botA }, dependencies)).cyberAccessProgram, undefined);

      // Unapproved Codex subscription refuses Daybreak.
      await chooseBotModel(pool, settings, alice, botA, luna);
      const unapprovedCodexMenu = await botModelMenu(pool, settings, alice, botA);
      await assert.rejects(
        setChatModelSettings(pool, alice, botA, { modes: { fast: false, ultrafast: false, pro: false, daybreak: true } }, unapprovedCodexMenu.current.capabilities),
        { code: "validationGeneric" },
      );

      // Current-epoch Codex subscription catalogue granting blue Daybreak + fast speed unlocks both together.
      await pool.query(
        `UPDATE byos_connections SET epoch=1, "modelCatalog"=$2::jsonb WHERE id=$1`,
        [codex, JSON.stringify({ revision: "1", models: ["gpt-6-luna"], priorityVersion: 1, prioritySupport: { "gpt-6-luna": true }, daybreakSupport: { "gpt-6-luna": ["blue"] } })],
      );
      const codexMenu = await botModelMenu(pool, settings, alice, botA);
      const codexOption = codexMenu.groups.flatMap(g => g.options).find(o => o.route?.connectionId === codex && o.modelId === "gpt-6-luna");
      assert.equal(codexOption?.capabilities?.daybreak, "blue");
      assert.equal(codexMenu.current.capabilities?.daybreak, "blue");
      await setChatModelSettings(pool, alice, botA, { modes: { fast: true, ultrafast: false, pro: false, daybreak: true } }, codexMenu.current.capabilities);
      const rotated = await binding("alice", workspace, codex, "gpt-6-luna", "codex_cpa");
      const activeCodexMenu = await chooseBotModel(pool, settings, alice, botA, rotated);
      assert.notEqual(activeCodexMenu.current.id, codexMenu.current.id, "the binding changed for the same account and model");
      assert.deepEqual(activeCodexMenu.chat?.modes, { fast: true, ultrafast: false, pro: false, daybreak: true });
      const frozenCodex = await freezeBotModel({ ...alice, botId: botA }, dependencies);
      assert.equal(frozenCodex.serviceTier, "fast");
      assert.equal(frozenCodex.cyberAccessProgram, "daybreak_blue");
      await confirmBotModel(settings, { ...alice, botId: botA }, activeCodexMenu.current.id!);
      const turnChosen = await freezeBotModel({ ...alice, botId: botA }, dependencies, { id: activeCodexMenu.current.id! });
      assert.equal(turnChosen.cyberAccessProgram, "daybreak_blue");
      assert.equal(turnChosen.serviceTier, "fast");
      const { displayedForemanModel } = await import("./threads/foreman-model");
      const historical = displayedForemanModel({ ...alice, botId: botA }, turnChosen, null, null);
      assert.ok(historical && "entryId" in historical);
      assert.equal(historical.entryId, activeCodexMenu.current.entryId);
      assert.equal(displayedForemanModel({ ...alice, botId: botB }, turnChosen, null, null), null);

      // A stale connection epoch invalidates the whole binding.
      await pool.query(`UPDATE byos_connections SET epoch=2 WHERE id=$1`, [codex]);
      await assert.rejects(freezeBotModel({ ...alice, botId: botA }, dependencies), { code: "executionModelUnknown" });
      await pool.query(`UPDATE byos_connections SET epoch=1 WHERE id=$1`, [codex]);

      // OpenAI BYOK key with verified Daybreak red unlocks Daybreak and freezes daybreak_red,
      // but switching from Daybreak-enabled Codex subscription must reset daybreak=false until re-enabled.
      await pool.query(`DELETE FROM model_api_keys WHERE id=$1`, [rejectedFallback.id]);
      const openaiFetch = (async () => new Response(JSON.stringify({ data: [{ id: "gpt-6-cyber", context_window: 96000, service_tiers: ["priority"], reasoning_options: [{ values: ["high"] }] }, { id: "gpt-6-luna" }, { id: "Team/gpt-6-luna" }] }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
      const openaiKey = await addApiKey(pool, "alice", { provider: "openai", apiKey: `test-openai-${randomUUID()}` }, { env, fetch: openaiFetch });
      const daybreakGrant = { checkedAt: new Date().toISOString(), granted: ["gpt-6-cyber", "gpt-6-luna"], tiers: ["red"], grants: [{ tier: "red", granted: ["gpt-6-cyber", "gpt-6-luna"] }] };
      await pool.query(`UPDATE model_api_keys SET daybreak=$2::jsonb WHERE id=$1`, [openaiKey.id, JSON.stringify(daybreakGrant)]);
      const byokOption = `apikey:${openaiKey.id}:gpt-6-cyber`;
      await setBotApiKeyChoice(pool, alice, botA, openaiKey.id, "gpt-6-cyber");
      const preByokMenu = await botModelMenu(pool, settings, alice, botA);
      assert.deepEqual(preByokMenu.current.capabilities?.speedModes, ["fast"]);
      assert.deepEqual(preByokMenu.current.capabilities?.efforts, ["high"]);
      assert.equal(preByokMenu.current.capabilities?.contextWindow, 96000);
      const keyLuna = preByokMenu.groups.flatMap(group => group.options).find(option => option.id === `apikey:${openaiKey.id}:gpt-6-luna`)!;
      assert.deepEqual(preByokMenu.models!.find(model => model.key === "openai/gpt-6-luna")?.routes.map(option => option.route?.source),
        ["subscription", "byok", "credits"]);
      assert.ok(preByokMenu.models!.some(model => model.key === "openai/Team/gpt-6-luna"));
      assert.equal(keyLuna.price, undefined, "a same-name credits price does not describe the key");
      assert.equal(keyLuna.capabilities?.pro, false);
      assert.equal(preByokMenu.chat?.modes?.daybreak, false, "switching to another Daybreak-eligible route clears Daybreak opt-in");
      assert.equal((await freezeBotModel({ ...alice, botId: botA }, dependencies)).cyberAccessProgram, undefined, "switched route must not inherit Daybreak before explicit opt-in");
      await setChatModelSettings(pool, alice, botA, { modes: { fast: false, ultrafast: false, pro: false, daybreak: true } }, preByokMenu.current.capabilities);
      const byokMenu = await botModelMenu(pool, settings, alice, botA);
      assert.equal(byokMenu.current.capabilities?.daybreak, "red");
      assert.equal(byokMenu.chat?.modes?.daybreak, true);
      const frozenByok = await freezeBotModel({ ...alice, botId: botA }, dependencies);
      assert.equal(frozenByok.cyberAccessProgram, "daybreak_red");

      // Re-selecting the same already-chosen route preserves Daybreak; switching model on the same key resets it.
      const reselected = await chooseBotModel(pool, settings, alice, botA, byokOption);
      assert.equal(reselected.chat?.modes?.daybreak, true, "re-selecting the same route keeps Daybreak");
      const switchedModel = await chooseBotModel(pool, settings, alice, botA, `apikey:${openaiKey.id}:gpt-6-luna`);
      assert.equal(switchedModel.chat?.modes?.daybreak, false, "switching model on the same key clears Daybreak");

      // Exhaustion keeps the Daybreak subscription choice and refuses a different source.
      await chooseBotModel(pool, settings, alice, botA, luna);
      const readyCodexMenu = await botModelMenu(pool, settings, alice, botA);
      await setChatModelSettings(pool, alice, botA, { modes: { fast: false, ultrafast: false, pro: false, daybreak: true } }, readyCodexMenu.current.capabilities);
      assert.equal((await freezeBotModel({ ...alice, botId: botA }, dependencies)).cyberAccessProgram, "daybreak_blue");
      await pool.query(`UPDATE byos_connections SET quota=$2::jsonb WHERE id=$1`, [codex, quota(1, FUTURE, "codex")]);
      const spentMenu = await botModelMenu(pool, settings, alice, botA);
      assert.equal(spentMenu.current.kind, "subscription");
      assert.equal(spentMenu.current.available, false);
      assert.equal(spentMenu.chat?.modes?.daybreak, true);
      await assert.rejects(freezeBotModel({ ...alice, botId: botA }, dependencies), { code: "quota_exhausted" });
      await pool.query(`UPDATE byos_connections SET quota=$2::jsonb WHERE id=$1`, [codex, quota(0.2, FUTURE, "codex")]);
      const recoveredMenu = await botModelMenu(pool, settings, alice, botA);
      assert.equal(recoveredMenu.current.kind, "subscription");
      assert.equal(recoveredMenu.chat?.modes?.daybreak, true, "restoring quota restores the subscription's saved Daybreak opt-in");
      assert.equal((await freezeBotModel({ ...alice, botId: botA }, dependencies)).cyberAccessProgram, "daybreak_blue");

      // Switching back to an unapproved route clears effective Daybreak in both menu and freeze.
      await settings.setBotModel(alice, botA, CREDITS);
      assert.equal((await botModelPreference(pool, alice, botA)).chat.modes.daybreak, false, "saving credits clears Daybreak immediately");
      const afterSwitch = await botModelMenu(pool, settings, alice, botA);
      assert.equal(afterSwitch.chat?.modes?.daybreak, false);
      assert.equal((await freezeBotModel({ ...alice, botId: botA }, dependencies)).cyberAccessProgram, undefined);
    });
    await t.test("selecting the same API key model after Pro is withdrawn keeps its Daybreak choice", async () => {
      const { refreshApiKeyDaybreak } = await import("./model-api-keys");
      const model = "gpt-6-luna";
      const offered = (supported: boolean) => async () => Response.json({
        data: [{ id: model, capabilities: { pro: { supported } }, available_access_programs: { cyber: ["daybreak_blue"] } }],
      });
      const key = await addApiKey(pool, bob.ownerId, { provider: "openai", apiKey: `test-${randomUUID()}` }, { env, fetch: offered(true) });
      await refreshApiKeyDaybreak(pool, bob.ownerId, key.id, { env, fetch: offered(true) });
      const option = apiKeyOptionId(key.id, model);
      const pick = () => chooseBotModel(pool, settings, bob, bobBot, option);
      const freeze = () => freezeBotModel({ ...bob, botId: bobBot }, dependencies);
      const modes = { fast: false, ultrafast: false, pro: true, daybreak: true };
      const selected = await pick();
      assert.deepEqual(selected.models?.find(group => group.key === `openai/${model}`)?.routes.map(route => [route.route?.kind, route.capabilities?.pro]),
        [["key", true], ["credits", false]]);
      await setChatModelSettings(pool, bob, bobBot, { modes, effort: "high" }, selected.current.capabilities);
      const active = await pick();
      assert.deepEqual(active.chat?.modes, modes);
      assert.equal(active.chat?.effort, null);
      const frozen = await freeze();
      assert.deepEqual([frozen.pro, frozen.effort, frozen.serviceTier], [true, undefined, undefined]);
      await refreshApiKeyModels(pool, bob.ownerId, key.id, { env, fetch: offered(false) });
      assert.equal((await botModelMenu(pool, settings, bob, bobBot)).current.kind, "none");
      await assert.rejects(freeze(), { code: "executionModelUnknown" });
      assert.deepEqual((await botModelPreference(pool, bob, bobBot)).chat.modes, modes);
      assert.equal((await pick()).current.id, option);
      assert.deepEqual((await botModelPreference(pool, bob, bobBot)).chat.modes, { ...modes, pro: false });
      const turn = await freeze();
      assert.deepEqual([turn.model, turn.modelSelection?.type === "api_key" && turn.modelSelection.keyId, turn.pro, turn.cyberAccessProgram],
        [model, key.id, undefined, "daybreak_blue"]);
    });
  } finally {
    await pool.end();
    mock.reset();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});

test("production desktop RPC registry rejects retired model favorite actions and keeps model menu/route/option actions", { skip: !databaseURL }, async () => {
  const [{ dispatchRpc }, { desktopActions }, { encode, DESKTOP_RPC_VERSION }] = await Promise.all([
    import("./desktop-rpc/handler"),
    import("./desktop-rpc/registry"),
    import("./desktop-rpc/wire"),
  ]);
  const call = (action: string, args: unknown[]) => dispatchRpc(
    { actions: desktopActions, scope: async (_session, work) => work() },
    new Request("http://localhost/api/desktop/rpc", {
      method: "POST",
      headers: { "content-type": "application/json", "x-mikka-desktop-protocol": String(DESKTOP_RPC_VERSION) },
      body: JSON.stringify({ version: DESKTOP_RPC_VERSION, action, args: encode(args) }),
    }),
    { user: { id: "alice" }, session: { id: "session" } },
  );
  for (const retired of [
    "execution-settings.addModelFavorite",
    "execution-settings.updateModelFavorite",
    "execution-settings.removeModelFavorite",
    "execution-settings.reorderModelFavorites",
    "execution-settings.chooseModelFavorite",
  ]) {
    assert.equal(Object.hasOwn(desktopActions, retired), false, `${retired} must not exist in desktopActions`);
    const response = await call(retired, [null, 0]);
    assert.equal(response.status, 404, retired);
    assert.equal(response.headers.get("x-mikka-action-not-found"), "1", retired);
    assert.equal((await response.json()).error.code, "desktop_rpc_action_unknown", retired);
  }
  for (const retained of [
    "execution-settings.getBotModelMenu",
    "execution-settings.refreshBotModelMenuAction",
    "execution-settings.chooseBotModel",
    "execution-settings.setPreferredModelRoute",
    "execution-settings.setChatModelOptions",
    "model-api-keys.refreshApiKeyDaybreak",
  ]) {
    assert.equal(Object.hasOwn(desktopActions, retained), true, `${retained} must stay registered in desktopActions`);
  }
  const daybreakInvalidArg = await call("model-api-keys.refreshApiKeyDaybreak", ["not-a-uuid"]);
  assert.equal(daybreakInvalidArg.status, 400);
  assert.equal((await daybreakInvalidArg.json()).error.code, "desktop_rpc_request_invalid");
});


