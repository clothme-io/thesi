"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { useAuth } from "@/context/AuthProvider";
import { CRM_ROUTES } from "@/lib/creator-crm/routes";
import { BrandWorkspaceSelector } from './BrandWorkspaceSelector';

type NavItem = {
  href: string;
  label: string;
  icon: NavIcon;
  match?: (path: string) => boolean;
};

type NavIcon =
  | "home"
  | "chart"
  | "link"
  | "crm"
  | "invoice"
  | "mail"
  | "marketplace"
  | "profile"
  | "settings"
  | "campaign"
  | "creators";

function SidebarIcon({ name }: { name: NavIcon }) {
  const paths: Record<NavIcon, React.ReactNode> = {
    home: <><path d="m3 10 9-7 9 7" /><path d="M5 9v11h14V9M9 20v-6h6v6" /></>,
    chart: <><path d="M4 20V12h4v8M10 20V4h4v16M16 20v-10h4v10" /><path d="M3 20h18" /></>,
    link: <><path d="M8 16 16 8M10 7h7v7" /><path d="M7 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" /></>,
    crm: <><circle cx="8" cy="8" r="3" /><circle cx="16" cy="16" r="3" /><path d="m10.5 10.5 3 3M16 5h4v4M4 15v5h5" /></>,
    invoice: <><path d="M6 3h12v18l-3-2-3 2-3-2-3 2V3Z" /><path d="M9 8h6M9 12h6M9 16h3" /></>,
    mail: <><rect x="3" y="5" width="18" height="14" rx="2" /><path d="m4 7 8 6 8-6" /></>,
    marketplace: <><path d="M4 10h16l-1 11H5L4 10ZM3 10l2-6h14l2 6" /><path d="M9 10v3a3 3 0 0 0 6 0v-3" /></>,
    profile: <><circle cx="12" cy="8" r="4" /><path d="M4 21a8 8 0 0 1 16 0" /></>,
    settings: <><path d="M10 3h4l.5 2.1 1.8.8 1.9-1.2 2.8 2.8-1.2 1.9.8 1.8L23 11v4l-2.1.5-.8 1.8 1.2 1.9-2.8 2.8-1.9-1.2-1.8.8L14 23h-4l-.5-2.1-1.8-.8-1.9 1.2L3 18.5l1.2-1.9-.8-1.8L1 14v-4l2.1-.5.8-1.8L2.7 5.8 5.5 3l1.9 1.2 1.8-.8L10 3Z" transform="translate(1 0) scale(.91)" /><circle cx="12" cy="12" r="3" /></>,
    campaign: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 9h18M8 4v16M11 13h6M11 16h4" /></>,
    creators: <><circle cx="9" cy="8" r="3" /><path d="M3 20v-2a6 6 0 0 1 12 0v2M16 5a3 3 0 0 1 0 6M18 14a5 5 0 0 1 3 5v1" /></>,
  };

  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {paths[name]}
    </svg>
  );
}

const CREATOR_NAV: NavItem[] = [
  { href: "/app/dashboard", label: "Dashboard", icon: "home" },
  ...(process.env.NEXT_PUBLIC_COMMISSION_EARNINGS_ENABLED === "true"
    ? [{ href: "/app/commission-earnings", label: "Commission earnings", icon: "chart" as const }]
    : []),
  ...(process.env.NEXT_PUBLIC_CREATOR_TRACKING_ENABLED === "true"
    ? [{ href: "/app/creator-links", label: "Creator links", icon: "link" as const }]
    : []),
  { href: CRM_ROUTES.brands, label: "CRM", icon: "crm", match: (path: string) => path.startsWith("/app/crm") },
  { href: CRM_ROUTES.invoices, label: "Invoices", icon: "invoice", match: (path: string) => path.startsWith("/app/tools/invoices") },
  { href: "/app/inbox", label: "Inbox", icon: "mail" },
  { href: "/app/marketplace", label: "Marketplace", icon: "marketplace" },
  { href: "/app/profile", label: "Profile", icon: "profile" },
  { href: "/app/settings", label: "Settings", icon: "settings" },
];

