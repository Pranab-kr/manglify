import { useEffect, useState } from "react";
import { browser } from "wxt/browser";
import { readTheme, saveTheme, themeKey } from "./theme.js";

export function ThemeButton() {
  const [theme, setTheme] = useState("light");
  useEffect(() => {
    void readTheme().then(setTheme);
    const onChange = (changes: Record<string, { newValue?: unknown }>) => {
      if (themeKey in changes) setTheme(changes[themeKey]?.newValue === "dark" ? "dark" : "light");
    };
    browser.storage.local.onChanged.addListener(onChange);
    return () => browser.storage.local.onChanged.removeListener(onChange);
  }, []);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  const next = theme === "dark" ? "light" : "dark";
  const label = `Use ${next} theme`;
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      className="icon-button"
      onClick={() => void saveTheme(next)}
    >
      <svg
        key={theme}
        aria-hidden="true"
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      >
        <path
          d={
            theme === "dark"
              ? "M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1"
              : "M20.8 14A9 9 0 0 1 10 3.2 9 9 0 1 0 20.8 14Z"
          }
        />
      </svg>
    </button>
  );
}
