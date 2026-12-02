import {
  isRouteErrorResponse,
  Links,
  Meta,
  Outlet,
  Scripts,
  ScrollRestoration,
} from "react-router";
import * as React from "react";
import i18n from "~/i18n";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Route } from "./+types/root";
import { useSettingsStore, useSettingsSubscription, useMemorySubscription, useAppErrorsSubscription, useMcpHealthSubscription } from "~/stores";
import { useHotkeys } from "~/hooks/use-hotkeys";
import "./app.css";
import "./i18n";
import { Toaster } from "./components/ui/sonner";
import { ThemeProvider } from "./components/theme-provider";
import { TooltipProvider } from "./components/ui/tooltip";
import { UpdateDialog, type UpdateInfo } from "./components/update-dialog";
import { WebAuthGate } from "./components/web-auth-gate";
import { ExposedBanner } from "./components/exposed-banner";
import { StartupGate } from "./components/startup-gate";
import Logo from "./components/logo";
import { FontFaceInjector } from "./components/font-face-injector";
import { openExternal } from "./lib/external-link";
import { createId } from "./lib/id";
import {
  CHAT_CJK_OVERRIDE_FAMILY,
  composeFontChain,
  UI_CJK_OVERRIDE_FAMILY,
} from "./lib/font-chain";
import { toast } from "sonner";
import { GlobalConfirmDialog } from "./components/global-confirm-dialog";
import { SettingsDialog } from "./components/settings/settings-dialog";
import { TitleBarOverlay } from "./components/titlebar-overlay";
import { useAppErrorsStore } from "./stores/app-errors-store";
import { startUsageActivityBeacon } from "./services/usage-activity";
import { useApprovalNotifications } from "./lib/approval-notification";
import api, { onWebAuthQuery, refreshWebAuthQueryToken } from "~/services/api";
import {
  LEGACY_RELAY_KEYS,
  ORIGIN_RELAY_KEYS,
  RELAY_QUERY_KEY,
  RELAY_SCRIPT_ID,
} from "@server/foundation/origin-relay";

const queryClient = new QueryClient();

// [Origin handoff - import script] See comment on the first <head> script in Layout. Inline string built at module init:
// Allowlist/keys embedded via JSON.stringify; both try blocks fail safely (e.g. private mode
// localStorage errors or non-standard URLs) so the page still boots normally.
const ORIGIN_RELAY_KEYS_JSON = JSON.stringify([...ORIGIN_RELAY_KEYS, ...LEGACY_RELAY_KEYS]);
const ORIGIN_RELAY_IMPORT_SCRIPT =
  `try{var el=document.getElementById(${JSON.stringify(RELAY_SCRIPT_ID)});if(el){` +
  `var d=JSON.parse(el.textContent||"{}"),k=${ORIGIN_RELAY_KEYS_JSON};` +
  `for(var i=0;i<k.length;i++)if(typeof d[k[i]]==="string")localStorage.setItem(k[i],d[k[i]]);el.remove()}}catch(e){}` +
  `try{var u=new URL(location.href);if(u.searchParams.has(${JSON.stringify(RELAY_QUERY_KEY)})){` +
  `u.searchParams.delete(${JSON.stringify(RELAY_QUERY_KEY)});` +
  `history.replaceState(history.state,"",u.pathname+u.search+u.hash)}}catch(e){}`;

export const links: Route.LinksFunction = () => [
  { rel: "icon", href: "/favicon.ico", type: "image/x-icon", sizes: "any" },
];

