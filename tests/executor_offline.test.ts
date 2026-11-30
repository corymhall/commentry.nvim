import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

for (const runner of ["test", "ui-capture-rpc"]) {
  test(`${runner} refuses to fall through to a different Executor executable`, (t) => {
    const root = mkdtempSync(join(tmpdir(), "commentry-offline-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const scripts = join(root, "scripts");
    const bin = join(root, "bin");
    const fixture = join(root, "tests", "fixtures");
    for (const path of [scripts, bin, fixture])
      mkdirSync(path, { recursive: true });
    const marker = join(root, "ran");
    copyFileSync(
      new URL(`../scripts/${runner}`, import.meta.url),
      join(scripts, runner),
    );
    writeFileSync(join(bin, "commentry"), "#!/bin/sh\nexit 0\n", {
      mode: 0o700,
    });
    writeFileSync(
      join(bin, "executor"),
      '#!/bin/sh\n: > "$TEST_EXECUTOR_MARKER"\n',
      { mode: 0o700 },
    );
    writeFileSync(join(bin, "nvim"), "#!/bin/sh\nexec executor\n", {
      mode: 0o700,
    });
    const run = () =>
      spawnSync("/bin/bash", [join(scripts, runner), "--help"], {
        cwd: root,
        env: { PATH: `${bin}:/usr/bin:/bin`, TEST_EXECUTOR_MARKER: marker },
        encoding: "utf8",
      });
    for (const mode of ["missing", "not executable"]) {
      if (mode === "not executable")
        writeFileSync(join(fixture, "executor"), "fixture", { mode: 0o600 });
      const result = run();
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /Missing isolated Executor fixture/);
      assert.equal(existsSync(marker), false);
    }
  });
}
