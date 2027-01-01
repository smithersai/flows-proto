import { describe, expect, test } from "bun:test";
import { handleMcpRequest } from "./whole-foods-meal-planner-mcp";
import { calculatePlanCalories, type CalorieMeal } from "./wholeFoodsMealPlanner";

// Each item contributes an integer plus 0..3 quarters. The table gives the
// carry for the *combined* 0..6 quarters, independent of JS rounding.
const carry = [0, 0, 1, 1, 1, 1, 2];
const reports = [
  { input: undefined, expected: undefined },
  { input: 0, expected: 0 },
  { input: 250.5, expected: 251 },
];

function mealCases(name: string, base: number) {
  const cases = [];
  for (let a = 0; a < 4; a++) {
    for (let b = 0; b < 4; b++) {
      const calculated = base + 10 + carry[a + b];
      for (const report of reports) {
        const meal: CalorieMeal = {
          name,
          items: [
            { name: "Main", estimatedCalories: base + a / 4 },
            { name: "Side", estimatedCalories: 10 + b / 4 },
          ],
          totalCalories: report.input,
        };
        const reported = report.expected ?? calculated;
        cases.push({
          meal,
          audit: {
            name,
            calculatedCalories: calculated,
            reportedCalories: reported,
            difference: reported - calculated,
            memberCalories: [],
            memberAllocationDifference: -calculated,
          },
        });
      }
    }
  }
  return cases;
}

describe("meal and day calorie reconciliation", () => {
  test("rounds once per meal and audits each report against item-derived totals", () => {
    const breakfasts = mealCases("Breakfast", 100);
    const lunches = mealCases("Lunch", 200);
    let checked = 0;
    for (const breakfast of breakfasts) {
      for (const lunch of lunches) {
        const calculated = breakfast.audit.calculatedCalories + lunch.audit.calculatedCalories;
        for (const report of reports) {
          const day = { day: 7, meals: [breakfast.meal, lunch.meal], dailyTotalCalories: report.input };
          const reported = report.expected ?? calculated;
          expect(calculatePlanCalories([day]), JSON.stringify(day)).toEqual([
            {
              day: 7,
              calculatedTotalCalories: calculated,
              reportedTotalCalories: reported,
              difference: reported - calculated,
              meals: [breakfast.audit, lunch.audit],
              memberTotals: [],
            },
          ]);
          checked++;
        }
      }
    }
    expect(checked).toBe(4 ** 4 * 3 ** 3);
  });

  test("the meal tool accepts zero-valued items and rounds only the final sum", () => {
    const items = [
      { name: "Soup", estimatedCalories: 120.25 },
      { name: "Water", estimatedCalories: 0 },
      { name: "Bread", estimatedCalories: 60.25 },
    ];
    const response = handleMcpRequest({
      jsonrpc: "2.0",
      id: "lunch",
      method: "tools/call",
      params: { name: "calculate_meal_calories", arguments: { items } },
    });
    expect(response).toMatchObject({ id: "lunch", result: { structuredContent: { totalCalories: 181 } } });
  });

  test("an invalid trailing item rejects both meal and plan calls without partial totals", () => {
    const main = { name: "Soup", estimatedCalories: 120 };
    for (const estimatedCalories of [-0.25, "25", null]) {
      const items = [main, { name: "Side", estimatedCalories }];
      const days = [
        { day: 1, meals: [{ name: "Lunch", items: [main] }] },
        { day: 2, meals: [{ name: "Lunch", items }] },
      ];
      for (const params of [
        { name: "calculate_meal_calories", arguments: { items } },
        { name: "calculate_plan_calories", arguments: { days } },
      ]) {
        const response = handleMcpRequest({ jsonrpc: "2.0", id: 42, method: "tools/call", params });
        expect(response, JSON.stringify(params)).toMatchObject({ id: 42, error: { code: -32602 } });
        expect(response).not.toHaveProperty("result");
      }
    }
  });

  test("the plan tool rounds individual allocations and resets each member's total between days", () => {
    const days = [
      {
        day: 1,
        dailyTotalCalories: 205.5,
        meals: [
          {
            name: "Soup",
            items: [{ name: "Soup", estimatedCalories: 200.5 }],
            totalCalories: 197.5,
            memberCalories: [
              { name: " Sam ", estimatedCalories: 75.25 },
              { name: "Alex", estimatedCalories: 125.25 },
            ],
          },
        ],
      },
      {
        day: 2,
        meals: [
          {
            name: "Toast",
            items: [{ name: "Toast", estimatedCalories: 101 }],
            memberCalories: [
              { name: "alex", estimatedCalories: 80.5 },
              { name: "SAM", estimatedCalories: 20.5 },
            ],
          },
        ],
      },
    ];
    const response = handleMcpRequest({
      jsonrpc: "2.0",
      id: 0,
      method: "tools/call",
      params: { name: "calculate_plan_calories", arguments: { days } },
    });
    const first = [
      { name: "Sam", estimatedCalories: 75 },
      { name: "Alex", estimatedCalories: 125 },
    ];
    const second = [
      { name: "alex", estimatedCalories: 81 },
      { name: "SAM", estimatedCalories: 21 },
    ];
    expect(response).toEqual({
      jsonrpc: "2.0",
      id: 0,
      result: {
        content: [{ type: "text", text: expect.any(String) }],
        structuredContent: {
          days: [
            {
              day: 1,
              calculatedTotalCalories: 201,
              reportedTotalCalories: 206,
              difference: 5,
              meals: [
                {
                  name: "Soup",
                  calculatedCalories: 201,
                  reportedCalories: 198,
                  difference: -3,
                  memberCalories: first,
                  memberAllocationDifference: -1,
                },
              ],
              memberTotals: first,
            },
            {
              day: 2,
              calculatedTotalCalories: 101,
              reportedTotalCalories: 101,
              difference: 0,
              meals: [
                {
                  name: "Toast",
                  calculatedCalories: 101,
                  reportedCalories: 101,
                  difference: 0,
                  memberCalories: second,
                  memberAllocationDifference: 1,
                },
              ],
              memberTotals: second,
            },
          ],
        },
      },
    });
  });
});

