import { describe, expect, it } from "vitest";

import { findExcerpts, LONGEST, shorten } from "../src/wikipedia-reviews.js";

const cite = (last: string, work: string, url = `https://example.test/${last.toLowerCase()}`) =>
  `<ref>{{cite news |last=${last} |first=Sam |title=Review |url=${url} |work=[[${work}]] |date=2023}}</ref>`;
const article = (...paragraphs: string[]) =>
  `Intro.\n\n==Plot==\n"Nobody in the plot section is a critic here."${cite("Plotter", "Plot Weekly")}\n\n==Reception==\n===Critical response===\n${paragraphs.join("\n\n")}\n\n==Legacy==\nEnd.`;

describe("quotations from an article's reviews", () => {
  it("takes the critic, publication and link with the words", () => {
    const text = article(`[[Sam Reed]] of ''[[The Daily Test]]'' wrote, "This is a warm and patient film about time."${cite("Reed", "The Daily Test")}`);
    expect(findExcerpts(text)).toEqual([{
      text: "This is a warm and patient film about time.",
      author: "Sam Reed",
      publication: "The Daily Test",
      url: "https://example.test/reed",
    }]);
  });

  it("leaves out words that only make sense after the ones before them", () => {
    expect(findExcerpts(article(
      `Sam Reed of ''The Daily Test'' found no "great show of wit or tunefulness here at all".${cite("Reed", "The Daily Test")}`,
    ))).toEqual([]);
  });

  it("leaves out quotations nobody in the sentence is named for, and scores", () => {
    expect(findExcerpts(article(
      `The director said, "We wanted to make something honest and small."${cite("Reed", "The Daily Test")}`,
      `Rotten Tomatoes' consensus reads, "A lovely thing that everyone ought to see."${cite("Staff", "Rotten Tomatoes")}`,
    ))).toEqual([]);
  });

  it("doesn't credit a critic named before an earlier reference", () => {
    expect(findExcerpts(article(
      `Sam Reed liked it.${cite("Reed", "The Daily Test")} An actor said, "Everyone on the set was very kind to me."${cite("Reed", "The Daily Test")}`,
    ))).toEqual([]);
  });

  it("follows a reference used again by name, wherever it was defined", () => {
    const named = cite("Reed", "The Daily Test").replace("<ref>", '<ref name="reed">');
    const text = article(`Reed wrote, "This is a warm and patient film about time."<ref name="reed" />`)
      .replace("End.", `Later.${named}`);
    expect(findExcerpts(text)).toHaveLength(1);
  });

  it("keeps one from each publication, and only from the reception", () => {
    const quote = (words: string) => `Reed wrote, "${words}"${cite("Reed", "The Daily Test")}`;
    const found = findExcerpts(article(quote("The first of the two things said here."), quote("The second of the two things said here.")));
    expect(found.map((excerpt) => excerpt.text)).toEqual(["The first of the two things said here."]);
  });

  it("only links to web pages", () => {
    expect(findExcerpts(article(
      `Reed wrote, "This is a warm and patient film about time."${cite("Reed", "The Daily Test", "javascript:alert(1)")}`,
    ))).toEqual([]);
  });

  it("copes with markup that never closes", () => {
    expect(findExcerpts(article(`{{{{{{ [[ "`.repeat(2000)))).toEqual([]);
  });
});

describe("shortening", () => {
  it("ends at a sentence when there is one", () => {
    expect(shorten(`This sentence is long enough to keep. ${"Then more words follow it. ".repeat(12)}`))
      .toBe("This sentence is long enough to keep.");
  });
  it("ends at a word otherwise, and drops what is too short to mean much", () => {
    const cut = shorten("many words with nothing to stop them ".repeat(12))!;
    expect(cut.length).toBeLessThanOrEqual(LONGEST);
    expect(cut).toMatch(/\w…$/);
    expect(shorten("Superb.")).toBeNull();
  });
});
