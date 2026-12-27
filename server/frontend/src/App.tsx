import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useQuery } from "@tanstack/react-query";

import { fetchStatus } from "@/api/client";
import { installFireTvDpadFocus } from "@/lib/fire-tv-dpad";
import { Toaster } from "@/components/ui/sonner";
import { Wordmark } from "@/components/Wordmark";
import { AppHeader, BottomTabBar } from "@/components/AppHeader";
import { AuthProvider, useAuth } from "@/features/auth/AuthProvider";
import { PasskeySettings } from "@/features/auth/PasskeySettings";
import { PasswordSettings } from "@/features/auth/PasswordSettings";
import { useLibraryPosterNavigation } from "@/features/library/use-library-poster-navigation";
import { DiscoverPage } from "@/pages/DiscoverPage";
import { IndexersPage } from "@/pages/IndexersPage";
import { LibraryPage } from "@/pages/LibraryPage";
import { LoginPage } from "@/pages/LoginPage";
import { MoviePage } from "@/pages/MoviePage";
import { PairPage } from "@/pages/PairPage";
import { DeviceSignInPage, useDeviceSignIn } from "@/pages/DeviceSignInPage";
import { GetChurnPage, useGetChurn } from "@/pages/GetChurnPage";
import { PeoplePage } from "@/pages/PeoplePage";
import { PersonPage } from "@/pages/PersonPage";
import { LearnPage } from "@/pages/LearnPage";
import { DirectorsPage } from "@/pages/DirectorsPage";
import { GuidePage } from "@/pages/GuidePage";
import { GuidesPage } from "@/pages/GuidesPage";
import { StoryPage } from "@/pages/StoryPage";
import { RecommendationsPage } from "@/pages/RecommendationsPage";
import { PlayPage } from "@/pages/PlayPage";
import { SearchPage } from "@/pages/SearchPage";
import { ServicesPage } from "@/pages/ServicesPage";
import { SettingsPage } from "@/pages/SettingsPage";
import { ShowPage } from "@/pages/ShowPage";
import { dismissSplash } from "@/lib/splash";
import { useAppShortcuts } from "@/hooks/use-app-shortcuts";
import { rememberLibraryView, type LibraryView } from "@/hooks/use-hash-route";

export default function App() {
  useEffect(() => installFireTvDpadFocus(), []);
  return (
    <>
      <AuthProvider>
        <AppShell />
      </AuthProvider>
      <Toaster theme="dark" richColors />
    </>
  );
}

function AppShell() {
  const { session, isLoading } = useAuth();
  const [showPasskeys, setShowPasskeys] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const authenticated = session?.authenticated === true && !!session.user;
  const deviceSignIn = useDeviceSignIn();
  const getChurn = useGetChurn();

  useEffect(() => {
    if (!isLoading) dismissSplash();
  }, [isLoading]);

  useEffect(() => {
    if (!authenticated) {
      setShowPasskeys(false);
      setShowPassword(false);
    }
  }, [authenticated]);

  if (isLoading) {
    return <AppLoading />;
  }
  // An app's own sign-in sheet: shown signed in or not, without the dashboard.
  if (deviceSignIn) {
    return <DeviceSignInPage {...deviceSignIn} />;
  }
  // From the QR code on Churn's Mac app, before anyone signs in here.
  if (getChurn) {
    return <GetChurnPage {...getChurn} />;
  }
  if (!authenticated) {
    return <LoginPage />;
  }
  return (
    <>
      <Dashboard
        onManagePasskeys={() => setShowPasskeys(true)}
        onChangePassword={() => setShowPassword(true)}
      />
      {showPasskeys ? <PasskeySettings onClose={() => setShowPasskeys(false)} /> : null}
      {showPassword ? <PasswordSettings onClose={() => setShowPassword(false)} /> : null}
    </>
  );
}

