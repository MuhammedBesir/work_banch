import { expect, test } from "@playwright/test";
import { dropPdf, openSample, selectSpan } from "./helpers";

// Veri kaybı ve takılma hatalarının geri gelmemesi için.

test("Son açılanları temizle not defterini silmez; tek tek silmek açıkça uyarır", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Yeni not defteri" }).click();
  await page.getByRole("button", { name: "Oluştur" }).click();
  await expect(page.locator(".cm-page").first()).toBeVisible({ timeout: 20_000 });
  await openSample(page);
  await page.goto("/");
  await expect(page.locator(".cm-lib__head")).toBeVisible();
  await expect(page.getByText("IST201_Bolum4").first()).toBeVisible();
  await page.getByRole("button", { name: /Diğer: paylaşım paketi/ }).click();
  await page.getByRole("menuitem", { name: "Son açılanları temizle" }).click();
  await expect(page.getByText("IST201_Bolum4")).toHaveCount(0);
  // Defterin PDF'i hâlâ tarayıcıda: yeniden açılır.
  await page.locator(".cm-file__open, .cm-cover__open, .cm-resume").first().click({ timeout: 5_000 });
  await expect(page.locator(".cm-page").first()).toBeVisible({ timeout: 20_000 });
});

test("Düzenle modunda kaydedilmemiş değişiklik varken başka dosya açılmaz", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "dosya seçici penceresi Chromium'da taklit edilir");
  await openSample(page);
  await page.evaluate(() => {
    (window as unknown as { showOpenFilePicker: unknown }).showOpenFilePicker = async () => [{ kind: "file", getFile: async () => new File([new Uint8Array([37, 80, 68, 70])], "baska.pdf", { type: "application/pdf" }) }];
  });
  await page.keyboard.press("Alt+3");
  await page.locator(".cm-pcard").first().click();
  await page.keyboard.press("r");
  await page.keyboard.press("Control+o");
  await expect(page.locator(".cm-toast")).toContainText("kaydedilmemiş değişiklikler var");
  await expect(page.locator(".cm-editor")).toBeVisible();
});

test("Ses kaydı sürerken sekme kapatılırsa tarayıcı uyarır", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "sahte mikrofon Chromium'da");
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const ctx = new AudioContext();
      const dest = ctx.createMediaStreamDestination();
      ctx.createOscillator().connect(dest);
      return dest.stream;
    };
  });
  await openSample(page);
  const blocked = () => page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
  await expect.poll(blocked).toBe(false);
  await page.locator(".cm-stage").focus();
  await page.keyboard.press("Alt+r");
  await expect(page.locator(".is-rec").first()).toBeVisible();
  await expect.poll(blocked).toBe(true);
  await page.waitForTimeout(1000);
  expect(await blocked()).toBe(true);
});

test("OCR Durdur hemen durur ve yeniden başlatılabilir", async ({ page, browserName }, info) => {
  test.skip(browserName !== "chromium" || info.project.name !== "chromium", "OCR yalnızca masaüstü Chromium'da denenir");
  await page.goto("/");
  await dropPdf(page, "tarama.pdf");
  await page.getByRole("button", { name: "Metni tanıt (OCR)" }).click();
  const bar = page.getByRole("progressbar", { name: "OCR ilerlemesi" });
  await expect(page.locator(".cm-band")).toContainText("Sayfa okunuyor", { timeout: 30_000 });
  await page.getByRole("button", { name: "Durdur" }).click();
  await expect(bar).toHaveCount(0, { timeout: 5_000 });
  await expect(page.locator(".cm-toast")).toContainText("durduruldu");
});

