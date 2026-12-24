import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { QUIET_REPLY } from '../attention/handoff';
import type { ChatItem } from '../coordinator/context';
import { FactoryError } from './contract';
import { readFactoryHistoryCandidates } from './history-link';
import { readAuthorizedFactoryHistoryLinks } from './history-link-authorization';

const scope = { userId: 'fixture-owner', botId: randomUUID(), workspaceId: randomUUID() };

test('reverse receipt lookup batches only shown stored Bot-chat rows, without changing them', async () => {
  const [messageId, replyId, factoryTaskId, threadId] = Array.from({length:4}, () => randomUUID());
  const first = {id:messageId,from:'person' as const,text:'The original request'};
  const reply = {id:replyId,from:'coordinator' as const,text:'The saved reply'};
  const items = Object.freeze([
    Object.freeze(first), Object.freeze(reply), Object.freeze(first),
    {id:randomUUID(),from:'event' as const,text:'An event line'},
    {...first,id:randomUUID(),pending:true as const},
    {...reply,id:randomUUID(),stopped:true as const},
    {...reply,id:randomUUID(),welcome:true as const},
    {...reply,id:randomUUID(),text:QUIET_REPLY},
    {...reply,id:randomUUID(),text:' '},
    {...first,id:undefined}, {...first,id:'synthetic-render-key'},
  ]);
  const original = structuredClone(items);
  const candidates = [{messageId,factoryTaskId,threadId},{messageId:replyId,factoryTaskId,threadId}];
  let calls=0;
  const tx = {query:async (sql:string, params:unknown[]) => {
    calls++;
    assert.deepEqual(params, [[messageId,replyId],scope.userId,scope.botId,scope.workspaceId]);
    assert.match(sql,/f\.result#>>'\{task,sourceEventId\}'=e\.id::text/);
    assert.match(sql,/JOIN eve_projection_receipts /);
    assert.match(sql,/other\."taskId"<>p\."taskId" OR other\."threadId" IS DISTINCT FROM p\."threadId"/);
    return {rows:candidates};
  }};
  assert.deepEqual(await readFactoryHistoryCandidates(tx as never,scope,items),candidates);
  assert.equal(calls,1);
  assert.deepEqual(items,original);
});

test('already-presented captionless person photos can resolve under their original receipt', async () => {
  const [photoId, factoryTaskId, threadId] = Array.from({length:3}, () => randomUUID());
  const photo: ChatItem = {id:photoId,position:4,from:'person',text:'',images:1,createdAt:'2026-12-01T00:00:00.000Z',tools:[],threads:[],artifacts:[]};
  const items = Object.freeze([
    Object.freeze(photo),
    {...photo,id:randomUUID(),images:undefined},
    {...photo,id:randomUUID(),images:3},
    {...photo,id:randomUUID(),from:'event' as const},
    {...photo,id:randomUUID(),from:'coordinator' as const,text:QUIET_REPLY},
    {...photo,id:randomUUID(),from:'coordinator' as const,stopped:true as const},
    {...photo,id:randomUUID(),welcome:true as const},
    {...photo,id:randomUUID(),pending:true as const},
  ]);
  const original = structuredClone(items);
  const tx = {query:async (sql:string, params:unknown[]) => {
    assert.deepEqual(params.slice(0,4),[[photoId],scope.userId,scope.botId,scope.workspaceId]);
    assert.deepEqual(params[4],{[photoId]:1});
    assert.match(sql,/jsonb_array_elements/);
    assert.match(sql,/stoppedBeforeTurn/);
    return {rows:[{messageId:photoId,factoryTaskId,threadId}]};
  }};
  assert.deepEqual(await readFactoryHistoryCandidates(tx as never,scope,items),[{messageId:photoId,factoryTaskId,threadId}]);
  assert.deepEqual(items,original);
});

test('no stored visible rows, or more than one old page, means no reverse read', async () => {
  const tx = {query:() => assert.fail('this page must not query placement evidence')};
  const nonMessage = {id:randomUUID(),from:'event' as const,text:'An event'};
  assert.deepEqual(await readFactoryHistoryCandidates(tx as never,scope,[nonMessage]),[]);
  const oversized = Array.from({length:201}, () => ({id:randomUUID(),from:'person' as const,text:'From a large history'}));
  assert.deepEqual(await readFactoryHistoryCandidates(tx as never,scope,oversized),[]);
});

test('two visible messages share one canonical Factory task read; a lost task leaves no link', async () => {
  const [original, reply, missing, factoryTaskId, lostTaskId, threadId] = Array.from({length:6}, () => randomUUID());
  const items = [original,reply,missing].map(id => ({id,from:'person' as const,text:'Stored old message'}));
  const candidates = [
    {messageId:original,factoryTaskId,threadId},
    {messageId:reply,factoryTaskId,threadId},
    {messageId:missing,factoryTaskId:lostTaskId,threadId:randomUUID()},
  ];
  const tx = {query:async () => ({rows:candidates})};
  const reads:string[] = [];
  const store = {readTask: async (client: unknown, userId: string, taskId: string) => {
    assert.equal(client,tx);
    assert.equal(userId,scope.userId);
    reads.push(taskId);
    if (taskId === lostTaskId) throw new FactoryError('factoryNotFound');
    return {...scope,id:taskId};
  }};
  const links = await readAuthorizedFactoryHistoryLinks(tx as never,store as never,scope,items);
  assert.deepEqual(reads,[factoryTaskId,lostTaskId]);
  assert.deepEqual(links,{[original]:{factoryTaskId,threadId},[reply]:{factoryTaskId,threadId}});
});

test('too many exact tasks keeps the whole page unlinked instead of picking a subset', async () => {
  const candidates = Array.from({length:13}, () => ({messageId:randomUUID(),factoryTaskId:randomUUID(),threadId:randomUUID()}));
  const items = candidates.map(candidate => ({id:candidate.messageId,from:'person' as const,text:'Stored earlier work'}));
  const tx = {query:async () => ({rows:candidates})};
  const store = {readTask:() => assert.fail('do not open an unbounded batch of Factory task reads')};
  assert.deepEqual(await readAuthorizedFactoryHistoryLinks(tx as never,store as never,scope,items),{});
});
