/**
 * 找到并启动**官方桌面客户端**（只启动，不改它任何东西）。
 *
 * ## 为什么需要这个
 *
 * 每日 300 分只有官方客户端**自己启动的那一瞬间**才发得下来（E-042）。
 * 我们手写 HTTP 打 `POST /api/web/desktop/v1/login/points/grant`，无论怎么
 * 拼请求头、UA、cookie、device-id、body，返回永远是
 *
 * ```json
 * {"code":0,"message":"success","data":{"granted":false,"popup":null}}
 * ```
 *
 * 而客户端启动后 4~19 秒，`?type=income` 流水里就会多一条 `daily_grant 300`。
 * 三次实测对齐（2026-11-13 ~ 11-14）：
 *
 * | 客户端 startup 日志 | 流水 created_at | 间隔 |
 * | --- | --- | --- |
 * | 09:41:09 | 09:41:16 | +7s |
 * | 15:02:34 | 15:02:53 | +19s |
 * | 07:57:18 | 07:57:22 | +4s |
 *
 * 所以"签到"能做的只有一件事：**把用户已经装好的那个程序启动一次**。
 * 这不是伪造、不是绕过 —— 它和用户自己双击桌面图标等价。
 *
 * ## 三条边界
 *
 * 1. **不写任何官方文件。** 不碰 `auth.json`、不碰 profile、不碰 user-data。
 *    改 `auth.json` 能让客户端用别的号登录，但那是 ADR-0008 明令禁止的越界写
 *    （2026-11-14 做过一次实验并已原样回滚）。
 * 2. **只在用户显式点击时启动。** 拉起一个带窗口的桌面程序必须是人同意的动作，
 *    绝不在 bootstrap / 定时任务里偷偷做。
 * 3. **找不到就明说。** 只在官方安装器的几个已知落点找，不扫全盘。
 *
 * ## 一个必须清掉的环境变量
 *
 * DSH 宿主进程里注入了 `ELECTRON_RUN_AS_NODE=1`。带着它 spawn，Electron 会把
 * 自己当成 Node 解释器跑，exe 立刻退出且**什么都不打印**（2026-11-13 排障时
 * 为此浪费过一轮）。所以拷贝环境变量时要按**不区分大小写**把它删掉 ——
 * Windows 上 `Path` / `PATH` 这类大小写变体是常态。
 *
 * @module protocol/desktop-client
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** 各平台的主程序文件名。Windows 上叫「商汤小浣熊.exe」。 */
const WINDOWS_EXE = "商汤小浣熊.exe";
const MAC_APP = "商汤小浣熊.app";
const LINUX_BIN = "raccoon-office";

/** spawn 之后等它自己起来的时间。客户端 ready 大约 3~4 秒。 */
export const CLIENT_STARTUP_GRACE_MS = 4_000;

/** 启动后等流水出现的最长时间。实测 4~19 秒到账，给到 45 秒留余量。 */
export const CLIENT_GRANT_WAIT_MS = 45_000;

/** 轮询流水的间隔。 */
export const CLIENT_GRANT_POLL_MS = 2_500;

/** 等一会儿。签到那条链路要轮询流水，需要一个可注入的 sleep。 */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, ms));
  });
}

/** 一个候选安装位置。`why` 只用于诊断与日志。 */
interface ExeCandidate {
  path: string;
  why: string;
}

/**
 * 候选安装位置，**按优先级排列**。
 *
 * 顺序的理由：官方安装器默认装到 `Program Files`；用户装到别处时最常见的是
 * `Program Files (x86)` 与 per-user 的 `%LOCALAPPDATA%\Programs`。
 * 这几处都没有就是没装 —— 不去扫全盘（那不是"探测"，那是越界）。
 */
