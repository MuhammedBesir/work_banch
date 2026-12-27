import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Google'ın yerine sahte fetch: hangi modele, ne zaman, hangi düşünme ayarıyla istek gittiği denenir.
type Reply = { status?: number; message?: string; text?: string; hang?: boolean; after?: number; reject?: string };
let calls: { model: string; at: number; level: string | null; aborted: boolean }[] = [];
let replies: Record<string, Reply | ((level: string | null) => Reply)> = {};
let t0 = 0;

const sse = (text: string) => `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }] })}\n\n`;

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
  calls = [];
  replies = {};
  t0 = Date.now();
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => new Promise<Response>((resolve, reject) => {
    const model = /models\/([^:]+):/.exec(url)![1];
    const level = JSON.parse(init.body as string).generationConfig.thinkingConfig?.thinkingLevel ?? null;
    const call = { model, at: Date.now() - t0, level, aborted: false };
    calls.push(call);
    init.signal!.addEventListener("abort", () => ((call.aborted = true), reject(new DOMException("x", "AbortError"))));
    const def = replies[model] ?? { status: 404, message: "model not found" };
    const r = typeof def === "function" ? def(level) : def;
    if (r.hang) return;
    setTimeout(() => resolve(r.text !== undefined ? new Response(sse(r.text)) : new Response(JSON.stringify({ error: { code: r.status, message: r.message ?? "x", status: "X" } }), { status: r.status })), r.after ?? 100);
  }));
});
afterEach(() => (vi.useRealTimers(), vi.unstubAllGlobals()));

async function run(model: string, signal = new AbortController().signal) {
  const { ask } = await import("../src/ai/gemini");
  let text = "";
  const notices: string[] = [];
  const start = Date.now();
  let first = -1;
  const p = ask({ history: [], ctx: { label: "s", pages: [{ page: 0, text: "metin" }] }, question: "?", signal, onText: (t) => ((first = first < 0 ? Date.now() - start : first), (text += t)), onNotice: (n) => notices.push(n) }, "k", model)
    .then((r) => ({ r, e: null as unknown }), (e: unknown) => ({ r: null, e }));
  await vi.runAllTimersAsync();
  return { ...(await p), text, notices, first };
}

describe("Gemini model yarışı", () => {
  it("model yoğunsa (503) beklemeden yedeğe geçer ve sonraki soruda doğrudan yedekle başlar", async () => {
    replies = { "gemini-3.8-flash": { status: 503 }, "gemini-flash-lite-latest": { text: "cevap" } };
    const a = await run("gemini-3.8-flash");
    expect(a.text).toBe("cevap");
    expect(a.r!.model).toBe("gemini-flash-lite-latest");
    expect(a.notices).toHaveLength(1);
    expect(a.first).toBeLessThan(400);
    calls = [];
    await run("gemini-3.8-flash");
    expect(calls.map((c) => c.model)).toEqual(["gemini-flash-lite-latest"]);
  });

  it("sessiz kalan modelin yanına birkaç saniyede yedek başlar; kaybeden iptal edilir", async () => {
    replies = { "gemini-3.8-flash": { hang: true }, "gemini-flash-lite-latest": { text: "cevap" } };
    const a = await run("gemini-3.8-flash");
    expect(a.text).toBe("cevap");
    expect(a.first).toBeLessThan(5000);
    expect(calls[0].aborted).toBe(true);
  });

  it("çabuk cevap veren modelde ikinci istek gitmez; metin iki kez yazılmaz", async () => {
    replies = { "gemini-flash-lite-latest": { text: "tek", after: 2000 }, "gemini-3.5-flash-lite": { text: "ikinci" } };
    expect((await run("gemini-flash-lite-latest")).text).toBe("tek");
    expect(calls).toHaveLength(1);
  });

  it("ikisi de geç cevap verirse yalnızca ilk yazanın metni görünür", async () => {
    replies = { "gemini-3.6-flash": { text: "A", after: 5000 }, "gemini-flash-lite-latest": { text: "B", after: 600 } };
    expect((await run("gemini-3.6-flash")).text).toBe("A");
  });

  it("anahtar hatalıysa diğer modeller denenmez", async () => {
    replies = { "gemini-flash-lite-latest": { status: 400, message: "API key not valid" } };
    const a = await run("gemini-flash-lite-latest");
    expect((a.e as { status: number }).status).toBe(400);
    expect(calls).toHaveLength(1);
  });

  it("hiçbir model cevap vermezse sonsuza dek beklenmez, hata seçilen modelinkidir", async () => {
    for (const m of ["gemini-3.8-flash", "gemini-flash-lite-latest", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-flash-latest"]) replies[m] = { hang: true };
    const a = await run("gemini-3.8-flash");
    expect((a.e as Error).message).toContain("gemini-3.8-flash");
    expect(Math.max(...calls.map((c) => c.at))).toBeLessThan(130_000);
  });

  it("sınır her modelde doluysa hemen söylenir", async () => {
    for (const m of ["gemini-3.8-flash", "gemini-flash-lite-latest", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-flash-latest"]) replies[m] = { status: 429, message: "Quota PerDay" };
    const start = Date.now();
    const a = await run("gemini-3.8-flash");
    expect((a.e as { status: number }).status).toBe(429);
    expect(calls).toHaveLength(5);
    expect(calls.at(-1)!.at + t0 - start).toBeLessThan(1000);
  });

  it("durdurunca istek kesilir", async () => {
    replies = { "gemini-flash-lite-latest": { hang: true } };
    const c = new AbortController();
    setTimeout(() => c.abort(), 500);
    const a = await run("gemini-flash-lite-latest", c.signal);
    expect((a.e as Error).name).toBe("AbortError");
    expect(calls).toHaveLength(1);
    expect(calls[0].aborted).toBe(true);
  });
});

describe("Gemini düşünme düzeyi", () => {
  it("minimal'i reddeden modellerde doğrudan low; Flash-Lite'ta ayar yok", async () => {
    const { thinkingFor } = await import("../src/ai/gemini");
    const level = (m: string) => thinkingFor(m).thinkingConfig?.thinkingLevel ?? null;
    expect(["gemini-flash-latest", "gemini-3.8-flash", "gemini-4-hydrogen", "gemini-pro-latest"].map(level)).toEqual(["low", "low", "low", "low"]);
    expect(["gemini-3.6-flash", "gemini-3-flash-preview", "gemini-helium", "gemini-4-helium"].map(level)).toEqual(["minimal", "minimal", "minimal", "minimal"]);
    expect(["gemini-flash-lite-latest", "gemini-3.5-flash-lite"].map(level)).toEqual([null, null]);
  });

  it("düzey reddedilirse aynı modelde bir alt düzeyle sürer ve hatırlar", async () => {
    replies = { "gemini-3.6-flash": (l) => (l === "minimal" ? { status: 400, message: "Thinking level MINIMAL is not supported" } : { text: "ok" }) };
    await run("gemini-3.6-flash");
    await run("gemini-3.6-flash");
    expect(calls.map((c) => c.level)).toEqual(["minimal", "low", "low"]);
  });
});
