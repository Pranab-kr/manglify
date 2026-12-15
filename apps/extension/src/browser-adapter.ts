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

export async function sendExtensionMessage<T extends ExtensionResponse = ExtensionResponse>(
  message: ExtensionRuntimeMessage,
): Promise<T> {
  return (await browser.runtime.sendMessage(message)) as T;
}
