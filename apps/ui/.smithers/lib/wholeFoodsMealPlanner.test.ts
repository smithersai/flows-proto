import { describe, expect, test } from "bun:test";
import { handleMcpRequest } from "./whole-foods-meal-planner-mcp";
import { calculatePlanCalories } from "./wholeFoodsMealPlanner";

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
