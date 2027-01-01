import { expect, test, type Page } from "@playwright/test";

/**
 * The dashboard's main flows, rendered, at a desktop and a phone width. Demo
 * mode (demo/demo-api.ts) answers every request; each test has its own page.
 */

const desktop = (page: Page) => (page.viewportSize()?.width ?? 0) >= 1024;

test.describe("navigation", () => {
  test("desktop has its tabs in the header, the phone in a menu", async ({ page }) => {
    await page.goto("/#/library");
    const header = page.getByRole("navigation", { name: "Primary" });
    const menu = page.getByRole("button", { name: "Navigation menu" });
    if (desktop(page)) {
      await expect(header.getByRole("link", { name: "Home" })).toBeVisible();
      await expect(header.getByRole("link", { name: /On Its Way/ })).toBeVisible();
      await expect(header.getByRole("link", { name: "Find Something New" })).toBeVisible();
      await expect(menu).toBeHidden();
    } else {
      await expect(header).toBeHidden();
      await menu.click();
      await expect(page.getByRole("menuitem", { name: "Home" })).toHaveAttribute("aria-current", "page");
      await expect(page.getByRole("menuitem", { name: /On Its Way/ })).toBeVisible();
      await expect(page.getByRole("menuitem", { name: "Find Something New" })).toBeVisible();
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
    if (!desktop(page)) await page.getByRole("button", { name: "Navigation menu" }).click();
    await expect(page.getByLabel("2 downloading").filter({ visible: true })).toHaveCount(1);
  });

  test("the last episode is reachable on a phone", async ({ page }) => {
    test.skip(desktop(page), "phone only");
    await page.goto("/#/library/show/jellyfin/s0");
    await expect(page.getByRole("heading", { name: "Severance" })).toBeVisible();
    const last = page.locator("main li").last();
    // Parts of the page arrive after the title and make it longer, so go to its end until it stays there.
    await expect.poll(async () => {
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      const lastBox = await last.boundingBox();
      return lastBox !== null && lastBox.y + lastBox.height <= page.viewportSize()!.height + 1;
    }).toBe(true);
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
    // Requested shows can arrive first, and then theirs is the only shelf.
    await expect(page.getByRole("img", { name: "Arrival poster" })).toBeVisible();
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
    await expect(page.getByRole("textbox", { name: "Search movies, series and people" })).toBeFocused();
  });

  test("a misspelt title is corrected with one press", async ({ page }) => {
    await page.goto("/#/search");
    const field = page.getByRole("textbox", { name: "Search movies, series and people" });
    await field.fill("incepton");
    await expect(page.getByText("Did you mean Inception?")).toBeVisible();
    await expect(page.getByText("No results for")).toBeHidden();
    // What was typed stays until the correction is taken.
    await expect(field).toHaveValue("incepton");
    await page.getByRole("button", { name: "Inception" }).click();
    await expect(field).toHaveValue("Inception");
    await expect(page.getByText("Did you mean")).toBeHidden();
    await expect(page.getByText("2010").filter({ visible: true }).first()).toBeVisible();
  });

  test("a name finds the person first, then their films here and elsewhere", async ({ page }) => {
    await page.goto("/#/search");
    await page.getByRole("textbox", { name: "Search movies, series and people" }).fill("villeneuve");
    const headings = ["People", "Denis Villeneuve in your library", "More from Denis Villeneuve"];
    let above = 0;
    for (const name of headings) {
      const heading = page.getByRole("heading", { name });
      await expect(heading).toBeVisible();
      const top = (await heading.boundingBox())!.y;
      expect(top).toBeGreaterThan(above);
      above = top;
    }
    await page.getByRole("link", { name: "Denis Villeneuve" }).click();
    await expect(page).toHaveURL(/#\/person\/p1$/);
    await expect(page.getByRole("heading", { level: 1, name: "Denis Villeneuve" })).toBeVisible();
  });

  test("results offer Get, or say they are on their way", async ({ page }) => {
    await page.goto("/#/search");
    await page.getByRole("textbox", { name: "Search movies, series and people" }).fill("dune");
    await expect(page.getByRole("button", { name: "Get" })).toBeVisible();
    await expect(page.getByText("On Its Way", { exact: true }).last()).toBeVisible();
    await expect(page.getByText("Available", { exact: true })).toBeVisible();
  });
});

test.describe("directors", () => {
  test("open from Find Something New, and lead back to their page", async ({ page }) => {
    await page.goto("/#/search");
    await page.getByRole("link", { name: "See all directors" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Directors" })).toBeVisible();
    await expect(page.getByRole("listitem").filter({ hasText: "Hana Mockup" })).toBeVisible();
    await page.getByRole("link", { name: /Ada Example/ }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Ada Example" })).toBeVisible();
    await page.getByRole("link", { name: "Directors" }).click();
    await expect(page).toHaveURL(/#\/directors$/);
  });

  test("are shown by their films, which open that director's story", async ({ page }) => {
    await page.goto("/#/search");
    await page.getByRole("link", { name: /^The Long Lamp 1, Fog Again 1.*Ada Example$/ }).click();
    await expect(page).toHaveURL(/#\/story\/ada-example$/);
    await expect(page.getByRole("heading", { level: 1, name: "Ada Example" })).toBeVisible();
  });
});

test.describe("guides", () => {
  test("a search for a subject opens its films, and only the button has a guide written", async ({ page }) => {
    let asked = 0;
    const about = { id: "film-noir", title: "Film noir" };
    const story = (blocks: object[], more: object = {}) => ({
      id: "film-noir", title: "Film noir", kicker: "Guide", blocks, titles: [], mentioned: [], libraryState: "ok", ...more,
    });
    const first = [{ type: "heading", text: "Trouble after dark" }, { type: "text", text: "Nobody sleeps." }];
    const second = [{ type: "heading", text: "The lamp" }, { type: "text", text: "Watch it swing." }];
    let now: object = { state: "ready", ...about };
    await page.route("**/api/guides/film-noir", (route) => {
      if (route.request().method() === "POST") {
        asked += 1;
        now = { state: "writing", ...about };
      }
      return route.fulfill({ json: now });
    });
    await page.goto("/#/search");
    await page.getByRole("textbox", { name: "Search movies, series and people" }).fill("film noir");
    await page.getByRole("link", { name: /Film noir Everybody has a plan/ }).click();
    const films = page.getByRole("region", { name: "Start Here" });
    await expect(films.getByRole("link", { name: /The Keeper/ })).toContainText("Watched");
    await page.getByRole("button", { name: "Write the guide" }).click();
    await expect(page.getByText("Reading about it…")).toBeVisible();
    // It says so before the request has arrived, which sets `now` itself.
    await expect.poll(() => asked).toBe(1);
    now = { state: "writing", ...about, story: story([...first, ...second]) };
    await expect(page.getByText("Nobody sleeps.")).toBeVisible();
    await expect(page.getByText("Writing…")).toBeVisible();
    // The films stay where they were, and the page isn't introduced twice.
    await expect(films).toBeVisible();
    await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
    // Films go between the sections at the end. What is already there must stay, not fade in again.
    const reading = await page.getByText("Watch it swing.").elementHandle();
    now = {
      state: "ok", ...about,
      story: story([...first, { type: "titles", titles: [] }, ...second], { byline: "Written by Claude. It can be wrong." }),
    };
    await expect(page.getByText("Writing…")).toBeHidden();
    await expect(page.getByText("Written by Claude. It can be wrong.")).toBeVisible();
    expect(await reading?.evaluate((paragraph) => paragraph.isConnected)).toBe(true);
    expect(asked).toBe(1);

    await page.reload();
    await expect(page.getByText("Nobody sleeps.")).toBeVisible();
    expect(asked).toBe(1);
  });

  test("a slow first answer doesn't undo asking", async ({ page }) => {
    const about = { id: "film-noir", title: "Film noir" };
    let writing = false;
    let answerFirst = () => {};
    const held = new Promise<void>((resolve) => { answerFirst = resolve; });
    let answered = false;
    await page.route("**/api/guides/film-noir", async (route) => {
      if (route.request().method() === "POST") writing = true;
      else if (!answered) {
        answered = true;
        await held;
        return route.fulfill({ json: { state: "ready", ...about } }).catch(() => {});
      }
      return route.fulfill({ json: { state: writing ? "writing" : "ready", ...about } });
    });
    // Somebody Churn has no films for: the search itself offers to have it written.
    await page.route("**/api/guides/film-noir/films", (route) => route.fulfill({ json: { related: [] } }));
    await page.route("**/api/search?**", async (route) => {
      const answer = await (await route.fetch()).json();
      return route.fulfill({ json: { ...answer, guide: { state: "ready", ...about } } });
    });
    await page.goto("/#/search");
    await page.getByRole("textbox", { name: "Search movies, series and people" }).fill("film noir");
    await page.getByRole("link", { name: /Write a guide to Film noir/ }).click();
    // The title comes with the answer to asking.
    await expect(page.getByRole("heading", { level: 1, name: "Film noir" })).toBeVisible();
    answerFirst();
    await page.waitForTimeout(500);
    await expect(page.getByRole("button", { name: "Write the guide" })).toBeHidden();
    await expect(page.getByText("Reading about it…")).toBeVisible();
  });

  test("an offer stands in for no results", async ({ page }) => {
    await page.goto("/#/search");
    await page.getByRole("textbox", { name: "Search movies, series and people" }).fill("long takes");
    await expect(page.getByRole("link", { name: /Long takes/ })).toBeVisible();
    await expect(page.getByText(/No results for/)).toBeHidden();
  });

  test("can be browsed by subject, and opening one asks for nothing", async ({ page }) => {
    const asked: string[] = [];
    page.on("request", (request) => { if (request.method() === "POST" && request.url().includes("/guides/")) asked.push(request.url()); });
    await page.goto("/#/search");
    const shelf = page.getByRole("region", { name: "Guides" });
    await expect(shelf.getByRole("link", { name: /French New Wave/ })).toBeAttached();
    await shelf.getByRole("link", { name: "See all guides" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Guides" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Today’s guide" }).getByRole("link")).toHaveCount(1);
    const subjects = page.getByRole("region", { name: "Every Subject" });
    await expect(subjects.getByRole("link", { name: /Lighthouse noir/ })).toBeVisible();
    await page.getByRole("radio", { name: "Movements" }).click();
    await expect(subjects.getByRole("link", { name: /Giallo/ })).toBeHidden();
    await page.getByRole("radio", { name: "Genres" }).click();
    await subjects.getByRole("link", { name: /Film noir/ }).click();
    await expect(page.getByRole("region", { name: "Darker Still" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Write the guide" })).toBeVisible();
    // Never a dead end.
    await page.getByRole("region", { name: "Keep Exploring" }).getByRole("link", { name: /Long takes/ }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Long takes" })).toBeVisible();
    expect(asked).toEqual([]);
    await page.getByRole("link", { name: "Guides", exact: true }).click();
    await expect(page).toHaveURL(/#\/guides$/);
  });

  test("without Claude there are films, and nothing about a guide", async ({ page }) => {
    await page.route("**/api/guides/film-noir", (route) => route.fulfill({ json: { state: "off", id: "film-noir", title: "Film noir" } }));
    await page.goto("/#/guide/film-noir");
    await expect(page.getByText("Everybody has a plan, and it is always raining.").first()).toBeVisible();
    await expect(page.getByRole("region", { name: "Keep Exploring" })).toBeVisible();
    await expect(page.getByText(/Claude/)).toBeHidden();
    await page.getByRole("region", { name: "Start Here" }).getByRole("button", { name: /The Long Lamp/ }).click();
    await expect(page.getByRole("dialog", { name: "The Long Lamp" })).toBeVisible();
  });

  test("a finished guide goes on to more films and other subjects", async ({ page }) => {
    await page.goto("/#/guide/heist-films");
    await expect(page.getByRole("heading", { name: "What to look for" })).toBeVisible();
    await expect(page.getByRole("region", { name: "More to Watch" }).getByRole("button")).not.toHaveCount(0);
    await page.getByRole("region", { name: "Keep Exploring" }).getByRole("link", { name: /Film noir/ }).click();
    await expect(page).toHaveURL(/#\/guide\/film-noir$/);
  });

  test("a movie's page leads to the guides and directors it is in", async ({ page }) => {
    await page.goto("/#/library/movie/jellyfin/m0");
    const shelf = page.getByRole("region", { name: "Guides and Stories" });
    await shelf.getByRole("link", { name: /Heist films/ }).click();
    await expect(page).toHaveURL(/#\/guide\/heist-films$/);
    await expect(page.getByRole("heading", { level: 1, name: "Heist films" })).toBeVisible();
    await page.goBack();
    await shelf.getByRole("link", { name: /Ada Example/ }).click();
    await expect(page).toHaveURL(/#\/story\/ada-example$/);
  });

  test("a page says how many of its films are here, and names lead to their story", async ({ page }) => {
    await page.goto("/#/guide/heist-films");
    await expect(page.getByText("You have 1 of these 3 films")).toBeVisible();
    await expect(page.getByRole("article", { name: "The Keeper" })).toContainText("Watched");
    await page.getByRole("link", { name: "Ada Example" }).click();
    await expect(page).toHaveURL(/#\/story\/ada-example$/);
    await expect(page.getByRole("heading", { level: 1, name: "Ada Example" })).toBeVisible();
  });

  test("a director's page leads to their story", async ({ page }) => {
    await page.goto("/#/person/p1");
    await page.getByRole("link", { name: /Lighthouses, and the people/ }).click();
    await expect(page).toHaveURL(/#\/story\/ada-example$/);
  });

  test("finished ones are kept beside the directors", async ({ page }) => {
    await page.goto("/#/search");
    await page.getByRole("region", { name: "Guides" }).getByRole("link", { name: /Lighthouse noir/ }).click();
    await expect(page).toHaveURL(/#\/guide\/lighthouse-noir$/);
    await expect(page.getByRole("heading", { name: "What to look for" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Why the fog matters" })).toHaveAttribute("href", "https://example.com/fog");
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
});

test.describe("critics", () => {
  test("a movie with a commentary says so", async ({ page }) => {
    await page.goto("/#/library/movie/jellyfin/m0");
    await expect(page.getByText("Commentary", { exact: true })).toBeVisible();
  });

  test("the shelf opens reviews, and the audience's score shows because it differs", async ({ page }) => {
    await page.goto("/#/library/movie/jellyfin/m0");
    const shelf = page.getByRole("region", { name: /^Critics/ });
    await expect(shelf.getByText("Audiences liked it more than critics")).toBeVisible();
    await expect(shelf.getByRole("img", { name: "83% of viewers liked it" })).toBeVisible();
    await expect(shelf.getByRole("link", { name: /Two hours of fog.*Harbour Weekly/ })).toHaveAttribute("href", "https://example.com/reviews/2");
    await expect(page.getByText("Metacritic")).toBeHidden();
    // The shelf scrolls by itself; the page never does sideways.
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

    await shelf.getByRole("button", { name: /41% of critics liked it/ }).click();
    const details = page.getByRole("dialog", { name: "Critics and audiences" });
    await expect(details.getByText("Metacritic")).toBeVisible();
    await expect(details.getByText("128 reviews, rotten: fewer than 60% liked it")).toBeVisible();
    await expect(details.getByRole("link", { name: "MDBList" })).toHaveAttribute("href", "https://mdblist.com");
  });

  test("a show has one, without an audience line when nothing differs", async ({ page }) => {
    await page.goto("/#/library/show/jellyfin/s0");
    const shelf = page.getByRole("region", { name: /^Critics/ });
    await expect(shelf.getByRole("button", { name: /96% of critics/ })).toBeVisible();
    await expect(shelf.getByText(/liked it more/)).toBeHidden();
  });

  test("nothing shows when nothing is known", async ({ page }) => {
    await page.route("**/api/ratings/**", (route) => route.fulfill({ json: { reviews: [], sources: [] } }));
    await page.goto("/#/library/movie/jellyfin/m0");
    await expect(page.getByRole("heading", { name: "The Keeper" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Critics" })).toHaveCount(0);
  });

  test("a film's introduction is written when someone asks, and appears as it is", async ({ page }) => {
    const film = (id: number, title: string, year: number) => ({ key: `movie:${id}`, kind: "movie", service: "radarr", tmdbId: id, title, year, inLibrary: false });
    const nothing = { notice: [], cameFrom: [], ledTo: [] };
    const part = { state: "writing", ...nothing, why: "A patient film about a man and a lamp.", notice: [{ heading: "The foghorn", text: "Listen for it." }] };
    let now: object = { state: "ready", ...nothing };
    let asked = 0;
    await page.route("**/api/title-notes/1", (route) => {
      if (route.request().method() === "POST") {
        asked += 1;
        now = { state: "writing", ...nothing };
      }
      return route.fulfill({ json: now });
    });
    await page.goto("/#/library/movie/jellyfin/m0");
    const notes = page.getByRole("region", { name: "About this film" });
    await expect(notes.getByText("Why watch it, and what to notice")).toBeVisible();
    expect(asked).toBe(0);
    await notes.getByRole("button", { name: "About this film" }).click();
    await expect(notes.getByText("Reading about it…")).toBeVisible();
    now = part;
    await expect(notes.getByText("The foghorn")).toBeVisible();
    await expect(notes.getByText("Written by Claude")).toBeHidden();
    now = { ...part, state: "ok", cameFrom: [{ reason: "The same lamp.", result: film(4, "Fog Signal", 1971) }], source: { name: "Wikipedia", url: "https://en.wikipedia.org/wiki/Example" } };
    await expect(notes.getByRole("heading", { name: "Came from" })).toBeVisible();
    await expect(notes.getByRole("heading", { name: "Led to" })).toHaveCount(0);
    await expect(notes.getByText(/Written by Claude from Wikipedia/)).toBeVisible();
    expect(asked).toBe(1);
  });

  test("a film nobody has written about says so, with nothing to press", async ({ page }) => {
    await page.route("**/api/title-notes/1", (route) => route.fulfill({ json: { state: "unsourced", notice: [], cameFrom: [], ledTo: [] } }));
    await page.goto("/#/library/movie/jellyfin/m0");
    const notes = page.getByRole("region", { name: "About this film" });
    await expect(notes.getByText(/Too little has been written/)).toBeVisible();
    await expect(notes.getByRole("button")).toHaveCount(0);
  });

  test("pausing a film offers what to notice in it, and playing on takes it away", async ({ page }) => {
    const nothing = { notice: [], cameFrom: [], ledTo: [] };
    let now: object = { state: "ready", ...nothing };
    let asked = 0;
    await page.route("**/api/title-notes/1", (route) => {
      if (route.request().method() === "POST") {
        asked += 1;
        now = { state: "ok", ...nothing, why: "A patient film.", notice: [{ heading: "The foghorn", text: "Listen for it." }], source: { name: "Wikipedia", url: "https://en.wikipedia.org/wiki/Example" } };
      }
      return route.fulfill({ json: now });
    });
    await page.route("**/api/playback/items/m0**", (route) => route.fulfill({ json: { state: "ok", item: {
      id: "m0", type: "Movie", name: "The Keeper", streamUrl: "/demo/film.webm", downloadUrl: "/demo/film.webm", client: "web",
      directPlay: true, playbackMethod: "direct", quality: "max", qualities: [{ id: "max", label: "Original" }], audioTracks: [], subtitles: [],
    } } }));
    // Never answered: the test plays and pauses by the player's own events.
    await page.route("**/demo/film.webm", () => {});
    await page.goto("/#/play/m0");
    const video = page.locator("video");
    const notice = page.getByRole("button", { name: "What to notice" });
    await video.dispatchEvent("play");
    await expect(notice).toHaveCount(0);
    await video.dispatchEvent("pause");
    await expect(notice).toBeVisible();
    expect(asked).toBe(0);
    await notice.click();
    const notes = page.getByRole("region", { name: "What to notice" });
    await expect(notes.getByText("The foghorn")).toBeVisible();
    await expect(notes.getByText(/Written by Claude from Wikipedia/)).toBeVisible();
    // All of it can be read, over the film or under a small player.
    await expect(notes.getByText(/Written by Claude from Wikipedia/)).toBeInViewport({ ratio: 1 });
    // Following a film's roots would mean leaving this one.
    await expect(notes.getByText("A patient film.")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(notes).toHaveCount(0);
    await video.dispatchEvent("play");
    await expect(notice).toHaveCount(0);
    expect(asked).toBe(1);
  });

  test("Claude is asked only when someone asks, and says why for each film", async ({ page }) => {
    let asked = 0;
    await page.route("**/api/film-ideas/1", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      asked += 1;
      const result = { key: "movie:4", kind: "movie", service: "radarr", tmdbId: 4, title: "Fog Signal", year: 1971, inLibrary: false };
      await route.fulfill({ json: { state: "ok", ideas: [{ reason: "The same lamp, seen from the sea.", result }] } });
    });
    await page.goto("/#/library/movie/jellyfin/m0");
    const ideas = page.getByRole("region", { name: "Where to go next" });
    const ask = ideas.getByRole("button", { name: "Ask Claude" });
    await expect(ask).toBeVisible();
    expect(asked).toBe(0);
    await ask.click();
    await expect(ideas.getByText("The same lamp, seen from the sea.")).toBeVisible();
    expect(asked).toBe(1);
  });
});

/** A second of grey, in a format the test browser plays. */
const CLIP = Buffer.from("GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAJlEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHYTbuMU6uEElTDZ1OsggE0TbuMU6uEHFO7a1OsggJP7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsirXsYMPQkBNgI1MYXZmNjMuMTYuMTAwV0GNTGF2ZjYzLjE2LjEwMESJiECPQAAAAAAAFlSua9euAQAAAAAAAE7XgQFzxYhbq2ahTqEI/pyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhAvrwgDgkLCBILqBEpqBAlWwhFW5gQFV7oEA7AEAAAAAAAACAAASVMNn/HNzoGPAgGfImkWjh0VOQ09ERVJEh41MYXZmNjMuMTYuMTAwc3PWY8CLY8WIW6tmoU6hCP5nyKFFo4dFTkNPREVSRIeUTGF2YzYzLjI0LjEwMCBsaWJ2cHhnyKFFo4hEVVJBVElPTkSHkzAwOjAwOjAxLjAwMDAwMDAwMAAfQ7Z1QJTngQCjs4EAAICQAgCdASogABIAAEcIhYWIhYSIAgICdaoCB/kBi8D+/kgK/uDM+rscP7mxzi2QwKOVgQDIALEBAAEQEAAYABhYL/QACHAAo5WBAZAAsQEAARAQABgAGFgv9AAIcACjlYECWACxAQABEBAAGAAYWC/0AAhwAKOVgQMgALEBAAEQEAAYABhYL/QACHAAHFO7a5G7j7OBALeK94EB8YIBtfCBAw==", "base64");

test.describe("trailers", () => {
  const trailer = (file: string, more: object = {}) => ({ json: { state: "ok", youtubeId: "7W1m5ER3I1Y", file, ...more } });

  test("opens YouTube until an administrator turns trailers on", async ({ page }) => {
    await page.goto("/#/library/movie/jellyfin/m0");
    await expect(page.getByRole("link", { name: "Trailer" })).toHaveAttribute("href", "https://www.youtube.com/watch?v=7W1m5ER3I1Y");
  });

  test("plays here once churn has it", async ({ page }) => {
    let asked = 0;
    let ready = false;
    await page.route("**/api/trailers/movie/1**", (route) => {
      if (route.request().method() === "GET") return route.fulfill(trailer("available"));
      asked += 1;
      return route.fulfill(!ready ? trailer("fetching") : trailer("ready", { fileUrl: "/api/trailers/file/7W1m5ER3I1Y" }));
    });
    await page.route("**/api/trailers/file/**", (route) => route.fulfill({ contentType: "video/webm", body: CLIP }));
    await page.goto("/#/library/movie/jellyfin/m0");
    expect(asked).toBe(0);
    await page.getByRole("button", { name: "Trailer" }).click();
    const dialog = page.getByRole("dialog", { name: /trailer$/ });
    await expect(dialog.getByRole("status", { name: "Getting the trailer" })).toBeVisible();
    // An early fetch can arrive before the click. Keep the fixture pending until we see it.
    ready = true;
    const video = dialog.locator("video");
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeGreaterThan(0);
    await page.keyboard.press("Escape");
    await expect(video).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Trailer" })).toBeFocused();
  });

  test("offers YouTube when churn can't get it", async ({ page }) => {
    await page.route("**/api/trailers/movie/1**", (route) =>
      route.fulfill(trailer(route.request().method() === "GET" ? "available" : "failed")));
    await page.goto("/#/library/movie/jellyfin/m0");
    await page.getByRole("button", { name: "Trailer" }).click();
    await expect(page.getByRole("link", { name: "Watch on YouTube" })).toHaveAttribute("href", /7W1m5ER3I1Y$/);
  });

  test("is one switch in Settings", async ({ page }) => {
    const extra = (state: string) => ({ json: { connections: [{ id: "trailers", name: "YouTube", adds: "Trailers", detail: "", note: "", state, methods: ["switch"], suggest: false }] } });
    await page.route("**/api/settings/connections", (route) => route.fulfill(extra("off")));
    await page.route("**/api/settings/connections/trailers/on", (route) => route.fulfill(extra("connected")));
    await page.route("**/api/settings/connections/trailers", (route) => route.fulfill(extra("off")));
    await page.goto("/#/settings");
    await page.getByRole("button", { name: "Trailers Off" }).click();
    const toggle = page.getByRole("switch", { name: "Trailers" });
    await toggle.click();
    await expect(toggle).toBeChecked();
    await toggle.click();
    await expect(toggle).not.toBeChecked();
  });
});

test.describe("optional connections", () => {
  const connection = (id: string, name: string, adds: string, more: object = {}) => ({
    id, name, adds, detail: "What it does.", note: "Free.", state: "off", methods: ["key"],
    keyUrl: "https://example.com/key", suggest: true, ...more,
  });

  test("one quiet line leads to its setting, and can be dismissed for good", async ({ page }) => {
    let list = [connection("mdblist", "MDBList", "Ratings and reviews"), connection("claude", "Claude", "Film notes and guides from Claude")];
    await page.route("**/api/settings/connections", (route) => route.fulfill({ json: { connections: list } }));
    await page.route("**/api/settings/connections/mdblist/quiet", (route) => {
      list = [{ ...list[0]!, suggest: false }, list[1]!];
      return route.fulfill({ json: { connections: list } });
    });
    await page.goto("/#/library/movie/jellyfin/m0");
    const ratings = page.getByRole("link", { name: "Add ratings and reviews" });
    const recommendations = page.getByRole("link", { name: "Add recommendations" });
    await expect(ratings).toBeVisible();
    await expect(recommendations).toBeHidden();
    await page.getByRole("button", { name: /Don’t suggest this again/ }).click();
    await expect(ratings).toBeHidden();
    await recommendations.click();
    await expect(page.getByRole("dialog", { name: "Film notes and guides from Claude" })).toBeVisible();
  });

  test("a refused key says so, and Claude stays off until it is switched on", async ({ page }) => {
    let claude = connection("claude", "Claude", "Film notes and guides from Claude");
    const options: unknown[] = [];
    await page.route("**/api/settings/connections", (route) => route.fulfill({ json: { connections: [claude] } }));
    await page.route("**/api/settings/connections/claude", (route) => {
      const { apiKey } = route.request().postDataJSON() as { apiKey: string };
      if (apiKey === "wrong") {
        return route.fulfill({ status: 400, json: { error: { code: "invalid_key", message: "Claude did not accept that key" } } });
      }
      claude = { ...claude, state: "connected", ai: { enabled: false, monthlyLimitCents: 500, spentCents: 0 } } as typeof claude;
      return route.fulfill({ json: { connections: [claude] } });
    });
    await page.route("**/api/settings/connections/claude/options", (route) => {
      const sent = route.request().postDataJSON() as { enabled: boolean; monthlyLimitCents: number };
      options.push(sent);
      claude = { ...claude, ai: { ...sent, spentCents: 0 } } as typeof claude;
      return route.fulfill({ json: { connections: [claude] } });
    });
    await page.goto("/#/settings");
    await page.getByRole("button", { name: "Film notes and guides from Claude Off" }).click();
    const card = page.getByRole("dialog", { name: "Film notes and guides from Claude" });
    await card.getByLabel("Claude key").fill("wrong");
    await card.getByRole("button", { name: "Connect" }).click();
    await expect(card.getByText("Claude did not accept that key")).toBeVisible();
    await card.getByLabel("Claude key").fill("right");
    await card.getByRole("button", { name: "Connect" }).click();
    const use = card.getByRole("switch", { name: "Use Claude" });
    await expect(use).not.toBeChecked();
    await use.click();
    await expect(use).toBeChecked();
    await card.getByRole("combobox", { name: "Monthly spending limit" }).click();
    await page.getByRole("option", { name: "$10" }).click();
    await expect.poll(() => options).toEqual([{ enabled: true, monthlyLimitCents: 500 }, { enabled: true, monthlyLimitCents: 1000 }]);
    await card.getByRole("button", { name: "Close" }).click();
    await expect(page.getByRole("button", { name: "Film notes and guides from Claude On" })).toBeVisible();
  });

  test("signing in with a code finishes by itself", async ({ page }) => {
    let mdblist = connection("mdblist", "MDBList", "Ratings and reviews", { methods: ["code", "key"] });
    await page.route("**/api/settings/connections", (route) => route.fulfill({ json: { connections: [mdblist] } }));
    await page.route("**/api/settings/connections/mdblist/code", (route) =>
      route.fulfill({ json: { id: "c1", code: "ABCD", url: "https://mdblist.com/oauth/device/?code=ABCD", expiresInSeconds: 300 } }));
    let polls = 0;
    await page.route("**/api/settings/connections/mdblist/code/c1", (route) => {
      polls += 1;
      if (polls > 1) mdblist = { ...mdblist, state: "connected" };
      return route.fulfill({ json: { state: polls > 1 ? "connected" : "waiting" } });
    });
    await page.goto("/#/settings");
    await page.getByRole("button", { name: /^Ratings and reviews/ }).click();
    const card = page.getByRole("dialog", { name: "Ratings and reviews" });
    await card.getByRole("button", { name: "Sign in with MDBList" }).click();
    await expect(card.getByText("ABCD")).toBeVisible();
    await expect(card.getByRole("link", { name: /Approve on MDBList/ })).toHaveAttribute("href", "https://mdblist.com/oauth/device/?code=ABCD");
    await expect(card.getByText("Connected to MDBList")).toBeVisible({ timeout: 10_000 });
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
    await page.getByRole("button", { name: /^Open Churn on Apple TV/ }).click();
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
    await page.getByRole("button", { name: /^Open Churn on Apple TV/ }).click();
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
    await page.getByRole("button", { name: /^Open Churn on Apple TV/ }).click();
    await expect(page.getByText("Churn didn’t find Home Assistant")).toBeVisible();
    await page.getByLabel("Address").fill("ha.test");
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(page.getByText("Could not reach Home Assistant at that address")).toBeVisible();
  });
});

test.describe("watch later", () => {
  /** A list that remembers, as the server's does. */
  async function remembering(page: Page) {
    const sent: string[] = [];
    let items: { key: string }[] = [];
    await page.route("**/api/watch-later**", async (route) => {
      const request = route.request();
      if (request.method() !== "GET") {
        const key = new URL(request.url()).pathname.split("/").slice(-2).join(":");
        sent.push(`${request.method()} ${key}`);
        items = items.filter((item) => item.key !== key);
        if (request.method() === "PUT") items = [{ key, kind: "movie", service: "radarr", inLibrary: true, ...request.postDataJSON() }, ...items];
      }
      await route.fulfill({ json: { items } });
    });
    return sent;
  }

  test("saves a title from its page, shows it at home, and takes it back", async ({ page }) => {
    const sent = await remembering(page);
    await page.goto("/#/library/movie/jellyfin/m0");
    const save = page.getByRole("button", { name: "Watch Later" });
    await save.click();
    await expect(save).toHaveAttribute("aria-pressed", "true");
    await page.goto("/#/library");
    const shelf = page.getByRole("region", { name: "Watch Later" });
    await expect(shelf.getByText("The Keeper")).toBeVisible();
    await page.goto("/#/library/movie/jellyfin/m0");
    await save.click();
    await expect(save).toHaveAttribute("aria-pressed", "false");
    await expect.poll(() => sent).toEqual(["PUT movie:1", "DELETE movie:1"]);
    await page.goto("/#/library");
    await expect(page.getByRole("heading", { name: "Movies" })).toBeVisible();
    await expect(shelf).toHaveCount(0);
  });

  test("a title nobody owns opens in place, to request or take off", async ({ page }) => {
    await page.goto("/#/library");
    const shelf = page.getByRole("region", { name: "Watch Later" });
    await shelf.getByRole("button", { name: /Fog Signal/ }).click();
    const card = page.getByRole("dialog");
    await expect(card.getByRole("button", { name: "Get" })).toBeVisible();
    await expect(card.getByRole("button", { name: "Watch Fog Signal later" })).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Escape");
    await expect(card).toHaveCount(0);
  });

  test("a change that couldn't be saved goes back", async ({ page }) => {
    await page.route("**/api/watch-later/**", (route) => route.fulfill({ status: 500, json: { error: { code: "x", message: "No room" } } }));
    await page.goto("/#/library/movie/jellyfin/m0");
    const save = page.getByRole("button", { name: "Watch Later" });
    await expect(save).toHaveAttribute("aria-pressed", "true");
    await save.click();
    await expect(page.getByText("Could not change Watch Later")).toBeVisible();
    await expect(save).toHaveAttribute("aria-pressed", "true");
  });
});

test.describe("your rating", () => {
  test("one thumb at a time, and pressing it again takes it back", async ({ page }) => {
    const sent: string[] = [];
    let ratings: object[] = [];
    await page.route("**/api/your-ratings/movie/1", async (route) => {
      const method = route.request().method();
      const verdict = method === "PUT" ? route.request().postDataJSON().verdict : undefined;
      sent.push(verdict ?? method);
      ratings = verdict ? [{ kind: "movie", tmdbId: 1, verdict }] : [];
      await route.fulfill({ json: { ratings } });
    });
    await page.goto("/#/library/movie/jellyfin/m0");
    const yours = page.getByRole("group", { name: "Your rating" });
    const [liked, loved] = [yours.getByRole("button", { name: "I liked it" }), yours.getByRole("button", { name: "I loved it" })];
    await expect(liked).toHaveAttribute("aria-pressed", "false");
    await liked.click();
    await expect(liked).toHaveAttribute("aria-pressed", "true");
    await loved.click();
    await expect(loved).toHaveAttribute("aria-pressed", "true");
    await expect(liked).toHaveAttribute("aria-pressed", "false");
    // Its thumbs bounce one after the other, not together.
    const delays = await loved.locator(".lucide-thumbs-up").evaluateAll((thumbs) =>
      thumbs.map((thumb) => [getComputedStyle(thumb).animationName, getComputedStyle(thumb).animationDelay]));
    expect(delays).toEqual([["thumb-up", "0s"], ["thumb-up", "0.13s"]]);
    await loved.click();
    await expect(loved).toHaveAttribute("aria-pressed", "false");
    await expect.poll(() => sent).toEqual(["liked", "loved", "DELETE"]);
  });

  test("a rating that couldn't be saved goes back to what it was", async ({ page }) => {
    await page.goto("/#/library/show/jellyfin/s0");
    const yours = page.getByRole("group", { name: "Your rating" });
    await yours.getByRole("button", { name: "Not for me" }).click();
    await expect(page.getByText("Could not save your rating")).toBeVisible();
    await expect(yours.getByRole("button", { name: "I loved it" })).toHaveAttribute("aria-pressed", "true");
  });
});

test("a movie's quick actions offer the original without starting a download", async ({ page }) => {
  await page.route("**/api/playback/items/m0**", route => route.fulfill({ json: {
    state: "ok", item: {
      id: "m0", type: "Movie", name: "Arrival", downloadUrl: "/demo/original",
      streamUrl: "/demo/preview", quality: "max", playbackMethod: "direct",
    },
  } }));
  await page.goto("/#/library");
  const actions = page.getByRole("button", { name: "Actions for Arrival" }).first();
  if (desktop(page)) await actions.locator("..").locator("..").hover();
  await expect(actions).toHaveCSS("pointer-events", "auto");
  if (desktop(page)) await actions.click();
  else await actions.tap();
  const save = page.getByRole("menuitem", { name: "Save to device" });
  await expect(save).toHaveAttribute("href", "/demo/original");
  await expect(save).toHaveAttribute("download", "");
  await page.keyboard.press("Escape");
  await expect(save).toBeHidden();
  await expect(page).toHaveURL(/#\/library$/);
});

test("a cancelled download's notice stays dismissed after a reload, and a newer one shows", async ({ page }) => {
  const blocked = [{ id: 1, at: "2026-01-01T10:00:00.000Z", name: "Fake.Movie.2026", executable: "setup.exe" }];
  await page.route("**/api/activity", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), blocked } });
  });
  await page.goto("/");
  const notice = page.getByText("Download cancelled: executable file detected");
  await expect(notice).toBeVisible();
  await page.getByRole("button", { name: "Dismiss" }).click();
  await expect(notice).toBeHidden();

  const answered = page.waitForResponse("**/api/activity");
  await page.reload();
  await answered;
  await expect(page.getByText("Continue Watching")).toBeVisible();
  await expect(notice).toBeHidden();

  // The server counts from 1 again after a restart.
  blocked[0] = { ...blocked[0]!, at: "2026-01-02T10:00:00.000Z" };
  await expect(notice).toBeVisible();
});
