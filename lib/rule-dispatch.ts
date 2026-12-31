import "server-only";
import { cloudComputerRunsEnabled } from "./cloud-computer-flag";
import type { Pool } from "pg";
import { defaultAgentCopy } from "./agent-copy";
import { ownE2BKeyReadySql } from "./secrets/e2b-owner-sql";
import { byoE2BKeyEnabled } from "./secrets/flag";

type Query = Pick<Pool, "query">;
/**
 * Cloud runs use the official managed E2B service on Cloud edition (`MIKKA_EDITION=cloud`),
 * or the person's own E2B key on self-hosted installations without a managed `E2B_API_KEY`.
 * The kill switch turns it off. The workspace's 「电脑」 policy does not: every
 * run dispatched here names a repository with a remote (a repository task), and
 * `queueCloudRun` still refuses a computer task under deny. A run with no bot (the Coordinator) uses the owner's hidden Coordinator bot
 * (`ensureCoordinatorBot`) and never borrows another bot's runtime.
 * On self-hosted BYO E2B, a key E2B already refused (lastErrorCode invalid, cleared when the key is
 * saved again) is not tried: 云端 goes straight to a server or a computer.
 */
export async function cloudReady(
  query: Query,
  scope: { ownerId: string; workspaceId: string; botId: string | null; harness: string },
  purpose?: import('./cloud-template-models').CloudModelPurpose,
) {
  if (!cloudComputerRunsEnabled()) return false;
  if (purpose === 'repository_admission') return true;
  if (purpose === 'cloudflare_task') {
    const { hostedTaskEnabled } = await import('./cloud-computer/sponsored-task')
    if (hostedTaskEnabled(scope.workspaceId)) return true
  }
  const { rowCount } = await query.query(
    `SELECT 1 WHERE ${ownE2BKeyReadySql('$3::text')}
        AND ($2::uuid IS NULL OR EXISTS (SELECT 1 FROM bots b WHERE b.id=$2 AND b."workspaceId"=$1::uuid AND b."ownerId"=$3 AND b."archivedAt" IS NULL))`,
    [scope.workspaceId, scope.botId, scope.ownerId],
  );
  return Boolean(rowCount);
}

/**
 * 没有可用的电脑: offers connecting a computer, and on self-hosted installations
 * where BYO E2B is enabled, also offers adding a personal E2B key. Official Cloud
 * edition runs cloud tasks solely through Mikka's managed service and never prompts
 * for a BYO E2B key.
 */
export function machineUnavailableCard() {
  const copy = defaultAgentCopy;
  const allowByoE2b = byoE2BKeyEnabled();
  return {
    title: copy.needsMachineTitle,
    description: allowByoE2b ? copy.needsMachineDescription : copy.needsMachineDescriptionCloud,
    options: [
      { value: "computer", label: copy.needsMachineConnect, action: "connectServer" },
      ...(allowByoE2b ? [{ value: "e2b", label: copy.needsMachineE2B, action: "e2bKey" }] : []),
    ],
  };
}
