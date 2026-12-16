import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDeterministicTarGz, readZipEntries } from "./zip-utils.js";

const EXPECTED_PERMISSIONS = ["activeTab", "contextMenus", "scripting", "storage"] as const;
const EXPECTED_OPTIONAL_HOST_PERMISSIONS = [
  "http://127.0.0.1/*",
  "http://localhost/*",
  "https://*/*",
] as const;

const UNSAFE_SOURCE_SEGMENTS = [
  "node_modules/",
  ".venv/",
  "venv/",
  ".next/",
  ".output/",
  ".turbo/",
  ".wxt/",
  ".release-output/",
  "services/ai-worker/weights/",
  "experiments/feasibility/weights/",
  "experiments/feasibility/private/",
  "experiments/feasibility/reports/",
  "experiments/feasibility/outputs/",
  ".benchmark-output/",
];

const UNSAFE_SOURCE_EXTENSIONS = [
  ".onnx",
  ".onnx.data",
  ".safetensors",
  ".pem",
  ".key",
  ".zip",
  ".tar.gz",
  ".part",
  ".pt",
  ".pth",
];

export interface BundleFileInput {
  path: string;
  content: string;
}

export interface ExtensionZipAuditReport {
  browser: "chrome" | "firefox";
  ok: boolean;
  errors: string[];
  manifestVersion?: number | undefined;
  version?: string | undefined;
  permissions: string[];
  optionalHostPermissions: string[];
  iconsChecked: string[];
  bundledFontAssets: string[];
}

export interface ReleaseArtifactChecksum {
  label: string;
  relativePath: string;
  sha256: string;
  sizeBytes: number;
}

export interface ReleaseVerificationSummary {
  version: string;
  chrome: ExtensionZipAuditReport;
  firefox: ExtensionZipAuditReport;
  webBundleFindings: string[];
  privacyFindings: string[];
  noticesFindings: string[];
  unsafeSourceEntries: string[];
  sourceArchiveCount: number;
  checksums: ReleaseArtifactChecksum[];
}

function sortedUniqueStrings(values: unknown): string[] {
  if (!Array.isArray(values)) {
    return [];
  }
  return values.filter((v): v is string => typeof v === "string").sort();
}

