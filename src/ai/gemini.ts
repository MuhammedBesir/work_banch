import { SYSTEM, promptText, recentTurns, type AskBase, type AskResult } from "./prompt";

// Google Gemini (kendi anahtarınla): tarayıcıdan doğrudan generativelanguage.googleapis.com'a, SDK'sız.
// Anahtar yalnızca istek başlığında (x-goog-api-key) gider; arada sunucu yok.

const API = "https://generativelanguage.googleapis.com/v1beta";

export class GeminiError extends Error {
  constructor(public status: number, public reason: string, message: string, public retryAfter = 0) {
    super(message);
  }
}

type Part = { text: string } | { inline_data: { mime_type: string; data: string } };

async function fail(res: Response): Promise<never> {
  let reason = "";
  let message = res.statusText;
  let retryAfter = 0;
  try {
    const j = (await res.json()) as { error?: { message?: string; status?: string; details?: { reason?: string; retryDelay?: string }[] } };
    message = j.error?.message ?? message;
    reason = j.error?.details?.find((d) => d.reason)?.reason ?? j.error?.status ?? "";
    // 429'da Google ne kadar beklenmesi gerektiğini söyler (RetryInfo, ör. "23s").
    retryAfter = Number(/^([\d.]+)s$/.exec(j.error?.details?.find((d) => d.retryDelay)?.retryDelay ?? "")?.[1] ?? 0);
  } catch {
    /* gövde yok */
  }
  throw new GeminiError(res.status, reason, message, retryAfter);
}

/** Yoğunlukta denenecek takma adlar (hesabın model listesi alınamazsa). */
const FALLBACKS = ["gemini-flash-latest", "gemini-flash-lite-latest"];

const version = (id: string) => Number(/gemini-(\d+(?:\.\d+)?)/.exec(id)?.[1] ?? 0);

/**
 * Yedek zinciri: önce hesabın gerçekten kullanabildiği kararlı (önizleme olmayan) Flash modelleri,
 * yeniden eskiye, sonra Flash-Lite; liste alınamazsa takma adlar. Takma ad (…-latest) yoğun önizleme
 * modeline gidebildiği için kararlı sürümler öne alınır.
 */
let chainCache: { key: string; list: string[] } | null = null;
async function fallbackChain(apiKey: string, model: string): Promise<string[]> {
  let stable: string[] = [];
  try {
    if (chainCache?.key !== apiKey) {
      const all = (await listModels(apiKey)).map((m) => m.id).filter((id) => !/preview|exp|latest|thinking|tuning/.test(id));
      const flash = all.filter((id) => /flash/.test(id) && !/lite/.test(id)).sort((a, b) => version(b) - version(a));
      const lite = all.filter((id) => /flash-lite/.test(id)).sort((a, b) => version(b) - version(a));
      chainCache = { key: apiKey, list: [...flash, ...lite] };
    }
    stable = chainCache.list;
  } catch {
    /* liste alınamadı: takma adlar */
  }
  return [...new Set([model, ...stable.slice(0, 3), ...FALLBACKS])];
}
const busy = (e: unknown) => e instanceof GeminiError && (e.status === 500 || e.status === 503 || e.status === 504);
const wait = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal.addEventListener("abort", () => (clearTimeout(t), reject(new DOMException("Durduruldu", "AbortError"))), { once: true });
});

/**
 * Gemini yoğunken (503 "overloaded") istek iki kez kısa beklemeyle yinelenir, olmazsa daha hafif modele geçilir.
 * Cevap başladıktan sonra yinelenmez (metin iki kez yazılmasın).
 */
