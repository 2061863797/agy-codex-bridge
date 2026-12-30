import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { windowsBaseEnv } from '../shared/env.js';
import { clean } from '../shared/sanitize.js';
import { pidExists, powershellPath, rememberIdentity, requireSelfIdentity } from './identity.js';
import { CANCEL_PATTERN, hasToken, publish, TaskError, type Task } from './store.js';

const createProcess = String.raw`
$ErrorActionPreference = 'Stop'
$command = $env:ACB_COMMAND
$directory = $env:ACB_CWD
$env:ACB_COMMAND = $null
$env:ACB_CWD = $null
$variables = [Environment]::GetEnvironmentVariables()
$block = [string[]]@(foreach ($key in $variables.Keys) { $key + '=' + $variables[$key] })
Import-Module ($PSHOME + '\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1')
Import-Module ($PSHOME + '\Modules\CimCmdlets\CimCmdlets.psd1')
$startup = New-CimInstance -Namespace root/cimv2 -ClassName Win32_ProcessStartup -ClientOnly -Property @{
  ShowWindow = [uint16]0
  CreateFlags = [uint32]0x01000608
  EnvironmentVariables = $block
}
$created = Invoke-CimMethod -Namespace root/cimv2 -ClassName Win32_Process -MethodName Create -Arguments @{
  CommandLine = $command
  CurrentDirectory = $directory
  ProcessStartupInformation = $startup
}
if ($created.ReturnValue -ne 0) { throw "Create failed $($created.ReturnValue)" }
$p = [Diagnostics.Process]::GetProcessById([int]$created.ProcessId)
try {
  $handle = $p.Handle
  [Console]::Out.Write((@{ pid = $p.Id; createdAt = $p.StartTime.ToUniversalTime().ToFileTimeUtc().ToString() } | ConvertTo-Json -Compress))
} finally { $p.Dispose() }`;

export async function startWindowsWorker(executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const command = [executable, ...args].map(arg =>
    '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"').join(' ');
  try {
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(powershellPath, ['-NoProfile', '-NonInteractive', '-Command', createProcess], {
        windowsHide: true, timeout: 10_000, maxBuffer: 8192,
        env: { ...windowsBaseEnv(env, { systemPowerShellModules: true }), ACB_COMMAND: command, ACB_CWD: cwd }
      }, (e, data) => e ? reject(e) : resolve(data));
    });
    const { pid, createdAt }: { pid: number; createdAt: string } = JSON.parse(stdout.trim());
    if (typeof createdAt !== 'string') throw new Error('Invalid creation time');
    rememberIdentity(pid, createdAt);
    return { pid, createdAt };
  } catch (cause) {
    throw new TaskError('WORKER_START_FAILED', 'Windows CIM 创建进程或读取创建时间失败。', { cause });
  }
}

export function abortWindowsWorker(pid: number, createdAt: string): void {
  if (pid === process.pid) return;
  const script = "$ErrorActionPreference='SilentlyContinue';$PSModuleAutoLoadingPreference='None';"
    + "$p=[Diagnostics.Process]::GetProcessById([int]$env:ACB_IDENTITY_PID);"
    + "try{$h=$p.Handle;if($p.StartTime.ToUniversalTime().ToFileTimeUtc().ToString() -eq $env:ACB_IDENTITY_CREATED){$p.Kill()}}finally{if($p){$p.Dispose()}}";
  try {
    spawn(powershellPath, ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true, detached: true, stdio: 'ignore',
      env: { ...windowsBaseEnv(process.env), ACB_IDENTITY_PID: String(pid), ACB_IDENTITY_CREATED: createdAt }
    }).on('error', () => {}).unref();
  } catch { /* 待命 worker 仍会在超时后自动退出。 */ }
}