/** Validate a Chrome MV3 or Firefox MV3 extension manifest object against security & store rules. */
export function auditExtensionManifest(
  rawManifest: unknown,
  browser: "chrome" | "firefox",
  expectedVersion: string,
): string[] {
  const errors: string[] = [];
  if (!rawManifest || typeof rawManifest !== "object" || Array.isArray(rawManifest)) {
    return ["manifest.json must be a JSON object."];
  }
  const manifest = rawManifest as Record<string, unknown>;

  if (manifest.manifest_version !== 3) {
    errors.push(`Expected manifest_version === 3, got ${String(manifest.manifest_version)}.`);
  }
  if (manifest.version !== expectedVersion) {
    errors.push(
      `Expected manifest version "${expectedVersion}", got "${String(manifest.version)}".`,
    );
  }

  const perms = sortedUniqueStrings(manifest.permissions);
  if (JSON.stringify(perms) !== JSON.stringify([...EXPECTED_PERMISSIONS])) {
    errors.push(
      `Unexpected permissions [${perms.join(", ")}]; expected [${EXPECTED_PERMISSIONS.join(", ")}].`,
    );
  }

  const optHosts = sortedUniqueStrings(manifest.optional_host_permissions);
  if (JSON.stringify(optHosts) !== JSON.stringify([...EXPECTED_OPTIONAL_HOST_PERMISSIONS])) {
    errors.push(
      `Unexpected optional_host_permissions [${optHosts.join(", ")}]; expected [${EXPECTED_OPTIONAL_HOST_PERMISSIONS.join(", ")}].`,
    );
  }

  if (manifest.host_permissions !== undefined) {
    errors.push(
      "Static host_permissions must be omitted; per-origin consent is requested dynamically.",
    );
  }
  if (manifest.content_scripts !== undefined) {
    errors.push("Static content_scripts must be omitted; injection uses programmatic scripting.");
  }

  const icons = manifest.icons as Record<string, unknown> | undefined;
  for (const size of ["16", "32", "48", "128"]) {
    if (!icons || typeof icons[size] !== "string" || icons[size].trim() === "") {
      errors.push(`Manifest icons["${size}"] is missing.`);
    }
  }

  const webAccessible = manifest.web_accessible_resources;
  if (!Array.isArray(webAccessible) || webAccessible.length === 0) {
    errors.push("web_accessible_resources must expose content-scripts/* and assets/*. ");
  } else if (browser === "firefox") {
    for (const entry of webAccessible) {
      if (entry && typeof entry === "object" && "use_dynamic_url" in entry) {
        errors.push("Firefox MV3 web_accessible_resources must omit use_dynamic_url.");
      }
    }
  } else {
    const hasDynamic = webAccessible.some(
      (entry) =>
        entry &&
        typeof entry === "object" &&
        (entry as Record<string, unknown>).use_dynamic_url === true,
    );
    if (!hasDynamic) {
      errors.push("Chrome MV3 web_accessible_resources should keep use_dynamic_url: true.");
    }
  }

  if (browser === "firefox") {
    const bss = manifest.browser_specific_settings as Record<string, unknown> | undefined;
    const gecko = bss?.gecko as Record<string, unknown> | undefined;
    const geckoAndroid = bss?.gecko_android as Record<string, unknown> | undefined;
    if (!gecko || typeof gecko.id !== "string" || !gecko.id.includes("@")) {
      errors.push("Firefox browser_specific_settings.gecko.id is missing or invalid.");
    }
    if (gecko?.strict_min_version !== "140.0") {
      errors.push(
        `Expected Firefox gecko.strict_min_version "140.0", got "${String(gecko?.strict_min_version)}".`,
      );
    }
    if (geckoAndroid?.strict_min_version !== "142.0") {
      errors.push(
        `Expected Firefox gecko_android.strict_min_version "142.0", got "${String(geckoAndroid?.strict_min_version)}".`,
      );
    }
    const dcp = gecko?.data_collection_permissions as Record<string, unknown> | undefined;
    const req = sortedUniqueStrings(dcp?.required);
    const opt = sortedUniqueStrings(dcp?.optional);
    if (!dcp || JSON.stringify(req) !== JSON.stringify(["websiteContent"])) {
      errors.push(
        `Firefox gecko.data_collection_permissions.required must be ["websiteContent"], got [${req.join(", ")}].`,
      );
    }
    if (!dcp || opt.length !== 0) {
      errors.push("Firefox gecko.data_collection_permissions.optional must be empty [].");
    }
  }

  return errors;
}