async function stream(model: string, apiKey: string, bodyFor: unknown | ((m: string) => unknown), signal: AbortSignal, onText: (t: string) => void, onModel?: (m: string) => void): Promise<AskResult> {
  const body = (m: string) => JSON.stringify(typeof bodyFor === "function" ? (bodyFor as (m: string) => unknown)(m) : bodyFor);
  let chain = [model];
  let last: unknown;
  // Cevap başladıysa yinelenmez (metin iki kez yazılmasın): hata, yazılan kısımla birlikte gösterilir.
  let started = false;
  const emit = (t: string) => {
    started = true;
    onText(t);
  };
  for (let i = 0; i < chain.length; i++) {
    const m = chain[i];
    // Seçilen model iki kez yinelenir; yedekler birer kez.
    const delays = i === 0 ? [0, 1500, 4000] : [0];
    while (delays.length) {
      const delay = delays.shift()!;
      if (delay) await wait(delay, signal);
      try {
        const res = await fetch(`${API}/models/${encodeURIComponent(m)}:streamGenerateContent?alt=sse`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
          body: body(m),
          signal,
        });
        if (!res.ok || !res.body) await fail(res);
        if (m !== model) onModel?.(m);
        return await read(res, emit);
      } catch (e) {
        if (started) throw e;
        // Düşünme düzeyini tanımayan model: bir alt düzeye inip aynı modelle hemen yeniden dene (öğrenilen düzey saklanır).
        if (thinkingRejected(e) && lowerThinking(m)) {
          delays.unshift(0);
          continue;
        }
        // Sınır dolu (429) ya da model yok (404): ücretsiz katmanda her modelin ayrı sınırı var, diğerine geç.
        const switchable = e instanceof GeminiError && (e.status === 429 || e.status === 404);
        if (!busy(e) && !switchable) throw e;
        last = e;
        console.warn(`Gemini ${m}: ${e instanceof GeminiError ? `${e.status} ${e.message}` : e}`);
        if (switchable) break;
      }
    }
    if (i === 0) chain = await fallbackChain(apiKey, model);
  }
  // Son çare: akışsız uç nokta (akışlı uç nokta tek başına yoğun olabiliyor).
  for (const m of chain.slice(0, 2)) {
    try {
      const res = await fetch(`${API}/models/${encodeURIComponent(m)}:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
        body: body(m),
        signal,
      });
      if (!res.ok) await fail(res);
      const j = await res.text();
      if (m !== model) onModel?.(m);
      // Tek parça cevap, akıştaki biçimle aynı: "data:" satırı gibi okunur.
      return await read(new Response(`data: ${j.replace(/\n/g, " ")}\n`), emit);
    } catch (e) {
      if (started || !busy(e)) throw e;
      last = e;
    }
  }
  throw last;
}

async function read(res: Response, onText: (t: string) => void): Promise<AskResult> {
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  let text = "";
  let stop: string | null = null;
  let usage: AskResult["usage"];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) buf += "\n";
    else buf += value;
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      let ev: {
        candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] }; finishReason?: string }[];
        usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
        promptFeedback?: { blockReason?: string };
        error?: { code?: number; message?: string; status?: string };
      };
      try {
        ev = JSON.parse(line.slice(5));
      } catch {
        continue; // yarım ya da bozuk satır: atla, cevabın geri kalanı gelsin
      }
      // Akış ortasında gelen hata (ör. 503): sessizce yarım kalmasın, yazılan kısım korunup hata gösterilsin.
      if (ev.error) throw new GeminiError(ev.error.code ?? 500, ev.error.status ?? "", ev.error.message ?? "Akış yarıda kesildi");
      if (ev.promptFeedback?.blockReason) stop = "refusal";
      const c = ev.candidates?.[0];
      for (const p of c?.content?.parts ?? []) {
        if (p.text && !p.thought) {
          text += p.text;
          onText(p.text);
        }
      }
      if (c?.finishReason && c.finishReason !== "FINISH_REASON_UNSPECIFIED") {
        stop = c.finishReason === "MAX_TOKENS" ? "max_tokens" : c.finishReason === "STOP" ? "end_turn" : c.finishReason === "RECITATION" ? "recitation" : /SAFETY|PROHIBITED|BLOCKLIST|SPII/.test(c.finishReason) ? "refusal" : c.finishReason.toLowerCase();
      }
      if (ev.usageMetadata) usage = { input: ev.usageMetadata.promptTokenCount ?? 0, output: (ev.usageMetadata.candidatesTokenCount ?? 0) + (ev.usageMetadata.thoughtsTokenCount ?? 0) };
    }
    if (done) break;
  }
  return { text, stop, usage };
}

export async function ask(o: AskBase, apiKey: string, model: string): Promise<AskResult> {
  const contents: { role: "user" | "model"; parts: Part[] }[] = [];
  for (const t of recentTurns(o.history)) {
    contents.push({ role: "user", parts: [{ text: t.question }] }, { role: "model", parts: [{ text: t.answer }] });
  }
  contents.push({
    role: "user",
    parts: [...(o.image ? [{ inline_data: { mime_type: o.image.mediaType, data: o.image.base64 } }] : []), { text: promptText(o) }],
  });
  const system = { parts: [{ text: o.system ?? SYSTEM }] };
  // Gövde modele göre kurulur: yedek modele geçince düşünme ayarı da o modele uyar.
  const body = (m: string) => ({ systemInstruction: system, contents, generationConfig: { maxOutputTokens: 16000, ...thinkingFor(m) } });
  const notice = (m: string) => o.onNotice?.(`${model} yoğundu; bu cevap ${m} ile verildi.`);
  return stream(model, apiKey, body, o.signal, o.onText, notice);
}

// ---------- Düşünme ayarı ----------

/**
 * Flash modelleri varsayılan olarak cevaptan önce uzun düşünür; ders sorusu için en kısa düşünme yeter ve
 * ilk kelime birkaç saniye erken gelir. Düzeyler modele göre değişir ve bazı modeller bazılarını reddeder (400):
 * o zaman bir alt seçeneğe inilir ve model için öğrenilen seçenek oturum boyunca saklanır.
 *  - Flash-Lite: zaten az düşünür (varsayılan minimal/kapalı); ayar gönderilmez, "low" onu yavaşlatırdı.
 *  - 2.5 Flash: bütçe 0 (düşünme kapalı).
 *  - Diğer Flash'lar ve takma adlar: minimal → low → ayarsız.
 *  - Pro: low → ayarsız (Pro'da düşünme kapanmaz).
 */
type Thinking = { thinkingConfig?: { thinkingLevel?: "minimal" | "low"; thinkingBudget?: number } };
const LADDER: Record<string, Thinking[]> = {
  lite: [{}],
  "2.5-flash": [{ thinkingConfig: { thinkingBudget: 0 } }, { thinkingConfig: { thinkingLevel: "low" } }, {}],
  flash: [{ thinkingConfig: { thinkingLevel: "minimal" } }, { thinkingConfig: { thinkingLevel: "low" } }, {}],
  pro: [{ thinkingConfig: { thinkingLevel: "low" } }, {}],
};
const ladderOf = (model: string) =>
  /lite/.test(model) ? LADDER.lite : /gemini-2\.5-flash/.test(model) ? LADDER["2.5-flash"] : /pro/.test(model) ? LADDER.pro : /flash|latest/.test(model) || version(model) >= 3 ? LADDER.flash : [{}];
const STEP_KEY = "defter.gemini.thinking";
const step = new Map<string, number>(load());
function load(): [string, number][] {
  try {
    return Object.entries(JSON.parse(localStorage.getItem(STEP_KEY) ?? "{}") as Record<string, number>);
  } catch {
    return [];
  }
}

export function thinkingFor(model: string): Thinking {
  const l = ladderOf(model);
  return l[Math.min(step.get(model) ?? 0, l.length - 1)];
}

/** Bir alt düzeye iner; inecek yer kalmadıysa false. */
function lowerThinking(model: string): boolean {
  const i = step.get(model) ?? 0;
  if (i >= ladderOf(model).length - 1) return false;
  step.set(model, i + 1);
  try {
    localStorage.setItem(STEP_KEY, JSON.stringify(Object.fromEntries(step)));
  } catch {
    /* gizli pencere: yalnız bu oturumda hatırlanır */
  }
  return true;
}

const thinkingRejected = (e: unknown) => e instanceof GeminiError && e.status === 400 && /think/i.test(e.message);

/** Anahtarın kullanabildiği sohbet modelleri (yeniden eskiye). */
export async function listModels(apiKey: string): Promise<{ id: string; label: string }[]> {
  const res = await fetch(`${API}/models?pageSize=200`, { headers: { "x-goog-api-key": apiKey } });
  if (!res.ok) await fail(res);
  const j = (await res.json()) as { models?: { name: string; displayName?: string; supportedGenerationMethods?: string[] }[] };
  return (j.models ?? [])
    .filter((m) => m.supportedGenerationMethods?.includes("generateContent") && /gemini/.test(m.name) && !/embedding|image|tts|audio|live|veo|imagen|robotics|computer/.test(m.name))
    .map((m) => ({ id: m.name.replace(/^models\//, ""), label: m.displayName ?? m.name }))
    .reverse();
}

/** Ses kaydını yazıya dök (Gemini sesi doğrudan dinler). Zaman damgalı satırlar döner. */
export async function transcribe(blob: Blob, mime: string, apiKey: string, model: string, signal: AbortSignal): Promise<{ t: number; text: string }[]> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const r = await stream(model, apiKey, {
    systemInstruction: { parts: [{ text: "Bir üniversite dersinin ses kaydını yazıya dök. Her konuşma parçasını ayrı satıra [dk:sn] zaman damgasıyla yaz, örnek: [03:15] metin. Yalnızca konuşulanı yaz; özet, başlık ya da açıklama ekleme. Anlaşılmayan yer için [anlaşılmıyor] yaz." }] },
    contents: [{ role: "user", parts: [{ inline_data: { mime_type: mime.split(";")[0], data: btoa(bin) } }, { text: "Bu kaydı yazıya dök." }] }],
    generationConfig: { maxOutputTokens: 32000 },
  }, signal, () => {});
  return parseStamped(r.text);
}

/** "[dk:sn] metin" satırları → parçalar. */
export function parseStamped(text: string): { t: number; text: string }[] {
  const out: { t: number; text: string }[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*\[(?:(\d+):)?(\d{1,2}):(\d{2})\]\s*(.+)$/.exec(line);
    if (m) out.push({ t: ((Number(m[1] ?? 0) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000, text: m[4].trim() });
    else if (line.trim() && out.length) out[out.length - 1].text += ` ${line.trim()}`;
    else if (line.trim()) out.push({ t: 0, text: line.trim() });
  }
  return out;
}

export function friendlyError(err: unknown): { title: string; text: string } {
  if (err instanceof DOMException && err.name === "AbortError") return { title: "Durduruldu", text: "Cevap yarıda kesildi. İstersen yeniden üret." };
  if (err instanceof GeminiError) {
    if (err.reason === "API_KEY_INVALID" || (err.status === 400 && /API key/i.test(err.message))) return { title: "API anahtarı geçersiz", text: "Ayarlar > AI'dan Gemini anahtarını kontrol et; aistudio.google.com'dan yenisini alabilirsin." };
    // Google'ın kendi açıklaması da gösterilir: sorunu kullanıcı ya da destek görebilsin.
    const why = err.message ? ` Google: „${err.message.replace(/\s+/g, " ").slice(0, 220)}"` : "";
    if (err.status === 403) return { title: "Bu anahtarın izni yok", text: `Anahtar bu modele ya da Gemini API'ye erişemiyor. Google AI Studio'da anahtarın projesini kontrol et (Generative Language API açık olmalı).${why}` };
    if (err.status === 404) return { title: "Model bulunamadı", text: `Ayarlar > AI'dan başka bir Gemini modeli seç ("Anahtarı dene ve modelleri yükle" ile güncel listeyi al).${why}` };
    if (err.status === 429) {
      if (/limit:\s*0\b|free.?tier/i.test(err.message)) return { title: "Bu model ücretsiz katmanda yok", text: `Ayarlar > AI'dan Gemini Flash ya da Flash-Lite seç; ücretsiz katman bu modellere açık.${why}` };
      const per = /per.?day|PerDay/i.test(err.message);
      const when = err.retryAfter > 0 && !per ? `${Math.ceil(err.retryAfter)} sn sonra yeniden dene.` : per ? "Günlük sınır Türkiye saatiyle ~10:00'da yenilenir." : "Bir dakika bekleyip yeniden dene; günlük sınırsa Türkiye saatiyle ~10:00'da yenilenir.";
      return { title: per ? "Gemini günlük sınırı doldu" : "Gemini sınırı doldu", text: `Ücretsiz katmanın ${per ? "günlük" : "dakikalık"} sınırı doldu; diğer Flash modelleri de denendi. ${when} İstersen Ayarlar > AI'dan Groq'a geç.${why}` };
    }
    if (err.status === 400) return { title: "İstek kabul edilmedi", text: `Google isteği reddetti.${why}` };
    if (err.status >= 500) {
      return {
        title: "Gemini şu an yoğun",
        text: `Google ${err.status} döndürdü${err.message ? ` („${err.message.slice(0, 160)}")` : ""}. Üç kez ve daha hafif modellerle denendi. Biraz sonra yeniden dene ya da Ayarlar > AI'dan başka bir model seç.`,
      };
    }
    return { title: "AI cevap veremedi", text: `Gemini ${err.status} hatası döndürdü${err.message ? ` („${err.message.slice(0, 160)}")` : ""}. Biraz sonra yeniden dene.` };
  }
  if (err instanceof TypeError) return { title: "Bağlantı kurulamadı", text: "İnternet bağlantını kontrol edip yeniden dene." };
  return { title: "AI cevap veremedi", text: `Beklenmeyen bir sorun oldu: ${err instanceof Error ? err.message : String(err)}` };
}
