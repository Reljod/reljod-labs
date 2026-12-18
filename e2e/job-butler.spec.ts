import { expect, test } from "@playwright/test";
import { E2E_HEADER } from "../src/platform/request/headers";

/*
 * Job Butler, a product: an Owner adds a job, it lights its country, and the
 * panel lists it. Nothing here calls a model. It writes to the `e2e` Owner's
 * Desk and archives what it added. Needs
 * `supabase/migrations/20261218140112_job_butler.sql` applied; opt-in with
 * `E2E_JOB_BUTLER=1`.
 */
test.skip(
  process.env.E2E_JOB_BUTLER !== "1",
  "Set E2E_JOB_BUTLER=1 once the Job Butler migration is applied.",
);

const BYPASS = { [E2E_HEADER]: process.env.E2E_BYPASS_TOKEN ?? "" };

test.describe("without Access", () => {
  // The suite sends the e2e token everywhere; this visitor has none.
  test.use({ extraHTTPHeaders: {} });

  test("is sent to the door and sees no products", async ({
    page,
    request,
  }) => {
    const products = await request.get("/api/products");
    expect(products.ok()).toBe(true);
    expect(await products.json()).toEqual({ products: [] });
    expect((await request.get("/api/job-butler/overview")).status()).toBe(401);
    await page.goto("/butler");
    await expect(page).toHaveURL(/\/access\?next=%2Fbutler/);
  });
});

test.describe("with Access", () => {
  test.use({ extraHTTPHeaders: BYPASS });

  test("a job added by hand lights its country and shows in the panel", async ({
    page,
    request,
  }) => {
    const company = `E2E Lantern ${Date.now()}`;
    await page.goto("/butler");
    await page.getByRole("button", { name: "Add a job" }).click();
    const dialog = page.getByRole("dialog", { name: "Add a job" });
    await dialog.getByLabel("Company").fill(company);
    await dialog.getByLabel("Role").fill("Platform Engineer");
    await dialog.getByLabel("Country").selectOption("NZ");
    await dialog.getByLabel("City").fill("Wellington");
    await dialog.getByRole("button", { name: "Add to the map" }).click();
    await expect(page.locator(".toast")).toContainText(
      `${company} is on the map`,
    );

    // Adding it flies the map there and opens New Zealand's panel.
    const panel = page.getByRole("complementary", { name: "Selected area" });
    await expect(
      panel.getByRole("heading", { name: "New Zealand" }),
    ).toBeVisible();
    await expect(panel.getByText(company)).toBeVisible();
    await expect(page.locator(".act li").first()).toContainText(
      `Added ${company}`,
    );

    const overview = await (
      await request.get("/api/job-butler/overview")
    ).json();
    const added = overview.applications.find(
      (a: { company: string }) => a.company === company,
    );
    expect(added).toMatchObject({
      country: "NZ",
      status: "watching",
      fresh: false,
    });
    const archived = await request.delete(
      `/api/job-butler/applications/${added.id}`,
      {
        headers: { origin: new URL(page.url()).origin },
      },
    );
    expect(archived.ok()).toBe(true);
  });
});