// 单一守护进程持有 Job 句柄，先清空 CLI 子树，worker 退出后再签发整个 Job 的退出凭据。
export const supervisor = String.raw`
$ErrorActionPreference = 'Stop'
$PSModuleAutoLoadingPreference = 'None'
try {
Import-Module ($PSHOME + '\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1')
$encoding = [Text.Encoding]::Default
$temp = [IO.Path]::GetTempPath()
if ($encoding.GetString($encoding.GetBytes($temp)) -cne $temp) {
  $temp = $null
  foreach ($base in @($env:LOCALAPPDATA, [Environment]::GetFolderPath('LocalApplicationData'))) {
    if (![IO.Path]::IsPathRooted($base) -or $encoding.GetString($encoding.GetBytes($base)) -cne $base) { continue }
    $temp = [IO.Path]::Combine($base, 'Temp')
    [void][IO.Directory]::CreateDirectory($temp)
    break
  }
  if (!$temp) { throw 'Add-Type needs a writable ANSI-compatible TEMP' }
}
$env:TEMP = $env:TMP = $temp
Add-Type -ReferencedAssemblies System.dll,System.Web.Extensions.dll -TypeDefinition @'
using System;
using System.IO;
using System.Text;
using System.Diagnostics;
using System.Threading;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Web.Script.Serialization;
using System.Collections.Generic;
using System.Text.RegularExpressions;

public static class WorkerJob {
  const string K = "kernel32.dll";
  [DllImport(K, SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attr, string name);
  [DllImport(K, SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int type, byte[] info, uint length);
  [DllImport(K, SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport(K, SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job, int type, [Out] byte[] info, uint length, IntPtr read);
  [DllImport(K, SetLastError=true)] static extern bool TerminateJobObject(IntPtr job, uint code);
  [DllImport(K, SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport(K, SetLastError=true)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool inside);
  [DllImport(K, SetLastError=true)] static extern bool TerminateProcess(IntPtr process, uint code);
  [DllImport(K)] static extern bool CloseHandle(IntPtr handle);

  static string ReadSmall(string name, int max) {
    if (!File.Exists(name)) return null;
    try {
      var info = new FileInfo(name);
      if (info.Length > max || (info.Attributes & FileAttributes.ReparsePoint) != 0) return null;
      return Encoding.UTF8.GetString(File.ReadAllBytes(name));
    } catch (IOException) { return null; }
      catch (UnauthorizedAccessException) { return null; }
      catch (ArgumentException) { return null; }
  }

  static bool Cancelled(string name, string token, long started, long now) {
    var raw = ReadSmall(name, 4096);
    if (raw == null || !Regex.IsMatch(raw, @"${CANCEL_PATTERN.replaceAll('"', '""')}")) return false;
    try {
      var obj = new JavaScriptSerializer().Deserialize<Dictionary<string,object>>(raw);
      long when = Convert.ToInt64(obj["time"]);
      return (string)obj["token"] == token && when >= started && when <= now;
    } catch (ArgumentException) { return false; }
  }

  static void Publish(string file, string suffix, string token) {
    string temp = file + "." + Guid.NewGuid().ToString("N") + ".tmp";
    using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
      byte[] bytes = Encoding.ASCII.GetBytes(token);
      stream.Write(bytes, 0, bytes.Length);
      stream.Flush(true);
    }
    for (int i=0; ; ++i) {
      try { File.Move(temp, file + suffix); return; }
      catch (Exception e) {
        if (i == 4 || !(e is IOException || e is UnauthorizedAccessException)) throw;
        Thread.Sleep(25);
      }
    }
  }

  static uint Active(IntPtr job) {
    var info = new byte[48];
    if (!QueryInformationJobObject(job, 1, info, 48, IntPtr.Zero)) throw new Win32Exception();
    return BitConverter.ToUInt32(info, 40);
  }

  // Each retry returns to the monitor to recheck liveness and the hard deadline.
  static bool Drain(IntPtr job, Process worker, ref int capacity) {
    var list = new byte[checked(8 + capacity * IntPtr.Size)];
    bool ok = QueryInformationJobObject(job, 3, list, (uint)list.Length, IntPtr.Zero);
    if (!ok && Marshal.GetLastWin32Error() != 234) throw new Win32Exception();
    int assigned = BitConverter.ToInt32(list, 0), count = BitConverter.ToInt32(list, 4);
    if (!ok || count < assigned || count > capacity) {
      capacity = Math.Max(assigned, checked(capacity * 2));
      return false;
    }
    bool onlyWorker = false;
    for (int i=0; i<count; i++) {
      int offset = 8 + i * IntPtr.Size;
      int pid = IntPtr.Size == 8 ? checked((int)BitConverter.ToInt64(list, offset)) : BitConverter.ToInt32(list, offset);
      if (pid == worker.Id) { onlyWorker = count == 1; continue; }
      IntPtr h = OpenProcess(0x1001, false, pid); // QUERY_LIMITED_INFORMATION | TERMINATE
      if (h == IntPtr.Zero) continue;
      try {
        bool member;
        if (IsProcessInJob(h, job, out member) && member) TerminateProcess(h, 1);
      } finally { CloseHandle(h); }
    }
    return onlyWorker && Active(job) == 1 && !worker.HasExited;
  }

  public static void Monitor(int pid, string created, string file, string token, long started, long until) {
    using (var worker = Process.GetProcessById(pid)) {
      var handle = worker.Handle;
      if (worker.StartTime.ToUniversalTime().ToFileTimeUtc().ToString() != created)
        throw new Exception("Worker identity mismatch");
      var job = CreateJobObject(IntPtr.Zero, null);
      if (job == IntPtr.Zero) throw new Win32Exception();
      try {
        var limits = new byte[IntPtr.Size == 8 ? 144 : 112];
        BitConverter.GetBytes(0x2000).CopyTo(limits, 16); // KILL_ON_JOB_CLOSE
        if (!SetInformationJobObject(job, 9, limits, (uint)limits.Length)
          || !AssignProcessToJobObject(job, handle)) throw new Win32Exception();
        Publish(file, ".armed", token);
        bool drained = false;
        int capacity = 8;
        Stopwatch stop = null, draining = null;
        while (!worker.WaitForExit(25)) {
          long now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
          if (stop == null && ((until > 0 && now >= until) || Cancelled(file + ".cancel", token, started, now)))
            stop = Stopwatch.StartNew();
          if (stop != null && stop.ElapsedMilliseconds >= 15000) break;
          if (drained) continue;
          if (draining == null && ReadSmall(file + ".drain", 128) == token)
            draining = Stopwatch.StartNew();
          if (draining == null) continue;
          if (draining.ElapsedMilliseconds >= 15000) break;
          if (Drain(job, worker, ref capacity)) {
            Publish(file, ".drained", token);
            drained = true;
          }
        }
        do {
          TerminateJobObject(job, 1);
          if (Active(job) == 0) { Publish(file, ".stopped", token); return; }
          Thread.Sleep(25);
        } while (true);
      } finally { CloseHandle(job); }
    }
  }
}
'@
[WorkerJob]::Monitor([int]$env:ACB_PID,$env:ACB_CREATED,$env:ACB_FILE,$env:ACB_TOKEN,[long]$env:ACB_STARTED,[long]$env:ACB_DEADLINE)
} catch {
  [IO.File]::WriteAllText($env:ACB_FILE + '.job-error', $_.Exception.Message)
  throw
}`;

