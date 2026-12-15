import { browser } from "wxt/browser";
import { defineBackground } from "wxt/utils/define-background";
import { createWxtBrowserApiAdapter } from "../src/browser-adapter.js";
import { BackgroundOrchestrator } from "../src/jobs.js";
import { normalizeOrigin, PermissionRegistry } from "../src/permissions.js";
import type { ExtensionRuntimeMessage, SenderInfo } from "../src/protocol.js";

const MENU_TRANSLATE_PAGE = "manglify-translate-page";
const MENU_SELECT_REGION = "manglify-select-region";

export default defineBackground(() => {
  const browserApi = createWxtBrowserApiAdapter();
  const registry = new PermissionRegistry({ browserApi });
  const orchestrator = new BackgroundOrchestrator({ browserApi, registry });
  const readyPromise = orchestrator.init();

  function setupContextMenus(): void {
    const menus = browser.contextMenus;
    if (!menus) {
      return;
    }
    try {
      menus.removeAll(() => {
        try {
          menus.create({
            id: MENU_TRANSLATE_PAGE,
            title: "Manglify: Translate this page",
            contexts: ["page", "image"],
          });
          menus.create({
            id: MENU_SELECT_REGION,
            title: "Manglify: Select region to translate",
            contexts: ["page", "image"],
          });
        } catch {
          // Ignore duplicate menu creation races
        }
      });
    } catch {
      // Context menus unavailable on this browser target
    }
  }

  browser.runtime.onInstalled.addListener(() => {
    void readyPromise.then(() => {
      setupContextMenus();
    });
  });

  if (browser.contextMenus?.onClicked) {
    browser.contextMenus.onClicked.addListener((info, tab) => {
      const tabUrl = tab?.url;
      if (tab?.id === undefined || !tabUrl) {
        return;
      }
      const tabId = tab.id;
      const frameId = info.frameId ?? 0;
      void readyPromise.then(async () => {
        try {
          const origin = normalizeOrigin(tabUrl);
          const scope = info.menuItemId === MENU_SELECT_REGION ? "region" : "page";
          const session = await orchestrator.activateTab(tabId, {
            frameId,
            origin,
            activatedBy: "context_menu",
            injectScript: true,
            pendingIntent: {
              scope,
              openInspect: false,
              autoTranslate: scope === "page",
            },
          });
          await browser.tabs
            .sendMessage(
              tabId,
              {
                type: "bg:sessionActivated",
                session,
                scope,
                autoTranslate: scope === "page",
                openInspect: false,
              },
              { frameId },
            )
            .catch(() => undefined);
        } catch {
          // Unsupported scheme or closed tab
        }
      });
    });
  }

  browser.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    void readyPromise.then(() => orchestrator.onTabUpdated(tabId, changeInfo, tab?.url));
  });

  browser.tabs.onRemoved.addListener((tabId) => {
    void readyPromise.then(() => orchestrator.onTabRemoved(tabId));
  });

  if (browser.permissions?.onRemoved) {
    browser.permissions.onRemoved.addListener((permissions) => {
      const origins = permissions.origins ?? [];
      if (origins.length > 0) {
        void readyPromise.then(() => orchestrator.onPermissionRemoved(origins));
      }
    });
  }

  browser.runtime.onMessage.addListener((rawMessage, rawSender, sendResponse) => {
    const message = rawMessage as ExtensionRuntimeMessage | undefined;
    if (!message || typeof message !== "object" || typeof message.type !== "string") {
      return false;
    }

    const sender: SenderInfo = {
      id: rawSender.id,
      url: rawSender.url,
      origin: rawSender.origin,
      tab: rawSender.tab
        ? { id: rawSender.tab.id, url: rawSender.tab.url, windowId: rawSender.tab.windowId }
        : undefined,
      frameId: rawSender.frameId,
    };

    void readyPromise
      .then(() => orchestrator.handleRuntimeMessage(message, sender))
      .then((response) => {
        sendResponse(response);
      })
      .catch((err) => {
        sendResponse({
          ok: false,
          code: "background_error",
          message: err instanceof Error ? err.message : "Background request failed.",
        });
      });

    return true;
  });
});
