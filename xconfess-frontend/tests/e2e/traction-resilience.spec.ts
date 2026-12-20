import { expect, test } from "@playwright/test";

test("traction refresh keeps backend failure statuses visible and retryable", async ({ page }) => {
  await page.route("**/api/public/traction", async (route) => {
    await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "unavailable" }) });
  });
  await page.goto("/traction");
  await expect(page.getByText("Traction metrics are unavailable")).toBeVisible();
  await expect(page.getByRole("button", { name: /retry/i })).toBeVisible();
});