export function readJobError(file: string) {
  const stat = fs.lstatSync(file + '.job-error', { throwIfNoEntry: false });
  if (stat?.isFile() && stat.nlink === 1 && stat.size <= 8192) return clean(fs.readFileSync(file + '.job-error', 'utf8')).slice(0, 512);
}

export async function armJob(file: string, task: Task): Promise<void> {
  // 独立 Node 仅为 DETACHED_PROCESS 提供标准句柄，只有 PowerShell 持有 Job。
  const host = "const r=require('node:child_process').spawnSync(process.argv[1],process.argv.slice(2),{windowsHide:true});process.exitCode=r.status??1";
  const watcher = await startWindowsWorker(process.execPath, ['-e', host, powershellPath, '-NoProfile', '-NonInteractive',
    '-EncodedCommand', Buffer.from(supervisor, 'utf16le').toString('base64')], path.dirname(process.execPath), {
    ...process.env, ACB_PID: String(process.pid), ACB_CREATED: requireSelfIdentity(), ACB_FILE: file, ACB_TOKEN: task.token,
    ACB_STARTED: String(task.startedAt), ACB_DEADLINE: String(task.deadline ?? 0)
  });
  const until = Date.now() + 30_000;
  while (Date.now() < until && pidExists(watcher.pid)) {
    if (hasToken(file + '.armed', task.token)) return;
    await sleep(25);
  }
  abortWindowsWorker(watcher.pid, watcher.createdAt);
  throw new TaskError('JOB_UNAVAILABLE', readJobError(file) ?? 'Windows Job 初始化失败或超时。');
}

export async function drainJob(file: string, token: string): Promise<boolean> {
  if (!publish(file + '.drain', token) && !hasToken(file + '.drain', token)) return false;
  const until = Date.now() + 13_000;
  do {
    if (hasToken(file + '.drained', token)) return true;
    if (fs.existsSync(file + '.job-error')) return false;
    await sleep(25);
  } while (Date.now() < until);
  return false;
}

export const stopped = (file: string, token: string) => hasToken(file + '.stopped', token);
