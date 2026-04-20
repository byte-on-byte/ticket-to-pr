import type { Page, Route } from "@playwright/test";

export type MockHandler =
  | unknown
  | ((route: Route) => Promise<void> | void);

export async function mockApi(
  page: Page,
  matcher: RegExp | string,
  handler: MockHandler,
) {
  await page.route(matcher, async (route) => {
    if (typeof handler === "function") {
      await handler(route);
      return;
    }

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(handler),
    });
  });
}

export async function mockSse(page: Page, matcher: RegExp | string, events: unknown[]) {
  await page.route(matcher, async (route) => {
    const body = events
      .map((event) => `data: ${JSON.stringify(event)}\n\n`)
      .join("");

    await route.fulfill({
      status: 200,
      contentType: "text/event-stream",
      body,
    });
  });
}
