import {
  ActivityIcon,
  ChevronDownIcon,
  FingerprintIcon,
  HouseIcon,
  KeyRoundIcon,
  LogOutIcon,
  MonitorSmartphoneIcon,
  PackageIcon,
  RadarIcon,
  SearchIcon,
  SettingsIcon,
  SparklesIcon,
  UsersIcon,
  type LucideIcon,
} from "lucide-react";
import { useQuery } from "@tanstack/react-query";

import { fetchActivity } from "@/api/client";

import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useAuth } from "@/features/auth/AuthProvider";
import { usePasskeyAvailability } from "@/features/auth/passkeys";
import { ShareMeter } from "@/features/disk-share/ShareMeter";
import { libraryHash, type AppRoute } from "@/hooks/use-hash-route";
import { useSelectionUnderline } from "@/hooks/use-selection-underline";
import { cn } from "@/lib/utils";
import { Wordmark } from "@/components/Wordmark";

interface AppHeaderProps {
  route: AppRoute;
  onManagePasskeys: () => void;
  onChangePassword: () => void;
}

type NavPage = "home" | "on-its-way" | "search";

/** The apps' tabs: Home, On Its Way, and Find Something New. */
const NAV_ITEMS: readonly { page: NavPage; label: string; short: string; href: string; icon: LucideIcon }[] = [
  { page: "home", label: "Home", short: "Home", href: libraryHash(), icon: HouseIcon },
  { page: "on-its-way", label: "On Its Way", short: "On Its Way", href: libraryHash("on-its-way"), icon: PackageIcon },
  { page: "search", label: "Find Something New", short: "Find", href: "#/search", icon: SearchIcon },
];

/** Which tab a page belongs to; none for pages reached from the account menu. */
export function navPage(route: AppRoute): NavPage | undefined {
  switch (route.page) {
    case "library":
      return route.view === "on-its-way" ? "on-its-way" : "home";
    case "show":
    case "movie":
    case "play":
    case "person":
      return "home";
    case "discover":
    case "search":
    case "learn":
    case "story":
      return "search";
    default:
      return undefined;
  }
}

/** How many titles are downloading, for the On Its Way badge. */
function useOnItsWayCount(): number {
  // Shares the library's ["activity"] query and its polling.
  const { data } = useQuery({ queryKey: ["activity"], queryFn: fetchActivity });
  return data?.items.length ?? 0;
}

function CountBadge({ count, className }: { count: number; className?: string }) {
  if (count <= 0) return null;
  return (
    <span
      aria-label={`${count} downloading`}
      className={cn(
        "inline-flex min-w-4.5 items-center justify-center rounded-full bg-primary px-1 text-[0.6875rem] leading-4.5 font-semibold text-primary-foreground tabular-nums",
        className,
      )}
    >
      {count}
    </span>
  );
}

