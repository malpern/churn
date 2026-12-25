import { expect, test, type Page } from "@playwright/test";

/**
 * The dashboard's main flows, rendered, at a desktop and a phone width. Demo
 * mode (demo/demo-api.ts) answers every request; each test has its own page.
 */

const desktop = (page: Page) => (page.viewportSize()?.width ?? 0) >= 1024;

test.describe("navigation", () => {
  test("desktop has its tabs in the header, the phone at the bottom", async ({ page }) => {
    await page.goto("/#/library");
    const header = page.getByRole("navigation", { name: "Primary" });
    const tabBar = page.getByRole("navigation", { name: "Tabs" });
    if (desktop(page)) {
      await expect(header.getByRole("link", { name: "Home" })).toBeVisible();
      await expect(header.getByRole("link", { name: /On Its Way/ })).toBeVisible();
      await expect(header.getByRole("link", { name: "Find Something New" })).toBeVisible();
      await expect(tabBar).toBeHidden();
    } else {
      await expect(header).toBeHidden();
      await expect(tabBar.getByRole("link", { name: "Home" })).toHaveAttribute("aria-current", "page");
      await expect(tabBar.getByRole("link", { name: "On Its Way" })).toBeVisible();
      await expect(tabBar.getByRole("link", { name: "Find Something New" })).toBeVisible();
    }
  });

  test("Fire TV can move from a title back to the custom Home tab", async ({ page }) => {
    await page.setViewportSize({ width: desktop(page) ? 1280 : 960, height: 720 });
    await page.goto("/?display=fire#/library/show/jellyfin/s0");
    await expect(page.locator("html")).toHaveAttribute("data-fire-tv", "");
    const back = page.locator("[data-dpad-title-back]").filter({ visible: true });
    const home = page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Home" });
    await expect(back).toBeVisible();
    await back.focus();
    await page.keyboard.press("ArrowUp");
    await expect(home).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(back).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { name: "Movies" })).toBeVisible();
  });

  test("On Its Way shows how many are downloading", async ({ page }) => {
    await page.goto("/#/library");
    await expect(page.getByLabel("2 downloading").filter({ visible: true })).toHaveCount(1);
  });

  test("the end of a page stays clear of the phone's tab bar", async ({ page }) => {
    test.skip(desktop(page), "phone only");
    await page.goto("/#/library/show/jellyfin/s0");
    await expect(page.getByRole("heading", { name: "Severance" })).toBeVisible();
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    const last = page.locator("main li").last();
    const bar = page.getByRole("navigation", { name: "Tabs" });
    const lastBox = await last.boundingBox();
    const barBox = await bar.boundingBox();
    expect(lastBox && barBox && lastBox.y + lastBox.height <= barBox.y).toBeTruthy();
  });
});

test.describe("Home", () => {
  test("has Continue Watching, On Its Way, and a shelf of each kind", async ({ page }) => {
    await page.goto("/#/library");
    await expect(page.getByRole("heading", { name: "Continue Watching" })).toBeVisible();
    await expect(page.getByRole("link", { name: /On Its Way.*3 titles · 1 needs a version picked/ })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Movies" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Shows" })).toBeVisible();
    await expect(page.getByRole("img", { name: "Arrival poster" })).toBeVisible();
  });

  test("See all opens the full grid of that kind", async ({ page }) => {
    await page.goto("/#/library");
    await page.getByRole("link", { name: "See all" }).first().click();
    await expect(page).toHaveURL(/#\/library\/movies$/);
    await expect(page.getByText("14 titles")).toBeVisible();
    await expect(page.getByRole("img", { name: "Severance poster" })).toHaveCount(0);
  });

  test("a shelf's arrows appear only where there is more to see", async ({ page }) => {
    test.skip(!desktop(page), "pointer only");
    await page.goto("/#/library");
    const shelf = page.getByRole("region", { name: "Movies" });
    await shelf.getByRole("list").hover();
    await expect(shelf.getByRole("button", { name: "Scroll Movies back" })).toHaveCount(0);
    await shelf.getByRole("button", { name: "Scroll Movies forward" }).click();
    await expect(shelf.getByRole("button", { name: "Scroll Movies back" })).toBeVisible();
  });
});

test.describe("On Its Way", () => {
  test("lists what is coming, picks first", async ({ page }) => {
    await page.goto("/#/on-its-way");
    await expect(page.getByRole("heading", { name: "On Its Way", level: 2 })).toBeVisible();
    const titles = page.getByRole("region", { name: "On Its Way" }).getByRole("heading", { level: 3 });
    await expect(titles).toHaveText(["The Zone of Interest", "Perfect Days", /Pluribus/]);
    await expect(page.getByRole("link", { name: "Pick a version" })).toBeVisible();
  });
});