/** Inspect an extension ZIP buffer: manifest, icon files, bundled Comic Neue font, zero external font URLs. */
export function auditExtensionZipBytes(
  zipBytes: Uint8Array,
  browser: "chrome" | "firefox",
  expectedVersion: string,
): ExtensionZipAuditReport {
  const entries = readZipEntries(zipBytes);
  const manifestEntry = entries.get("manifest.json");
  if (!manifestEntry) {
    return {
      browser,
      ok: false,
      errors: ["Packaged zip does not contain manifest.json."],
      permissions: [],
      optionalHostPermissions: [],
      iconsChecked: [],
      bundledFontAssets: [],
    };
  }

  let parsedManifest: Record<string, unknown>;
  try {
    parsedManifest = JSON.parse(new TextDecoder("utf-8").decode(manifestEntry.data)) as Record<
      string,
      unknown
    >;
  } catch (err) {
    return {
      browser,
      ok: false,
      errors: [
        `Invalid manifest.json JSON in zip: ${err instanceof Error ? err.message : String(err)}`,
      ],
      permissions: [],
      optionalHostPermissions: [],
      iconsChecked: [],
      bundledFontAssets: [],
    };
  }

  const errors = auditExtensionManifest(parsedManifest, browser, expectedVersion);
  const iconsChecked: string[] = [];
  const icons = (parsedManifest.icons as Record<string, unknown> | undefined) ?? {};
  for (const size of ["16", "32", "48", "128"]) {
    const iconRel = icons[size];
    if (typeof iconRel === "string" && iconRel.trim()) {
      const normalized = iconRel.replace(/^\.\//, "");
      const iconEntry = entries.get(normalized);
      if (!iconEntry || iconEntry.data.byteLength === 0) {
        errors.push(`Icon "${normalized}" (size ${size}) missing or empty inside zip.`);
      } else {
        iconsChecked.push(normalized);
      }
    }
  }

  const bundledFontAssets: string[] = [];
  const utf8Decoder = new TextDecoder("utf-8");
  for (const [entryName, entry] of entries.entries()) {
    if (entryName.endsWith(".woff2") || entryName.endsWith(".woff") || entryName.endsWith(".ttf")) {
      bundledFontAssets.push(entryName);
      continue;
    }
    if (entryName.endsWith(".css") || entryName.endsWith(".js") || entryName.endsWith(".html")) {
      const text = utf8Decoder.decode(entry.data);
      if (/fonts\.googleapis\.com|fonts\.gstatic\.com|https?:\/\/fonts\./i.test(text)) {
        errors.push(`External font CDN URL detected in packaged asset "${entryName}".`);
      }
      if (
        entryName.endsWith(".css") &&
        /Comic Neue/i.test(text) &&
        /data:font\/woff2;base64,/i.test(text)
      ) {
        bundledFontAssets.push(`${entryName} (inlined data:font/woff2)`);
      }
    }
  }

  if (bundledFontAssets.length === 0) {
    errors.push(
      "Expected bundled offline @fontsource/comic-neue font assets in extension package, found none.",
    );
  }

  return {
    browser,
    ok: errors.length === 0,
    errors,
    manifestVersion:
      typeof parsedManifest.manifest_version === "number"
        ? parsedManifest.manifest_version
        : undefined,
    version: typeof parsedManifest.version === "string" ? parsedManifest.version : undefined,
    permissions: sortedUniqueStrings(parsedManifest.permissions),
    optionalHostPermissions: sortedUniqueStrings(parsedManifest.optional_host_permissions),
    iconsChecked,
    bundledFontAssets,
  };
}

/** Audit client-side Next.js static assets for leaked secrets, env keys, or external font CDNs. */
export function auditWebBundleDirectory(
  files: readonly BundleFileInput[],
  secretLiterals: readonly string[] = [],
): string[] {
  const findings: string[] = [];
  const suspiciousPatterns: Array<{ label: string; regex: RegExp }> = [
    { label: "external Google Fonts URL", regex: /fonts\.googleapis\.com|fonts\.gstatic\.com/i },
    {
      label: "OpenAI-style secret token",
      regex: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/,
    },
    { label: "Google API key literal", regex: /\bAIza[0-9A-Za-z_-]{30,}\b/ },
    { label: "Groq secret key literal", regex: /\bgsk_[A-Za-z0-9_-]{20,}\b/ },
    {
      label: "server secret env var name",
      regex:
        /\b(?:MANGLIFY_WORKER_AUTH_TOKEN|OPENAI_API_KEY|OPENROUTER_API_KEY|DEEPSEEK_API_KEY|GEMINI_API_KEY)\b/,
    },
  ];

  for (const file of files) {
    for (const pat of suspiciousPatterns) {
      if (pat.regex.test(file.content)) {
        findings.push(`${file.path}: matched ${pat.label}`);
      }
    }
    for (const secret of secretLiterals) {
      if (secret.length >= 8 && file.content.includes(secret)) {
        findings.push(`${file.path}: matched secret literal from local environment file`);
      }
    }
  }
  return findings;
}

/** Verify apps/web/src/app/privacy/page.tsx retains clear controls and complete release disclosures. */
export function auditPrivacySourceText(sourceText: string): string[] {
  const missing: string[] = [];
  const requiredTokens: Array<{ label: string; pattern: RegExp }> = [
    { label: "privacy-status testid", pattern: /data-testid="privacy-status"/ },
    { label: "privacy-history-toggle testid", pattern: /data-testid="privacy-history-toggle"/ },
    { label: "privacy-clear-cache testid", pattern: /data-testid="privacy-clear-cache"/ },
    { label: "privacy-clear-history testid", pattern: /data-testid="privacy-clear-history"/ },
    { label: "privacy-clear-edits testid", pattern: /data-testid="privacy-clear-edits"/ },
    { label: "privacy-clear-glossaries testid", pattern: /data-testid="privacy-clear-glossaries"/ },
    { label: "privacy-clear-metrics testid", pattern: /data-testid="privacy-clear-metrics"/ },
    {
      label: "privacy-clear-credentials testid",
      pattern: /data-testid="privacy-clear-credentials"/,
    },
    { label: "privacy-clear-all testid", pattern: /data-testid="privacy-clear-all"/ },
    { label: "Direct Vision disclosure", pattern: /Direct Vision/i },
    { label: "Redacted Settings Transfer disclosure", pattern: /Redacted Settings Transfer/i },
    { label: "Extension permissions disclosure", pattern: /activeTab/ },
    { label: "Firefox websiteContent disclosure", pattern: /websiteContent/ },
    { label: "Local-only network isolation disclosure", pattern: /local-only/i },
    { label: "CBR unsupported limitation", pattern: /CBR/ },
    { label: "Unsigned extension limitation", pattern: /unsigned/i },
    { label: "Operator / support contact disclosure", pattern: /Support|Contact/i },
    { label: "Step-by-step local deletion steps", pattern: /Deletion/i },
  ];

  for (const check of requiredTokens) {
    if (!check.pattern.test(sourceText)) {
      missing.push(`Missing privacy disclosure or control: ${check.label}`);
    }
  }
  return missing;
}

/** Parse pinned model IDs and SHA-256 checksums from services/ai-worker/app/prepare.py. */
export function extractPinnedModelsFromPreparePy(prepareText: string): Array<{
  modelId: string;
  sha256s: string[];
}> {
  const models: Array<{ modelId: string; sha256s: string[] }> = [];
  const blocks = prepareText.split("ModelSpec(").slice(1);
  for (const block of blocks) {
    const idMatch = /model_id="([^"]+)"/.exec(block);
    if (!idMatch?.[1]) {
      continue;
    }
    const shaMatches = [...block.matchAll(/expected_sha256="([a-f0-9]{64})"/g)].map(
      (m) => m[1] as string,
    );
    models.push({ modelId: idMatch[1], sha256s: shaMatches });
  }
  return models;
}