export function exeCandidates(home: string = homedir(), env: NodeJS.ProcessEnv = process.env): ExeCandidate[] {
  const localAppData = typeof env["LOCALAPPDATA"] === "string" && env["LOCALAPPDATA"].length > 0 ? env["LOCALAPPDATA"] : join(home, "AppData", "Local");
  const programFiles = typeof env["ProgramFiles"] === "string" && env["ProgramFiles"].length > 0 ? env["ProgramFiles"] : "C:\\Program Files";
  const programFilesX86 =
    typeof env["ProgramFiles(x86)"] === "string" && env["ProgramFiles(x86)"].length > 0 ? env["ProgramFiles(x86)"] : "C:\\Program Files (x86)";

  if (process.platform === "win32") {
    return [
      { path: join(programFiles, "@raccoonoffice-desktop", WINDOWS_EXE), why: "默认安装位置" },
      { path: join(programFilesX86, "@raccoonoffice-desktop", WINDOWS_EXE), why: "32 位安装位置" },
      { path: join(localAppData, "Programs", "@raccoonoffice-desktop", WINDOWS_EXE), why: "per-user 安装位置" },
      { path: join(localAppData, "@raccoonoffice-desktop", WINDOWS_EXE), why: "per-user 安装位置（旧版）" },
    ];
  }
  if (process.platform === "darwin") {
    return [
      { path: join("/Applications", MAC_APP), why: "系统应用目录" },
      { path: join(home, "Applications", MAC_APP), why: "用户应用目录" },
    ];
  }
  return [{ path: join("/opt", "@raccoonoffice-desktop", LINUX_BIN), why: "默认安装位置" }];
}

/** 找到的可执行文件。 */
export interface DesktopClientPath {
  path: string;
  /** 命中的那个候选是怎么描述的。 */
  why: string;
}

/**
 * 找官方客户端的可执行文件。
 *
 * `existsImpl` 只为单测注入 —— 生产路径就是 `fs.existsSync`。
 */
export function findDesktopClient(options: {
  home?: string;
  env?: NodeJS.ProcessEnv;
  existsImpl?: (path: string) => boolean;
} = {}): DesktopClientPath | undefined {
  const exists = options.existsImpl ?? existsSync;
  const candidates = exeCandidates(options.home ?? homedir(), options.env ?? process.env);
  for (const candidate of candidates) {
    if (exists(candidate.path)) return { path: candidate.path, why: candidate.why };
  }
  return undefined;
}

/** 已被删掉的环境变量名（大小写不敏感）。 */
export const STRIPPED_ENV_NAMES: readonly string[] = ["ELECTRON_RUN_AS_NODE"];

/**
 * 拷贝一份可以直接给客户端用的环境变量。
 *
 * 删 `ELECTRON_RUN_AS_NODE`（以及它的任意大小写变体）。这个是 DSH 宿主进程
 * 注入的，留着的话 Electron 会退化成 Node，exe 起来立刻静默退出。
 */
export function clientEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  const blocked = new Set(STRIPPED_ENV_NAMES.map((name) => name.toLowerCase()));
  for (const [key, value] of Object.entries(base)) {
    if (blocked.has(key.toLowerCase())) continue;
    out[key] = value;
  }
  return out;
}

/** 启动结果。 */
export interface LaunchResult {
  /** 起没起得来（`spawn` 本身没报错）。 */
  ok: boolean;
  /** 子进程 pid。`ok` 为 false 时没有。 */
  pid?: number;
  /** 实际用的可执行文件。 */
  path: string;
  /** `spawn` 失败的说明。 */
  error?: string;
  /** 被删掉的环境变量（给日志用，值不打印）。 */
  strippedEnv: string[];
}

/**
 * 启动官方客户端。**detached + 不接管 stdio**，这样它不会跟着 DSH 一起死。
 *
 * 注意：如果客户端已经在跑，这次 spawn 会立刻退出（Electron 单实例锁，
 * `client-main.cjs` 拿不到锁就 `app.exit(0)`，不弹提示也不写日志）。这是**正常**
 * 行为而不是失败 —— 已经在跑的那个实例该发的分早就发过了。
 */
export function launchDesktopClient(options: {
  path: string;
  env?: NodeJS.ProcessEnv;
  /** 只为单测注入。 */
  spawnImpl?: typeof spawn;
}): LaunchResult {
  const env = options.env ?? clientEnv();
  const spawnFn = options.spawnImpl ?? spawn;
  // 报告用：实际被删掉的那些键名（从原始进程环境里算，测试注入的也算）。
  const blocked = new Set(STRIPPED_ENV_NAMES.map((name) => name.toLowerCase()));
  const strippedEnv = Object.keys(process.env).filter((key) => blocked.has(key.toLowerCase()));

  try {
    const child = spawnFn(options.path, [], {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
      env,
    });
    // detached + unref：DSH 退出时不能把它带走。
    child.unref?.();
    child.on?.("error", () => undefined);
    return { ok: true, ...(child.pid === undefined ? {} : { pid: child.pid }), path: options.path, strippedEnv };
  } catch (error) {
    return {
      ok: false,
      path: options.path,
      error: error instanceof Error ? error.message : String(error),
      strippedEnv,
    };
  }
}
