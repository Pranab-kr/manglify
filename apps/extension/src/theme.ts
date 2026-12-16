import { browser } from "wxt/browser";

export const themeKey = "manglify-theme";

export async function readTheme() {
  const stored = await browser.storage.local.get(themeKey);
  return stored[themeKey] === "dark" ? "dark" : "light";
}

export const themeChanged = "ui:themeChanged";

export async function saveTheme(theme: "light" | "dark") {
  await browser.storage.local.set({ [themeKey]: theme });
  // Only injected readers receive this notification. Never forward storage events
  // to content scripts, since unrelated changes may contain credentials.
  for (const { id } of await browser.tabs.query({})) {
    if (id !== undefined) {
      void browser.tabs.sendMessage(id, { type: themeChanged }).catch(() => {
        // Most tabs have no active reader.
      });
    }
  }
}