function Dashboard({ onManagePasskeys, onChangePassword }: {
  onManagePasskeys: () => void;
  onChangePassword: () => void;
}) {
  const { route, poster, keepLibrary, main, onLibraryClick } = useLibraryPosterNavigation();
  const { session, signedIn } = useAuth();
  const isAdmin = session?.authenticated === true && session.user.isAdmin;
  useAppShortcuts(route);
  // The library stays mounted behind a title page; keep the view it was on so
  // going back returns to it.
  const libraryView = useRef<LibraryView>("home");
  if (route.page === "library") {
    libraryView.current = route.view ?? "home";
    rememberLibraryView(libraryView.current);
  }

  useEffect(() => {
    if ((route.page === "people" || route.page === "settings" || route.page === "indexers") && !isAdmin) {
      window.location.hash = "#/services";
    }
  }, [route.page, isAdmin]);
  const statusQuery = useQuery({
    queryKey: ["status"],
    queryFn: fetchStatus,
    refetchInterval: 30_000,
  });

  usePageArrival(main, route.page, Boolean(poster));

  const jellyfinUrl = useMemo(
    () => statusQuery.data?.services.find((service) => service.id === "jellyfin")?.url,
    [statusQuery.data],
  );

  return (
    <div className={`app-frame flex min-h-dvh w-full flex-col${signedIn ? " motion-signin-arrive" : ""}`}>
      <AppHeader
        route={route}
        onManagePasskeys={onManagePasskeys}
        onChangePassword={onChangePassword}
      />
      <main ref={main} tabIndex={-1} data-title-from-library={poster ? "" : undefined} className={`app-main mx-auto flex w-full max-w-content flex-1 flex-col gap-8 px-4 py-6 sm:px-6 sm:pb-6 lg:px-10${route.page === "play" ? "" : " pb-[calc(5rem+env(safe-area-inset-bottom))]"}`}>
        {route.page === "services" ? (
          <ServicesPage
            status={statusQuery.data}
            loading={statusQuery.isLoading}
            error={statusQuery.error}
          />
        ) : null}
        {keepLibrary ? (
          <div hidden={route.page !== "library"} onClick={onLibraryClick}>
            <LibraryPage jellyfinUrl={jellyfinUrl} view={libraryView.current} />
          </div>
        ) : null}
        {route.page === "show" ? (
          <ShowPage
            key={`${route.source}:${route.id}`}
            source={route.source}
            id={route.id}
            season={route.season}
            pendingPosterUrl={poster?.imageUrl}
          />
        ) : null}
        {route.page === "movie" ? (
          <MoviePage key={`${route.source}:${route.id}`} source={route.source} id={route.id} pendingPosterUrl={poster?.imageUrl} />
        ) : null}
        {route.page === "search" ? <SearchPage /> : null}
        {route.page === "discover" ? <DiscoverPage /> : null}
        {route.page === "people" && isAdmin ? <PeoplePage /> : null}
        {route.page === "recommendations" ? <RecommendationsPage /> : null}
        {route.page === "settings" && isAdmin ? <SettingsPage /> : null}
        {route.page === "person" ? <PersonPage key={route.id} id={route.id} /> : null}
        {route.page === "learn" ? <LearnPage subject={route.subject} /> : null}
        {route.page === "directors" ? <DirectorsPage /> : null}
        {route.page === "story" ? <StoryPage key={route.id} id={route.id} /> : null}
        {route.page === "guides" ? <GuidesPage /> : null}
        {route.page === "guide" ? <GuidePage key={route.id} id={route.id} /> : null}
        {route.page === "pair" ? <PairPage key={route.code ?? ""} code={route.code} /> : null}
        {route.page === "indexers" && isAdmin ? <IndexersPage /> : null}
        {route.page === "play" ? (
          <PlayPage
            key={route.id}
            id={route.id}
            from={route.from}
            restart={route.restart}
          />
        ) : null}
      </main>
      <BottomTabBar route={route} />
    </div>
  );
}

/**
 * Shown while the session loads. On a cold start the splash in index.html
 * covers it; this is the same picture at rest, for when the app has to look
 * again (after switching person, say).
 */
function AppLoading() {
  return (
    <div role="status" className="app-frame relative grid min-h-dvh w-full place-items-center overflow-hidden">
      <span className="sr-only">Loading Churn</span>
      <div
        aria-hidden="true"
        className="absolute size-[60vmax] rounded-full bg-[radial-gradient(closest-side,rgb(255_224_194/0.2),rgb(158_92_41/0.1)_45%,transparent_75%)] motion-safe:animate-pulse"
      />
      <Wordmark className="relative text-[clamp(3.5rem,11vw,6rem)]" />
    </div>
  );
}

/**
 * Moving between pages, the new one settles in from just below. Skipped when
 * a poster is flying into its title page (that has its own transition) and
 * on the first render.
 */
function usePageArrival(main: RefObject<HTMLElement | null>, page: string, posterTransition: boolean) {
  const previous = useRef(page);
  useEffect(() => {
    if (previous.current === page) return;
    previous.current = page;
    const element = main.current;
    if (!element || posterTransition || typeof element.animate !== "function") return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    element.animate(
      reduced
        ? [{ opacity: 0 }, { opacity: 1 }]
        : [{ opacity: 0, transform: "translateY(6px)" }, { opacity: 1, transform: "none" }],
      { duration: reduced ? 120 : 260, easing: "cubic-bezier(0.23, 1, 0.32, 1)" },
    );
  }, [main, page, posterTransition]);
}
