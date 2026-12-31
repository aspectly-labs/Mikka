import { spawn } from 'node:child_process'
import { buildChildEnv } from '../env'
import { CodedError } from '@mikka/protocol/coded-error'

const CLOUD_WORKSPACE_CONTROL_ROOT = '/run/mikka-review-control'

/** flock is held by a tiny child for the whole run, not per native command.
 * EOF/crash leaves an active receipt: acquiring an orphaned lock alone never
 * grants a shell. Only a confirmed native exit plus drained supervisor writes
 * produces idle. Fixed inodes live in a root-owned directory. The daemon's
 * group may only search it (0710), so the directory is held by O_PATH: a
 * read-mode open is refused for the execution user. */
const HOLD = String.raw`
import fcntl,json,os,stat,sys
root,run,device=sys.argv[1:]
d=os.open(root,os.O_PATH|os.O_DIRECTORY|os.O_NOFOLLOW)
info=os.fstat(d)
if info.st_uid!=0 or info.st_mode&0o022:raise SystemExit(1)
v=os.open('version',os.O_RDONLY|os.O_NOFOLLOW,dir_fd=d)
try:
 i=os.fstat(v)
 if i.st_uid!=0 or i.st_mode&0o022 or os.read(v,16)!=b'1\n':raise SystemExit(1)
finally:os.close(v)
l=os.open('machine.lock',os.O_RDWR|os.O_NOFOLLOW,dir_fd=d)
s=os.open('machine.json',os.O_RDWR|os.O_NOFOLLOW,dir_fd=d)
for fd in (l,s):
 i=os.fstat(fd)
 if not stat.S_ISREG(i.st_mode) or i.st_uid!=0 or i.st_nlink!=1:raise SystemExit(1)
fcntl.flock(l,fcntl.LOCK_EX)
# Do not touch the receipt until the supervisor commits the acquisition.
print('locked',flush=True)
if sys.stdin.readline()!='acquire\n':raise SystemExit(1)
receipt={'version':1,'runId':run,'deviceId':device,'phase':'active','worktreePath':None,'nativeExited':False,'sessionIdle':False}
def save():
 data=json.dumps(receipt,separators=(',',':')).encode()
 os.ftruncate(s,0);os.lseek(s,0,0);os.write(s,data);os.fsync(s)
save()
print('ready',flush=True)
for line in sys.stdin:
 value=json.loads(line)
 if value.get('type')=='worktree':
  receipt['worktreePath']=os.path.realpath(value['path']);save()
 elif value.get('type')=='release':
  receipt['nativeExited']=value.get('nativeExited') is True
  receipt['sessionIdle']=value.get('sessionIdle') is True
  receipt['phase']='idle' if (receipt['nativeExited'] or receipt['sessionIdle']) and receipt['worktreePath'] else 'unsafe'
  save();print('released',flush=True);break
os.close(s);os.close(l);os.close(d)
`

export type WorkspaceControl = {
  setWorktree(path: string): void
  release(nativeExited: boolean, options?: { sessionIdle?: boolean }): Promise<void>
}

/** No acquire command was sent and the waiting child has closed. */
export class WorkspaceWaitCancelledError extends CodedError {
  constructor(cause: unknown) {
    super('terminal_control_unavailable', { detail: 'wait_cancelled', cause })
  }
}

/** Trusted E2B host only. Local daemons do not gain a remote shell endpoint. */
export async function acquireCloudWorkspaceControl(input: {
  runId: string; deviceId: string; signal: AbortSignal; onLost: () => void
}, root = CLOUD_WORKSPACE_CONTROL_ROOT): Promise<WorkspaceControl> {
  if (input.signal.aborted) throw new WorkspaceWaitCancelledError(input.signal.reason)
  const child = spawn('python3', ['-I', '-u', '-c', HOLD, root, input.runId, input.deviceId], {
    env: { ...buildChildEnv(), NODE_ENV: process.env.NODE_ENV ?? 'production' }, stdio: ['pipe', 'pipe', 'ignore'],
  })
  let committed = false, cancelled = false, acquired = false, releasing = false, settled = false
  let output = '', failure: unknown
  let finished!: (clean: boolean) => void
  const done = new Promise<boolean>(resolve => { finished = resolve })
  child.stdin.on('error', error => {
    // A broken pipe is loss of the execution fence. The close handler owns
    // cancellation; never let an unhandled EPIPE bypass supervisor cleanup.
    failure = error
    if (!settled) child.kill('SIGTERM')
  })
  const abort = () => {
    if (!committed) cancelled = child.kill('SIGTERM')
  }
  input.signal.addEventListener('abort', abort, { once: true })
  const send = (value: unknown) => {
    if (!acquired || settled || releasing || !child.stdin.writable) throw new CodedError('terminal_control_unavailable', { detail: 'fence_lost' })
    child.stdin.write(JSON.stringify(value) + '\n')
  }
  await new Promise<void>((resolve, reject) => {
    const fail = (cause?: unknown) => reject(new CodedError('terminal_control_unavailable', { detail: 'fence_unavailable', cause }))
    child.once('error', error => { failure = error })
    child.stdout.on('data', data => {
      output += data.toString()
      if (!committed && output === 'locked\n' && !input.signal.aborted) {
        // Once committed, cancellation joins the normal ready/release
        // handshake. A kill after this point cannot prove an untouched fence.
        committed = true
        output = ''
        input.signal.removeEventListener('abort', abort)
        child.stdin.write('acquire\n')
      } else if (committed && !acquired && output === 'ready\n') {
        acquired = true
        output = ''
        resolve()
      } else if (output.length > 32) child.kill('SIGTERM')
    })
    child.once('close', (code, signal) => {
      settled = true
      input.signal.removeEventListener('abort', abort)
      finished(!failure && releasing && code === 0 && output === 'released\n')
      if (!committed && cancelled && !failure && signal === 'SIGTERM' && (!output || output === 'locked\n'))
        reject(new WorkspaceWaitCancelledError(input.signal.reason))
      else if (!acquired) fail(failure)
      else if (!releasing) input.onLost()
    })
    if (input.signal.aborted) abort()
  })
  return {
    setWorktree(path) { send({ type: 'worktree', path }) },
    async release(nativeExited, options) {
      if (!settled && !releasing) {
        releasing = true
        child.stdin.end(JSON.stringify({ type: 'release', nativeExited, sessionIdle: Boolean(options?.sessionIdle) }) + '\n')
      }
      if (!await done) throw new CodedError('terminal_control_unavailable', { detail: 'fence_lost', cause: failure })
    },
  }
}
