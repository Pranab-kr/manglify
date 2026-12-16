import { browser } from "wxt/browser";
import type { BrowserApiAdapter, ExtensionResponse, ExtensionRuntimeMessage } from "./protocol.js";

export function createWxtBrowserApiAdapter(): BrowserApiAdapter {
  const rootUrl = new URL(browser.runtime.getURL(""));
  const extensionOrigin = `${rootUrl.protocol}//${rootUrl.host}`;

  return {
    runtimeId: browser.runtime.id,
    extensionOrigin,
    getURL(path: string): string {
      return browser.runtime.getURL(path.replace(/^\/+/, "") as "/");
    },
    storage: {
      async get(keys) {
        return (await browser.storage.local.get(keys)) as Record<string, unknown>;
      },
      async set(items) {
        await browser.storage.local.set(items);
      },
      async remove(keys) {
        await browser.storage.local.remove(keys);
      },
    },
    permissions: {
      async contains({ origins }) {
        return await browser.permissions.contains({ origins });
      },
      async request({ origins }) {
        return await browser.permissions.request({ origins });
      },
      async remove({ origins }) {
        return await browser.permissions.remove({ origins });
      },
    },
    tabs: {
      async get(tabId) {
        return await browser.tabs.get(tabId);
      },
      async query(queryInfo) {
        return await browser.tabs.query(queryInfo);
      },
      async captureVisibleTab(windowId, options) {
        return await browser.tabs.captureVisibleTab(windowId, options);
      },
      async sendMessage(tabId, message, options) {
        if (options?.frameId !== undefined) {
          return await browser.tabs.sendMessage(tabId, message, { frameId: options.frameId });
        }
        return await browser.tabs.sendMessage(tabId, message);
      },
    },
    scripting: {
      async executeScript(details) {
        const scriptFiles = (details.files ?? []).map(
          (file) => (file.startsWith("/") ? file : `/${file}`) as "/content-scripts/content.js",
        );
        await browser.scripting.executeScript({
          target: details.target,
          files: scriptFiles,
        });
      },
    },
    openOptionsPage: async (query?: string) => {
      if (query) {
        const url = browser.runtime.getURL(`options.html?${query.replace(/^\?/, "")}` as "/");
        await browser.tabs.create({ url });
        return;
      }
      await browser.runtime.openOptionsPage();
    },
  };
}

const CONTEXT_INVALIDATED_RE =
  /extension context invalidated|context invalidated|receiving end does not exist|message port closed/i;

export function isExtensionContextInvalidatedError(err: unknown): boolean {
  if (typeof browser === "undefined" || !browser.runtime?.id) {
    return true;
  }
  const msg = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return CONTEXT_INVALIDATED_RE.test(msg);
}

export async function sendExtensionMessage<T extends ExtensionResponse = ExtensionResponse>(
  message: ExtensionRuntimeMessage,
): Promise<T> {
  if (typeof browser === "undefined" || !browser.runtime?.id) {
    return {
      ok: false,
      code: "context_invalidated",
      message: "Manglify was updated or reloaded. Refresh this tab to continue.",
    } as T;
  }
  try {
    const response = (await browser.runtime.sendMessage(message)) as T | undefined;
    if (!response || typeof response !== "object") {
      return {
        ok: false,
        code: "context_invalidated",
        message: "Manglify background stopped responding. Refresh this tab to continue.",
      } as T;
    }
    return response;
  } catch (err) {
    if (isExtensionContextInvalidatedError(err)) {
      return {
        ok: false,
        code: "context_invalidated",
        message: "Manglify was updated or reloaded. Refresh this tab to continue.",
      } as T;
    }
    throw err;
  }
}

/**
 * Request an optional host permission directly from a privileged extension UI page
 * (Options or Popup) so Chrome/Edge/Firefox preserve the required user gesture.
 */
export async function requestOriginHostPermissionInUserGesture(
  rawUrlOrOrigin: string,
): Promise<{ granted: boolean; pattern: string; error?: string }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrlOrOrigin.trim());
  } catch {
    return { granted: false, pattern: "", error: "Invalid URL." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      granted: false,
      pattern: "",
      error: `Unsupported URL scheme "${parsed.protocol}".`,
    };
  }
  const pattern = `${parsed.protocol}//${parsed.hostname}/*`;
  if (!browser.permissions) {
    return { granted: false, pattern, error: "Browser permissions API unavailable." };
  }
  try {
    const already = await browser.permissions.contains({ origins: [pattern] });
    if (already) {
      return { granted: true, pattern };
    }
    const granted = await browser.permissions.request({ origins: [pattern] });
    return { granted: Boolean(granted), pattern };
  } catch (err) {
    return {
      granted: false,
      pattern,
      error: err instanceof Error ? err.message : "Permission request failed.",
    };
  }
}
