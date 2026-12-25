import { factoryHumanWorkspaceResponse } from '@/lib/factory/workspace-http'
import { factoryBrowserSession } from '@/lib/factory/browser-human'
import { RouteResponse } from '@/lib/server-runtime/server'
import { auth } from '@/lib/api-auth'
import { FactoryError } from '@/lib/factory/contract'
import { factoryMonitorIssueLinks } from '@/lib/factory/server'
import { GitHubAccessError } from '@/lib/github/user-access'
import { defineRoute } from '@/lib/primitives/define-route'

const headers={'Cache-Control':'private, no-store'}
async function respond(request:Request,{params}:{params:Promise<{incidentId:string}>}){
  const session=await factoryBrowserSession(request, nativeHeaders => auth.api.getSession({headers:nativeHeaders,query:{disableCookieCache:true}}))
  if(!session?.user)return RouteResponse.json({error:'authRequired'},{status:401,headers})
  if(request.method==='POST'&&request.headers.get('origin')!==new URL(request.url).origin)return RouteResponse.json({error:'originRejected'},{status:403,headers})
  return factoryHumanWorkspaceResponse(session.user, async () => {
    try{
      const {incidentId}=await params
      const result=request.method==='POST'
        ?await factoryMonitorIssueLinks.linkGitHub(session.user.id,incidentId,request.headers,await request.json().catch(()=>{
          // boundary-fallback: malformed JSON body passes null into factoryMonitorIssueLinks.linkGitHub for structured 4xx validation
          return null
        }))
        :await factoryMonitorIssueLinks.read(session.user.id,incidentId)
      return RouteResponse.json(result,{headers})
    }catch(error){
      if(error instanceof GitHubAccessError)return RouteResponse.json({error:error.code},{status:error.status,headers})
      if(error instanceof FactoryError){
        const status=error.code==='factoryNotFound'?404:error.code==='factoryInvalid'?422:409
        return RouteResponse.json({error:error.code},{status,headers})
      }
      return RouteResponse.json({error:'factoryUnavailable'},{status:503,headers})
    }
  });

}
export const GET = defineRoute<'public','none',{ incidentId: string }>(
  {
    route: '/api/factory/monitor-incidents/[incidentId]/links',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params }) => respond(request, { params: Promise.resolve(params) }),
)

export const POST = defineRoute<'public','none',{ incidentId: string }>(
  {
    route: '/api/factory/monitor-incidents/[incidentId]/links',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params }) => respond(request, { params: Promise.resolve(params) }),
)
