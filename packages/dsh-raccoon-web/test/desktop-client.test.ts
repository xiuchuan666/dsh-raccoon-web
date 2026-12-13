/**
 * 官方客户端"定位 + 启动"的纯函数测试（E-042）。
 *
 * 只测 `src/protocol/desktop-client.ts` 里**不真的起进程**的那一半：
 * 候选路径、命中判定、环境变量清洗、`spawn` 参数。
 *
 * 刻意不覆盖的：
 *   - 真的把 `商汤小浣熊.exe` 拉起来 —— 那会弹一个窗口，而且每台机器装的
 *     位置还不一样。真宿主上只手动验过一次（2026-11-14，见 devlog）。
 *   - 45 秒轮询到账 —— 那条链路的时序已由 `RaccoonHost` 的注入点覆盖
 *     （`findClientImpl` / `launchClientImpl` / `sleepImpl`），
 *     在 `scripts/smoke-pool.mjs` 第 12 段里有假网关版。
 *
 * @module test/desktop-client
 */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import {
  CLIENT_GRANT_POLL_MS,
  CLIENT_GRANT_WAIT_MS,
  CLIENT_STARTUP_GRACE_MS,
  STRIPPED_ENV_NAMES,
  clientEnv,
  exeCandidates,
  findDesktopClient,
  launchDesktopClient,
  sleep,
} from "../src/protocol/desktop-client.js";

/** 假的 spawn：记录调用参数，返回一个可控的子进程替身。 */
function fakeSpawn() {
  const calls: Array<{ command: string; args: readonly string[]; options: Record<string, unknown> }> = [];
  let unrefCalled = 0;
  let errorBound = 0;

  const impl = (command: string, args: readonly string[], options: Record<string, unknown>) => {
    calls.push({ command, args, options });
    return {
      pid: 4242,
      unref() {
        unrefCalled += 1;
      },
      on(event: string) {
        if (event === "error") errorBound += 1;
        return this;
      },
    };
  };

  return {
    impl: impl as unknown as typeof import("node:child_process").spawn,
    calls,
    unrefs: () => unrefCalled,
    errorHandlers: () => errorBound,
  };
}

describe("desktop-client：候选安装位置", () => {
  it("DC-1 Windows 四条候选，第一条是官方默认安装位置", () => {
    // 平台判定走 `process.platform`，本机是 win32；跑在别的平台时这条会
    // 走另一支，所以先断言平台再断言内容，失败信息才说得清。
    if (process.platform !== "win32") return;
    const list = exeCandidates("C:\\Users\\someone", {
      ProgramFiles: "C:\\Program Files",
      "ProgramFiles(x86)": "C:\\Program Files (x86)",
      LOCALAPPDATA: "C:\\Users\\someone\\AppData\\Local",
    });
    assert.equal(list.length, 4);
    assert.equal(list[0]?.path, "C:\\Program Files\\@raccoonoffice-desktop\\商汤小浣熊.exe");
    assert.equal(list[0]?.why, "默认安装位置");
    assert.equal(list[1]?.path, "C:\\Program Files (x86)\\@raccoonoffice-desktop\\商汤小浣熊.exe");
    assert.ok(list[2]?.path.includes("@raccoonoffice-desktop"));
    assert.ok(list[3]?.path.includes("@raccoonoffice-desktop"));
  });

  it("DC-2 环境变量缺失时回落到约定默认值，不抛", () => {
    if (process.platform !== "win32") return;
    const list = exeCandidates("C:\\Users\\someone", {});
    assert.equal(list.length, 4);
    assert.equal(list[0]?.path, "C:\\Program Files\\@raccoonoffice-desktop\\商汤小浣熊.exe");
    // LOCALAPPDATA 缺失时按 home 推
    assert.ok(list[2]?.path.startsWith("C:\\Users\\someone\\AppData\\Local"));
  });

  it("DC-3 空字符串环境变量按缺失处理（不产生 '\\.exe' 这种坏路径）", () => {
    if (process.platform !== "win32") return;
    const list = exeCandidates("C:\\Users\\someone", { ProgramFiles: "", LOCALAPPDATA: "" });
    assert.equal(list[0]?.path, "C:\\Program Files\\@raccoonoffice-desktop\\商汤小浣熊.exe");
  });
});

describe("desktop-client：命中判定", () => {
  it("DC-4 第一个存在的候选被选中，并带回它的 why", () => {
    const target = "C:\\Program Files (x86)\\@raccoonoffice-desktop\\商汤小浣熊.exe";
    const hit = findDesktopClient({
      home: "C:\\Users\\someone",
      env: { ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)" },
      existsImpl: (path) => path === target,
    });
    assert.equal(hit?.path, target);
    assert.equal(hit?.why, "32 位安装位置");
  });

  it("DC-5 一个都不存在时返回 undefined（不猜、不扫全盘）", () => {
    const hit = findDesktopClient({
      home: "C:\\Users\\someone",
      env: { ProgramFiles: "C:\\Program Files" },
      existsImpl: () => false,
    });
    assert.equal(hit, undefined);
  });

  it("DC-6 只看候选列表，不会去探别的路径", () => {
    const asked: string[] = [];
    findDesktopClient({
      home: "C:\\Users\\someone",
      env: { ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)", LOCALAPPDATA: "C:\\Local" },
      existsImpl: (path) => {
        asked.push(path);
        return false;
      },
    });
    const expected = exeCandidates("C:\\Users\\someone", {
      ProgramFiles: "C:\\Program Files",
      "ProgramFiles(x86)": "C:\\Program Files (x86)",
      LOCALAPPDATA: "C:\\Local",
    });
    assert.deepEqual(asked, expected.map((c) => c.path));
  });
});

