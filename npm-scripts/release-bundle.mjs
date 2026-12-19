import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";

const main = "dist/worker.js";

export function writeWorkerConfig(configPath, target) {
  const { config, error } = ts.parseConfigFileTextToJson(configPath, readFileSync(configPath, "utf8"));
  if (error) {
    throw new Error(
      `Invalid Worker configuration in ${configPath}: ${ts.flattenDiagnosticMessageText(error.messageText, "\n")}`,
    );
  }
  if (config.assets) {
    cpSync(resolve(dirname(configPath), config.assets.directory), join(target, "assets"), { recursive: true });
    config.assets.directory = "assets";
  }
  delete config.$schema;
  config.main = main;
  config.base_dir = "dist";
  config.no_bundle = true;
  config.find_additional_modules = true;
  writeFileSync(join(target, "wrangler.jsonc"), JSON.stringify(config, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const output = resolve(process.argv[2]);
  const staging = mkdtempSync(join(tmpdir(), "control-plane-release-"));

  try {
    for (const worker of ["control-plane", "dashboard-site"]) {
      const configPath = join("packages", worker, "wrangler.jsonc");
      const target = join(staging, worker);
      mkdirSync(join(target, "dist"), { recursive: true });
      writeWorkerConfig(configPath, target);
      execFileSync(
        "npm",
        [
          "exec",
          "--",
          "wrangler",
          "deploy",
          "--config",
          configPath,
          "--env=",
          "--dry-run",
          "--outfile",
          join(target, main),
        ],
        { stdio: "inherit" },
      );
    }

    cpSync("packages/control-plane/migrations", join(staging, "control-plane/migrations"), { recursive: true });
    const archive = "control-plane.tgz";
    execFileSync("tar", ["-czf", join(output, archive), "-C", staging, "control-plane", "dashboard-site"], {
      stdio: "inherit",
    });
    writeFileSync(join(output, `${archive}.sha256`), execFileSync("sha256sum", [archive], { cwd: output }));
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