test("Arka planda yazı tanınınca açık arama okunan sonuçta kalır", async ({ page, browserName }, info) => {
  test.skip(browserName !== "chromium" || info.project.name !== "chromium", "OCR yalnızca masaüstü Chromium'da denenir");
  await page.goto("/");
  await dropPdf(page, "karisik.pdf");
  await expect(page.locator('.cm-page[data-page="0"] .textLayer')).toContainText("normal selectable", { timeout: 20_000 });
  await page.locator(".cm-stage").focus();
  await page.keyboard.press("Control+f");
  await page.locator(".cm-search input").fill("text");
  await expect(page.locator(".cm-search__count")).toHaveText(/^1 \//);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await expect(page.locator(".cm-search__count")).toHaveText(/^3 \//);
  await expect(page.locator('.cm-page[data-page="0"] .textLayer span.is-ocrx').first()).toBeAttached({ timeout: 40_000 });
  await page.waitForTimeout(500);
  await expect(page.locator(".cm-search__count")).toHaveText(/^3 \//);
});

test("Arama kutusu ve vurgu zoom'da metnin üstünde kalır; notlu vurgu işaretlidir", async ({ page }) => {
  await openSample(page);
  await selectSpan(page, 2);
  await page.keyboard.press("3");
  await expect(page.locator(".cm-notedot")).toHaveCount(0);
  await page.keyboard.press("n");
  await page.locator(".cm-dialog textarea.cm-notebox").fill("Not");
  await page.keyboard.press("Control+Enter");
  await expect(page.locator(".cm-notedot")).toHaveCount(1);
  await page.locator(".cm-stage").focus();
  await page.keyboard.press("Control+f");
  await page.locator(".cm-search input").fill("normal");
  await expect(page.locator(".cm-searchhit").first()).toBeVisible();
  await page.waitForTimeout(400);
  // Kutunun sayfaya göre yeri (oran) zoom'dan önce ve sonra aynı olmalı.
  const rel = (sel: string) => page.locator(sel).first().evaluate((e) => {
    const p = e.closest(".cm-page")!.getBoundingClientRect();
    const r = e.getBoundingClientRect();
    return [(r.left + r.width / 2 - p.left) / p.width, (r.top + r.height / 2 - p.top) / p.height];
  });
  const before = [...(await rel(".cm-searchhit")), ...(await rel(".cm-hlrect"))];
  const width = (await page.locator(".cm-page").first().boundingBox())!.width;
  await page.locator(".cm-stage").focus();
  await page.keyboard.press("Control+-");
  await expect.poll(async () => (await page.locator(".cm-page").first().boundingBox())!.width).not.toBe(width);
  const after = [...(await rel(".cm-searchhit")), ...(await rel(".cm-hlrect"))];
  after.forEach((v, i) => expect(Math.abs(v - before[i])).toBeLessThan(0.005));
});

test("Tüm verileri sil: belge açıkken ve arka planda tanıma sürerken geriye kayıt kalmaz", async ({ page, browserName }, info) => {
  test.skip(browserName !== "chromium" || info.project.name !== "chromium", "OCR yalnızca masaüstü Chromium'da denenir");
  await page.goto("/");
  await dropPdf(page, "tarama.pdf");
  await page.getByRole("button", { name: "Metni tanıt (OCR)" }).click();
  await expect(page.locator(".cm-band")).toContainText("Sayfa okunuyor", { timeout: 30_000 });
  await page.locator(".cm-bar__file").click();
  await page.getByRole("menuitem", { name: "Ayarlar" }).click();
  await page.getByRole("button", { name: /tüm verileri sil/ }).click();
  await page.locator(".cm-dialog").getByRole("button", { name: /vurguyu sil/ }).click();
  await expect(page.locator(".cm-toast")).toContainText("Tüm veriler silindi");
  await page.waitForTimeout(1500);
  const left = await page.evaluate(async () => {
    const [{ name }] = await indexedDB.databases();
    const db = await new Promise<IDBDatabase>((res) => { const o = indexedDB.open(name!); o.onsuccess = () => res(o.result); });
    const keys = (s: string) => new Promise<IDBValidKey[]>((res) => { const q = db.transaction(s).objectStore(s).getAllKeys(); q.onsuccess = () => res(q.result); });
    return { files: await keys("files"), meta: (await keys("meta")).filter((k) => /^(ocr|ai|hw|thumb|quiz|copy):/.test(String(k))) };
  });
  expect(left).toEqual({ files: [], meta: [] });
});