describe("desktop-client：环境变量清洗", () => {
  it("DC-7 ELECTRON_RUN_AS_NODE 被删掉（否则 exe 退化成 Node）", () => {
    const env = clientEnv({ PATH: "/usr/bin", ELECTRON_RUN_AS_NODE: "1" });
    assert.equal(env["ELECTRON_RUN_AS_NODE"], undefined);
    assert.equal(env["PATH"], "/usr/bin");
  });

  it("DC-8 大小写不敏感删除（Windows 上 Path/PATH 变体是常态）", () => {
    const env = clientEnv({ Path: "C:\\Windows", electron_run_as_node: "1", Electron_Run_As_Node: "1" });
    assert.equal(env["electron_run_as_node"], undefined);
    assert.equal(env["Electron_Run_As_Node"], undefined);
    assert.equal(env["Path"], "C:\\Windows");
  });

  it("DC-9 不改入参本身（调用方可能还在用 process.env）", () => {
    const base: NodeJS.ProcessEnv = { ELECTRON_RUN_AS_NODE: "1", A: "b" };
    const env = clientEnv(base);
    assert.equal(base["ELECTRON_RUN_AS_NODE"], "1");
    assert.equal(env["ELECTRON_RUN_AS_NODE"], undefined);
    assert.notEqual(env, base);
  });

  it("DC-10 只删白名单里的那几个", () => {
    assert.deepEqual([...STRIPPED_ENV_NAMES], ["ELECTRON_RUN_AS_NODE"]);
    const env = clientEnv({ ELECTRON_NO_ATTACH_CONSOLE: "1", NODE_OPTIONS: "" });
    assert.equal(env["ELECTRON_NO_ATTACH_CONSOLE"], "1");
    assert.equal(env["NODE_OPTIONS"], "");
  });
});

describe("desktop-client：启动", () => {
  it("DC-11 spawn 的参数是 detached + 不接管 stdio（DSH 退出不能带走它）", () => {
    const fake = fakeSpawn();
    const result = launchDesktopClient({ path: "C:\\app\\商汤小浣熊.exe", env: { PATH: "x" }, spawnImpl: fake.impl });
    assert.equal(result.ok, true);
    assert.equal(result.pid, 4242);
    assert.equal(result.path, "C:\\app\\商汤小浣熊.exe");
    const call = fake.calls[0];
    assert.equal(call?.command, "C:\\app\\商汤小浣熊.exe");
    assert.deepEqual(call?.args, []);
    assert.equal(call?.options["detached"], true);
    assert.equal(call?.options["stdio"], "ignore");
    assert.equal(call?.options["windowsHide"], false);
    assert.deepEqual(call?.options["env"], { PATH: "x" });
  });

  it("DC-12 一定会 unref 并挂 error 监听（否则 ENOENT 变成未捕获异常）", () => {
    const fake = fakeSpawn();
    launchDesktopClient({ path: "C:\\app\\商汤小浣熊.exe", env: {}, spawnImpl: fake.impl });
    assert.equal(fake.unrefs(), 1);
    assert.equal(fake.errorHandlers(), 1);
  });

  it("DC-13 spawn 抛错转成 {ok:false, error}，不往外抛", () => {
    const impl = (() => {
      throw new Error("spawn ENOENT");
    }) as unknown as typeof import("node:child_process").spawn;
    const result = launchDesktopClient({ path: "C:\\app\\商汤小浣熊.exe", env: {}, spawnImpl: impl });
    assert.equal(result.ok, false);
    assert.equal(result.error, "spawn ENOENT");
    assert.equal(result.pid, undefined);
  });

  it("DC-14 pid 缺失时结果里不带 pid 键（不是 pid: undefined）", () => {
    const impl = (() => ({ unref() {}, on() {} })) as unknown as typeof import("node:child_process").spawn;
    const result = launchDesktopClient({ path: "x", env: {}, spawnImpl: impl });
    assert.equal(result.ok, true);
    assert.equal("pid" in result, false);
  });

  it("DC-15 子进程缺 unref/on 也不崩（假实现与旧 Node 都可能没有）", () => {
    const impl = (() => ({})) as unknown as typeof import("node:child_process").spawn;
    const result = launchDesktopClient({ path: "x", env: {}, spawnImpl: impl });
    assert.equal(result.ok, true);
  });
});

describe("desktop-client：时间常量", () => {
  it("DC-16 三个常量与实测对齐（4s 起、45s 等到账、2.5s 一查）", () => {
    assert.equal(CLIENT_STARTUP_GRACE_MS, 4_000);
    assert.equal(CLIENT_GRANT_WAIT_MS, 45_000);
    assert.equal(CLIENT_GRANT_POLL_MS, 2_500);
    // 轮询次数要够：45s / 2.5s = 18 轮，实测最慢 19s 到账，18 轮远够。
    assert.ok(CLIENT_GRANT_WAIT_MS / CLIENT_GRANT_POLL_MS >= 10);
  });

  it("DC-17 sleep 接受负值时立即 resolve（不抛、不卡）", async () => {
    await sleep(-5);
    await sleep(0);
    assert.ok(true);
  });
});
