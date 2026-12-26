# Local thread read checks

Branch refactor/read-threads-once, base ccabe114b, local commit 3ecd6f674fbb66b7004bb49001c3b32d92033626. Tested against isolated local PostgreSQL 17, disposable database w10_threads_wr_e2e with all application targets using that database and REQUIRE_DB=1. The database was removed after testing.

- 59 passed, none skipped. Tests included broken graphs, cross-tenant and owner checks, lifecycle, 65 continuations, depth limits and historical migration.
- 11 passed, none skipped. Added a persisted published PR fixture before this run. Included the execution envelope, reference search, detail bytes and title semantics.
- 6 passed, none skipped. Repeated both Factory suites after moving its constant SQL compilation to module scope.
- Suites overlap. All three exited 0. No full build or full typecheck was run. Changed-file semantic lint, oxlint and git diff --check were clean.

```sh
node --test-reporter=tap --experimental-test-module-mocks --test-force-exit --import ./tests/support/server-only.mjs --import tsx --test --test-concurrency=1 lib/factory/execution-view.test.ts lib/threads/read.test.ts lib/factory/execution-route.db.test.ts tests/run-chain.db.test.ts tests/thread-first-schema.db.test.ts tests/thread-lifecycle-owner.db.test.ts tests/thread-plan.db.test.ts
node --test-reporter=tap --experimental-test-module-mocks --test-force-exit --import ./tests/support/server-only.mjs --import tsx --test --test-concurrency=1 lib/factory/execution-route.db.test.ts tests/thread-references.db.test.ts tests/thread-title.db.test.ts tests/thread-detail-bytes.db.test.ts
node --test-reporter=tap --experimental-test-module-mocks --test-force-exit --import ./tests/support/server-only.mjs --import tsx --test --test-concurrency=1 lib/factory/execution-route.db.test.ts lib/factory/execution-view.test.ts
```

The persisted member lookup measured one PostgreSQL statement, previously two. The legacy NULL path retains its historical query. The authorized Factory snapshot in this fixture measured seven statements, including one projection for attempts, thread identities and publication instead of three projections. A separate run_publications row cannot multiply an attempt because runId is its primary key. The viewer check is unchanged.

The following local EXPLAIN ANALYZE ran with default planner settings against the disposable test database. It returned Index Scan agent_runs_id_owner_key (1), Sort (3), Bitmap Heap Scan (3), Bitmap Index Scan agent_runs_thread_id_idx (3), and three members. The synthetic load was rolled back.

```sh
node --import ./tests/support/server-only.mjs --import tsx --input-type=module <<'JS'
import { Pool } from 'pg'
import { dbUrl, seedUser, seedAgent, seedWorkspace } from './tests/support/workspace-admin-db.ts'
import { readThreadRunIds } from './lib/threads/read.ts'
const pool = new Pool({ connectionString: dbUrl })
const client = await pool.connect()
try {
 await client.query('BEGIN')
 const user = await seedUser(client,'plan')
 const ws = await seedWorkspace(client, user,[{userId:user,role:'admin'}])
 const agent = await seedAgent(client,user,'codex')
 const sql = 'WITH t AS (INSERT INTO threads(id,workspace_id,owner_id) SELECT gen_random_uuid(),$1,$2 FROM generate_series(1,1000) RETURNING id) INSERT INTO agent_runs(id,"userId","workspaceId","agentId",thread_id,status,prompt) SELECT gen_random_uuid(),$2,$1,$3,t.id,\'queued\',\'plan\' FROM t CROSS JOIN generate_series(1,3) RETURNING id'
 const {rows:[anchor]}=await client.query(sql,[ws.id,user,agent])
 await client.query('ANALYZE agent_runs')
 const result=await readThreadRunIds({async query(text,params){
 const {rows:[plan]}=await client.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) '+text,params)
 function visit(n){console.log(n['Node Type'],n['Index Name']||'',n['Actual Rows']);(n.Plans||[]).forEach(visit)}
 visit(plan['QUERY PLAN'][0].Plan)
 return client.query(text,params)
 }},user,anchor.id)
 console.log('members',result.runIds.length)
}finally{await client.query('ROLLBACK');client.release();await pool.end()}
JS
```
