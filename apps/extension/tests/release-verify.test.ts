import { describe, expect, it } from "vitest";
import {
  auditExtensionManifest,
  auditExtensionZipBytes,
  auditPrivacySourceText,
  auditThirdPartyNoticesText,
  auditWebBundleDirectory,
  findUnsafeSourceArchiveEntries,
} from "../../../scripts/release/verify-release.js";
import { createStoredZipBytes } from "../../../scripts/release/zip-utils.js";

function encodeJsonBytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value, null, 2));
}

function buildMinimalValidZip(browser: "chrome" | "firefox"): Uint8Array {
  const manifest =
    browser === "chrome"
      ? {
          manifest_version: 3,
          name: "Manglify",
          version: "0.1.0",
          permissions: ["storage", "activeTab", "scripting", "contextMenus"],
          optional_host_permissions: ["https://*/*", "http://localhost/*", "http://127.0.0.1/*"],
          icons: {
            "16": "icon/16.png",
            "32": "icon/32.png",
            "48": "icon/48.png",
            "128": "icon/128.png",
          },
          web_accessible_resources: [
            {
              resources: ["content-scripts/*", "assets/*"],
              matches: ["https://*/*", "http://*/*"],
              use_dynamic_url: true,
            },
          ],
        }
      : {
          manifest_version: 3,
          name: "Manglify",
          version: "0.1.0",
          permissions: ["storage", "activeTab", "scripting", "contextMenus"],
          optional_host_permissions: ["https://*/*", "http://localhost/*", "http://127.0.0.1/*"],
          icons: {
            "16": "icon/16.png",
            "32": "icon/32.png",
            "48": "icon/48.png",
            "128": "icon/128.png",
          },
          web_accessible_resources: [
            {
              resources: ["content-scripts/*", "assets/*"],
              matches: ["https://*/*", "http://*/*"],
            },
          ],
          browser_specific_settings: {
            gecko: {
              id: "manglify@manglify.app",
              strict_min_version: "140.0",
              data_collection_permissions: {
                required: ["websiteContent"],
                optional: [],
              },
            },
            gecko_android: {
              strict_min_version: "142.0",
            },
          },
        };

  return createStoredZipBytes({
    "manifest.json": encodeJsonBytes(manifest),
    "icon/16.png": new Uint8Array([137, 80, 78, 71]),
    "icon/32.png": new Uint8Array([137, 80, 78, 71]),
    "icon/48.png": new Uint8Array([137, 80, 78, 71]),
    "icon/128.png": new Uint8Array([137, 80, 78, 71]),
    "content-scripts/content.css": new TextEncoder().encode(
      "@font-face{font-family:'Comic Neue';src:url(data:font/woff2;base64,AAAA)}",
    ),
    "background.js": new TextEncoder().encode("console.log('manglify');"),
  });
}

