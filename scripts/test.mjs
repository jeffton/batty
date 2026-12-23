import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

const env = { ...process.env };
// Node's bytecode cache can make V8 coverage less precise.
if (env.NODE_V8_COVERAGE || process.argv.some((arg) => arg.startsWith("--coverage"))) {
  env.NODE_DISABLE_COMPILE_CACHE = "1";
} else {
  env.NODE_COMPILE_CACHE ??= fileURLToPath(new URL("../.vitest/bytecode/", import.meta.url));
}
if (process.platform === "linux") {
  env.BATTY_EPHEMERAL_BROWSER = "1";
}
const started = performance.now();
// Invoke the CLI's exported JS entrypoint so Windows preserves regex/path arguments.
const child = spawn(
  process.execPath,
  [fileURLToPath(import.meta.resolve("vite-plus/bin")), "test", "--run", ...process.argv.slice(2)],
  { stdio: "inherit", env },
);
const [code, signal] = await once(child, "exit");
console.log(`Test wall time: ${((performance.now() - started) / 1000).toFixed(2)}s`);
process.exitCode = signal ? 1 : code;
