import { describe, expect, test } from "bun:test";
import { handleMcpRequest } from "./whole-foods-meal-planner-mcp";
import {
  calorieTargetFromPrompt,
  favoriteCoverage,
  groupByStoreSection,
  normalizeFavorites,
  updateCalorieTarget,
} from "./wholeFoodsMealPlanner";

function callTool(name: string, args: Record<string, unknown>) {
  return handleMcpRequest({
    jsonrpc: "2.0",
    id: "inputs",
    method: "tools/call",
    params: { name, arguments: args },
  });
}

// null means a present but invalid number. Only an absent override may fall
// through to the next source. Bounds apply to the rounded target.
const numericCases = [
  [0, null],
  [799.25, null],
  [799.5, 800],
  [2000, 2000],
  [2050.5, 2051],
  [6000.25, 6000],
  [6000.5, null],
  [NaN, null],
  [Infinity, null],
  [-Infinity, null],
] as const;

const revisions = [
  [undefined, undefined],
  ["Keep breakfast under 900 calories", undefined],
  ["Change to 1800", undefined],
  ["Aim for 10000 calories", undefined],
  ["Aim for 1,800 calories per day", 1800],
  ["SET TO 800 KCAL", 800],
  ["Make my daily target 6,000 cal", 6000],
  ["Change to 6,001 kcal", undefined],
  ["Aim for 799 calories", undefined],
] as const;

describe("daily calorie targets", () => {
  test("accepts precisely the in-range three- and four-digit targets in a revision", () => {
    for (let value = 100; value <= 9999; value++) {
      const prompt = `Change to ${value} kcal`;
      const expected = value >= 800 && value <= 6000 ? value : null;
      expect(calorieTargetFromPrompt(prompt), prompt).toBe(expected);
    }
  });

  test("the highest-priority present source determines both the target and any validation failure", () => {
    const requests = [[undefined, undefined], [null, undefined], ...numericCases] as const;
    let checked = 0;
    for (const [dailyCalorieTarget, daily] of numericCases) {
      for (const [requestedDailyCalorieTarget, requested] of requests) {
        for (const [revisionPrompt, revision] of revisions) {
          const input = { dailyCalorieTarget, requestedDailyCalorieTarget, revisionPrompt };
          const candidates = [
            { source: "requested-input", target: requested },
            { source: "revision-prompt", target: revision },
            { source: "daily-target", target: daily },
          ];
          const winner = candidates.find(({ target }) => target !== undefined);
          if (!winner) throw new Error("Every case must supply a daily target");
          const label = `daily=${dailyCalorieTarget}, request=${requestedDailyCalorieTarget}, prompt=${revisionPrompt}`;
          if (winner.target === null) {
            expect(() => updateCalorieTarget(input), label).toThrow(/Daily calorie target/);
          } else {
            expect(updateCalorieTarget(input), label).toEqual(winner);
          }
          checked++;
        }
      }
    }
    expect(checked).toBe(10 * 12 * 9);
  });

  test("the tool distinguishes a cleared request from a numeric override or a malformed one", () => {
    const resolve = (requestedDailyCalorieTarget: unknown) =>
      callTool("update_calorie_target", {
        dailyCalorieTarget: 2000,
        requestedDailyCalorieTarget,
        revisionPrompt: "Aim for 1,800 calories",
      });
    expect(resolve(null)).toMatchObject({
      result: { structuredContent: { target: 1800, source: "revision-prompt" } },
    });
    expect(resolve(2200)).toMatchObject({
      result: { structuredContent: { target: 2200, source: "requested-input" } },
    });
    const malformed = resolve("2200");
    expect(malformed).toMatchObject({ error: { code: -32602 } });
    expect(malformed).not.toHaveProperty("result");
  });
});

describe("household calorie profiles", () => {
  test("text and structured profiles produce the same per-person rounding and uncapped household sum", () => {
    const profiles = [
      { name: "Sam", dailyCalorieTarget: 800 },
      { name: "Jo", dailyCalorieTarget: 2501 },
      { name: "Alex", dailyCalorieTarget: 6000 },
    ];
    const expected = { profiles, householdDailyCalorieTarget: 9301 };
    const text = "Sam: 800 cal/day, Jo = 2,501 kcal;\n Alex: 6,000 calories / day";
    const structured = [
      { name: " Sam ", dailyCalorieTarget: 799.5 },
      { name: "Jo", dailyCalorieTarget: 2500.5 },
      { name: " Alex", dailyCalorieTarget: 6000.25 },
    ];
    for (const input of [text, structured]) {
      const response = callTool("normalize_calorie_profiles", { calorieProfiles: input });
      expect(response).toEqual({
        jsonrpc: "2.0",
        id: "inputs",
        result: {
          content: [{ type: "text", text: expect.any(String) }],
          structuredContent: expected,
        },
      });
      const result = response?.result as { content: { text: string }[] };
      expect(JSON.parse(result.content[0].text)).toEqual(expected);
    }
  });

  test("a repeated member invalidates the entire household in either representation", () => {
    const structured = [
      { name: "Sam", dailyCalorieTarget: 1800 },
      { name: "Jo", dailyCalorieTarget: 2000 },
      { name: " SAM ", dailyCalorieTarget: 2200 },
    ];
    for (const input of ["Sam: 1,800, Jo: 2000, SAM: 2,200", structured]) {
      const response = callTool("normalize_calorie_profiles", { calorieProfiles: input });
      expect(response).toMatchObject({
        id: "inputs",
        error: { code: -32602, message: expect.stringContaining("Duplicate calorie profile name") },
      });
      expect(response).not.toHaveProperty("result");
    }
  });

  test("malformed entries are numbered by profile, ignoring blank separators and thousands commas", () => {
    const response = callTool("normalize_calorie_profiles", {
      calorieProfiles: "Sam: 1,800 kcal; ;\n Jo 2000, Alex: 2,200",
    });
    expect(response).toMatchObject({
      error: { code: -32602, message: expect.stringContaining("profile 2") },
    });
    expect(response).not.toHaveProperty("result");
  });
});

test("favorites keep first spelling and order, then match all words across meal and item names", () => {
  const text = " Red beans, oats; OATS\n   ;green beans, Mango, red BEANS ";
  const list = [" Red beans", "oats", " OATS ", " ", "green beans", "Mango", "red BEANS "];
  const favorites = normalizeFavorites(text);
  expect(favorites).toEqual(["Red beans", "oats", "green beans", "Mango"]);
  for (const favoriteFoods of [text, list]) {
    expect(callTool("normalize_favorites", { favoriteFoods })).toMatchObject({
      result: { structuredContent: { favorites } },
    });
  }

  const days = [
    { day: 1, meals: [{ name: "Overnight Oats", items: [] }] },
    { day: 2, meals: [{ name: "Stew", items: [{ name: "RED kidney beans", estimatedCalories: 200 }] }] },
  ];
  expect(favoriteCoverage(days, favorites)).toEqual({
    matched: ["Red beans", "oats"],
    unmatched: ["green beans", "Mango"],
  });
});

test("grocery groups preserve line order and multiplicity when blank sections join other", () => {
  const apple = { name: "Apple", storeSection: " produce " };
  const pear = { name: "Pear", storeSection: "produce" };
  const bread = { name: "Bread", storeSection: "  " };
  const milk = { name: "Milk", storeSection: "other" };
  expect(groupByStoreSection([apple, bread, pear, milk, apple])).toEqual({
    produce: [apple, pear, apple],
    other: [bread, milk],
  });
});