/** Verify THIRD_PARTY_NOTICES.md covers bundled fonts, JS/Python dependencies, 5 models, and exclusions. */
export function auditThirdPartyNoticesText(
  noticesText: string,
  pinnedModels: readonly { modelId: string; sha256s: string[] }[],
): string[] {
  const missing: string[] = [];
  const requiredTokens: Array<{ label: string; pattern: RegExp }> = [
    { label: "@fontsource/comic-neue", pattern: /@fontsource\/comic-neue/ },
    { label: "SIL Open Font License 1.1", pattern: /OFL-1\.1|SIL Open Font License/i },
    { label: "next / react / fflate / zod / wxt", pattern: /\bfflate\b[\s\S]*\bzod\b|\bzod\b/ },
    { label: "fastapi / onnxruntime / rapidocr", pattern: /\bfastapi\b[\s\S]*\bonnxruntime\b/ },
    {
      label: "excluded GPL-3.0 comic-text-detector",
      pattern: /comic-text-detector[\s\S]*GPL-3\.0/i,
    },
    { label: "excluded CBR / RAR decoder", pattern: /CBR[\s\S]*excluded|excluded[\s\S]*CBR/i },
  ];
  for (const check of requiredTokens) {
    if (!check.pattern.test(noticesText)) {
      missing.push(`THIRD_PARTY_NOTICES.md missing ${check.label}`);
    }
  }
  for (const model of pinnedModels) {
    if (!noticesText.includes(model.modelId)) {
      missing.push(`THIRD_PARTY_NOTICES.md missing model "${model.modelId}"`);
    }
    for (const sha of model.sha256s) {
      if (!noticesText.includes(sha)) {
        missing.push(`THIRD_PARTY_NOTICES.md missing SHA-256 "${sha}" for "${model.modelId}"`);
      }
    }
  }
  return missing;
}

