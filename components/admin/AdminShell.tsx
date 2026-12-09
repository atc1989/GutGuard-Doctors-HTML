"use client";

import React, { createContext, useCallback, useContext, useEffect, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  ChevronsLeft,
  ChevronsRight,
  ExternalLink,
  Gift,
  KeyRound,
  LayoutGrid,
  ListOrdered,
  LoaderCircle,
  LogOut,
  Mail,
  Menu,
  MessageSquare,
  MessageSquareQuote,
  Package,
  QrCode,
  Repeat,
  Send,
  ShoppingBag,
  Stethoscope,
  Store,
  Tag,
  Wallet,
  type LucideIcon,
} from "lucide-react";
import AdminLogin from "@/components/admin/AdminLogin";
import AdminPageHeader from "@/components/admin/AdminPageHeader";
import { Badge } from "@/components/admin/ui/badge";
import { Button } from "@/components/admin/ui/button";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/admin/ui/sheet";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/admin/ui/tooltip";
import { adminLogout, checkAdminSession, type AdminSessionInfo } from "@/lib/api";
import { isSandboxShop } from "@/lib/supabase";
import { cn } from "@/lib/utils";

// Module = the nav slug after /admin/ (the server checks the same keys). The dashboard is open to all.
const moduleOf = (path: string) => path.split("/")[2] || null;

const AdminAccessContext = createContext<AdminSessionInfo | null>(null);

/** What the logged-in admin may open. The API routes enforce this; the UI only hides what would fail. */
export function useAdminAccess() {
  const access = useContext(AdminAccessContext);
  return {
    owner: Boolean(access?.owner),
    can: (slug: string) => Boolean(access && (access.owner || access.modules.includes(slug))),
  };
}

type NavItem = { href: string; label: string; icon: LucideIcon };
type NavGroup = { title: string | null; items: NavItem[] };

export const NAV_GROUPS: NavGroup[] = [
  { title: null, items: [{ href: "/admin", label: "Dashboard", icon: LayoutGrid }] },
  {
    title: "Commerce",
    items: [
      { href: "/admin/orders", label: "Orders", icon: ShoppingBag },
      { href: "/admin/products", label: "Products", icon: Package },
      { href: "/admin/plans", label: "Plans", icon: Repeat },
      { href: "/admin/promos", label: "Promotions", icon: Tag },
      { href: "/admin/referred-shops", label: "Referred clinics", icon: Store },
    ],
  },
  {
    title: "Partners",
    items: [
      { href: "/admin/doctors", label: "Doctor partners", icon: Stethoscope },
      { href: "/admin/codes", label: "Partner codes", icon: QrCode },
      { href: "/admin/withdrawals", label: "Withdrawals", icon: Wallet },
      { href: "/admin/referral-email", label: "Referral email", icon: Mail },
    ],
  },
  {
    title: "Marketing",
    items: [
      { href: "/admin/wheel", label: "Wheel prizes", icon: Gift },
      { href: "/admin/newsletter", label: "Newsletter", icon: Send },
      { href: "/admin/sms", label: "SMS blast", icon: MessageSquare },
      { href: "/admin/sequence", label: "Email sequence", icon: ListOrdered },
    ],
  },
  {
    title: "Content",
    items: [{ href: "/admin/testimonials", label: "Testimonials", icon: MessageSquareQuote }],
  },
  {
    // "staff" is never a staff module, so canOpen shows this to the super admin only.
    title: "Settings",
    items: [{ href: "/admin/staff", label: "Staff Accounts", icon: KeyRound }],
  },
];

const SIDEBAR_KEY = "gg-admin-sidebar";

const navItemClass =
  "flex h-8 items-center gap-2.5 rounded-lg border border-transparent px-2.5 text-sm text-muted-foreground hover:bg-black/[0.03] hover:text-foreground";

