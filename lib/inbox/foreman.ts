import { answeredWorkForeman, currentWorkForeman } from '../threads/foreman-directory'

// Snooze, dismissal and replies belong to the exact clarification. A past
// question can contribute history but never another action or pending count.
const question = `fm.attempt_id,'conversation','foreman'`
const foremanThread = `fm.id,fm.bot_id,NULL::uuid,NULL::integer,NULL::jsonb`
export const foremanQuestions = `SELECT ${question},coalesce(nullif(fm.title,''),fm.response,''),NULL::uuid,fm.owner_id,fm.touched,
        true,true,NULL::timestamptz,NULL::text,NULL::uuid,'needsReply',1,${foremanThread}
      FROM (${currentWorkForeman}) fm
      WHERE fm.owner_id=$1 AND fm.workspace_id=$2 AND fm.hidden_at IS NULL AND fm.outcome='question' AND fm.status='waiting'`
export const answeredQuestions = `SELECT ${question},coalesce(nullif(fm.response,''),fm.title,''),NULL::uuid,fm.owner_id,fm.created_at,
        false,false,NULL::timestamptz,NULL::text,NULL::uuid,'needsReply',0,${foremanThread},
        NULL::timestamptz,NULL::uuid FROM answered fm`
export const answered = `SELECT * FROM (${answeredWorkForeman}) fm WHERE fm.owner_id=$1 AND fm.workspace_id=$2`