describe("calculatePlanCalories member allocations", () => {
  test("aggregates member totals case-insensitively and reports allocation differences", () => {
    const [audit] = calculatePlanCalories([
      {
        day: 1,
        meals: [
          {
            name: "Breakfast",
            items: [{ name: "Oats", estimatedCalories: 300 }],
            memberCalories: [{ name: "Alex", estimatedCalories: 180 }],
          },
          {
            name: "Lunch",
            items: [{ name: "Soup", estimatedCalories: 400 }],
            memberCalories: [
              { name: " alex ", estimatedCalories: 250 },
              { name: "Sam", estimatedCalories: 100 },
            ],
          },
        ],
      },
    ]);

    expect(audit.meals.map((meal) => meal.memberAllocationDifference)).toEqual([-120, -50]);
    expect(audit.memberTotals).toEqual([
      { name: "Alex", estimatedCalories: 430 },
      { name: "Sam", estimatedCalories: 100 },
    ]);
  });

  for (const allocation of [
    { name: "   ", estimatedCalories: 100 },
    { name: "Alex", estimatedCalories: -0.25 },
  ]) {
    test(`rejects invalid member input before rounding ${JSON.stringify(allocation)}`, () => {
      const days = [{ day: 1, meals: [{ name: "Lunch", items: [], memberCalories: [allocation] }] }];
      const response = handleMcpRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "calculate_plan_calories", arguments: { days } },
      });
      expect(response).toMatchObject({ id: 1, error: { code: -32602 } });
      expect(response).not.toHaveProperty("result");
    });
  }
});