/** Reject any path that could leak secrets, weights, build artifacts, or private pages into source tar.gz. */
export function findUnsafeSourceArchiveEntries(paths: readonly string[]): string[] {
  const unsafe: string[] = [];
  for (const rawPath of paths) {
    const normalized = rawPath.replaceAll("\\", "/").replace(/^\/+/, "");
    const base = path.posix.basename(normalized);
    if (base === ".env" || (base.startsWith(".env.") && base !== ".env.example")) {
      unsafe.push(normalized);
      continue;
    }
    if (UNSAFE_SOURCE_SEGMENTS.some((seg) => normalized.includes(seg))) {
      unsafe.push(normalized);
      continue;
    }
    if (UNSAFE_SOURCE_EXTENSIONS.some((ext) => normalized.toLowerCase().endsWith(ext))) {
      unsafe.push(normalized);
    }
  }
  return unsafe;
}

function sha256Buffer(data: Uint8Array): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function loadLocalEnvSecretsForAudit(repoRoot: string): string[] {
  const envPaths = [
    path.join(repoRoot, ".env"),
    path.join(repoRoot, ".env.local"),
    path.join(repoRoot, "apps/web/.env"),
    path.join(repoRoot, "apps/web/.env.local"),
    path.join(repoRoot, "services/ai-worker/.env"),
  ];
  const secrets: string[] = [];
  for (const envPath of envPaths) {
    if (!fs.existsSync(envPath)) {
      continue;
    }
    const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) {
        continue;
      }
      const eq = trimmed.indexOf("=");
      if (eq <= 0) {
        continue;
      }
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (
        /(KEY|TOKEN|SECRET|PASSWORD|AUTH)/i.test(key) &&
        val.length >= 8 &&
        !/^(changeme|example|placeholder|your-)/i.test(val)
      ) {
        secrets.push(val);
      }
    }
  }
  return secrets;
}

function collectFilesRecursively(dir: string, rootForRel: string): BundleFileInput[] {
  if (!fs.existsSync(dir)) {
    return [];
  }
  const out: BundleFileInput[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFilesRecursively(abs, rootForRel));
    } else if (
      entry.isFile() &&
      (entry.name.endsWith(".js") || entry.name.endsWith(".css") || entry.name.endsWith(".html"))
    ) {
      out.push({
        path: path.relative(rootForRel, abs).replaceAll("\\", "/"),
        content: fs.readFileSync(abs, "utf8"),
      });
    }
  }
  return out;
}

function collectGitSourceFiles(repoRoot: string): string[] {
  const stdout = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim().replaceAll("\\", "/"))
    .filter((line) => line.length > 0 && fs.existsSync(path.join(repoRoot, line)));
}

