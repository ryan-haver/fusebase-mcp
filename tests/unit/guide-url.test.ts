import { describe, expect, it } from "vitest";
import { parseGuideUrl } from "../../src/guide-url.js";

describe("official guide URLs", () => {
  it("preserves nested guide paths", () => {
    expect(parseGuideUrl("/guides/basics/hint-object/")).toEqual({ section: "basics", slug: "hint-object", url: "https://thefusebase.com/guides/basics/hint-object/" });
  });
  it("includes flat CLI guides without inventing a general/ URL", () => {
    expect(parseGuideUrl("https://thefusebase.com/guides/update/?ref=docs#flags")).toEqual({ section: "general", slug: "update", url: "https://thefusebase.com/guides/update/" });
  });
  it("preserves encoded characters without turning the filename into a decoded path", () => {
    expect(parseGuideUrl("/guides/portals/visib%d1%96lity/")).toEqual({
      section: "portals", slug: "visib%d1%96lity", url: "https://thefusebase.com/guides/portals/visib%d1%96lity/",
    });
    for (const name of ["a%", "a%cc", "a%2Fb", "a%5cb", "a%0Ab", "a%252Fb", "a".repeat(256)]) {
      expect(parseGuideUrl("/guides/portals/" + name)).toBeNull();
      expect(parseGuideUrl("/guides/" + name + "/page")).toBeNull();
    }
  });
  it.each(["https://other.invalid/guides/update/", "/guides/", "/guides/a/b/c/", "/guides/a/../../secret", "/guides/a/b.exe"])("rejects non-guide or unsafe URL %s", (url) => {
    expect(parseGuideUrl(url)).toBeNull();
  });
});