describe("Phase 7 release verification & security audits", () => {
  it("accepts compliant Chrome MV3 and Firefox MV3 archives with bundled offline fonts", () => {
    const chromeZip = buildMinimalValidZip("chrome");
    const firefoxZip = buildMinimalValidZip("firefox");

    const chromeReport = auditExtensionZipBytes(chromeZip, "chrome", "0.1.0");
    expect(chromeReport.ok).toBe(true);
    expect(chromeReport.errors).toEqual([]);

    const firefoxReport = auditExtensionZipBytes(firefoxZip, "firefox", "0.1.0");
    expect(firefoxReport.ok).toBe(true);
    expect(firefoxReport.errors).toEqual([]);
  });

  it("rejects static host_permissions, static content_scripts, external font URLs, and missing Firefox data_collection_permissions", () => {
    const badChromeManifest = {
      manifest_version: 3,
      version: "0.1.0",
      permissions: ["storage", "activeTab", "scripting", "contextMenus"],
      optional_host_permissions: ["https://*/*"],
      host_permissions: ["<all_urls>"],
      content_scripts: [{ matches: ["<all_urls>"], js: ["content.js"] }],
      icons: {
        "16": "icon/16.png",
        "32": "icon/32.png",
        "48": "icon/48.png",
        "128": "icon/128.png",
      },
    };
    const errors = auditExtensionManifest(badChromeManifest, "chrome", "0.1.0");
    expect(errors.some((e) => e.includes("host_permissions"))).toBe(true);
    expect(errors.some((e) => e.includes("content_scripts"))).toBe(true);

    const badFirefoxManifest = {
      manifest_version: 3,
      version: "0.1.0",
      permissions: ["storage", "activeTab", "scripting", "contextMenus"],
      optional_host_permissions: ["https://*/*", "http://localhost/*", "http://127.0.0.1/*"],
      icons: {
        "16": "icon/16.png",
        "32": "icon/32.png",
        "48": "icon/48.png",
        "128": "icon/128.png",
      },
      browser_specific_settings: {
        gecko: {
          id: "manglify@manglify.app",
          strict_min_version: "140.0",
        },
      },
    };
    const ffErrors = auditExtensionManifest(badFirefoxManifest, "firefox", "0.1.0");
    expect(ffErrors.some((e) => e.includes("data_collection_permissions"))).toBe(true);

    const externalFontZip = createStoredZipBytes({
      "manifest.json": encodeJsonBytes({
        manifest_version: 3,
        version: "0.1.0",
        permissions: ["storage", "activeTab", "scripting", "contextMenus"],
        optional_host_permissions: ["https://*/*", "http://localhost/*", "http://127.0.0.1/*"],
        icons: {
          "16": "icon/16.png",
          "32": "icon/32.png",
          "48": "icon/48.png",
          "128": "icon/128.png",
        },
      }),
      "icon/16.png": new Uint8Array([1]),
      "icon/32.png": new Uint8Array([1]),
      "icon/48.png": new Uint8Array([1]),
      "icon/128.png": new Uint8Array([1]),
      "content-scripts/content.css": new TextEncoder().encode(
        "@import url('https://fonts.googleapis.com/css2?family=Comic+Neue');",
      ),
    });
    const fontAudit = auditExtensionZipBytes(externalFontZip, "chrome", "0.1.0");
    expect(fontAudit.ok).toBe(false);
    expect(fontAudit.errors.some((e) => /font/i.test(e))).toBe(true);
  });

  it("detects leaked secret literals or external fonts in client web bundle files", () => {
    const cleanHits = auditWebBundleDirectory([
      {
        path: "chunks/main.js",
        content: "console.log('Manglify web reader ready');",
      },
    ]);
    expect(cleanHits).toEqual([]);

    const leakedHits = auditWebBundleDirectory(
      [
        {
          path: "chunks/leak.js",
          content:
            "const url='https://fonts.googleapis.com/css'; const k='sk-test-1234567890abcdef123456';",
        },
      ],
      ["SECRET_ENV_VALUE_999"],
    );
    expect(leakedHits.length).toBeGreaterThanOrEqual(2);

    const envSecretHits = auditWebBundleDirectory(
      [{ path: "chunks/env.js", content: "const x = 'SECRET_ENV_VALUE_999';" }],
      ["SECRET_ENV_VALUE_999"],
    );
    expect(envSecretHits.length).toBe(1);
  });

  it("checks source archive exclusion, privacy disclosures, and third-party notices", () => {
    expect(
      findUnsafeSourceArchiveEntries([
        "package.json",
        ".env",
        "services/ai-worker/weights/det/model.onnx",
        "apps/web/node_modules/react/index.js",
        "experiments/feasibility/private/page1.png",
      ]),
    ).toEqual([
      ".env",
      "services/ai-worker/weights/det/model.onnx",
      "apps/web/node_modules/react/index.js",
      "experiments/feasibility/private/page1.png",
    ]);

    expect(auditPrivacySourceText("incomplete text")).not.toEqual([]);
    expect(auditThirdPartyNoticesText("incomplete notices", [])).not.toEqual([]);
  });
});
