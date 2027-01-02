import { describe, expect, it } from "vitest";
import { missingFacts, spokenAmounts } from "../src/trip/spoken-facts.js";

describe("spoken trip facts", () => {
  it.each([
    ["It is $1,055 a student.", "$1,055"],
    ["It is one thousand fifty-five dollars.", "$1,055"],
    ["It is one thousand and fifty-five dollars.", "$1,055"],
    ["It is ten fifty-five a student.", "$1,055"],
    ["That's seven thirty-five each.", "$735"],
    ["That's twelve hundred ninety dollars.", "$1,290"],
    ["Wednesday, May twelfth, to Saturday.", "May 12"],
    ["Wednesday, May 12th, to Saturday.", "May 12"],
    ["Monday, May twenty-first.", "May 21"],
    ["for forty-two students", "42 students"],
    ["a trip to Washington, D.C.", "Washington DC"],
    ["a trip to Washington, D. C. in May", "Washington DC"],
    ["a trip to Saint Louis", "St Louis"],
    ["three hotel nights", "3 hotel nights"],
    ["It is a thousand fifty-five dollars.", "$1,055"],
    ["It is one thousand, fifty-five dollars.", "$1,055"],
    ["It is seven oh five a student.", "$705"],
    ["May twentieth, three hotel nights", "May 20"],
    ["May twentieth three hotel nights", "3 hotel nights"],
    ["Wednesday, May the twelfth", "May 12"],
    ["the 12th of May", "May 12"],
  ])("hears %j as %s", (speech, fact) => {
    expect(missingFacts(speech, [fact])).toEqual([]);
  });

  it.each([
    ["It is $1,050 a student.", "$1,055"],
    ["It is $11,055.", "$1,055"],
    ["May thirteenth", "May 12"],
    ["for 142 students", "42 students"],
    ["for 42 adults", "42 students"],
    ["", "May 12"],
    ["It leaves at 10:55.", "$1,055"],
    ["It is $1,055.50.", "$1,055"],
    ["for 1055 people", "$1,055"],
    ["May twentieth, three nights", "May 23"],
  ])("does not hear %j as %s", (speech, fact) => {
    expect(missingFacts(speech, [fact])).toEqual([fact]);
  });

  it("finds dollar amounts and leaves other numbers alone", () => {
    expect(spokenAmounts("For 42 students on May 12 it is $1,055, or nine hundred dollars by bus.")).toEqual([[1055], [900]]);
    expect(spokenAmounts("It is ten fifty-five dollars.")).toEqual([[55, 1055]]);
    expect(spokenAmounts("It is a thousand fifty-five dollars.")).toEqual([[1055]]);
    expect(spokenAmounts("It is nine hundred a student, four to a room.")).toEqual([[900]]);
    expect(spokenAmounts("Room 12 on May 3.")).toEqual([]);
  });
});
