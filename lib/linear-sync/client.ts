import 'server-only'
import { linearGraphQL } from './graphql'
interface LinearStateOption { id: string; name: string; type: string; position?: number | null }

interface LinearTeamOption {
  id: string
  key: string
  name: string
  states: LinearStateOption[]
}

const CONNECTION_PAGE = 50

export async function linearIdentity(token: string) {
  const data = await linearGraphQL<{ viewer: { id: string; name: string }; organization: { id: string; name: string } }>(token, `query MikkaLinearIdentity { viewer { id name } organization { id name } }`)
  return { user: data.viewer, organization: data.organization }
}

export async function linearTeams(token: string): Promise<LinearTeamOption[]> {
  const result: LinearTeamOption[] = []
  let after: string | null = null
  do {
    type TeamWire = Omit<LinearTeamOption, 'states'> & { states: { nodes: LinearStateOption[] } }
    type TeamPage = { teams: { nodes: TeamWire[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } }
    const data: TeamPage = await linearGraphQL<TeamPage>(token, `query MikkaLinearTeams($first: Int!, $after: String) {
      teams(first: $first, after: $after) {
        nodes { id key name states(first: 50) { nodes { id name type position } } }
        pageInfo { hasNextPage endCursor }
      }
    }`, { first: CONNECTION_PAGE, after })
    result.push(...data.teams.nodes.map(({ states, ...team }) => ({ ...team, states: states.nodes })))
    after = data.teams.pageInfo.hasNextPage ? data.teams.pageInfo.endCursor : null
  } while (after)
  return result
}
