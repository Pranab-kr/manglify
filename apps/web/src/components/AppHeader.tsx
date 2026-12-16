"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { useWebWorkspace } from "@/lib/workspace-context";
import { Icon } from "./Icon";

const links = [
  ["/", "Open", "folder"],
  ["/reader", "Reader", "book"],
  ["/studio", "Studio", "edit"],
  ["/glossaries", "Glossaries", "bookmark"],
  ["/settings", "Settings", "settings"],
  ["/privacy", "Privacy", "shield"],
] as const;

export function AppHeader() {
  const pathname = usePathname();
  const { archiveName, pages, settings, isTranslating } = useWebWorkspace();
  const [dark, setDark] = useState(false);
  useEffect(() => {
    try {
      setDark(localStorage.getItem("manglify-theme") === "dark");
    } catch {
      /* Storage may be disabled. */
    }
  }, []);
  useEffect(() => {
    document.documentElement.dataset.theme = dark ? "dark" : "light";
  }, [dark]);
  const toggleTheme = () => {
    setDark(!dark);
    try {
      localStorage.setItem("manglify-theme", dark ? "light" : "dark");
    } catch {
      /* Keep the choice for this session. */
    }
  };
  const scheme = dark ? "Use light theme" : "Use dark theme";
  return (
    <header className="masthead">
      <div className="masthead-inner">
        <Link href="/" className="wordmark">
          <span className="brand-icon" />
          Manglify
        </Link>
        <nav aria-label="Main navigation">
          {links.map(([href, label, icon]) => (
            <Link
              className="nav-link"
              key={href}
              href={href}
              aria-current={pathname === href ? "page" : undefined}
              data-testid={`nav-${label.toLowerCase()}`}
            >
              <Icon name={icon} />
              {label}
            </Link>
          ))}
        </nav>
        <div className="flex min-w-0 items-center gap-3">
          {pages.length > 0 && (
            <span
              data-testid="header-chapter-badge"
              className="hidden max-w-40 truncate text-xs text-muted xl:block"
              title={archiveName ?? ""}
            >
              {archiveName}
            </span>
          )}
          <span
            data-testid="header-network-badge"
            className="flex items-center gap-1.5 text-xs font-medium text-secondary"
          >
            <Icon name="shield" />
            {isTranslating
              ? "Translating…"
              : settings.network === "local-only"
                ? "Local only"
                : settings.network === "paired"
                  ? "Paired"
                  : "Online"}
          </span>
          <button
            type="button"
            className="icon-button"
            aria-label={scheme}
            title={scheme}
            onClick={toggleTheme}
          >
            <Icon key={scheme} name={dark ? "sun" : "moon"} size={18} />
          </button>
        </div>
      </div>
    </header>
  );
}