export function Layout({ children }: { children: React.ReactNode }) {
  // 7-1: sync <html lang> with current i18n language (previously hardcoded "en").
  React.useEffect(() => {
    const sync = (lng: string) => {
      document.documentElement.lang = lng;
    };
    i18n.on("languageChanged", sync);
    return () => {
      i18n.off("languageChanged", sync);
    };
  }, []);
  return (
    <html lang={i18n.language}>
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        {/* [Origin handoff - import] When the server injects a data block at the start of <head>, synchronously
            write allowlisted keys to localStorage, remove the block, and strip the token query param. Must be the first <head> script
            so the prepaint scripts below and tab store init see the migrated values.
            Import overwrites (user was last on the old origin); no-op when absent.
            Allowlist and keys come from the shared @server module (single source of truth). */}
        <script dangerouslySetInnerHTML={{ __html: ORIGIN_RELAY_IMPORT_SCRIPT }} />
        {/* R1-1: Tauri shell (lib.rs) uses this flag to distinguish "app loaded" from "connection error page",
            deciding whether to redirect to the actual sidecar port. Must run inline in <head> as early as possible. */}
        <script dangerouslySetInnerHTML={{ __html: "window.__RIKKAHUB_APP__=1" }} />
        {/* [Prepaint - read] Group-A flicker fix: replay final CSS values saved by AppContent font/scale effect
            (search "rikkahub.prepaint.v1" in this file) so the first frame has the right root font size and
            font chain, eliminating startup flicker when the settings snapshot arrives and shifts rem layout.
            Pure replay with zero business logic; keep key/fields in sync with the writer.
            Both scale and fonts are written on <html> (body is not parsed yet, CSS vars inherit; effect overwrites body later).
            Must run inline in <head> before stylesheets so it executes before first paint.
            */}
        <script
          dangerouslySetInnerHTML={{
            __html:
              'try{var p=JSON.parse(localStorage.getItem("rikkahub.prepaint.v1"));if(p){var d=document.documentElement;if(typeof p.scale==="number"&&isFinite(p.scale)&&p.scale>0)d.style.setProperty("--rikkahub-ui-scale",String(p.scale));if(p.uiFont&&p.uiFont!=="inherit")d.style.setProperty("--rikkahub-ui-font",p.uiFont);if(p.chatFont&&p.chatFont!=="inherit")d.style.setProperty("--rikkahub-chat-font",p.chatFont)}}catch(e){}',
          }}
        />
        {/* [Prepaint - read] Dark mode: replay last mode from ThemeProvider applyMode (same key)
            to apply .dark on <html> before first paint, preventing white flash on cold start.
            Missing key (first run) leaves default light, matching <ThemeProvider defaultTheme="light">. */}
        <script
          dangerouslySetInnerHTML={{
            __html:
              'try{if(localStorage.getItem("rikkahub.prepaint.theme.v1")==="dark")document.documentElement.classList.add("dark")}catch(e){}',
          }}
        />
        {/* Critical CSS for startup splash: HydrateFallback (bottom of file) is prerendered into index.html
            before JS loads, so inline self-contained styles here (colors from app.css default theme
            --background/--foreground/--muted-foreground) to avoid a blank screen before app.css is ready.
            React Router replaces it automatically after hydration.
            Layout: centered brand row (Logo + app name) with loading dots below; translateY(-6%) for optical centering.
            Alignment: HydrateFallback crops logo viewBox to ink bounds (getBBox + stroke margin);
            at system-ui 650 weight "RikkaHub" ink height is ~0.82em, so font-size = logoHeight/0.82.
            Use px everywhere (rem would jump once root font-size scaling loads) and system font stack.
            */}
            
            
            
        <style
          dangerouslySetInnerHTML={{
            __html: [
              "#rikkahub-splash{position:fixed;inset:0;z-index:9999;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:44px;background:oklch(.992 .002 240);color:oklch(.18 .005 240)}",
              ".dark #rikkahub-splash{background:oklch(.12 .006 240);color:oklch(.93 .006 240)}",
              "#rikkahub-splash .sp-brand{display:flex;align-items:center;gap:16px;transform:translateY(-6%)}",
              "#rikkahub-splash .sp-brand svg{width:38px;height:54px}",
              '#rikkahub-splash .sp-brand span{font:650 48px/1 system-ui,"Segoe UI",-apple-system,sans-serif;letter-spacing:-.02em}',
              "#rikkahub-splash .sp-dots{display:flex;gap:7px}",
              "#rikkahub-splash .sp-dots i{width:9px;height:9px;border-radius:9999px;background:oklch(.55 .01 240);animation:rikkahub-splash-bounce 1s infinite}",
              ".dark #rikkahub-splash .sp-dots i{background:oklch(.65 .01 240)}",
              "@keyframes rikkahub-splash-bounce{0%,100%{transform:translateY(-30%);animation-timing-function:cubic-bezier(.8,0,1,1)}50%{transform:none;animation-timing-function:cubic-bezier(0,0,.2,1)}}",
            ].join("\n"),
          }}
        />
        <Meta />
        <Links />
      </head>
      <body>
        {children}
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}

// Silent startup update check: queries GitHub once, shows the full download/install dialog
// only when a newer version exists. Errors and "already latest" are swallowed completely.
function SilentUpdateChecker() {
  const [update, setUpdate] = React.useState<UpdateInfo | null>(null);

  React.useEffect(() => {
    let cancelled = false;
    api
      .get<UpdateInfo>("update/check")
      .then((info) => {
        if (!cancelled && info.isNewer && !info.isSkipped) setUpdate(info);
      })
      .catch(() => {
        /* network error — silently ignore */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!update) return null;
  return <UpdateDialog info={update} open={true} onClose={() => setUpdate(null)} />;
}


function AppContent() {
  const [authQueryVersion, setAuthQueryVersion] = React.useState(0);
  React.useEffect(() => {
    void refreshWebAuthQueryToken().catch(() => {});
    const timer = window.setInterval(() => {
      void refreshWebAuthQueryToken().catch(() => {});
    }, 60_000);
    return () => window.clearInterval(timer);
  }, []);
  React.useEffect(() => onWebAuthQuery(() => setAuthQueryVersion((version) => version + 1)), []);
  // Usage activity beacon (Topic 6): report activity only while window is visible and focused
  // so heartbeats count active usage time. See services/usage-activity.ts.
  React.useEffect(() => {
    startUsageActivityBeacon();
  }, []);
  // Preload KaTeX fonts during startup idle time to avoid on-demand font loading and list reflow
  // on the critical path when opening a conversation with math formulas.
  
  React.useEffect(() => {
    if (typeof document === "undefined" || !document.fonts?.load) return;
    const warm = () => {
      void document.fonts.load('400 16px "KaTeX_Main"');
      void document.fonts.load('italic 400 16px "KaTeX_Math"');
      // D9: also preload Size1/3/4 (delimiters/large operators) and AMS (blackboard bold/symbols)
      // to prevent reflow on first mathbb or nested delimiter; tiny local woff2 files.
      
      void document.fonts.load('400 16px "KaTeX_Size1"');
      void document.fonts.load('400 16px "KaTeX_Size2"');
      void document.fonts.load('400 16px "KaTeX_Size3"');
      void document.fonts.load('400 16px "KaTeX_Size4"');
      void document.fonts.load('400 16px "KaTeX_AMS"');
    };
    if (typeof window.requestIdleCallback === "function") {
      const h = window.requestIdleCallback(warm, { timeout: 3000 });
      return () => window.cancelIdleCallback(h);
    }
    const t = window.setTimeout(warm, 1000);
    return () => window.clearTimeout(t);
  }, []);
  useSettingsSubscription();
  useMemorySubscription();
  useAppErrorsSubscription();
  useMcpHealthSubscription();
  // Domain 4-1: desktop notification for pending approvals when window is hidden; amber dot shown in sidebar/tabs.
  useApprovalNotifications();
  useHotkeys();
  const displaySetting = useSettingsStore((state) => state.settings?.displaySetting);
  React.useEffect(() => {
    if (typeof document === "undefined") return;
    // Separate Latin/CJK font config: CJK font applies via unicode-range override family (see lib/font-chain.ts,
    // @font-face injected by FontFaceInjector) placed first in the chain so CJK glyphs hit it while Latin falls through.
    // When no CJK font is set, falls back to the pure Latin chain (backwards compatible).
    const uiEn = String(
      displaySetting?.uiFontFamilyCss ?? displaySetting?.uiFontFamily ?? "",
    ).trim();
    const chatEn = String(
      displaySetting?.chatFontFamilyCss ?? displaySetting?.chatFontFamily ?? "",
    ).trim();
    const uiCjk = String(displaySetting?.uiFontFamilyCjkCss ?? "").trim();
    const chatCjk = String(displaySetting?.chatFontFamilyCjkCss ?? "").trim();
    // Default (follow system) = var(--font-sans) (Inter Variable first, Noto Sans SC Variable fallback for CJK).
    // Putting CJK fonts first previously caused Latin glyphs to render with CJK metrics (G10).
    
    const uiFont = composeFontChain(
      uiEn || "var(--font-sans)",
      UI_CJK_OVERRIDE_FAMILY,
      Boolean(uiCjk),
    );
    // Chat font: inherits UI font chain when unset; use concrete chain value instead of "inherit"
    // because this variable is embedded inside --rikkahub-code-font where "inherit" would invalidate the stack.
    
    const chatFont = chatCjk
      ? composeFontChain(chatEn || uiFont, CHAT_CJK_OVERRIDE_FAMILY, true)
      : chatEn || uiFont;
    document.body.style.setProperty("--rikkahub-ui-font", uiFont);
    document.body.style.setProperty("--rikkahub-chat-font", chatFont);
    // UI font scale: written to <html> (documentElement) for app.css :root root font-size calculation.
    // null/unset removes the var so CSS falls back to 1 (16px browser default).
    const uiScale = Number(displaySetting?.uiFontSize);
    if (Number.isFinite(uiScale) && uiScale > 0 && uiScale !== 1) {
      document.documentElement.style.setProperty("--rikkahub-ui-scale", String(uiScale));
    } else {
      // Explicitly remove so returning from scaled to default restores 16px.
      document.documentElement.style.removeProperty("--rikkahub-ui-scale");
    }
    // [Prepaint - write] Persist final CSS values for the Layout <head> inline script
    // (search "rikkahub.prepaint.v1") to replay before next startup first paint. Skip until settings are ready.
    
    if (displaySetting !== undefined) {
      try {
        localStorage.setItem(
          "rikkahub.prepaint.v1",
          JSON.stringify({
            scale: Number.isFinite(uiScale) && uiScale > 0 && uiScale !== 1 ? uiScale : null,
            uiFont,
            chatFont,
          }),
        );
      } catch {
        /* Quota/private mode: missing prepaint cache simply falls back to default behavior */
      }
    }
  }, [
    displaySetting?.chatFontFamily,
    displaySetting?.chatFontFamilyCss,
    displaySetting?.uiFontFamily,
    displaySetting?.uiFontFamilyCss,
    displaySetting?.uiFontFamilyCjkCss,
    displaySetting?.chatFontFamilyCjkCss,
    displaySetting?.uiFontSize,
  ]);

  // Tauri's WebView2 swallows `window.open` and ignores `<a target="_blank">` by default —
  // links to external pages would do nothing. Intercept every left-click on an anchor that
  // points to a real http(s) URL and route it through the shell plugin, which opens the
  // system browser. This covers anchors anywhere in the tree (citations, markdown, sidebar
  // logo, About page rows…) without each component having to know about the desktop shell.
  React.useEffect(() => {
    if (typeof document === "undefined") return;
    const handler = (event: MouseEvent) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return;
      }
      const anchor = (event.target as Element | null)?.closest?.("a");
      if (!anchor) return;
      const href = anchor.getAttribute("href");
      if (!href || !/^https?:\/\//i.test(href)) return;
      event.preventDefault();
      void openExternal(href);
    };
    document.addEventListener("click", handler);
    return () => document.removeEventListener("click", handler);
  }, []);

  // 7-3: catch-all for unhandled promise rejections -> toast + local error center.
  // Individual actions already catch locally; this catches anything missed.
  // R6-4: ignore AbortError (normal cancellation on navigation/unmount);
  // deduplicate same message within 30s in reportLocalError.
  React.useEffect(() => {
    if (typeof window === "undefined") return;
    const handler = (event: PromiseRejectionEvent) => {
      const reason: unknown = event.reason;
      if (reason instanceof Error && reason.name === "AbortError") return;
      const message = reason instanceof Error ? reason.message : String(reason);
      const isNewEntry = useAppErrorsStore.getState().reportLocalError({
        id: createId(),
        at: Date.now(),
        count: 1,
        severity: "error",
        domain: "internal",
        message,
      });
      if (isNewEntry) toast.error(message);
    };
    window.addEventListener("unhandledrejection", handler);
    return () => window.removeEventListener("unhandledrejection", handler);
  }, []);

  return (
    <ThemeProvider defaultTheme="light">
      {/* G7 global Tooltip config: 500ms open delay, 300ms skip delay for consecutive hovers.
          Sidebar's nested Provider (0ms) overrides locally. */}
      <TooltipProvider delayDuration={500} skipDelayDuration={300}>
      {/* Instant route transitions without animation (Topic 1 Group B): AnimatePresence mode='wait'
          passes through a blank frame perceived as flicker; instant React commit avoids intermediate frames. */}
          
          
      {authQueryVersion >= 0 ? <Outlet /> : null}
      {/* Mount SettingsDialog after Outlet and before GlobalConfirmDialog: z-50 portals stack in mount order,
          so confirm dialogs triggered inside settings appear above the settings modal. */}
      <SettingsDialog />
      {/* Titlebar overlay: settings modal backdrop (z-50) blurs the real titlebar; this overlay replicates
          the brand row and window controls sharply above it (see titlebar-overlay.tsx). Mounted after SettingsDialog. */}
          
      <TitleBarOverlay />
      <ExposedBanner />
      <WebAuthGate />
      <StartupGate />
      <FontFaceInjector />
      <Toaster position="top-center" />
      <GlobalConfirmDialog />
      <SilentUpdateChecker />
      </TooltipProvider>
    </ThemeProvider>
  );
}

export default function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <AppContent />
    </QueryClientProvider>
  );
}

// Startup splash: styled entirely by Layout <head> inline critical CSS (no app.css dependency)
// so it renders immediately from index.html parse before CSS/JS are ready.
// Logo uses currentColor and adapts to light/dark automatically.
// Keep pixel-identical with web-ui/public/splash.html (Tauri native splash shown before backend is ready;
// note splash.html uses prefers-color-scheme instead of .dark).

export function HydrateFallback() {
  return (
    <div id="rikkahub-splash">
      <div className="sp-brand">
        {/* viewBox cropped to ink bounds (getBBox x237 y89 w660 h956 + 10px stroke margin)
            so SVG box matches visible bounds for reliable flex/text alignment */}
        <Logo aria-hidden viewBox="227 79 680 976" />
        <span>Rikkahub AgentX</span>
      </div>
      <div className="sp-dots">
        {[0, 1, 2].map((i) => (
          <i key={i} style={{ animationDelay: `${i * 0.15}s` }} />
        ))}
      </div>
    </div>
  );
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  let message = "Oops!";
  let details = "An unexpected error occurred.";
  let stack: string | undefined;

  if (isRouteErrorResponse(error)) {
    message = error.status === 404 ? "404" : "Error";
    details =
      error.status === 404 ? "The requested page could not be found." : error.statusText || details;
  } else if (import.meta.env.DEV && error && error instanceof Error) {
    details = error.message;
    stack = error.stack;
  }

  return (
    <main className="flex items-center justify-center min-h-screen bg-background p-4">
      <div className="max-w-md w-full space-y-6 text-center">
        <div className="space-y-3">
          <h1 className="text-6xl font-bold text-primary">{message}</h1>
          <p className="text-lg text-muted-foreground">{details}</p>
        </div>
        {stack && (
          <pre className="text-left text-xs bg-muted p-4 rounded-lg overflow-x-auto max-h-[400px] overflow-y-auto">
            <code className="text-muted-foreground">{stack}</code>
          </pre>
        )}
        <button
          onClick={() => (window.location.href = "/")}
          className="inline-flex items-center justify-center px-6 py-2.5 text-sm font-medium text-primary-foreground bg-primary rounded-md hover:bg-primary/90 transition-colors"
        >
          Back to Home
        </button>
      </div>
    </main>
  );
}
