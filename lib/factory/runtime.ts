import { syncFactoryPresentation } from './stage-progress';
import 'server-only';
import { deploymentSwitch } from '@/lib/deployment-switches'
import type { PoolClient } from 'pg';
import { pool } from '@/lib/db';
import { factoryAuthorize } from './authorize';
import { factoryCheckIndependent } from './check-independence';
import { createFactoryReconciler } from './reconcile';
import { reconcileFactoryCheck } from './reconcile-check';
import { createFactoryCheckRecovery, type FactoryCheckRecoveryDependencies } from './check-recovery';
import { observeFactoryCheckDispatch } from './check-dispatch';
import { createFactoryClaim, factoryClaimTask } from './claim';
import { FactoryError } from './contract';
import { createFactoryStore, type FactoryLifecycle } from './store';
import type { FactoryDispatchAdapters } from './dispatch';
import { createFactoryMonitor, createFactoryMonitorRunConsumer } from './monitor';
import { configuredMonitorProbes } from './monitor-probe';
import { appendMonitorEvidence } from './monitor-evidence';
import { dispatchCompletedFactoryTask, factoryDispatchForStore, factoryGates, factoryMonitorWorkspaceKey, questionHost } from './server';
import { createFactoryQuestions } from './questions/store';
import { factoryCheckAssignment } from './checks';
import { factoryMonitorDispatchAssignment } from './monitor-dispatch';
import { bindFactoryStoreWorkspace, bindFactoryQuestionsWorkspace, factoryBackgroundReference, factoryTaskWorkspaceBoundary, withFactoryBackgroundWorkspace } from './background-workspace';
import { runtimeEnv } from '@/lib/env/server';

export function factoryLifecycleEnabled() {
  return deploymentSwitch('factoryRouting') && deploymentSwitch('factoryLifecycle');
}
export { factoryAuthorize } from './authorize';
/** Consumer owners supply actual validators/configurators. Sixth argument is host-only recovery I/O, never tool input. Text observations need no images. */
export function factoryRuntimeForBot(botId: string | null, lifecycle: FactoryLifecycle = {}, configure: FactoryDispatchAdapters['configure'] = {}, validateCheck?: Parameters<typeof createFactoryClaim>[1], consumers: Parameters<typeof createFactoryReconciler>[3] = {}, recovery: FactoryCheckRecoveryDependencies = {}) {
  if (!factoryLifecycleEnabled()) throw new FactoryError('factoryLifecycleUnavailable');
  const store = bindFactoryStoreWorkspace(pool, createFactoryStore(pool, factoryAuthorize, botId, {
    onTransition: syncFactoryPresentation, ...lifecycle, independent: factoryCheckIndependent,
    gates: { ...factoryGates, ...lifecycle.gates },
  }), botId);
  const dispatch = factoryDispatchForStore(store, botId, configure);
  const questions = bindFactoryQuestionsWorkspace(pool,createFactoryQuestions(pool, store, dispatch, questionHost),botId);
  const workspace = factoryTaskWorkspaceBoundary(pool,botId);
  const monitor = createFactoryMonitor(pool,store,factoryAuthorize,factoryMonitorWorkspaceKey,appendMonitorEvidence,configuredMonitorProbes(runtimeEnv()),botId,workspace);
  const observedDispatch = observeFactoryCheckDispatch(store,dispatch);
  const recoverCheck = createFactoryCheckRecovery(pool,store,recovery);
  const claim = createFactoryClaim(store, validateCheck ?? ((tx, task, id) =>
    (task.stage === 'monitor' ? factoryMonitorDispatchAssignment : factoryCheckAssignment)(tx, task.userId, id)), workspace);
  return {store,monitor,
    dispatch: ((...args:Parameters<typeof observedDispatch>) => workspace(args[0],factoryBackgroundReference(args[1],'taskId'),()=>observedDispatch(...args),args[2])),
    questions,
    recoverCheck: ((...args:Parameters<typeof recoverCheck>) => workspace(args[0],factoryBackgroundReference(args[1],'taskId'),()=>recoverCheck(...args))),
    reconcile:createFactoryReconciler(pool,store,questions,{review:reconcileFactoryCheck,verify:reconcileFactoryCheck,monitor:createFactoryMonitorRunConsumer(monitor),...consumers},botId,dispatchCompletedFactoryTask,workspace),
    claim: ((...args:Parameters<typeof claim>) => withFactoryBackgroundWorkspace(pool,args[1],{kind:'run',id:args[3]},()=>claim(...args),args[0]))};
}

/** Returns before any Factory SQL when default-off; ordinary claims retain their path. */
export async function guardFactoryClaim(tx: PoolClient,userId:string,deviceId:string,runId:string) {
  if (!factoryLifecycleEnabled()) return {};
  const identity=await factoryClaimTask(tx,runId);
  if (!identity) return {};
  return factoryRuntimeForBot(identity.botId).claim(tx,userId,deviceId,runId,identity);
}
