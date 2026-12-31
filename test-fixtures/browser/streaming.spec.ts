import { expect, test } from "@playwright/test";
import type { ChatView } from "../../src/client/src/components/ChatView";
import type { FormattedText } from "../../src/client/src/components/FormattedText";

test("streaming prose advances without replacing completed code controls", async ({ page }) => {
  await page.goto("/overlays.html");
  await expect(page.locator("body")).toHaveAttribute("data-ready", "true");
  const chat = await page.locator("chat-view").evaluateHandle((element: ChatView) => element);
  await chat.evaluate(async (chat) => {
    chat.messages = [{ role: "assistant", entryId: "streaming", parts: [{ type: "text", text: "```text\nstable source\n```\n\nInitial prose." }] }];
    await chat.updateComplete;
  });
  const formatted = page.locator("chat-view formatted-text");
  await expect(formatted.locator(".code-copy-button")).toBeVisible();
  const result = await formatted.evaluate(async (element: FormattedText, chat: ChatView) => {
    // Wait for the initial optional enhancement before capturing its owned DOM.
    for (let i = 0; i < 4; i++) await new Promise<void>((resolve) => requestAnimationFrame(() => { setTimeout(resolve, 0); }));
    const copy = element.shadowRoot?.querySelector(".code-copy-button");
    if (!copy) throw new Error("Missing code control");
    let advancedDuringStream = false;
    let preservedControls = true;
    for (let i = 0; i < 30; i++) {
      const text = `\`\`\`text\nstable source\n\`\`\`\n\nInitial prose. ${" streamed".repeat(i + 1)}`;
      chat.messages = [{ role: "assistant", entryId: "streaming", parts: [{ type: "text", text }] }];
      await chat.updateComplete;
      await new Promise<void>((resolve) => requestAnimationFrame(() => { resolve(); }));
      advancedDuringStream ||= element.shadowRoot?.querySelector(".enhanced-content")?.textContent.includes("streamed") === true;
      preservedControls &&= element.shadowRoot?.querySelector(".code-copy-button") === copy;
    }
    return { advancedDuringStream, preservedControls };
  }, chat);
  await chat.dispose();
  expect(result.advancedDuringStream).toBe(true);
  expect(result.preservedControls).toBe(true);
  await expect(formatted.locator(".enhanced-content")).toContainText(" streamed".repeat(30));
});

test("wheel reading stays put as an assistant reply grows and gains its saved identity", async ({ page }) => {
  await page.goto("/overlays.html");
  await expect(page.locator("body")).toHaveAttribute("data-ready", "true");
  const chat = page.locator("chat-view");
  const pane = chat.locator(".chat");
  const gap = () => pane.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop);
  const reply = async (text: string, saved = false) => {
    await chat.evaluate((view: ChatView, input) => {
      view.messages = [{ role: "assistant", ...(input.saved ? { entryId: "saved" } : {}),
        parts: [{ type: "text", text: input.text }] }];
    }, { text, saved });
    await expect(chat.locator(".enhanced-content p").last()).toHaveText(text.split("\n\n").at(-1) ?? "");
  };
  let text = Array.from({ length: 60 }, (_, index) => `Paragraph ${String(index)} with **formatted** prose.`).join("\n\n");
  const marker = chat.locator(".enhanced-content p").nth(49);
  const offset = () => marker.evaluate((element) => element.getBoundingClientRect().top);
  await reply(text + "\n\nInitial");
  await expect.poll(gap).toBeLessThan(2);
  await pane.hover();
  await page.mouse.wheel(0, -200);
  await expect.poll(gap).toBeGreaterThan(190);
  await expect(marker).toBeInViewport();
  const reading = await offset();
  text += "\n\nInitial";
  for (const chunk of ["More", "Still streaming", "Finished"]) {
    text += "\n\n" + chunk;
    await reply(text, chunk === "Finished");
    expect(Math.abs(await offset() - reading)).toBeLessThanOrEqual(1);
  }
  await page.mouse.wheel(0, 2000);
  await expect.poll(gap).toBeLessThan(2);
  await reply(text + "\n\nAfter returning to the bottom", true);
  await expect.poll(gap).toBeLessThan(2);
});
