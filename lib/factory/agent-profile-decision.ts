/** Agent 配置 are content only and are never chosen automatically (decision
 * 2026-11-15-1630). What remains here is what frozen runs still carry. */
interface PublicAgentProfileSkill { id: string; name: string; description: string; source: 'official' | 'personal' | 'workspace' | 'repository' }
/** What the Coordinator sees to name a Profile: its content summary only. */
export interface PublicAgentProfile {
  id: string; name: string; description: string; stage: 'spec' | 'execute' | 'review'
  /** Bounded metadata. Never a Skill body, private path, source revision or credential. */
  skills?: PublicAgentProfileSkill[]
}
/** Failure details recorded by the retired automatic selection; old attempts still show them. */
export type ProfileDecisionFailure = 'decision_unavailable' | 'no_suitable_profile' | 'invalid_profile_answer' | 'unknown_profile' | 'uncertain_profile' | 'invalid_reason'