const BRAND_NAV: NavItem[] = [
  { href: "/app/dashboard", label: "Dashboard", icon: "home" },
  ...(process.env.NEXT_PUBLIC_COMMISSION_EARNINGS_ENABLED === "true"
    ? [{ href: "/app/commission-earnings", label: "Commission earnings", icon: "chart" as const }]
    : []),
  { href: "/app/campaigns", label: "Campaigns", icon: "campaign" },
  { href: "/app/creators", label: "Creators", icon: "creators", match: (path: string) => path.startsWith("/app/creators") },
  { href: "/app/marketplace", label: "Marketplace", icon: "marketplace" },
  { href: "/app/inbox", label: "Inbox", icon: "mail" },
  { href: "/app/profile", label: "Brand profile", icon: "profile" },
  { href: "/app/settings", label: "Settings", icon: "settings", match: (path: string) => path.startsWith("/app/settings") },
];

function isActive(pathname: string, href: string, match?: (path: string) => boolean) {
  if (match) return match(pathname);
  return pathname === href || pathname.startsWith(`${href}/`);
}

export function AppSidebar() {
  const pathname = usePathname();
  const router = useRouter();
  const { session, signOut, authenticatedRequest } = useAuth();
  const [collapsed, setCollapsed] = useState(false);

  useEffect(() => {
    let active = true;
    authenticatedRequest<{ compactSidebar: boolean }>("/api/settings")
      .then((settings) => {
        if (active && !window.matchMedia("(max-width: 900px)").matches) {
          setCollapsed(settings.compactSidebar);
        }
      })
      .catch(() => {
        // Keep the expanded default if settings are temporarily unavailable.
      });
    return () => {
      active = false;
    };
  }, [authenticatedRequest]);

  const nav = session?.user.role === "brand" ? BRAND_NAV : CREATOR_NAV;
  const closeMobileMenu = () => {
    if (window.matchMedia("(max-width: 900px)").matches) setCollapsed(true);
  };

  useEffect(() => {
    const mobile = window.matchMedia("(max-width: 900px)");
    const sync = () => {
      if (mobile.matches) setCollapsed(true);
    };
    sync();
    mobile.addEventListener("change", sync);
    return () => mobile.removeEventListener("change", sync);
  }, [pathname]);

  return (
    <>
      <button
        type="button"
        className="app-sidebar-open"
        aria-label="Open menu"
        hidden={!collapsed}
        onClick={() => setCollapsed(false)}
      >
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
          <path
            d="M4 7h16M4 12h16M4 17h16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
          />
        </svg>
      </button>
      {!collapsed && (
        <button
          type="button"
          className="app-sidebar-backdrop"
          aria-label="Close menu"
          onClick={() => setCollapsed(true)}
        />
      )}
      <aside className={`app-sidebar ${collapsed ? "app-sidebar--collapsed" : ""}`}>
      <div className="app-sidebar-header">
        <img src="/clothme-logo.png" alt="" className="app-sidebar-logo" aria-hidden="true" />
        {!collapsed && (
          <div className="app-sidebar-user">
            <strong>Thesi</strong>
            <span>{session?.user.email}</span>
          </div>
        )}
        <button
          type="button"
          className="app-sidebar-toggle"
          aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          aria-expanded={!collapsed}
          onClick={() => setCollapsed((v) => !v)}
        >
          {collapsed ? "→" : "←"}
        </button>
      </div>

      {!collapsed && <BrandWorkspaceSelector />}
      <nav className="app-sidebar-nav" aria-label="Main">
        {nav.map((item) => (
          <Link
            key={item.href}
            href={item.href}
            className={`app-sidebar-link ${isActive(pathname, item.href, item.match) ? "app-sidebar-link--active" : ""}`}
            title={collapsed ? item.label : undefined}
            onClick={closeMobileMenu}
          >
            <span className="app-sidebar-icon" aria-hidden="true">
              <SidebarIcon name={item.icon} />
            </span>
            {!collapsed && <span>{item.label}</span>}
          </Link>
        ))}
      </nav>

      <div className="app-sidebar-footer">
        <button
          type="button"
          className="app-sidebar-signout"
          onClick={() => {
            signOut();
            router.push("/sign-in");
          }}
        >
          Sign out
        </button>
      </div>
    </aside>
    </>
  );
}
