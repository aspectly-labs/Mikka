import { factoryHumanWorkspaceResponse } from '@/lib/factory/workspace-http';
import { humanSessionHeaders } from '@/lib/desktop-rpc/handler';
import { RouteResponse } from '@/lib/server-runtime/server';
import { z } from 'zod';
import { getApiSession } from '@/lib/api-auth';
import { pool } from '@/lib/db';
import { factoryLifecycleEnabled, factoryRuntimeForBot } from '@/lib/factory/runtime';
import { handleFactoryQuestion } from '@/lib/factory/questions/http';
import { defineRoute } from '@/lib/primitives/define-route'
import { readJsonBodyResult } from '@/lib/primitives/http-body'
async function handle(request: Request, questionId: string) {
  if (!factoryLifecycleEnabled()) return RouteResponse.json({error:'factoryLifecycleUnavailable'},{status:404});
  const sessionHeaders=request.headers.has('authorization')?humanSessionHeaders(request):request.headers;
  if (!sessionHeaders) return RouteResponse.json({error:'authRequired'},{status:401});
  const session=await getApiSession({headers:sessionHeaders,query:{disableCookieCache:true}});
  if (!session?.user || !session.session?.id) return RouteResponse.json({error:'authRequired'},{status:401});
  const id=z.uuid().safeParse(questionId);
  if (!id.success) return RouteResponse.json({error:'factoryInvalid'},{status:422});
  const humanSessionId = session.session.id;
  return factoryHumanWorkspaceResponse(session?.user, async () => {
    const questionId=id.data.toLowerCase();
    const {rows:[identity]}=await pool.query('SELECT t."botId" FROM factory_questions q JOIN factory_tasks t ON t.id=q."taskId" WHERE q.id=$1 AND q."userId"=$2 AND t."userId"=$2',[questionId,session.user.id]);
    if (!identity) return RouteResponse.json({error:'factoryNotFound'},{status:404});
    const rawBody = request.method === 'POST' ? await readJsonBodyResult(request) : null;
    const result=await handleFactoryQuestion(factoryRuntimeForBot(identity.botId).questions,{
      actor:{userId:session.user.id,sessionId:humanSessionId},authorization:null,method:request.method,
      questionId,origin:request.headers.get('origin'),url:request.url,
      body:rawBody ? (rawBody.ok ? rawBody.value : null) : undefined,
    });
    return RouteResponse.json(result.body,{status:result.status,headers:{'Cache-Control':'private, no-store'}});
  });

}
const route = defineRoute<'public','none',{ questionId: string }>(
  {
    route: '/api/factory/questions/[questionId]',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
  },
  ({ request, params }) => handle(request, params.questionId),
)

export const GET = route
export const POST = route