export default function AdminShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [isChecking, setIsChecking] = useState(true);
  const [access, setAccess] = useState<AdminSessionInfo | null>(null);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  // Desktop sidebar collapsed to icons; remembered in this browser. (The server render is only the
  // session spinner, so reading localStorage here can't cause a hydration mismatch.)
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return typeof window !== "undefined" && localStorage.getItem(SIDEBAR_KEY) === "collapsed";
    } catch {
      return false;
    }
  });
  const toggleCollapsed = () =>
    setCollapsed((current) => {
      try {
        localStorage.setItem(SIDEBAR_KEY, current ? "expanded" : "collapsed");
      } catch {
        // Private mode or blocked storage: the toggle still works for this visit.
      }
      return !current;
    });

  const checkAuth = useCallback(async () => {
    try {
      setAccess(await checkAdminSession());
    } catch {
      setAccess(null);
    } finally {
      setIsChecking(false);
    }
  }, []);

  useEffect(() => {
    checkAuth();
  }, [checkAuth]);

  // Focus outlines show only while navigating by keyboard (see focus-field / focus-ring in admin.css).
  useEffect(() => {
    const root = document.documentElement;
    const NAV_KEYS = new Set(["Tab", "Enter", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);
    const onKey = (event: KeyboardEvent) => {
      if (NAV_KEYS.has(event.key)) root.dataset.focusSource = "keyboard";
    };
    const onPointer = () => delete root.dataset.focusSource;
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onPointer, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onPointer, true);
    };
  }, []);

  // Close mobile drawer on route change
  useEffect(() => {
    setMobileMenuOpen(false);
  }, [pathname]);

  const handleSignedIn = async () => {
    await checkAuth();
    router.refresh();
  };

  const handleLogout = async () => {
    try {
      await adminLogout();
    } finally {
      setAccess(null);
      router.push("/admin");
      router.refresh();
    }
  };

  const canOpen = (href: string) => {
    const slug = moduleOf(href);
    return !slug || Boolean(access?.owner || access?.modules.includes(slug));
  };
  const navGroups = NAV_GROUPS.map((group) => ({ ...group, items: group.items.filter((item) => canOpen(item.href)) })).filter(
    (group) => group.items.length > 0,
  );

  const isActive = (href: string) => {
    if (href === "/admin") return pathname === "/admin";
    return pathname.startsWith(href);
  };
  const currentLabel = NAV_GROUPS.flatMap((group) => group.items).find((item) => isActive(item.href))?.label ?? "Dashboard";

  if (isChecking) {
    return (
      <div className="grid min-h-dvh place-items-center bg-chrome font-sans text-muted-foreground">
        <LoaderCircle className="size-5 animate-spin" strokeWidth={1.5} aria-hidden="true" />
        <span className="sr-only">Checking your session</span>
      </div>
    );
  }

  if (!access) return <AdminLogin onSignedIn={handleSignedIn} />;

  const displayName = access.owner ? "Owner" : access.name;
  // `narrow` = the collapsed desktop strip: icons only, names in tooltips. The phone drawer is always full.
  const renderSidebar = (narrow: boolean, onToggle?: () => void) => {
    const itemClass = cn(navItemClass, narrow && "w-10 justify-center gap-0 px-0");
    return (
      <>
        <div className={cn("flex h-14 shrink-0 items-center border-b border-border", narrow ? "justify-center px-2" : "px-4")}>
          {!narrow && (
            <Link href="/admin" className="flex min-w-0 items-center gap-2">
              <Image src="/gutguard-logo.png" alt="" width={18} height={22} priority />
              <span className="truncate text-[15px] font-medium tracking-[-0.01em] text-foreground">GutGuard</span>
            </Link>
          )}
          {onToggle && (
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={onToggle}
              aria-label={narrow ? "Expand sidebar" : "Collapse sidebar"}
              title={narrow ? "Expand sidebar" : "Collapse sidebar"}
              className={cn("text-muted-foreground", !narrow && "ml-auto")}
            >
              {narrow ? <ChevronsRight strokeWidth={1.5} /> : <ChevronsLeft strokeWidth={1.5} />}
            </Button>
          )}
        </div>

        <nav
          className={cn("flex flex-1 flex-col gap-6 overflow-x-hidden overflow-y-auto py-4 [scrollbar-width:thin]", narrow ? "items-center px-2" : "px-4")}
          aria-label="Admin"
        >
          {navGroups.map((group) => (
            <div key={group.title ?? "home"} className="flex flex-col gap-1">
              {/* Dropped when narrow: the nav's gap still keeps the groups apart, and the text's
                  width would push the icons off-centre. */}
              {group.title && !narrow && (
                <p className="px-2.5 pb-1 text-[11px] whitespace-nowrap uppercase tracking-[0.08em] text-subtle-foreground">{group.title}</p>
              )}
              {group.items.map(({ href, label, icon: Icon }) => {
                const active = isActive(href);
                return (
                  <NavTip key={href} show={narrow} label={label}>
                    <Link
                      href={href}
                      aria-current={active ? "page" : undefined}
                      className={cn(itemClass, "focus-ring", active && "border-border bg-background text-foreground shadow-lift hover:bg-background")}
                    >
                      <Icon className="size-4 shrink-0" strokeWidth={1.5} aria-hidden="true" />
                      <span className={cn("truncate", narrow && "sr-only")}>{label}</span>
                    </Link>
                  </NavTip>
                );
              })}
            </div>
          ))}
        </nav>

        <div className={cn("flex flex-col gap-3 border-t border-border py-4", narrow ? "items-center px-2" : "px-4")}>
          <NavTip show={narrow} label="Live shop">
            <a href="/shop" target="_blank" rel="noopener noreferrer" className={cn(itemClass, "focus-ring")}>
              <ExternalLink className="size-4 shrink-0" strokeWidth={1.5} aria-hidden="true" />
              <span className={cn("truncate", narrow && "sr-only")}>Live shop</span>
            </a>
          </NavTip>
          {narrow ? (
            <NavTip show label="Sign out">
              <Button variant="ghost" size="icon-sm" onClick={handleLogout} aria-label="Sign out" className="text-muted-foreground">
                <LogOut strokeWidth={1.5} />
              </Button>
            </NavTip>
          ) : (
            <div className="flex items-center gap-2.5 pl-2.5">
              <span className="grid size-7 shrink-0 place-items-center rounded-full bg-muted text-[11px] uppercase text-muted-foreground">
                {displayName.slice(0, 2)}
              </span>
              <div className="min-w-0 flex-1 leading-tight">
                <p className="truncate text-[13px] text-foreground">{displayName}</p>
                <p className="truncate text-xs text-muted-foreground">
                  {access.owner ? "All sections" : `${access.modules.length} section${access.modules.length === 1 ? "" : "s"}`}
                </p>
              </div>
              <Button variant="ghost" size="icon-sm" onClick={handleLogout} aria-label="Sign out" title="Sign out" className="text-muted-foreground">
                <LogOut strokeWidth={1.5} />
              </Button>
            </div>
          )}
        </div>
      </>
    );
  };

  return (
    <TooltipProvider delayDuration={300}>
    <div className="flex h-dvh bg-background font-sans text-foreground antialiased">
      <aside
        className={cn(
          "hidden shrink-0 flex-col overflow-hidden border-r border-border bg-chrome transition-[width] duration-200 ease-out md:flex",
          collapsed ? "w-14" : "w-60",
        )}
      >
        {renderSidebar(collapsed, toggleCollapsed)}
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-border bg-chrome px-4 sm:px-6">
          <div className="flex items-center gap-2">
            <Sheet open={mobileMenuOpen} onOpenChange={setMobileMenuOpen}>
              <SheetTrigger asChild>
                <Button variant="ghost" size="icon-sm" className="-ml-1.5 md:hidden" aria-label="Open menu">
                  <Menu strokeWidth={1.5} />
                </Button>
              </SheetTrigger>
              <SheetContent side="left" showCloseButton={false} className="w-60 gap-0 bg-chrome p-0 font-sans sm:max-w-60">
                <SheetTitle className="sr-only">Admin menu</SheetTitle>
                {renderSidebar(false)}
              </SheetContent>
            </Sheet>
            <h1 className="m-0 max-w-none font-sans text-base font-medium leading-6 tracking-normal text-foreground">{currentLabel}</h1>
          </div>
          {isSandboxShop && <Badge>Sandbox</Badge>}
        </header>

        {/* admin-crm-main stays: un-restyled pages still size themselves with ".admin-crm-main …" rules. */}
        <main className="admin-crm-main min-w-0 flex-1 overflow-y-auto bg-background">
          <AdminAccessContext.Provider value={access}>
            {canOpen(pathname) ? (
              children
            ) : (
              <AdminPageHeader
                kicker="No access"
                title="This section isn't on your login"
                description="Ask the owner to add it to your access."
              />
            )}
          </AdminAccessContext.Provider>
        </main>
      </div>
    </div>
    </TooltipProvider>
  );
}

/** Shows `label` beside the element on hover/focus, only while the sidebar is collapsed. */
function NavTip({ show, label, children }: { show: boolean; label: string; children: React.ReactElement }) {
  if (!show) return children;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="right" sideOffset={8} className="font-sans">
        {label}
      </TooltipContent>
    </Tooltip>
  );
}