export function AppHeader({ route, onManagePasskeys, onChangePassword }: AppHeaderProps) {
  const { session, logout, isPending } = useAuth();
  const { available: passkeysAvailable } = usePasskeyAvailability();
  const activePage = navPage(route);
  const onItsWay = useOnItsWayCount();
  const { track, indicator, onClick } = useSelectionUnderline<HTMLElement>(activePage ?? "none");
  const user = session?.authenticated ? session.user : undefined;
  const isAdmin = user?.isAdmin === true;

  return (
    <header className="border-b">
      <div
        className="app-header-row mx-auto flex w-full max-w-content flex-wrap items-center gap-x-6 px-4 sm:px-6 lg:px-10"
        data-dpad-row=""
      >
        <a
          href={libraryHash()}
          aria-label="Churn, Home"
          className="fire-header-link churn-wordmark-link flex h-17 items-center"
        >
          <Wordmark className="text-[1.75rem] fire:text-xl" />
        </a>

        <nav
          ref={track}
          aria-label="Primary"
          className="relative hidden flex-wrap items-stretch gap-6 self-stretch sm:flex"
        >
          {NAV_ITEMS.map((item) => {
            const active = activePage === item.page;
            return (
              <a
                key={item.page}
                href={item.href}
                aria-current={active ? "page" : undefined}
                data-underline-active={active ? "" : undefined}
                data-dpad-library={item.page === "home" ? "" : undefined}
                onClick={(event) => onClick(event, !active)}
                className={cn(
                  "fire-header-link flex h-17 items-center border-b-2 px-1 text-sm font-medium transition-colors duration-200 fire:text-base",
                  active
                    ? "border-transparent text-foreground"
                    : "border-transparent text-muted-foreground hover:text-foreground",
                )}
              >
                {item.label}
                {item.page === "on-its-way" ? <CountBadge count={onItsWay} className="ml-1.5" /> : null}
              </a>
            );
          })}
          <span ref={indicator} hidden aria-hidden="true" className="motion-selection-underline" />
        </nav>

        {user ? (
          <div className="ml-auto flex items-center gap-2 py-2 fire:gap-2 fire:py-0">
            <div className="fire-compact-hide contents">
              <ShareMeter />
            </div>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" className="h-auto gap-2 py-1 pr-1.5 pl-1">
                  <Avatar size="sm">
                    <AvatarFallback>{initial(user.name)}</AvatarFallback>
                  </Avatar>
                  <span className="max-w-40 truncate">{user.name}</span>
                  <ChevronDownIcon className="text-muted-foreground" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-52 fire:w-56">
                <DropdownMenuLabel className="truncate">{user.name}</DropdownMenuLabel>
                <DropdownMenuSeparator />
                <DropdownMenuGroup>
                  <DropdownMenuItem asChild>
                    <a href="#/pair">
                      <MonitorSmartphoneIcon />
                      Pair a device
                    </a>
                  </DropdownMenuItem>
                  {passkeysAvailable ? (
                    <DropdownMenuItem onSelect={onManagePasskeys}>
                      <FingerprintIcon />
                      Passkeys
                    </DropdownMenuItem>
                  ) : null}
                  {session?.authenticated && session.kind === "profile" ? (
                    <DropdownMenuItem onSelect={onChangePassword}>
                      <KeyRoundIcon />
                      Change password
                    </DropdownMenuItem>
                  ) : null}
                  <DropdownMenuItem asChild>
                    <a href="#/recommendations">
                      <SparklesIcon />
                      Recommendations
                    </a>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <a href="#/services">
                      <ActivityIcon />
                      Status
                    </a>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={isPending}
                    onSelect={() => void logout()}
                  >
                    <LogOutIcon />
                    Switch person
                  </DropdownMenuItem>
                </DropdownMenuGroup>
                {isAdmin ? (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuGroup>
                      <DropdownMenuItem asChild>
                        <a href="#/people">
                          <UsersIcon />
                          People
                        </a>
                      </DropdownMenuItem>
                      <DropdownMenuItem asChild>
                        <a href="#/settings">
                          <SettingsIcon />
                          Settings
                        </a>
                      </DropdownMenuItem>
                      <DropdownMenuItem asChild>
                        <a href="#/indexers">
                          <RadarIcon />
                          Indexers
                        </a>
                      </DropdownMenuItem>
                    </DropdownMenuGroup>
                  </>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        ) : null}
      </div>
    </header>
  );
}

/**
 * On a phone-width window the tabs move to the bottom of the screen, as in the
 * iPhone app, where a thumb reaches them. Hidden from the sm breakpoint up,
 * where the header has room for them.
 */
export function BottomTabBar({ route }: { route: AppRoute }) {
  const activePage = navPage(route);
  const onItsWay = useOnItsWayCount();
  // The player has its own controls along the bottom.
  if (route.page === "play") return null;
  return (
    <nav
      aria-label="Tabs"
      className="churn-tab-bar fixed inset-x-0 bottom-0 z-40 border-t pb-[env(safe-area-inset-bottom)] sm:hidden"
    >
      <ul className="mx-auto grid max-w-md grid-cols-3">
        {NAV_ITEMS.map((item) => {
          const active = activePage === item.page;
          const Icon = item.icon;
          return (
            <li key={item.page}>
              <a
                href={item.href}
                aria-current={active ? "page" : undefined}
                aria-label={item.label}
                className={cn(
                  "flex h-14 flex-col items-center justify-center gap-0.5 text-[0.6875rem] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset",
                  active ? "text-primary" : "text-muted-foreground active:text-foreground",
                )}
              >
                <span className="relative">
                  <Icon aria-hidden className="size-5.5" />
                  {item.page === "on-its-way" ? (
                    <CountBadge count={onItsWay} className="absolute -top-1.5 left-3.5" />
                  ) : null}
                </span>
                {item.short}
              </a>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

function initial(name: string): string {
  return name.trim().charAt(0).toUpperCase() || "?";
}
