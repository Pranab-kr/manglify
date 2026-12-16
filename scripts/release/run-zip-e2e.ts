import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extractZipToDirectory } from "./zip-utils.js";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "../..");
const EXT_DIR = path.join(REPO_ROOT, "apps/extension");

function main(): void {
  const pkg = JSON.parse(fs.readFileSync(path.join(EXT_DIR, "package.json"), "utf8")) as {
    version: string;
  };
  const zipPath = path.join(EXT_DIR, `.output/manglifyextension-${pkg.version}-chrome.zip`);
  if (!fs.existsSync(zipPath)) {
    throw new Error(
      `Missing Chrome MV3 release zip at ${zipPath}. Run "pnpm --filter @manglify/extension zip:chrome" first.`,
    );
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "manglify-chrome-rc-"));
  try {
    const files = extractZipToDirectory(zipPath, tempDir);
    console.log(`Extracted ${files.length} Chrome MV3 release entries to ${tempDir}`);

    const playwrightCli = path.join(EXT_DIR, "node_modules/@playwright/test/cli.js");
    execFileSync(process.execPath, [playwrightCli, "test"], {
      cwd: EXT_DIR,
      stdio: "inherit",
      env: {
        ...process.env,
        MANGLIFY_EXTENSION_PATH: tempDir,
      },
    });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main();
