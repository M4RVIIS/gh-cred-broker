// 内存采样与阈值判定单元冒烟。
// 依赖编译产物 dist/，先 `npm run build`：node tests/memory-smoke.mjs
import { sampleRssKb, overLimit, MEMORY_LIMIT_CONSECUTIVE } from "../dist/subprocess/memoryMonitor.js";
import { SubprocessManager } from "../dist/subprocess/manager.js";
import { SecretUnavailableError } from "../dist/secret/provider.js";

class MemorySecrets {
  async get(ref) {
    throw new SecretUnavailableError(ref);
  }
  async set() {
    throw new Error("readonly");
  }
}

let failures = 0;
function assert(name, cond, detail) {
  if (cond) console.log(`PASS  ${name}`);
  else {
    failures++;
    console.log(`FAIL  ${name} :: ${detail ?? ""}`);
  }
}

// 阈值判定
assert("overLimit false below", overLimit(50, 100) === false);
assert("overLimit true above", overLimit(150, 100) === true);
assert("overLimit null sample -> false", overLimit(null, 100) === false);
assert("overLimit disabled limit -> false", overLimit(50, 0) === false);
assert("consecutive threshold defined", MEMORY_LIMIT_CONSECUTIVE >= 1);

// 本机样本：Windows 无 /proc 必须返回 null；POSIX 为 number 或 null，不得抛错
const sample = sampleRssKb(process.pid);
assert("sampleRssKb does not throw", sample === null || typeof sample === "number", String(sample));

// manager 构造带内存阈值与采样间隔：不抛错，shutdown 清理定时器
{
  const manager = new SubprocessManager(new MemorySecrets(), {
    maxMemoryMb: 1,
    memorySampleIntervalMs: 50,
    backoffInitialMs: 20,
    backoffMaxMs: 50,
  });
  await manager.shutdown();
  assert("manager memory monitor starts and shuts down", true);
}

console.log(failures === 0 ? "\nMEMORY ALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
