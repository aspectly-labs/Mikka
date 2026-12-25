import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { MonitorProbeAdapter, MonitorPublication } from "./monitor-probe";

// Static, trusted child program. Inputs choose neither code nor a path outside the registered root.
const localProgram = String.raw`
import {open,lstat,realpath} from 'node:fs/promises';
import {constants} from 'node:fs';
import {join,isAbsolute} from 'node:path';
import {createHash} from 'node:crypto';
const x=JSON.parse(process.argv[1]);
let out={observedSha:'unknown',observedTarget:'unknown',observedEnvironment:'unknown',observedOperationId:'unknown',observedReference:'unknown',errorCode:null};
const safe=(v,e)=>v===e?v:'mismatch:sha256:'+createHash('sha256').update(String(v)).digest('hex');
try {
 if(!isAbsolute(x.root)||(await lstat(x.root)).isSymbolicLink()||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(x.operationId))throw Error('unsafe-target');
 const root=await realpath(x.root),path=join(root,x.operationId+'.json'),stat=await lstat(path);
 if(!stat.isFile()||stat.isSymbolicLink()||stat.size>131072)throw Error('unsafe-target');
 const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);let raw;try{const buffer=Buffer.alloc(131073),read=await handle.read(buffer,0,buffer.length,0);if(read.bytesRead>131072)throw Error('unsafe-target');raw=buffer.subarray(0,read.bytesRead).toString('utf8');}finally{await handle.close();}
 const body=JSON.parse(raw),hash=createHash('sha256').update(raw).digest('hex');
 out={...out,observedSha:/^[a-f0-9]{40}$/.test(body.candidate?.sha)?body.candidate.sha:'unknown',
  observedTarget:safe(body.target,x.target),observedEnvironment:safe(body.targetEnvironment,x.targetEnvironment),
  observedOperationId:safe(body.idempotencyKey,x.operationId),observedReference:'local-artifact:'+x.operationId+':sha256:'+hash};
 const ok=out.observedSha===x.candidate.sha&&out.observedTarget===x.target&&out.observedEnvironment===x.targetEnvironment&&out.observedOperationId===x.operationId&&out.observedReference===x.reference&&['repository','environment','scope'].every(k=>body.candidate?.[k]===x.candidate[k]);
 out.errorCode=ok?null:'content-mismatch';console.log(JSON.stringify(out));process.exitCode=ok?0:1;
}catch(e){out.errorCode=e.code==='ENOENT'?'missing':e.message==='unsafe-target'?'unsafe-target':'read-error';console.log(JSON.stringify(out));process.exitCode=1;}
`;

export async function executeLocalMonitorProbe(
  root: string,
  receipt: MonitorPublication,
): Promise<Awaited<ReturnType<MonitorProbeAdapter["execute"]>>> {
  const runFile = promisify(execFile);
  const command = `node factory-local-artifact-readback:${createHash("sha256").update(localProgram).digest("hex")}`;
  let stdout = "",
    stderr = "",
    exitCode: number | null = 0,
    signal: string | null = null,
    timedOut = false;
  try {
    const result = await runFile(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        localProgram,
        JSON.stringify({
          root,
          operationId: receipt.verifiedTarget.operationId,
          target: receipt.target,
          targetEnvironment: receipt.targetEnvironment,
          candidate: receipt.candidate,
          reference: receipt.reference,
        }),
      ],
      { timeout: 5000, maxBuffer: 32768, env: { NODE_ENV: "test" } },
    );
    stdout = result.stdout;
    stderr = result.stderr;
  } catch (value) {
    const error = value as {
      stdout?: string;
      stderr?: string;
      code?: number;
      signal?: string;
      killed?: boolean;
    };
    stdout = error.stdout ?? "";
    stderr = error.stderr ? "Local probe child failed" : "";
    exitCode = typeof error.code === "number" ? error.code : null;
    signal = error.signal ?? null;
    timedOut = Boolean(error.killed);
  }
  let observed: Record<string, string | null> = {};
  try {
    observed = JSON.parse(stdout);
  } catch {
    // boundary-fallback: killed or timed-out local probe child may emit empty or partial non-JSON stdout; defaults remain blocked
  }
  return {
    command,
    exitCode,
    signal,
    timedOut,
    stdout,
    stderr,
    observedSha: observed.observedSha ?? "unknown",
    observedTarget: observed.observedTarget ?? "unknown",
    observedEnvironment: observed.observedEnvironment ?? "unknown",
    observedOperationId: observed.observedOperationId ?? "unknown",
    observedReference: observed.observedReference ?? "unknown",
    errorCode: observed.errorCode ?? (exitCode === 0 ? null : "probe-error"),
  };
}
