import { describe, expect, it } from "vitest";
import { parseInstagramAttribution } from "./analytics";

describe("Instagram attribution", () => {
  it("identifica utm_source instagram e preserva medium/campaign/referrer sanitizados", () => {
    expect(parseInstagramAttribution("https://weekendvibes-dh6w.vercel.app/?utm_source=Instagram&utm_medium=bio&utm_campaign=weekendvibes", "https://www.instagram.com/")).toEqual({
      source: "instagram",
      medium: "bio",
      campaign: "weekendvibes",
      referrer: "https://www.instagram.com/",
    });
  });

  it("identifica l.instagram.com pelo referrer mesmo sem UTM source", () => {
    expect(parseInstagramAttribution("https://weekendvibes-dh6w.vercel.app/", "https://l.instagram.com/?u=https%3A%2F%2Fweekendvibes-dh6w.vercel.app%2F")).toMatchObject({ source: "instagram" });
  });

  it("ignora origem não Instagram", () => {
    expect(parseInstagramAttribution("https://weekendvibes-dh6w.vercel.app/?utm_source=google&utm_medium=cpc", "https://www.google.com/" )).toBeNull();
  });
});
