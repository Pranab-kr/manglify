import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "wxt";

export default defineConfig({
  modules: ["@wxt-dev/module-react"],
  vite: () => ({
    plugins: [tailwindcss()],
  }),
  manifest: ({ browser }) => ({
    name: "Manglify",
    short_name: "Manglify",
    description:
      "Translate manga, manhwa, and manhua text regions using user-selected OCR and AI endpoints.",
    permissions: ["storage", "activeTab", "scripting", "contextMenus"],
    optional_host_permissions: ["https://*/*", "http://localhost/*", "http://127.0.0.1/*"],
    web_accessible_resources: [
      {
        resources: ["content-scripts/*", "assets/*"],
        matches: ["https://*/*", "http://*/*"],
        ...(browser !== "firefox" ? { use_dynamic_url: true } : {}),
      },
    ],
    ...(browser === "firefox"
      ? {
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
        }
      : {}),
  }),
  hooks: {
    "build:manifestGenerated": (_wxt, manifest) => {
      // Never ship static broad host_permissions; access is granted per origin on user action
      delete manifest.host_permissions;
    },
  },
});
