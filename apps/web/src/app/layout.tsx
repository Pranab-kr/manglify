import type { Metadata } from "next";
import { AppHeader } from "@/components/AppHeader";
import { WebWorkspaceProvider } from "@/lib/workspace-context";
import "./globals.css";

export const metadata: Metadata = {
  title: "Manglify — Local Manga Reader & Translation Studio",
  description:
    "Read local manga, manhwa, and manhua archives in the browser, review translations, and export rendered pages.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-slate-950 text-slate-100 antialiased">
        <WebWorkspaceProvider>
          <div className="flex min-h-screen flex-col">
            <AppHeader />
            <main className="flex-1">{children}</main>
          </div>
        </WebWorkspaceProvider>
      </body>
    </html>
  );
}
