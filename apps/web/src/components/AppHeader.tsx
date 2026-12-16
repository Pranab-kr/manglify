"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useWebWorkspace } from "@/lib/workspace-context";

const NAV_LINKS = [
  { href: "/", label: "Open" },
  { href: "/reader", label: "Reader" },
  { href: "/studio", label: "Studio" },
  { href: "/glossaries", label: "Glossaries" },
  { href: "/settings", label: "Settings" },
  { href: "/privacy", label: "Privacy" },
] as const;

export function AppHeader() {
  const pathname = usePathname();
  const { archiveName, pages, settings, isTranslating } = useWebWorkspace();

  const networkLabel =
    settings.network === "local-only"
      ? "Local only"
      : settings.network === "paired"
        ? "Paired"
        : "Online";

  return (
    <header className="sticky top-0 z-30 border-b border-slate-800 bg-slate-950/95 backdrop-blur">
      <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-2.5">
        <div className="flex items-center gap-3">
          <Link
            href="/"
            prefetch={true}
            className="flex items-center gap-2 text-sm font-bold tracking-tight text-sky-300 hover:text-sky-200"
          >
            <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-sky-500/20 text-xs font-extrabold text-sky-300 ring-1 ring-sky-500/40">
              M
            </span>
            <span>Manglify</span>
          </Link>
          <span
            data-testid="header-network-badge"
            className="rounded-full border border-slate-700 bg-slate-900 px-2 py-0.5 text-[11px] font-medium text-slate-300"
          >
            {networkLabel}
          </span>
          {pages.length > 0 && (
            <span
              data-testid="header-chapter-badge"
              className="hidden sm:inline-block max-w-[220px] truncate rounded bg-slate-900 px-2 py-0.5 text-[11px] text-slate-300"
            >
              {archiveName} ({pages.length}p)
            </span>
          )}
          {isTranslating && (
            <span className="rounded bg-amber-500/20 px-2 py-0.5 text-[11px] font-semibold text-amber-200">
              Translating…
            </span>
          )}
        </div>

        <nav aria-label="Main navigation" className="flex flex-wrap items-center gap-1">
          {NAV_LINKS.map((item) => {
            const active = pathname === item.href;
            return (
              <Link
                key={item.href}
                href={item.href}
                prefetch={true}
                aria-current={active ? "page" : undefined}
                data-testid={`nav-${item.label.toLowerCase()}`}
                className={`rounded-md px-3 py-1.5 text-xs font-semibold transition ${
                  active
                    ? "bg-sky-600 text-white"
                    : "text-slate-300 hover:bg-slate-800 hover:text-white"
                }`}
              >
                {item.label}
              </Link>
            );
          })}
        </nav>
      </div>
    </header>
  );
}