export function runReleaseVerification(repoRoot: string): ReleaseVerificationSummary {
  const extPkgPath = path.join(repoRoot, "apps/extension/package.json");
  const extPkg = JSON.parse(fs.readFileSync(extPkgPath, "utf8")) as { version: string };
  const version = extPkg.version;

  const chromeZipRel = `apps/extension/.output/manglifyextension-${version}-chrome.zip`;
  const firefoxZipRel = `apps/extension/.output/manglifyextension-${version}-firefox.zip`;
  const chromeZipPath = path.join(repoRoot, chromeZipRel);
  const firefoxZipPath = path.join(repoRoot, firefoxZipRel);

  if (!fs.existsSync(chromeZipPath)) {
    throw new Error(`Missing Chrome release archive at ${chromeZipRel}. Run zip:chrome first.`);
  }
  if (!fs.existsSync(firefoxZipPath)) {
    throw new Error(`Missing Firefox release archive at ${firefoxZipRel}. Run zip:firefox first.`);
  }

  const chromeBytes = new Uint8Array(fs.readFileSync(chromeZipPath));
  const firefoxBytes = new Uint8Array(fs.readFileSync(firefoxZipPath));
  const chrome = auditExtensionZipBytes(chromeBytes, "chrome", version);
  const firefox = auditExtensionZipBytes(firefoxBytes, "firefox", version);

  const webStaticDir = path.join(repoRoot, "apps/web/.next/static");
  if (!fs.existsSync(webStaticDir)) {
    throw new Error("Missing apps/web/.next/static production build. Run pnpm build first.");
  }
  const staticFiles = collectFilesRecursively(webStaticDir, path.join(repoRoot, "apps/web/.next"));
  if (staticFiles.length === 0) {
    throw new Error("No client bundle JS/CSS files found under apps/web/.next/static.");
  }
  const hasBundledComicFont =
    staticFiles.some((f) => /comic-neue/i.test(f.content)) ||
    (fs.existsSync(path.join(webStaticDir, "media")) &&
      fs.readdirSync(path.join(webStaticDir, "media")).some((name) => /comic-neue/i.test(name)));
  const secretLiterals = loadLocalEnvSecretsForAudit(repoRoot);
  const webBundleFindings = auditWebBundleDirectory(staticFiles, secretLiterals);
  if (!hasBundledComicFont) {
    webBundleFindings.push("apps/web/.next/static: missing bundled Comic Neue font asset");
  }

  const privacyText = fs.readFileSync(
    path.join(repoRoot, "apps/web/src/app/privacy/page.tsx"),
    "utf8",
  );
  const privacyFindings = auditPrivacySourceText(privacyText);

  const prepareText = fs.readFileSync(
    path.join(repoRoot, "services/ai-worker/app/prepare.py"),
    "utf8",
  );
  const pinnedModels = extractPinnedModelsFromPreparePy(prepareText);
  if (pinnedModels.length !== 5) {
    throw new Error(
      `Expected 5 pinned OCR models in services/ai-worker/app/prepare.py, found ${pinnedModels.length}.`,
    );
  }
  const noticesPath = path.join(repoRoot, "THIRD_PARTY_NOTICES.md");
  const noticesFindings = fs.existsSync(noticesPath)
    ? auditThirdPartyNoticesText(fs.readFileSync(noticesPath, "utf8"), pinnedModels)
    : ["Missing THIRD_PARTY_NOTICES.md at repository root."];

  const sourceFiles = collectGitSourceFiles(repoRoot);
  const unsafeSourceEntries = findUnsafeSourceArchiveEntries(sourceFiles);
  if (unsafeSourceEntries.length > 0) {
    throw new Error(
      `Refusing to build source archive containing unsafe files: ${unsafeSourceEntries.join(", ")}`,
    );
  }

  const releaseOutDir = path.join(repoRoot, ".release-output");
  fs.mkdirSync(releaseOutDir, { recursive: true });
  const sourceArchiveRel = `.release-output/manglify-v${version}-source.tar.gz`;
  const sourceArchivePath = path.join(repoRoot, sourceArchiveRel);
  const tarGzBytes = createDeterministicTarGz(repoRoot, sourceFiles);
  fs.writeFileSync(sourceArchivePath, tarGzBytes);

  // Verify generated tar.gz lists cleanly via system tar if available and contains zero unsafe entries
  const tarList = execFileSync("tar", ["-tzf", sourceArchivePath], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  })
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const tarUnsafe = findUnsafeSourceArchiveEntries(tarList);
  if (tarUnsafe.length > 0) {
    throw new Error(`Generated source archive failed safety audit: ${tarUnsafe.join(", ")}`);
  }

  const checksums: ReleaseArtifactChecksum[] = [
    {
      label: "chrome-mv3",
      relativePath: chromeZipRel,
      sha256: sha256Buffer(chromeBytes),
      sizeBytes: chromeBytes.byteLength,
    },
    {
      label: "firefox-mv3",
      relativePath: firefoxZipRel,
      sha256: sha256Buffer(firefoxBytes),
      sizeBytes: firefoxBytes.byteLength,
    },
    {
      label: "source-tar-gz",
      relativePath: sourceArchiveRel,
      sha256: sha256Buffer(tarGzBytes),
      sizeBytes: tarGzBytes.byteLength,
    },
  ];

  const checksumLines = checksums.map((c) => `${c.sha256}  ${c.relativePath}`).join("\n");
  fs.writeFileSync(path.join(releaseOutDir, "SHA256SUMS.txt"), `${checksumLines}\n`, "utf8");

  const summary: ReleaseVerificationSummary = {
    version,
    chrome,
    firefox,
    webBundleFindings,
    privacyFindings,
    noticesFindings,
    unsafeSourceEntries,
    sourceArchiveCount: tarList.length,
    checksums,
  };

  fs.writeFileSync(
    path.join(releaseOutDir, "release-audit.json"),
    `${JSON.stringify(summary, null, 2)}\n`,
    "utf8",
  );

  return summary;
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const summary = runReleaseVerification(repoRoot);

  const allErrors = [
    ...summary.chrome.errors.map((e) => `[chrome-mv3] ${e}`),
    ...summary.firefox.errors.map((e) => `[firefox-mv3] ${e}`),
    ...summary.webBundleFindings.map((e) => `[web-bundle] ${e}`),
    ...summary.privacyFindings.map((e) => `[privacy] ${e}`),
    ...summary.noticesFindings.map((e) => `[notices] ${e}`),
    ...summary.unsafeSourceEntries.map((e) => `[source] ${e}`),
  ];

  console.log(`Manglify v${summary.version} release verification`);
  console.log(
    `Chrome MV3: ${summary.chrome.ok ? "PASS" : "FAIL"} | permissions=[${summary.chrome.permissions.join(", ")}] | icons=${summary.chrome.iconsChecked.length} | fonts=${summary.chrome.bundledFontAssets.length}`,
  );
  console.log(
    `Firefox MV3: ${summary.firefox.ok ? "PASS" : "FAIL"} | permissions=[${summary.firefox.permissions.join(", ")}] | icons=${summary.firefox.iconsChecked.length} | fonts=${summary.firefox.bundledFontAssets.length}`,
  );
  console.log(
    `Web static bundle audit: ${summary.webBundleFindings.length === 0 ? "PASS (0 leaks/external fonts)" : "FAIL"}`,
  );
  console.log(
    `Privacy disclosure audit: ${summary.privacyFindings.length === 0 ? "PASS" : "FAIL"}`,
  );
  console.log(
    `Third-party notices audit: ${summary.noticesFindings.length === 0 ? "PASS" : "FAIL"}`,
  );
  console.log(`Source archive entries audited: ${summary.sourceArchiveCount}`);
  console.log("SHA-256 Checksums (.release-output/SHA256SUMS.txt):");
  for (const item of summary.checksums) {
    console.log(`  ${item.sha256}  ${item.relativePath} (${item.sizeBytes} bytes)`);
  }

  if (allErrors.length > 0) {
    console.error("\nRelease verification failed:");
    for (const err of allErrors) {
      console.error(` - ${err}`);
    }
    process.exitCode = 1;
  }
}
