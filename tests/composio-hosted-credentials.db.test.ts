import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mock, test } from 'node:test'
import { dbUrl } from './support/workspace-admin-db'

/** Only the external Composio boundary is substituted; HTTP routing, real session cookies,
 * authorization, intent ownership/consumption and account defaults use isolated PostgreSQL. */
test('credential Connect Link: web/native owner-bound handoff and verified one-time settlement', {skip: !dbUrl}, async t => {
  const origin = 'https://composio.example.test'
  const base = '/mikka/api/integrations/composio'
  process.env.MIKKA_BASE_PATH='/mikka'
  process.env.COMPOSIO_CALLBACK_VERIFIER_URL=origin+base+'/callback'
  const [{Pool}, {betterAuth}] = await Promise.all([import('pg'),import('better-auth')])
  const database = new Pool({connectionString: dbUrl})
  const auth = betterAuth({database,baseURL:origin,secret:randomBytes(32).toString('hex'),emailAndPassword:{enabled:true},logger:{disabled:true}})
  const userIds:string[]=[]
  type Item={id:string; toolkit:{slug:string};authConfig:{id:string};status:string;isDisabled:boolean;alias:string|null}
  const accounts=new Map<string,Item[]>()
  const links=new Map<string,{user:string;id:string;config:string}>()
  const retired:string[]=[], renamed:string[]=[]
  let oauthCompletionCalls=0, failList=false
  const provider={
    getClient:()=>({toolkits:{retrieve: async(slug:string)=>({name:slug,slug,auth_schemes:['API_KEY','BASIC']})},tools:{list:async()=>({items:[]})}}),
    authConfigs:{list:async({toolkit}:{toolkit:string})=>({items:['BASIC','API_KEY'].map(scheme=>({id:'config-'+scheme,name:'mikka-'+toolkit+'-'+scheme.toLowerCase(),authScheme:scheme,status:'ENABLED'}))})},
    connectedAccounts:{
      link:async(user:string,config:string,{callbackUrl}:{callbackUrl:string})=>{
        const id='fixture-'+randomUUID()
        const url=new URL(callbackUrl);assert.equal(url.origin,origin);assert.equal(url.pathname,base+'/callback')
        links.set(url.searchParams.get('attempt')!,{user,id,config})
        return {id,redirectUrl:'https://connect.composio.dev/link/'+id}
      },
      list:async({userIds:owners}:{userIds:string[]})=>{assert.equal(owners.length,1);if(failList)throw new Error('fixture unavailable');return {items:accounts.get(owners[0])??[]}},
      completeAuth:async()=>{oauthCompletionCalls++;throw new Error('only for OAuth')},
    },
  }
  const ports=[
    mock.module('@/lib/auth',{namedExports:{auth,authBaseURL:origin}}),
    mock.module('@/lib/composio',{namedExports:{getComposio:()=>provider,readComposioAccountEmail:async()=>null,renameComposioAccount:async(_p:unknown,id:string,name:string)=>{renamed.push(id+':'+name)},retireComposioAccount:async(_p:unknown,owner:string,id:string)=>{retired.push(id);accounts.set(owner,accounts.get(owner)!.filter(a=>a.id!==id))}}}),
    mock.module('@/lib/suggestions/sources',{namedExports:{bootstrapSuggestions:async()=>{}}}),
  ]
  const [{createApiHandler},{routes},{pool},{chooseComposioDefault,chosenComposioDefault}] = await Promise.all([import('../apps/api/src/application'),import('../apps/api/generated/routes'),import('../lib/db'),import('../lib/composio-account-store')])
  const app=createApiHandler(routes)
  t.after(async()=>{for(const p of ports)p.restore();try{await database.query('delete from "user" where id=ANY($1::text[])',[userIds])}finally{await Promise.all([database.end(),pool.end()])}})
  const register=async()=>{
    const r=await auth.handler(new Request(origin+'/api/auth/sign-up/email',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({name:'Fixture',email:randomUUID()+'@example.invalid',password:randomBytes(20).toString('hex')})}))
    assert.equal(r.status,200); const {user}=await r.json();userIds.push(user.id)
    return {id:user.id as string,cookie:r.headers.getSetCookie().map(c=>c.split(';')[0]).join('; ')}
  }
  const [owner,other]=await Promise.all([register(),register()])
  const account=(id:string):Item=>({id,toolkit:{slug:'fixture_app'},authConfig:{id:'config-API_KEY'},status:'ACTIVE',isDisabled:false,alias:null})
  const old={...account('old-owned'),alias:'Notebook'}
  accounts.set(owner.id,[old]);accounts.set(other.id,[account('other-owned')])
  await chooseComposioDefault(owner.id,old.toolkit.slug,old.id)
  const req=(path:string,cookie:string,body?:unknown,extra?:Record<string,string>)=>app.fetch(new Request(origin+base+path,{method:body===undefined?'GET':'POST',headers:{origin,'content-type':'application/json',cookie,...extra},body:body===undefined?undefined:JSON.stringify(body)}))
  const make=async(body:unknown)=>{const r=await req('/connect/intent',owner.cookie,body);assert.equal(r.status,200,await r.clone().text());return (await r.json()).token as string}
  const open=async(token:string)=>{
    const r=await req('/connect?intent='+token,owner.cookie);assert.equal(r.status,307)
    assert.equal(r.headers.get('set-cookie'),null)
    const receipt=links.get(token)!;assert.ok(receipt);assert.equal(receipt.user,owner.id)
    assert.equal(r.headers.get('location'),'https://connect.composio.dev/link/'+receipt.id)
    return receipt.id
  }
  const complete=(token:string,cookie=owner.cookie,query='')=>req('/callback?attempt='+token+query,cookie)
  const page=(r:Response)=>new URL(r.headers.get('location')!)
  const outcome=(r:Response)=>page(r).searchParams.get('composio')
  assert.equal((await req('/connect/intent','',{toolkit:'fixture_app',scheme:'API_KEY'})).status,401)
  assert.equal((await req('/connect/intent',owner.cookie,{accountId:'other-owned',scheme:'API_KEY'})).status,404)
  assert.equal((await req('/connect/intent',owner.cookie,{toolkit:'fixture_app',scheme:'BEARER_TOKEN'})).status,400)
  const token=await make({accountId:old.id,scheme:'API_KEY'})
  const before=await req('/connect?intent='+token,other.cookie)
  assert.match(page(before).pathname,/sign-in$/);assert.equal(links.size,0)
  assert.equal((await complete(token)).status,403)
  const id=await open(token)
  assert.equal((await complete(token,other.cookie)).status,403)
  assert.equal((await complete(token,'')).status,403)
  const expected=account(id)
  for(const item of [account('unrelated'),{...expected,status:'INITIATED'},{...expected,isDisabled:true},{...expected,authConfig:{id:'foreign-config'}},{...expected,toolkit:{slug:'another_app'}}]) {
    accounts.set(owner.id,[old,item])
    assert.equal(outcome(await complete(token,owner.cookie,'&status=success&connectedAccountId=other-owned')),'failed')
    assert.deepEqual(retired,[]);assert.equal(await chosenComposioDefault(owner.id,'fixture_app'),old.id)
  }
  accounts.set(owner.id,[old]); accounts.set(other.id,[expected])
  assert.equal(outcome(await complete(token)),'failed')
  accounts.set(owner.id,[old,expected]);failList=true;assert.equal(outcome(await complete(token)),'failed');failList=false
  const settled=await Promise.all([complete(token),complete(token)])
  assert.equal(settled.filter(r=>r.status===307&&outcome(r)==='connected').length,1)
  assert.deepEqual(retired,[old.id]);assert.deepEqual(renamed,[id+':Notebook'])
  assert.equal(await chosenComposioDefault(owner.id,'fixture_app'),id)
  assert.equal((await complete(token)).status,403)
  const state='t'.repeat(43)
  const native=await make({toolkit:'fixture_app',scheme:'BASIC',loopback:{returnTo:'http://127.0.0.1:43123/return',returnState:state}})
  const nativeId=await open(native)
  accounts.set(owner.id,[{...account(nativeId),authConfig:{id:'config-BASIC'}}])
  const nativeReturn=page(await complete(native))
  assert.equal(nativeReturn.origin+nativeReturn.pathname,'http://127.0.0.1:43123/return')
  assert.equal(nativeReturn.searchParams.get('state'),state);assert.equal(nativeReturn.searchParams.get('result'),'connected')
  assert.equal(oauthCompletionCalls,0)
})