test.describe("a show page", () => {
  test("lists its episodes, in two columns on a wide window", async ({ page }) => {
    await page.goto("/#/library/show/jellyfin/s0");
    const title = page.getByRole("heading", { name: "Severance", level: 1 });
    const firstEpisode = page.getByRole("link", { name: /Play episode 1:/ });
    await expect(title).toBeVisible();
    await expect(firstEpisode).toBeVisible();
    const titleBox = await title.boundingBox();
    const episodeBox = await firstEpisode.boundingBox();
    if (desktop(page)) {
      // Side by side: the episodes start right of the title, near the top.
      expect(episodeBox!.x).toBeGreaterThan(titleBox!.x + titleBox!.width);
      expect(episodeBox!.y).toBeLessThan(titleBox!.y);
    } else {
      expect(episodeBox!.y).toBeGreaterThan(titleBox!.y);
    }
  });

  test("its back link comes first, above the poster", async ({ page }) => {
    await page.goto("/#/library/show/jellyfin/s0");
    const back = page.getByRole("link", { name: "Home" }).filter({ visible: true }).last();
    const poster = page.getByRole("img", { name: "Severance poster" });
    await expect(poster).toBeVisible();
    if (desktop(page)) {
      expect((await back.boundingBox())!.y).toBeLessThan((await poster.boundingBox())!.y);
    }
  });
});

test.describe("pairing", () => {
  test("names the device asking", async ({ page }) => {
    await page.goto("/#/pair?code=PHONE1");
    await expect(page.getByRole("button", { name: "Pair this iPhone" })).toBeVisible();
    await expect(page.getByText("Check that the iPhone shows this code")).toBeVisible();
  });

  test("calls an Apple TV a TV", async ({ page }) => {
    await page.goto("/#/pair?code=TVTV12");
    await expect(page.getByRole("button", { name: "Pair this TV" })).toBeVisible();
  });

  test("lists every paired device", async ({ page }) => {
    await page.goto("/#/pair");
    await expect(page.getByText("Pair a device", { exact: true })).toBeVisible();
    for (const name of ["Living Room", "Churn on iPhone", "Churn on iPad"]) {
      await expect(page.getByText(name, { exact: true })).toBeVisible();
    }
  });
});

