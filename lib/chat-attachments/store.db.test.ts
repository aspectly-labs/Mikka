import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { Pool } from 'pg'
import { CHAT_FILE_MAX_BYTES, CHAT_FILE_MAX_TEXT, CHAT_IMAGE_MAX_BYTES, withChatFiles, type ChatFileScope } from '@mikka/protocol/chat-attachments'
import { observePoolCommits } from '@/lib/db/commit-effects'
import { PgReceiveCollector } from '@/lib/db/transport-sample'
import {
  dbUrl,
  seedUser,
  seedWorkspace,
  seedBot,
  seedAgent,
  seedRun,
} from '@/tests/support/workspace-admin-db'

test(
  'chat files keep real bytes, immutable identities and live bot/group/thread access on PostgreSQL',
  { skip: !dbUrl },
  async (t) => {
    const database = new Pool({ connectionString: dbUrl, max: 3 })
    observePoolCommits(database)
    const store = await import('./store')
    const uploadOperations = await import('./upload')
    const { pool, createRequestDatabaseScope } = await import('@/lib/db')
    const { workspacePool } = await import('@/lib/workspace-db')
    const owner = await seedUser(database, 'files-owner'),
      peer = await seedUser(database, 'files-peer'),
      outside = await seedUser(database, 'files-outsider')
    const workspace = await seedWorkspace(database, owner, [
      { userId: owner, role: 'admin' },
      { userId: peer, role: 'member' },
    ])
    const bot = await seedBot(database, workspace.id, owner),
      otherBot = await seedBot(database, workspace.id, owner)
    const agent = await seedAgent(database, owner),
      run = await seedRun(database, { userId: owner, agentId: agent, botId: bot, status: 'running' })
    const group = randomUUID(),
      device = randomUUID(),
      tokenId = randomUUID()
    const { newDeviceToken, hashDeviceToken } = await import('@/lib/device-link')
    const token = newDeviceToken()
    await database.query(
      "INSERT INTO devices(id,\"ownerId\",name,kind) VALUES($1,$2,'Attachments fixture','local')",
      [device, owner],
    )
    await database.query('INSERT INTO device_tokens(id,"userId","tokenHash") VALUES($1,$2,$3)', [
      tokenId,
      owner,
      hashDeviceToken(token),
    ])
    await database.query(
      'INSERT INTO conversations(id,"workspaceId",kind,title,"createdBy") VALUES($1,$2,\'group\',\'Files\',$3)',
      [group, workspace.id, owner],
    )
    for (const user of [owner, peer])
      await database.query(
        'INSERT INTO conversation_members("conversationId","memberType","memberId",role) VALUES($1,\'user\',$2,\'member\')',
        [group, user],
      )
    t.after(async () => {
      await database.query('DELETE FROM chat_attachments WHERE "userId"=ANY($1::text[])', [[owner, peer]])
      await database.query('DELETE FROM conversations WHERE id=$1', [group])
      await database.query('DELETE FROM agent_runs WHERE id=$1', [run])
      await database.query('DELETE FROM device_tokens WHERE id=$1', [tokenId])
      await database.query('DELETE FROM devices WHERE id=$1', [device])
      await database.query('DELETE FROM agents WHERE id=$1', [agent])
      await database.query('DELETE FROM bots WHERE id=ANY($1::uuid[])', [[bot, otherBot]])
      await database.query('DELETE FROM mikka_workspace_members WHERE "workspaceId"=$1', [workspace.id])
      await database.query('DELETE FROM mikka_workspaces WHERE id=$1', [workspace.id])
      await database.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [[owner, peer, outside]])
      await Promise.all([database.end(), pool.end(), workspacePool.end()])
    })
    const bytes = Buffer.from('# 需求说明\n\n保留 Markdown 和原始文件。\n')
    const upload = async (scope: ChatFileScope, name = '需求说明.md') => {
      const started = await uploadOperations.beginChatFile(owner, scope, {
        name,
        size: bytes.length,
        mediaType: 'text/markdown',
      })
      assert.equal('uploadUrl' in started, false, 'isolated acceptance uses the inline storage adapter')
      const file = await uploadOperations.completeChatFile(owner, started.id, bytes)
      assert.deepEqual(
        await uploadOperations.completeChatFile(owner, started.id, bytes),
        file,
        'completion retry preserves the immutable identity',
      )
      return file
    }

    await t.test('replay, submission and removal leave inline bytes in PostgreSQL', async (t) => {
      const scope = { kind: 'bot', id: bot } as const
      const payload = Buffer.alloc(512 * 1024, 65)
      const start = () => uploadOperations.beginChatFile(owner, scope, {
        name: 'sample.zip', mediaType: 'application/zip', size: payload.length,
      })
      const draft = await start(), discarded = await start()
      await store.uploadChatFilePart(owner, draft.id, 0, payload, workspace.id)
      await uploadOperations.completeChatFile(owner, discarded.id, payload, workspace.id)

      const request = createRequestDatabaseScope(dbUrl!)
      t.after(() => request.close())
      await request.run(async () => {
        let flush!: () => void
        const samples: number[] = []
        new PgReceiveCollector({
          on: () => true, now: Date.now, sink: line => samples.push(JSON.parse(line).pgProtocolReceiveBytes),
          schedule: callback => { flush = callback; return () => {} },
        }).watch(pool, 'request')
        await store.uploadChatFilePart(owner, draft.id, 0, payload, workspace.id)
        flush()
        const file = await uploadOperations.completeChatFile(owner, draft.id, undefined, workspace.id)
        flush()
        assert.deepEqual(await uploadOperations.completeChatFile(owner, draft.id, undefined, workspace.id), file)
        flush()
        await store.validateChatFileIds(owner, scope, [draft.id], { workspaceId: workspace.id })
        flush()
        await store.removeChatFile(owner, discarded.id, workspace.id)
        flush()
        const downloaded = await store.chatFileBytes(await store.readChatFile(owner, draft.id))
        assert.equal(Buffer.compare(downloaded, payload), 0)
        flush()
        const [partRetry, completion, replay, submission, removal, download] = samples
        t.diagnostic(JSON.stringify({ pgProtocolReceiveBytes: { partRetry, completion, replay, submission, removal, download } }))
        assert.ok(completion >= payload.length && download >= payload.length)
        for (const size of [partRetry, replay, submission, removal]) assert.ok(size > 0 && size < payload.length)
      })
      await assert.rejects(store.readChatFile(owner, discarded.id), { code: 'notFound' })
    })

    await t.test('workspace fences apply to chunks, ready replays, removal and submission', async () => {
      const scope = { kind: 'bot', id: bot } as const
      const { id } = await uploadOperations.beginChatFile(owner, scope, {
        name: 'draft.md', mediaType: 'text/markdown', size: bytes.length,
      })
      const other = randomUUID()
      await assert.rejects(store.uploadChatFilePart(owner, id, 0, bytes, other), { code: 'notFound' })
      await uploadOperations.completeChatFile(owner, id, bytes, workspace.id)
      await assert.rejects(uploadOperations.completeChatFile(owner, id, undefined, other), { code: 'notFound' })
      await assert.rejects(store.removeChatFile(owner, id, other), { code: 'notFound' })
      await assert.rejects(store.validateChatFileIds(owner, scope, [id], { workspaceId: other }), { code: 'notFound' })
      await store.validateChatFileIds(owner, scope, [id], { workspaceId: workspace.id })
    })

    await t.test('submission rejects duplicate IDs and counts extracted text in UTF-16 units', async () => {
      const scope = { kind: 'bot', id: bot } as const
      const body = Buffer.from('📎'.repeat(CHAT_FILE_MAX_TEXT / 2))
      const { id } = await uploadOperations.beginChatFile(owner, scope, {
        name: 'budget.txt', mediaType: 'text/plain', size: body.length,
      })
      await uploadOperations.completeChatFile(owner, id, body)
      const extra = await upload(scope)
      await assert.rejects(store.validateChatFileIds(owner, scope, [id, id]), { code: 'notFound' })
      await assert.rejects(store.validateChatFileIds(owner, scope, [id, extra.id]), { code: 'tooLong' })
      await store.validateChatFileIds(owner, scope, [id])
    })

    await t.test('the signed Eve attachment operation records custody once in the registered Bot chat', async (t) => {
      t.mock.property(process, 'env', {
        ...process.env,
        BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
        MIKKA_API_INGRESS: '',
        MIKKA_EVE_HOST: 'local',
      })
      const [{ handleEveProductRequest }, { internalEveAuthorization }, { registerSession }] = await Promise.all([
        import('../eve/product-gateway'), import('../eve/auth'), import('../eve/scope'),
      ])
      const stored = await upload({ kind: 'bot', id: bot }, 'eve-gateway.md')
      const scope = { ownerId: owner, botId: bot, workspaceId: workspace.id, surface: 'web' as const }
      const other = { ...scope, botId: otherBot }
      const session = randomUUID(), otherSession = randomUUID()
      t.after(async () => {
        await database.query('DELETE FROM eve_sessions WHERE session_id=ANY($1::text[])', [[session, otherSession]])
      })
      await registerSession(scope, session)
      await registerSession(other, otherSession)
      const send = (sessionId: string, principal = scope) => handleEveProductRequest(new Request(
        'http://127.0.0.1/mikka/api/internal/eve/tools', {
          method: 'POST', headers: { authorization: internalEveAuthorization(principal), 'content-type': 'application/json' },
          body: JSON.stringify({ operation: 'validateChatAttachments', version: 1, sessionId, fileIds: [stored.id] }),
        },
      ))
      const usedAt = async () => (await database.query<{ usedAt: Date | null }>(
        'SELECT "usedAt" FROM chat_attachments WHERE id=$1', [stored.id],
      )).rows[0].usedAt
      assert.equal((await send(otherSession)).status, 404)
      const wrongBot = await send(otherSession, other)
      assert.deepEqual(await wrongBot.json(), { status: 'rejected', code: 'notFound' })
      assert.equal(await usedAt(), null)
      const accepted = await send(session)
      assert.deepEqual(await accepted.json(), { status: 'validated' })
      const custody = await usedAt()
      assert.ok(custody instanceof Date)
      assert.deepEqual(await (await send(session)).json(), { status: 'validated' })
      assert.deepEqual(await usedAt(), custody)
      await database.query('UPDATE mikka_workspace_members SET status=\'suspended\' WHERE "workspaceId"=$1 AND "userId"=$2', [workspace.id, owner])
      try { assert.equal((await send(session)).status, 404) }
      finally { await database.query('UPDATE mikka_workspace_members SET status=\'active\' WHERE "workspaceId"=$1 AND "userId"=$2', [workspace.id, owner]) }
    })

    await t.test('R2 keeps a recoverable owner through a rolled-back publication, retry and cleanup', async (t) => {
      const objects = new Map<string, { data: Buffer; size: number; etag: string }>()
      const requests: string[] = []
      const server = createServer(async (request, response) => {
        const parsed = new URL(request.url!, 'http://localhost')
        const path = parsed.pathname
        const existing = objects.get(path)
        const source = request.headers['x-amz-copy-source']
        requests.push(source ? 'COPY' : request.method!)
        if (!request.headers.authorization?.startsWith('AWS4-HMAC-SHA256 ') &&
            !parsed.searchParams.has('X-Amz-Signature')) {
          response.writeHead(403).end()
        } else if (typeof source === 'string') {
          const staged = objects.get(source)
          if (!staged || staged.etag !== request.headers['x-amz-copy-source-if-match']) {
            response.writeHead(412).end()
            return
          }
          objects.set(path, staged)
          response.writeHead(200).end('<CopyObjectResult><ETag>' + staged.etag + '</ETag></CopyObjectResult>')
        } else if (request.method === 'PUT') {
          const chunks: Buffer[] = []
          const hash = createHash('md5')
          const small = Number(request.headers['content-length']) < 1024 * 1024
          let size = 0
          for await (const chunk of request) {
            if (small) chunks.push(Buffer.from(chunk))
            size += chunk.length
            hash.update(chunk)
          }
          objects.set(path, { data: Buffer.concat(chunks), size, etag: '"' + hash.digest('hex') + '"' })
          response.writeHead(200).end()
        } else if (request.method === 'DELETE') {
          objects.delete(path)
          response.writeHead(204).end()
        } else if (!existing) {
          response.writeHead(404).end()
        } else if (request.headers['if-match'] && request.headers['if-match'] !== existing.etag) {
          response.writeHead(412).end()
        } else if (request.method === 'HEAD') {
          response.writeHead(200, { 'content-length': existing.size, etag: existing.etag }).end()
        } else {
          response.writeHead(200, { etag: existing.etag }).end(existing.data)
        }
      })
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const env = {
        S3_ENDPOINT: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        S3_BUCKET: 'chat-attachment-test',
        S3_ACCESS_KEY_ID: 'local-attachment',
        S3_SECRET_ACCESS_KEY: randomUUID(),
      }
      const before = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
      Object.assign(process.env, env)
      t.after(() => {
        server.closeAllConnections()
        server.close()
        for (const [key, value] of Object.entries(before)) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
      })
      const storage = await import('@/lib/artifacts/storage')
      const data = Buffer.from('initial body')
      const changed = Buffer.from('changed body')
      const scope = { kind: 'bot', id: bot } as const
      const start = () => uploadOperations.beginChatFile(owner, scope, {
        name: 'receipt.txt', mediaType: 'text/plain', size: data.length,
      })
      async function uploadDirect(
        grant: Awaited<ReturnType<typeof uploadOperations.beginChatFile>>,
        body: Buffer | AsyncIterable<Uint8Array>,
      ) {
        assert.ok(grant.uploadUrl)
        const signed = new URL(grant.uploadUrl)
        assert.equal(signed.searchParams.get('X-Amz-Expires'), '300')
        assert.match(signed.searchParams.get('X-Amz-SignedHeaders')!, /content-length;content-type/)
        const result = await fetch(grant.uploadUrl, {
          method: 'PUT',
          headers: grant.headers,
          body: body as BodyInit,
          duplex: 'half',
        } as RequestInit)
        assert.equal(result.status, 200)
      }
      await t.test('a self-hosted device receives checked bytes from the API even with a private bucket', async () => {
        const savedEdition = process.env.MIKKA_EDITION
        process.env.MIKKA_EDITION = 'community'
        try {
          const { GET } = await import('@/app/v1/devices/[deviceId]/runs/[runId]/attachments/[id]/route')
          const target = { kind: 'thread', id: run } as const
          const grant = await uploadOperations.beginChatFile(owner, target, { name: 'relay.txt', mediaType: 'text/plain', size: data.length })
          await uploadDirect(grant, data)
          const file = await uploadOperations.completeChatFile(owner, grant.id)
          const prompt = withChatFiles('read', [file])
          await store.validateChatFiles(owner, target, prompt)
          await database.query('UPDATE agent_runs SET "deviceId"=$2,"deviceTokenId"=$3,prompt=$4 WHERE id=$1', [run, device, tokenId, prompt])
          const get = (mode: string) => GET(
            new Request(`http://localhost/mikka/v1/devices/${device}/runs/${run}/attachments/${file.id}?transfer=${mode}`, {
              headers: { 'x-mikka-device-session': '1', 'x-mikka-client-version': '0.0.456', authorization: `Bearer ${token}` },
            }),
            { params: Promise.resolve({ deviceId: device, runId: run, id: file.id }) })
          assert.ok((await (await get('stream')).json()).downloadUrl)
          const buffered = await (await get('buffered')).json()
          assert.equal(buffered.downloadUrl, undefined)
          assert.deepEqual(Buffer.from(buffered.data, 'base64'), data)
          assert.equal(buffered.sha256, createHash('sha256').update(data).digest('hex'))
        } finally {
          if (savedEdition === undefined) delete process.env.MIKKA_EDITION
          else process.env.MIKKA_EDITION = savedEdition
        }
      })
      await t.test('100 MiB uses one browser PUT and one conditional CopyObject with no original read or inline bytes', async () => {
        await assert.rejects(uploadOperations.beginChatFile(owner, scope, {
          name: 'limit.png', mediaType: 'image/png', size: CHAT_IMAGE_MAX_BYTES + 1024 * 1024,
        }), { code: 'imageTooLarge' })
        await assert.rejects(uploadOperations.beginChatFile(owner, scope, {
          name: 'limit.zip', mediaType: '', size: CHAT_FILE_MAX_BYTES + 1024 * 1024,
        }), { code: 'tooLarge' })
        const archive = await uploadOperations.beginChatFile(owner, scope, {
          name: 'archive.zip', mediaType: 'application/zip', size: CHAT_FILE_MAX_BYTES,
        })
        const start = requests.length
        async function* archiveBody() {
          const chunk = new Uint8Array(1024 * 1024)
          for (let sent = 0; sent < CHAT_FILE_MAX_BYTES; sent += chunk.length) yield chunk
        }
        await uploadDirect(archive, archiveBody())
        await assert.rejects(store.uploadChatFilePart(owner, archive.id, 0, data), { code: 'notFound' })
        const ready = await uploadOperations.completeChatFile(owner, archive.id)
        assert.equal(ready.mediaType, 'application/zip')
        assert.deepEqual(await uploadOperations.completeChatFile(owner, archive.id), ready)
        assert.deepEqual(requests.slice(start), ['PUT', 'HEAD', 'COPY', 'DELETE'])
        const file = await store.readChatFile(owner, archive.id)
        assert.equal(file.inlineData, null)
        assert.equal(file.sha256, null)
        assert.equal(file.size, CHAT_FILE_MAX_BYTES)
        assert.ok(file.uploadKey && file.storageKey)
        assert.match(file.storageKey, /\/etag-[a-f0-9]{32}$/)
        const key = '/chat-attachment-test/' + file.storageKey
        const immutable = objects.get(key)
        assert.equal(immutable?.size, CHAT_FILE_MAX_BYTES)
        // A still-valid grant can overwrite staging, but cannot overwrite the ready file.
        const replay = '/chat-attachment-test/' + file.uploadKey
        objects.set(replay, { data, size: data.length, etag: '"replayed"' })
        assert.deepEqual(await uploadOperations.completeChatFile(owner, archive.id), ready)
        assert.equal(objects.get(key), immutable)
        await database.query(`UPDATE chat_attachments SET "uploadExpiresAt"=now()-interval '1 second' WHERE id=$1`, [archive.id])
        await store.cleanupChatFiles()
        assert.equal(objects.has(replay), false)
        await store.removeChatFile(owner, archive.id)
        await store.cleanupChatFiles()
      })
      const first = await start()
      const abandoned = await start()
      await uploadDirect(first, data)
      await uploadDirect(abandoned, data)
      const readKey = (id: string, bytes: Buffer) =>
        `chat-files/${owner}/${id}/${createHash('sha256').update(bytes).digest('hex')}`
      // Fail the metadata write in PostgreSQL after the actual signed HTTP PUT.
      const constraint = 'attachment_qa_' + randomUUID().replaceAll('-', '')
      await database.query(`ALTER TABLE chat_attachments ADD CONSTRAINT ${constraint}
        CHECK (id NOT IN ('${first.id}', '${abandoned.id}') OR state <> 'ready') NOT VALID`)
      try {
        await assert.rejects(uploadOperations.completeChatFile(peer, first.id), { code: 'notFound' })
        for (const { id } of [first, abandoned]) {
          await assert.rejects(uploadOperations.completeChatFile(owner, id), { code: '23514' })
          const key = readKey(id, data)
          const saved = await database.query('SELECT state,"storageKey" FROM chat_attachments WHERE id=$1', [id])
          assert.deepEqual(saved.rows[0], { state: 'uploading', storageKey: key })
          assert.deepEqual(Buffer.from(await storage.getArtifactObjectBytes(key)), data)
          await assert.rejects(store.readChatFile(owner, id), { code: 'notFound' })
        }
      } finally {
        await database.query(`ALTER TABLE chat_attachments DROP CONSTRAINT ${constraint}`)
      }
      await uploadDirect(first, changed)
      const [published, replay] = await Promise.all([
        uploadOperations.completeChatFile(owner, first.id),
        uploadOperations.completeChatFile(owner, first.id),
      ])
      assert.deepEqual(published, replay)
      await t.test('the account job erases only its own uploaded files and retries after a transactional rollback', async (t) => {
        const departed = await seedUser(database, 'attachment-delete-owner')
        const personal = await seedWorkspace(database, departed, [{ userId: departed, role: 'admin' }])
        const privateBot = await seedBot(database, personal.id, departed)
        const owned = await uploadOperations.beginChatFile(departed, { kind: 'bot', id: privateBot }, {
          name: 'private.txt', mediaType: 'text/plain', size: data.length,
        })
        await uploadDirect(owned, data)
        await uploadOperations.completeChatFile(departed, owned.id)
        const ownedKey = (await store.readChatFile(departed, owned.id)).storageKey!
        assert.deepEqual(Buffer.from(await storage.getArtifactObjectBytes(ownedKey)), data)
        await assert.rejects(store.readChatFile(owner, owned.id), { code: 'notFound' })
        const blockedDraft = await uploadOperations.beginChatFile(departed, { kind: 'bot', id: privateBot }, {
          name: 'expired.txt', mediaType: 'text/plain', size: data.length,
        })
        await uploadDirect(blockedDraft, data)
        await uploadOperations.completeChatFile(departed, blockedDraft.id)
        await store.removeChatFile(departed, blockedDraft.id)
        await store.removeChatFile(owner, abandoned.id)
        await database.query(`UPDATE chat_attachments SET "uploadExpiresAt"=now()-interval '1 second' WHERE id=ANY($1::uuid[])`, [[owned.id, blockedDraft.id, abandoned.id]])
        const { requestAccountDeletion } = await import('@/lib/account/deletion-jobs')
        const { deleteAccount } = await import('@/lib/account/delete')
        const email = departed + '@example.invalid'
        await requestAccountDeletion(departed, email)
        await assert.rejects(database.query('SELECT mikka_account_assert_writable($1)', [departed]), { code: '55000' })
        await store.cleanupChatFiles()
        assert.equal((await database.query('SELECT 1 FROM chat_attachments WHERE id=$1', [blockedDraft.id])).rowCount, 1)
        await assert.rejects(storage.getArtifactObjectBytes(readKey(abandoned.id, data)), { code: 404 })
        await t.test('direct writes, uncaptured keys, longer grants and other owners retain their original fences', async () => {
          const guardProbe = await database.connect()
          try {
            await guardProbe.query('BEGIN')
            await guardProbe.query(`UPDATE account_deletion_jobs SET stage='main_deleted',
              "pendingObjects"=jsonb_build_array($2::text), "storageNotBefore"=now()
              WHERE "subjectUserId"=$1`, [departed, ownedKey])
            await guardProbe.query('SAVEPOINT direct_insert')
            await assert.rejects(guardProbe.query(`INSERT INTO chat_attachment_retirements("storageKey","userId")
              VALUES ($1,$2)`, [ownedKey, departed]), { code: '55000' })
            await guardProbe.query('ROLLBACK TO SAVEPOINT direct_insert')
            await guardProbe.query('SAVEPOINT unknown_key')
            await assert.rejects(guardProbe.query('DELETE FROM chat_attachments WHERE id=$1', [blockedDraft.id]), { code: '55000' })
            await guardProbe.query('ROLLBACK TO SAVEPOINT unknown_key')
            // Emulate only the nested INSERT of the older upload-retirement trigger:
            // the protected attachment itself must stay immutable after its account freezes.
            await guardProbe.query('CREATE TEMP TABLE late_retirement_probe (key text, owner text) ON COMMIT DROP')
            await guardProbe.query(`CREATE FUNCTION pg_temp.emit_late_retirement() RETURNS trigger LANGUAGE plpgsql AS $$
              BEGIN
                INSERT INTO chat_attachment_retirements("storageKey","userId","notBefore")
                  VALUES (NEW.key, NEW.owner, now()+interval '1 hour');
                RETURN NEW;
              END $$`)
            await guardProbe.query(`CREATE TRIGGER late_retirement AFTER INSERT ON late_retirement_probe
              FOR EACH ROW EXECUTE FUNCTION pg_temp.emit_late_retirement()`)
            await guardProbe.query('SAVEPOINT late_grant')
            await assert.rejects(guardProbe.query('INSERT INTO late_retirement_probe VALUES ($1,$2)', [ownedKey, departed]), { code: '55000' })
            await guardProbe.query('ROLLBACK TO SAVEPOINT late_grant')
            const otherKey = readKey(first.id, changed)
            await guardProbe.query(`UPDATE account_deletion_jobs SET "pendingObjects"="pendingObjects" || to_jsonb($2::text)
              WHERE "subjectUserId"=$1`, [departed, otherKey])
            await guardProbe.query('DELETE FROM chat_attachments WHERE id=$1', [first.id])
            const other = await guardProbe.query('SELECT "userId" FROM chat_attachment_retirements WHERE "storageKey"=$1', [otherKey])
            assert.deepEqual(other.rows, [{ userId: owner }])
          } finally {
            await guardProbe.query('ROLLBACK')
            guardProbe.release()
          }
        })
        // The isolated subject has no external integrations; use the original S3 deletion transport.
        const cleanup = { externalCleanup: async () => [], deleteObject: storage.deleteArtifactObject }
        const abort = 'qa_erasure_' + randomUUID().replaceAll('-', '')
        await database.query(`CREATE FUNCTION ${abort}() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'synthetic final account deletion failure'; END $$`)
        try {
          await database.query(`CREATE TRIGGER ${abort} AFTER DELETE ON "user"
            FOR EACH ROW WHEN (OLD.id='${departed}') EXECUTE FUNCTION ${abort}()`)
          await assert.rejects(deleteAccount(departed, email, cleanup), { code: 'P0001' })
          const retained = await database.query('SELECT state, "storageKey" FROM chat_attachments WHERE id=$1', [owned.id])
          assert.deepEqual(retained.rows[0], { state: 'ready', storageKey: ownedKey })
          const job = await database.query('SELECT stage, "pendingObjects" FROM account_deletion_jobs WHERE "subjectUserId"=$1', [departed])
          assert.notEqual(job.rows[0].stage, 'main_deleted')
          assert.deepEqual(job.rows[0].pendingObjects, [])
          assert.deepEqual(Buffer.from(await storage.getArtifactObjectBytes(ownedKey)), data)
        } finally {
          await database.query(`DROP TRIGGER IF EXISTS ${abort} ON "user"`)
          await database.query(`DROP FUNCTION ${abort}()`)
        }
        assert.equal((await deleteAccount(departed, email, cleanup)).ok, true)
        assert.equal((await database.query('SELECT 1 FROM "user" WHERE id=$1', [departed])).rowCount, 0)
        await assert.rejects(storage.getArtifactObjectBytes(ownedKey), { code: 404 })
        assert.deepEqual(Buffer.from(await storage.getArtifactObjectBytes(readKey(first.id, changed))), changed)
      })
      await assert.rejects(storage.getArtifactObjectBytes(readKey(first.id, data)), { code: 404 })
      assert.deepEqual(Buffer.from(await store.chatFileBytes(await store.readChatFile(owner, first.id))), changed)
      await assert.rejects(store.readChatFile(peer, first.id), { code: 'notFound' })
      assert.deepEqual(Buffer.from(await storage.getArtifactObjectBytes(readKey(first.id, changed))), changed)
      await store.removeChatFile(owner, first.id)
      await database.query(`UPDATE chat_attachments SET "uploadExpiresAt"=now()-interval '1 second' WHERE id=$1`, [first.id])
      await store.cleanupChatFiles()
      await assert.rejects(storage.getArtifactObjectBytes(readKey(first.id, changed)), { code: 404 })
    })
    await t.test(
      'same-origin chunks reject gaps, altered retries and other owners while allowing exact repeats',
      async () => {
        const { CHAT_FILE_CHUNK_BYTES } = await import('@mikka/protocol/chat-attachments')
        const started = await uploadOperations.beginChatFile(
          owner,
          { kind: 'bot', id: bot },
          { name: 'chunk-budget.md', mediaType: 'text/markdown', size: CHAT_FILE_CHUNK_BYTES + 17 },
        )
        const first = Buffer.alloc(CHAT_FILE_CHUNK_BYTES, 65),
          last = Buffer.alloc(17, 66)
        await assert.rejects(store.uploadChatFilePart(owner, started.id, 1, last), { code: 'unreadable' })
        await assert.rejects(store.uploadChatFilePart(peer, started.id, 0, first), { code: 'notFound' })
        assert.deepEqual(await store.uploadChatFilePart(owner, started.id, 0, first), {
          received: first.length,
        })
        assert.deepEqual(await store.uploadChatFilePart(owner, started.id, 0, first), {
          received: first.length,
        })
        await assert.rejects(store.uploadChatFilePart(owner, started.id, 0, Buffer.alloc(first.length, 67)), {
          code: 'unreadable',
        })
        assert.deepEqual(await store.uploadChatFilePart(owner, started.id, 1, last), {
          received: first.length + last.length,
        })
        await assert.rejects(uploadOperations.completeChatFile(owner, started.id), { code: 'tooLong' })
        await database.query(`UPDATE chat_attachments SET "uploadExpiresAt"=now()-interval '1 second' WHERE id=$1`, [started.id])
        await assert.rejects(uploadOperations.completeChatFile(owner, started.id), { code: 'unavailable' })
        await store.removeChatFile(owner, started.id)
        await assert.rejects(store.uploadChatFilePart(owner, started.id, 1, last), { code: 'notFound' })
      },
    )
    await t.test(
      'bot files cannot cross chats or owners, and a sent file survives draft removal',
      async () => {
        const file = await upload({ kind: 'bot', id: bot })
        assert.deepEqual(
          Buffer.from(await store.chatFileBytes(await store.readChatFile(owner, file.id))),
          bytes,
        )
        await assert.rejects(store.readChatFile(peer, file.id), { code: 'notFound' })
        await assert.rejects(
          store.validateChatFiles(owner, { kind: 'bot', id: otherBot }, withChatFiles('read', [file])),
          { code: 'notFound' },
        )
        await store.validateChatFiles(owner, { kind: 'bot', id: bot }, withChatFiles('read', [file]))
        const content = await store.chatFileContent(
          owner,
          { kind: 'bot', id: bot },
          withChatFiles('read', [file]),
        )
        assert.equal(content[0].type, 'text')
        assert.match(JSON.stringify(content), /保留 Markdown 和原始文件/)
        await store.removeChatFile(owner, file.id)
        assert.ok(
          await store.readChatFile(owner, file.id),
          'removing a reused draft cannot delete an already-sent file',
        )
      },
    )
    await t.test(
      'SVG and binary archives complete cleanly and never enter LLM vision image blocks',
      async () => {
        const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
        const zipBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00])
        const heicBytes = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63])
        const svgStart = await uploadOperations.beginChatFile(owner, { kind: 'bot', id: bot }, {
          name: 'vector.svg', size: svgBytes.length, mediaType: 'image/svg+xml',
        })
        const svgFile = await uploadOperations.completeChatFile(owner, svgStart.id, svgBytes)
        assert.equal(svgFile.mediaType, 'image/svg+xml')
        const zipStart = await uploadOperations.beginChatFile(owner, { kind: 'bot', id: bot }, {
          name: 'bundle.zip', size: zipBytes.length, mediaType: 'application/zip',
        })
        const zipFile = await uploadOperations.completeChatFile(owner, zipStart.id, zipBytes)
        assert.equal(zipFile.mediaType, 'application/zip')
        const heicStart = await uploadOperations.beginChatFile(owner, { kind: 'bot', id: bot }, {
          name: 'photo.heic', size: heicBytes.length, mediaType: 'image/heic',
        })
        const heicFile = await uploadOperations.completeChatFile(owner, heicStart.id, heicBytes)
        assert.equal(heicFile.mediaType, 'image/heic')

        const prompt = withChatFiles('inspect', [svgFile, zipFile, heicFile])
        await store.validateChatFiles(owner, { kind: 'bot', id: bot }, prompt)
        const parts = await store.chatFileContent(owner, { kind: 'bot', id: bot }, prompt)
        assert.equal(parts.every((part) => part.type === 'text'), true)
        const serialized = JSON.stringify(parts)
        assert.match(serialized, /vector\.svg/)
        assert.match(serialized, /<svg/)
        assert.match(serialized, /bundle\.zip/)
        assert.match(serialized, /photo\.heic/)
      },
    )
    await t.test('group drafts stay private; sent files follow current membership', async () => {
      const file = await upload({ kind: 'group', id: group })
      await assert.rejects(store.readChatFile(peer, file.id), { code: 'notFound' })
      await store.validateChatFiles(owner, { kind: 'group', id: group }, withChatFiles('', [file]))
      assert.equal((await store.readChatFile(peer, file.id)).name, file.name)
      await assert.rejects(store.readChatFile(outside, file.id), { code: 'notFound' })
      await database.query(
        'UPDATE conversation_members SET "leftAt"=now() WHERE "conversationId"=$1 AND "memberId"=$2',
        [group, peer],
      )
      await assert.rejects(store.readChatFile(peer, file.id), { code: 'notFound' })
    })
    await t.test(
      'authenticated Agent download requires an actual live run reference and its assigned device',
      async () => {
        const { GET } = await import('@/app/v1/devices/[deviceId]/runs/[runId]/attachments/[id]/route')
        const file = await upload({ kind: 'thread', id: run }, '需求说明.TXT')
        await store.validateChatFiles(owner, { kind: 'thread', id: run }, withChatFiles('read', [file]))
        const request = (fileId: string, deviceId = device, credential = token, query = '') =>
          GET(
            new Request(`http://localhost/mikka/v1/devices/${deviceId}/runs/${run}/attachments/${fileId}${query}`, {
              headers: { 'x-mikka-device-session': '1', 'x-mikka-client-version': '0.0.456', authorization: `Bearer ${credential}` },
            }),
            { params: Promise.resolve({ deviceId, runId: run, id: fileId }) },
          )
        await database.query('UPDATE agent_runs SET "deviceId"=$2,"deviceTokenId"=$3,prompt=$4 WHERE id=$1', [
          run,
          device,
          tokenId,
          'No file reference',
        ])
        assert.equal((await request(file.id)).status, 404)
        await database.query('UPDATE agent_runs SET prompt=$2 WHERE id=$1', [
          run,
          withChatFiles('read', [file]),
        ])
        const response = await request(file.id)
        assert.equal(response.status, 200)
        const downloaded = await response.json()
        assert.deepEqual(Buffer.from(downloaded.data, 'base64'), bytes)
        assert.match(downloaded.text, /保留 Markdown/)
        assert.equal((await request(file.id, randomUUID())).status, 404)
        assert.equal((await request(file.id, device, 'invalid')).status, 401)
        await database.query('UPDATE device_tokens SET "revokedAt"=now() WHERE id=$1', [tokenId])
        assert.equal((await request(file.id)).status, 401)
        await database.query('UPDATE device_tokens SET "revokedAt"=NULL WHERE id=$1', [tokenId])
        await database.query("UPDATE agent_runs SET status='succeeded' WHERE id=$1", [run])
        assert.equal((await request(file.id)).status, 404)
        await database.query("UPDATE agent_runs SET status='running' WHERE id=$1", [run])
        const { workspaceStorageResponse } = await import('@/lib/workspace-storage/http')
        const deleted = await workspaceStorageResponse(new Request('http://localhost/mikka/storage/attachments', {
          method: 'DELETE', body: JSON.stringify({ ids: [file.id] }),
        }), workspace.id, { id: owner } as Parameters<typeof workspaceStorageResponse>[2])
        assert.deepEqual(await deleted.json(), { deletedIds: [file.id] })
        const current = await (await request(file.id, device, token, '?transfer=stream&expired=metadata')).json()
        assert.equal(current.expired, true)
        assert.match(current.text, /保留 Markdown/)
        const legacy = await (await request(file.id)).json()
        assert.match(legacy.name, /\.expired\.text$/)
        assert.match(Buffer.from(legacy.data, 'base64').toString('utf8'), /has expired[\s\S]*保留 Markdown/)

      },
    )
    await t.test('removed drafts and revoked workspace membership cannot be read or submitted', async () => {
      const file = await upload({ kind: 'thread', id: run })
      await store.removeChatFile(owner, file.id)
      await assert.rejects(store.readChatFile(owner, file.id), { code: 'notFound' })
      await assert.rejects(uploadOperations.completeChatFile(owner, file.id, bytes), { code: 'notFound' })
      await assert.rejects(
        store.validateChatFiles(owner, { kind: 'thread', id: run }, withChatFiles('', [file])),
        { code: 'notFound' },
      )
      await store.cleanupChatFiles()
      const ready = await upload({ kind: 'thread', id: run })
      await database.query(
        'UPDATE mikka_workspace_members SET status=\'suspended\' WHERE "workspaceId"=$1 AND "userId"=$2',
        [workspace.id, owner],
      )
      await assert.rejects(store.readChatFile(owner, ready.id), { code: 'notFound' })
      await database.query(
        'UPDATE mikka_workspace_members SET status=\'active\' WHERE "workspaceId"=$1 AND "userId"=$2',
        [workspace.id, owner],
      )
      await store.validateChatFiles(owner, { kind: 'thread', id: run }, withChatFiles('', [ready]))
      assert.deepEqual(
        Buffer.from(await store.chatFileBytes(await store.readChatFile(owner, ready.id))),
        bytes,
      )
    })
    await t.test('a thread with only persisted team custody charges that team', async () => {
      const teamRun = await seedRun(database, { userId: owner, agentId: agent, workspaceId: workspace.id })
      const { readWorkspaceStorageUsage } = await import('@/lib/workspace-storage/quota')
      const before = await readWorkspaceStorageUsage(database, workspace.id)
      try {
        const started = await uploadOperations.beginChatFile(owner, { kind: 'thread', id: teamRun }, {
          name: 'quota.txt', mediaType: 'text/plain', size: 10,
        })
        assert.ok(started.id)
        const after = await readWorkspaceStorageUsage(database, workspace.id)
        assert.equal(after.chatAttachmentBytes - before.chatAttachmentBytes, 10)
      } finally {
        await database.query('DELETE FROM agent_runs WHERE id=$1', [teamRun])
      }
    })
    await t.test('storage quota serializes concurrent uploads with Drive and refunds deleted capacity', async () => {
      const user = await seedUser(database, 'storage-owner')
      const member = await seedUser(database, 'storage-member')
      const tenant = await seedWorkspace(database, user, [{ userId: user, role: 'admin' }, { userId: member, role: 'member' }])
      const quotaBot = await seedBot(database, tenant.id, user)
      const quotaScope = { kind: 'bot', id: quotaBot } as const
      const { workspaceStorageResponse } = await import('@/lib/workspace-storage/http')
      const { readWorkspaceStorageUsage, readStoragePolicy } = await import('@/lib/workspace-storage/quota')
      const { uploadDriveBlob } = await import('@/lib/drive/blobs')
      const { createDriveVolume } = await import('@/lib/drive/volumes')
      const { applyDriveWrite } = await import('@/lib/drive/store')
      const driveActor = { ownerId: user, authorName: 'Storage fixture' }
      const actor = (id: string) => ({ id } as Parameters<typeof workspaceStorageResponse>[2])
      const request = (method: 'GET' | 'DELETE', selected?: string[]) =>
        new Request('http://localhost/mikka/api/workspaces/' + tenant.id + '/storage', {
          method, ...(selected ? { body: JSON.stringify({ ids: selected }) } : {}),
        })
      const override = (total: number, daily: number) => database.query(
        `INSERT INTO workspace_storage_overrides("workspaceId","storageLimitBytes","dailyUploadLimitBytes")
         VALUES($1,$2,$3) ON CONFLICT ("workspaceId") DO UPDATE SET "storageLimitBytes"=$2,"dailyUploadLimitBytes"=$3`,
        [tenant.id, total, daily],
      )
      try {
        const { deploymentMode } = await import('@/lib/governance/edition')
        const grantSource = deploymentMode() === 'cloud' ? 'cloud' : 'license'
        for (const [plan, limit] of [['free', 1e9], ['pro', 25e9], ['enterprise', 100e9]] as const) {
          await database.query(`INSERT INTO mikka_workspace_entitlements("workspaceId",plan,source)
            VALUES($1,$2,$3) ON CONFLICT ("workspaceId") DO UPDATE SET plan=$2`, [tenant.id, plan, grantSource])
          assert.equal((await readStoragePolicy(database, tenant.id)).storageLimitBytes, limit)
        }
        const retentionRequest = () => new Request('http://localhost/mikka/api/workspaces/' + tenant.id + '/storage', {
          method: 'PATCH', body: JSON.stringify({ largeAttachmentRetentionDays: 200 }),
        })
        assert.equal((await workspaceStorageResponse(retentionRequest(), tenant.id, actor(member))).status, 404)
        const retained = await workspaceStorageResponse(retentionRequest(), tenant.id, actor(user))
        assert.deepEqual(await retained.json(), { largeAttachmentRetentionDays: 200 })
        await override(50, 84)
        const volume = await createDriveVolume(database, driveActor,
          { name: 'Quota Drive', workspaceId: tenant.id, driveScope: 'user', scopeId: user },
          text => createHash('sha256').update(text).digest('hex'))
        const blob = await uploadDriveBlob(database, { ownerId: user, workspaceId: tenant.id, bytes: new Uint8Array(24) })
        const put = (path: string) => ({ op: 'put' as const, path, mode: 0o644 as const, sha256: blob.sha256, sizeBytes: blob.sizeBytes })
        const driveTarget = { ownerId: user, volumeId: volume.id, driveScope: volume.driveScope }
        const head = await applyDriveWrite(database, driveTarget, driveActor, {
          expectedDigest: volume.headDigest, mutationId: 'quota-write-1', changes: [put('one.bin'), put('same.bin')],
        })
        const begin = (name: string, size = 20) => uploadOperations.beginChatFile(user, quotaScope, { name, size, mediaType: 'application/zip' })
        const concurrent = await Promise.allSettled([begin('first.zip'), begin('second.zip')])
        const winners = concurrent.flatMap(result => result.status === 'fulfilled' ? [result.value] : [])
        const errors = concurrent.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
        assert.equal(winners.length, 1)
        assert.equal(errors.length, 1)
        assert.equal(errors[0].code, 'storageFull')
        assert.deepEqual(errors[0].detail, { usedBytes: 44, limitBytes: 50 })
        assert.deepEqual(await readWorkspaceStorageUsage(database, tenant.id), {
          chatAttachmentBytes: 20, driveBytes: 24, uploadedLast24hBytes: 44,
        })
        const extra = await uploadDriveBlob(database, { ownerId: user, workspaceId: tenant.id, bytes: new Uint8Array(20) })
        await assert.rejects(applyDriveWrite(database, driveTarget, driveActor, {
          expectedDigest: head.headDigest, mutationId: 'quota-write-2',
          changes: [{ ...put('new.bin'), sha256: extra.sha256, sizeBytes: extra.sizeBytes }],
        }), { code: 'storageFull', detail: { usedBytes: 44, limitBytes: 50 } })
        const { id } = winners[0]
        await uploadOperations.completeChatFile(user, id, Buffer.alloc(20))
        const summary = await workspaceStorageResponse(request('GET'), tenant.id, actor(user))
        assert.equal(summary.status, 200)
        assert.equal((await summary.json()).usedBytes, 44)
        const denied = await workspaceStorageResponse(request('DELETE', [id]), tenant.id, actor(member))
        assert.equal(denied.status, 404)
        assert.equal((await workspaceStorageResponse(request('GET'), tenant.id, actor(outside))).status, 404)
        const invalidBatch = await workspaceStorageResponse(request('DELETE', [id, randomUUID()]), tenant.id, actor(user))
        assert.equal(invalidBatch.status, 404)
        assert.equal((await readWorkspaceStorageUsage(database, tenant.id)).chatAttachmentBytes, 20)
        const removed = await workspaceStorageResponse(request('DELETE', [id]), tenant.id, actor(user))
        assert.deepEqual(await removed.json(), { deletedIds: [id] })
        const next = await begin('third.zip')
        assert.ok(next.id)
        await assert.rejects(begin('rate.zip', 1), {
          code: 'dailyQuotaExceeded', detail: { used24hBytes: 84, dailyLimitBytes: 84 },
        })
        assert.deepEqual(await uploadDriveBlob(database, { ownerId: user, workspaceId: tenant.id, bytes: new Uint8Array(24) }), blob)
        const replay = await applyDriveWrite(database, driveTarget, driveActor, {
          expectedDigest: volume.headDigest, mutationId: 'quota-write-1', changes: [put('one.bin'), put('same.bin')],
        })
        assert.equal(replay.replayed, true)
        assert.equal((await readWorkspaceStorageUsage(database, tenant.id)).uploadedLast24hBytes, 84)
      } finally {
        await database.query('DELETE FROM drive_volumes WHERE "workspaceId"=$1', [tenant.id])
        await database.query('DELETE FROM drive_blobs WHERE "ownerId"=$1', [user])
        await database.query('DELETE FROM chat_attachments WHERE "userId"=$1', [user])
        await database.query('DELETE FROM workspace_storage_uploads WHERE "workspaceId"=$1', [tenant.id])
        await database.query('DELETE FROM workspace_storage_overrides WHERE "workspaceId"=$1', [tenant.id])
        await database.query('DELETE FROM bots WHERE id=$1', [quotaBot])
        await database.query('DELETE FROM mikka_workspaces WHERE id=$1', [tenant.id])
        await database.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [[user, member]])
      }
    })
    await t.test('expiry clears only a large original and retains its name and extracted text', async () => {
      const legacyLarge = randomUUID()
      const small = randomUUID()
      const insert = (id: string, data: Buffer) => database.query(`
        INSERT INTO chat_attachments(id,"userId","botId",name,"mediaType",size,state,sha256,"inlineData","textContent","usedAt")
        VALUES($1,$2,$3,'notes.pdf','application/pdf',$4,'ready',$5,$6,'Extracted notes',now()-interval '400 days')`,
        [id, owner, bot, data.length, createHash('sha256').update(data).digest('hex'), data])
      await insert(legacyLarge, Buffer.alloc(5 * 1024 * 1024 + 1))
      await insert(small, Buffer.alloc(10))
      await store.cleanupChatFiles()
      const expired = await store.readChatFile(owner, legacyLarge)
      assert.equal(store.chatFileExpired(expired), true)
      assert.equal(expired.name, 'notes.pdf')
      assert.equal(expired.textContent, 'Extracted notes')
      await assert.rejects(store.chatFileBytes(expired), { code: 'expired' })
      const context = await store.chatFileContent(owner, { kind: 'bot', id: bot }, withChatFiles('Read', [expired]))
      assert.match(JSON.stringify(context), /Extracted notes/)
      assert.equal(store.chatFileExpired(await store.readChatFile(owner, small)), false)
    })
  },
)
