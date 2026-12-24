import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { bashJobKey, bashCancelPath } from "./durable-bash-cancel";

const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_TIMEOUT_SECONDS = MAX_TIMEOUT_MS / 1000;

// A detached local supervisor owns the shell, its deadline and spool files.
// Service shutdown cancels only the waiter. A replay observes the same receipt.
const SUPERVISOR = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const {spawn} = require('node:child_process');
const job = JSON.parse(fs.readFileSync(0, 'utf8'));
try { fs.mkdirSync(path.join(job.directory,'claim')); } catch (error) { if (error.code === 'EEXIST') process.exit(0); throw error; }
const receipt = path.join(job.directory, 'receipt.json');
const save = value => { value.identity=job.identity; fs.writeFileSync(receipt+'.tmp', JSON.stringify(value)); fs.renameSync(receipt+'.tmp', receipt); };
const startedAt = Date.now();
save({status:'starting', supervisorPid:process.pid, startedAt});
if(fs.existsSync(job.cancelPath)) { save({status:'done',exitCode:130,startedAt,endedAt:Date.now()}); process.exit(0); }
const output = fs.openSync(path.join(job.directory, 'output'), 'a');
const child = spawn(job.shell, ['-c', job.command], {cwd:job.cwd, env:job.env, detached:true, stdio:['ignore',output,output]});
fs.closeSync(output);
save({status:'running', supervisorPid:process.pid, pid:child.pid, startedAt});
let timer;
let cancelled=false;
let timedOut=false;
let killTimer;
const kill=signal=>{ if(!child.pid)return; try{process.kill(-child.pid,signal)}catch{} };
const cancel=()=>{ if(cancelled)return; cancelled=true; clearTimeout(timer); kill('SIGTERM');killTimer=setTimeout(()=>kill('SIGKILL'),500); };
const monitor=setInterval(()=>{if(fs.existsSync(job.cancelPath))cancel()},20);
if(fs.existsSync(job.cancelPath))cancel();
if(job.timeout && !cancelled) timer=setTimeout(()=>{ if(cancelled)return; timedOut=true; kill('SIGKILL'); },job.timeout*1000);
child.on('error', error=>{clearTimeout(timer);clearTimeout(killTimer);clearInterval(monitor);fs.appendFileSync(path.join(job.directory,'output'),error.message+'\n');save({status:'done',exitCode:1,startedAt,endedAt:Date.now()})});
child.on('close',(code,signal)=>{clearTimeout(timer);clearTimeout(killTimer);clearInterval(monitor); const signals={SIGTERM:15,SIGKILL:9,SIGINT:2};const wasCancelled=cancelled || fs.existsSync(job.cancelPath);save({status:'done',exitCode:wasCancelled ? 130 : code ?? 128+(signals[signal] ?? 1),...(timedOut && !wasCancelled ? {timedOut:true,timeout:job.timeout} : {}),startedAt,endedAt:Date.now()})});
`;

export function persistentBashOperations(jobsDir: string, taskId: string): BashOperations {
  return {
    exec: async (command, cwd, options) => {
      if (options.timeout !== undefined) {
        if (!Number.isFinite(options.timeout) || options.timeout <= 0) {
          throw new Error("Invalid timeout: must be a finite number of seconds");
        }
        if (options.timeout * 1000 > MAX_TIMEOUT_MS) {
          throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds`);
        }
      }
      await fs.mkdir(jobsDir, { recursive: true });
      const directory = path.join(jobsDir, bashJobKey(taskId));
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(path.join(directory, "intent.json"), JSON.stringify({ identity: taskId }));
      const payload = JSON.stringify({
        directory,
        identity: taskId,
        cancelPath: bashCancelPath(jobsDir, taskId),
        command,
        shell: process.env.BATTY_BASH_PATH ?? "/bin/bash",
        cwd,
        env: options.env ?? process.env,
        timeout: options.timeout,
      });
      const supervisor = spawn(process.execPath, ["-e", SUPERVISOR], {
        detached: true,
        stdio: ["pipe", "ignore", "ignore"],
      });
      await new Promise<void>((resolve, reject) => {
        supervisor.once("spawn", resolve);
        supervisor.once("error", reject);
      });
      await new Promise<void>((resolve, reject) => {
        supervisor.stdin.once("error", reject);
        supervisor.stdin.end(payload, (error?: Error | null) => {
          if (error) reject(error);
          else resolve();
        });
      });
      supervisor.unref();
      const receiptPath = path.join(directory, "receipt.json");
      async function readReceipt(): Promise<
        | {
            status: string;
            exitCode: number;
            supervisorPid?: number;
            timedOut?: boolean;
            timeout?: number;
          }
        | undefined
      > {
        try {
          return JSON.parse(await fs.readFile(receiptPath, "utf8"));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      let position = 0;
      while (true) {
        options.signal?.throwIfAborted();
        const receipt = await readReceipt();
        try {
          const file = await fs.open(path.join(directory, "output"), "r");
          try {
            const size = (await file.stat()).size;
            while (position < size) {
              const chunk = Buffer.alloc(Math.min(64 * 1024, size - position));
              const { bytesRead } = await file.read(chunk, 0, chunk.length, position);
              position += bytesRead;
              options.onData(chunk.subarray(0, bytesRead));
            }
          } finally {
            await file.close();
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        if (receipt?.status === "done") {
          if (receipt.timedOut) throw new Error(`timeout:${receipt.timeout ?? options.timeout}`);
          return { exitCode: receipt.exitCode };
        }
        if (receipt?.supervisorPid) {
          try {
            process.kill(receipt.supervisorPid, 0);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
            if ((await readReceipt())?.status === "done") continue;
            throw new Error(`Bash supervisor died without completing receipt: ${directory}`);
          }
        }
        await delay(100, undefined, { signal: options.signal });
      }
    },
  };
}