test.describe("Find Something New", () => {
  test("/ opens search with the cursor in the field", async ({ page }) => {
    test.skip(!desktop(page), "keyboard only");
    await page.goto("/#/library");
    await expect(page.getByRole("heading", { name: "Continue Watching" })).toBeVisible();
    await page.keyboard.press("/");
    await expect(page).toHaveURL(/#\/search$/);
    await expect(page.getByRole("textbox", { name: "Search movies and series" })).toBeFocused();
  });

  test("results offer Get, or say they are on their way", async ({ page }) => {
    await page.goto("/#/search");
    await page.getByRole("textbox", { name: "Search movies and series" }).fill("dune");
    await expect(page.getByRole("button", { name: "Get" })).toBeVisible();
    await expect(page.getByText("On Its Way", { exact: true }).last()).toBeVisible();
    await expect(page.getByText("Available", { exact: true })).toBeVisible();
  });
});

test.describe("stories", () => {
  test("opens from Find Something New, with its text, links and movies", async ({ page }) => {
    await page.goto("/#/search");
    await page.getByRole("link", { name: /Four Films That Keep the Light On/ }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Four Films That Keep the Light On" })).toBeVisible();
    await expect(page.getByRole("link", { name: "The Demo Gazette" })).toHaveAttribute("href", "https://example.com/lighthouse");
    await expect(page.getByRole("link", { name: "the web" })).toHaveAttribute("href", "https://example.com/more");
    await expect(page.getByRole("link", { name: "a film you have" })).toHaveAttribute("href", "#/library/movie/radarr/11");
    await expect(page.getByRole("heading", { name: "The Keeper (1998)" })).toBeVisible();
    await expect(page.getByText("Never shown")).toHaveCount(0);
    await expect(page.getByRole("article", { name: "High Water" }).getByRole("button", { name: "Get High Water" })).toBeVisible();
    await expect(page.getByRole("article", { name: "Low Water" }).getByRole("button")).toHaveCount(0);
  });

  test("a link to a movie you don't have goes to its card", async ({ page }) => {
    await page.goto("/#/story/lighthouse-films");
    await page.getByRole("link", { name: "one only mentioned" }).click();
    const card = page.getByRole("article", { name: "Fog Signal" });
    await expect(card).toBeFocused();
    await expect(card).toBeInViewport();
  });

  test("a story that is gone says so", async ({ page }) => {
    await page.goto("/#/story/nothing-here");
    await expect(page.getByText("This story isn’t here any more")).toBeVisible();
  });

  test("Settings offers no Remove for a story that ships with churn", async ({ page }) => {
    await page.goto("/#/settings");
    await expect(page.getByText("Comes with Churn")).toBeVisible();
    await expect(page.getByRole("button", { name: /^Remove/ })).toHaveCount(0);
  });

  test("Settings adds a story from a file", async ({ page }) => {
    let saved: unknown;
    await page.route("**/api/stories/my-first-story", async (route) => {
      saved = route.request().postDataJSON();
      await route.fulfill({ status: 204 });
    });
    await page.goto("/#/settings");
    const file = (name: string, text: string) => ({ name, mimeType: "application/json", buffer: Buffer.from(text) });
    await page.getByLabel("Story file").setInputFiles(file("notes.json", "not json"));
    await expect(page.getByText("notes.json isn’t a story file.")).toBeVisible();
    await page.getByLabel("Story file").setInputFiles(file("My first story.json", '{"title":"Hi"}'));
    await expect(page.getByText("Story added")).toBeVisible();
    expect(saved).toEqual({ title: "Hi" });
  });
});

test.describe("settings", () => {
  test("Home Assistant is off until connected, and each TV until turned on", async ({ page }) => {
    // This test's own answers; nothing here is a real Home Assistant.
    const url = "**/api/settings/home-assistant";
    const tv = { id: "media_player.living_room", name: "Living Room", chosen: false };
    let settings: object = { configured: false, tvs: [] };
    const sent: unknown[] = [];
    await page.route(url, async (route) => {
      if (route.request().method() === "PUT") {
        const body = route.request().postDataJSON() as { token: string };
        sent.push(body);
        if (body.token === "wrong") {
          await route.fulfill({ status: 400, json: { error: { code: "invalid_token", message: "Home Assistant did not accept that token" } } });
          return;
        }
        settings = { configured: true, address: "http://ha.test:8123", tvs: [tv] };
      }
      await route.fulfill({ json: settings });
    });
    await page.route(`${url}/tvs`, async (route) => {
      const { ids } = route.request().postDataJSON() as { ids: string[] };
      sent.push(ids);
      settings = { configured: true, address: "http://ha.test:8123", tvs: [{ ...tv, chosen: ids.includes(tv.id) }] };
      await route.fulfill({ json: settings });
    });

    await page.goto("/#/settings");
    await expect(page.getByText("Home Assistant", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Enter an address instead" }).click();
    await page.getByRole("button", { name: "Use a token instead" }).click();
    await page.getByLabel("Address").fill("ha.test:8123");
    await page.getByLabel("Long-lived access token").fill("wrong");
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(page.getByText("Home Assistant did not accept that token")).toBeVisible();
    await page.getByLabel("Long-lived access token").fill("right");
    await page.getByRole("button", { name: "Connect", exact: true }).click();

    const living = page.getByRole("switch", { name: "Play on Living Room" });
    await expect(living).not.toBeChecked();
    await living.click();
    await expect(living).toBeChecked();
    expect(sent.at(-1)).toEqual([tv.id]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await test.info().attach("home-assistant", { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
    await living.click();
    await expect(living).not.toBeChecked();
    expect(sent.at(-1)).toEqual([]);
  });

  test("finds Home Assistant and signs in on its page", async ({ page }) => {
    let settings: object = { configured: false, tvs: [] };
    const asked: unknown[] = [];
    await page.route("**/api/settings/home-assistant", (route) => route.fulfill({ json: settings }));
    await page.route("**/api/settings/home-assistant/sign-in", async (route) => {
      asked.push(route.request().postDataJSON());
      await route.fulfill({ json: { url: "http://ha.test:8123/auth/authorize?state=s" } });
    });
    await page.route("http://ha.test:8123/**", (route) =>
      route.fulfill({ contentType: "text/html", body: "<h1>Home Assistant sign-in</h1>" }));

    await page.goto("/#/settings");
    const connect = page.getByRole("button", { name: "Connect to Home" });
    await expect(connect).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await test.info().attach("found", { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
    await connect.click();
    await expect(page.getByRole("heading", { name: "Home Assistant sign-in" })).toBeVisible();
    expect(asked).toEqual([{ address: "http://homeassistant.local:8123" }]);

    await page.goto("/#/settings?home-assistant=refused");
    await expect(page.getByRole("alert")).toContainText("didn’t accept the sign-in");
    await expect(page).toHaveURL(/#\/settings$/);

    settings = { configured: true, address: "http://homeassistant.local:8123", tvs: [] };
    await page.goto("about:blank");
    await page.goto("/#/settings?home-assistant=connected");
    await expect(page.getByText("Home Assistant connected")).toBeVisible();
    await expect(page.getByRole("button", { name: "Disconnect" })).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
  });

  test("asks for the address when none is found", async ({ page }) => {
    await page.route("**/api/settings/home-assistant/found", (route) => route.fulfill({ json: { found: [] } }));
    await page.route("**/api/settings/home-assistant/sign-in", (route) =>
      route.fulfill({ status: 502, json: { error: { code: "home_assistant_unreachable", message: "Could not reach Home Assistant at that address" } } }));
    await page.goto("/#/settings");
    await expect(page.getByText("Churn didn’t find Home Assistant")).toBeVisible();
    await page.getByLabel("Address").fill("ha.test");
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(page.getByText("Could not reach Home Assistant at that address")).toBeVisible();
  });
});
