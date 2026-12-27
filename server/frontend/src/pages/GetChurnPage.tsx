import { useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";

import { fetchMeta } from "@/api/client";
import { Button } from "@/components/ui/button";
import { Wordmark } from "@/components/Wordmark";

/**
 * `#/get?pass=…`: where the QR code on Churn's Mac app leads. The pass stays in
 * the fragment, which browsers never send to the server. A link sent to
 * somebody says who it is `for`.
 */
export function parseGetChurn(hash: string): { pass: string; name: string } | null {
  const [path, search = ""] = hash.replace(/^#\/?/, "").split("?");
  if (path !== "get") return null;
  const query = new URLSearchParams(search);
  return { pass: query.get("pass")?.trim() ?? "", name: query.get("for")?.trim().slice(0, 32) ?? "" };
}

/** Opens the app at this Churn, signed in with the pass. */
export function connectLink(origin: string, pass: string): string {
  return `churn://connect?${new URLSearchParams({ server: origin, ...(pass ? { pass } : {}) })}`;
}

export type AppleScreen = "iPhone" | "iPad";

/** An iPad says it's a Mac, but a Mac has no touch screen. */
export function appleScreen(userAgent: string, touchPoints: number): AppleScreen | null {
  if (/iPhone|iPod/.test(userAgent)) return "iPhone";
  if (/iPad/.test(userAgent) || (/Macintosh/.test(userAgent) && touchPoints > 1)) return "iPad";
  return null;
}

function subscribeToHash(onChange: () => void) {
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
}

export function useGetChurn(): { pass: string; name: string } | null {
  return parseGetChurn(useSyncExternalStore(subscribeToHash, () => window.location.hash));
}

/** Two taps: get the app, then open it, signed in. */
export function GetChurnPage({ pass, name }: { pass: string; name: string }) {
  const screen = appleScreen(navigator.userAgent, navigator.maxTouchPoints);
  const meta = useQuery({ queryKey: ["meta"], queryFn: fetchMeta, staleTime: Infinity });
  const appLink = meta.data?.appLink;

  return (
    <main className="flex min-h-dvh items-center justify-center px-6 py-10">
      <div className="flex w-full max-w-sm flex-col gap-8">
        <h1 className="text-center">
          <Wordmark className="text-5xl" />
        </h1>
        {name ? (
          <p className="text-center text-lg">
            {screen
              ? `${name}, there's a cinema at home for you.`
              : `${name}, open this link on your iPhone or iPad while you're at home.`}
          </p>
        ) : null}
        {screen ? (
          <ol className="flex flex-col gap-7">
            {appLink ? (
              <Step title="Get the app">
                <p className="text-sm text-muted-foreground">
                  It comes through TestFlight, Apple's app for early versions. Get TestFlight first if you're asked to.
                </p>
                <Button asChild size="lg" className="w-full">
                  <a href={appLink} target="_blank" rel="noreferrer">Get Churn</a>
                </Button>
              </Step>
            ) : null}
            <Step title={appLink ? "Come back here and open it" : "Open the app"}>
              <p className="text-sm text-muted-foreground">
                {pass ? "You'll be signed in. There's nothing to type." : `Churn will find your Mac from this ${screen}.`}
              </p>
              <Button asChild size="lg" variant={appLink ? "outline" : "default"} className="w-full">
                <a href={connectLink(window.location.origin, pass)}>Open Churn</a>
              </Button>
            </Step>
          </ol>
        ) : (
          <p className="text-center text-sm text-muted-foreground">
            Churn's app is for iPhone, iPad and Apple TV. Here, it works in the browser.
          </p>
        )}
        {screen && appLink ? (
          <p className="text-sm text-muted-foreground">
            For Apple TV, get TestFlight there with the same Apple Account. Churn will be waiting in it.
          </p>
        ) : null}
        <a className="text-center text-sm text-muted-foreground underline-offset-4 hover:underline" href="#/">
          Use Churn in the browser
        </a>
        <details className="text-sm text-muted-foreground">
          <summary className="cursor-pointer text-center underline-offset-4 hover:underline">How to remove Churn</summary>
          <div className="mt-4 flex flex-col gap-3">
            <p>
              On an iPhone, iPad or Apple TV, delete it like any other app. That changes nothing for anyone else.
            </p>
            <p>
              On the Mac that shares your films, choose Uninstall Churn… from the Churn menu. Your films stay where they
              are. Everyone's sign-ins and places in what they're watching are deleted, and other screens can't watch
              from that Mac any more.
            </p>
            <p>If you only move that Mac's app to the Trash, its data stays on the Mac.</p>
          </div>
        </details>
      </div>
    </main>
  );
}

function Step({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <li className="flex flex-col gap-3">
      <h2 className="text-lg font-medium">{title}</h2>
      {children}
    </li>
  );
}
