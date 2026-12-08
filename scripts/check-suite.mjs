import { spawnSync } from "node:child_process";
import { accessSync, constants, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const scripts = join(root, "scripts");
const runner = fileURLToPath(import.meta.url);
const checks = readdirSync(scripts, { withFileTypes: true })
  .filter((file) => file.isFile() && /^check-.+\.mjs$/.test(file.name))
  .map((file) => join(scripts, file.name))
  .filter((file) => file !== runner)
  .sort();

if (!checks.length) throw new Error("No checks found in scripts/");

let passed = 0;
let skipped = 0;
const failed = [];
for (const file of checks) {
  const name = file.slice(scripts.length + 1);
  let shellHome;
  if (name === "check-lane-setup.mjs") {
    // The adapter hardcodes /bin/zsh and runs it as a login shell.
    try { accessSync("/bin/zsh", constants.X_OK); }
    catch {
      console.log(`\nSKIP ${name} (requires /bin/zsh)`);
      skipped++;
      continue;
    }
    shellHome = mkdtempSync(join(tmpdir(), "bikini-check-zsh-"));
  }

  console.log(`\n--- ${name} ---`);
  try {
    const result = spawnSync(process.execPath, [file], {
      cwd: root,
      env: shellHome ? { ...process.env, ZDOTDIR: shellHome } : process.env,
      stdio: "inherit",
    });
    if (result.status === 0) passed++;
    else {
      failed.push(name);
      console.error(`${name}: ${result.error?.message ?? result.signal ?? `exit ${result.status}`}`);
    }
  } finally {
    if (shellHome) rmSync(shellHome, { recursive: true, force: true });
  }
}

console.log(`\nChecks: ${passed} passed, ${skipped} skipped, ${failed.length} failed`);
if (failed.length) {
  console.error(failed.join("\n"));
  process.exitCode = 1;
}
