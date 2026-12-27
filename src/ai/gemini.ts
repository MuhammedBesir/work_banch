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

// ---------- Model yarışı ----------
//
// Ücretsiz katmanda büyük Flash modelleri sık sık 503 döner ya da istek onlarca saniye cevapsız kalır; Flash-Lite aynı
// anda birkaç saniyede cevap verir. Bu yüzden bir modelde ısrar edilmez: hata gelirse hemen, ses çıkmazsa kısa bir
// süre sonra yedek model de başlatılır. İlk kelimeyi yazan kazanır, diğer istek iptal edilir.

/** Yedekler, en çabuk ve en az yoğun olandan başlayarak. Hesapta olmayan (404) atlanır. */
const BACKUPS = ["gemini-flash-lite-latest", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-flash-latest"];

const version = (id: string) => Number(/gemini-(\d+(?:\.\d+)?)/.exec(id)?.[1] ?? 0);

/** Yoğun, sınırı dolmuş ya da sessiz kalan model bir süre sona alınır: her soruda aynı bekleme yaşanmasın. */
const COOL_KEY = "defter.gemini.cooldown";
const cool = new Map<string, number>(loadMap(COOL_KEY));
function rest(model: string, ms: number): void {
  cool.set(model, Date.now() + ms);
  saveMap(COOL_KEY, cool);
}
const resting = (model: string) => (cool.get(model) ?? 0) > Date.now();

function restAfter(model: string, e: GeminiError): void {
  if (e.status === 429) rest(model, /per.?day/i.test(e.message) ? 3_600_000 : Math.max(e.retryAfter, 60) * 1000);
  else if (e.status === 404) rest(model, 86_400_000);
  else rest(model, 180_000);
}

/** Denenecek sıra: seçilen model, sonra yedekler; dinlenen modeller sona. */
export function modelOrder(model: string): string[] {
  const all = [...new Set([model, ...BACKUPS])];
  return [...all.filter((m) => !resting(m)), ...all.filter(resting)];
}

/** Bu kadar sürede ilk kelime gelmezse yedek de başlar. Pro uzun düşünür, uzun belge geç okunur: onlara daha çok süre. */
export const patience = (model: string, chars: number): number =>
  (/lite/.test(model) ? 3500 : /pro|carbon|neon|hydrogen/.test(model) ? 15_000 : 4500) + Math.round(chars / 20);

/** Hiç ses çıkmayan istek ve yarıda donan akış sonsuza dek beklenmez. */
const SILENT_MS = 40_000;

const switchable = (e: unknown): e is GeminiError => e instanceof GeminiError && (e.status >= 500 || e.status === 429 || e.status === 404);
const wait = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal.addEventListener("abort", () => (clearTimeout(t), reject(aborted())), { once: true });
});
const aborted = () => new DOMException("Durduruldu", "AbortError");

interface StreamOptions {
  signal: AbortSignal;
  onText(t: string): void;
  onModel?(m: string): void;
  /** İstekteki metnin uzunluğu (yedeğe geçme süresi buna göre uzar). */
  chars: number;
  /** Uzun iş (ses kaydı): yedeğe geçme ve sessizlik süreleri. */
  patience?: number;
  silent?: number;
}

/** Tek modele tek istek; düşünme düzeyi reddedilirse aynı modelle bir alt düzeyde yinelenir. */
async function attempt(model: string, apiKey: string, bodyFor: (m: string) => unknown, signal: AbortSignal, onText: (t: string) => void, silent: number): Promise<AskResult> {
  const c = new AbortController();
  const stop = () => c.abort();
  if (signal.aborted) throw aborted();
  signal.addEventListener("abort", stop, { once: true });
  let timedOut = false;
  let timer = 0 as unknown as ReturnType<typeof setTimeout>;
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => ((timedOut = true), c.abort()), silent);
  };
  try {
    for (;;) {
      alive();
      const res = await fetch(`${API}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify(bodyFor(model)),
        signal: c.signal,
      });
      try {
        if (!res.ok || !res.body) await fail(res);
      } catch (e) {
        if (thinkingRejected(e) && lowerThinking(model)) continue;
        throw e;
      }
      return { ...(await read(res, onText, alive)), model };
    }
  } catch (e) {
    if (timedOut) throw new GeminiError(504, "TIMEOUT", `${model} ${Math.round(silent / 1000)} saniye boyunca cevap göndermedi`);
    throw e;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
}

/** Modelleri yarıştırır. Cevap başladıktan sonra model değişmez (metin iki kez yazılmasın). */
function race(models: string[], model: string, apiKey: string, bodyFor: (m: string) => unknown, o: StreamOptions): Promise<AskResult> {
  return new Promise((resolve, reject) => {
    const running = new Map<string, AbortController>();
    let next = 0;
    let winner = "";
    let firstError: unknown;
    let hedge: ReturnType<typeof setTimeout>;
    const finish = (run: () => void) => {
      clearTimeout(hedge);
      o.signal.removeEventListener("abort", onAbort);
      for (const c of running.values()) c.abort();
      run();
    };
    const onAbort = () => finish(() => reject(aborted()));
    const launch = () => {
      clearTimeout(hedge);
      if (next >= models.length) return;
      const m = models[next++];
      const c = new AbortController();
      running.set(m, c);
      const emit = (t: string) => {
        if (winner && winner !== m) return;
        if (!winner) {
          winner = m;
          clearTimeout(hedge);
          for (const [other, oc] of running) {
            if (other === m) continue;
            // Önce başladığı hâlde sessiz kalan model bir süre sona alınır.
            if (models.indexOf(other) < models.indexOf(m)) rest(other, 180_000);
            oc.abort();
          }
          if (m !== model) o.onModel?.(m);
        }
        o.onText(t);
      };
      attempt(m, apiKey, bodyFor, c.signal, emit, o.silent ?? SILENT_MS).then(
        (r) => {
          if (!winner || winner === m) finish(() => resolve(r));
        },
        (e) => {
          running.delete(m);
          if (o.signal.aborted || (winner && winner !== m)) return;
          if (winner === m) return finish(() => reject(e));
          if (switchable(e)) restAfter(m, e);
          // Seçilen modelin hatası gösterilir; yedeklerinki yalnızca denendi demektir.
          if (firstError === undefined || m === model) firstError = e;
          // Anahtar ya da istek hatalıysa diğer modeller de aynı cevabı verir.
          if (!switchable(e) && m === model) return finish(() => reject(e));
          if (next < models.length) launch();
          else if (!running.size) finish(() => reject(firstError));
        },
      );
      // Aynı anda en çok iki istek: kota boşa harcanmasın.
      if (next < models.length && running.size < 2) hedge = setTimeout(launch, o.patience ?? patience(m, o.chars));
    };
    if (o.signal.aborted) return reject(aborted());
    o.signal.addEventListener("abort", onAbort, { once: true });
    launch();
  });
}

async function stream(model: string, apiKey: string, bodyFor: (m: string) => unknown, o: StreamOptions): Promise<AskResult> {
  let started = false;
  const opts: StreamOptions = { ...o, onText: (t) => ((started = true), o.onText(t)) };
  try {
    return await race(modelOrder(model), model, apiKey, bodyFor, opts);
  } catch (e) {
    // Hepsi o an yoğunsa (5xx) kısa bir aradan sonra bir tur daha; sınır dolduysa beklemek işe yaramaz.
    if (started || !(e instanceof GeminiError) || e.status < 500 || e.reason === "TIMEOUT") throw e;
    await wait(1500, o.signal);
    return race(modelOrder(model), model, apiKey, bodyFor, opts);
  }
}

async function read(res: Response, onText: (t: string) => void, alive: () => void): Promise<AskResult> {
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  let text = "";
  let stop: string | null = null;
  let usage: AskResult["usage"];
  for (;;) {
    const { value, done } = await reader.read();
    alive();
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
  const notice = (m: string) => o.onNotice?.(`${model} şu an yavaş ya da dolu; bu cevap ${m} ile verildi.`);
  const chars = contents.reduce((n, c) => n + c.parts.reduce((k, p) => k + ("text" in p ? p.text.length : 0), 0), 0);
  return stream(model, apiKey, body, { signal: o.signal, onText: o.onText, onModel: notice, chars });
}

// ---------- Düşünme ayarı ----------

/**
 * Flash modelleri varsayılan olarak cevaptan önce uzun düşünür; ders sorusu için en kısa düşünme yeter ve
 * ilk kelime birkaç saniye erken gelir. Düzeyler modele göre değişir ve bazı modeller bazılarını reddeder (400):
 * o zaman bir alt seçeneğe inilir ve model için öğrenilen seçenek saklanır.
 *  - Flash-Lite: zaten az düşünür (varsayılan minimal/kapalı); ayar gönderilmez, "low" onu yavaşlatırdı.
 *  - 2.5 Flash: bütçe 0 (düşünme kapalı); yeni Flash-Lite'a yönlendirildiyse minimal.
 *  - 3.6 ve öncesi Flash, Helium: minimal → low → ayarsız.
 *  - 3.7+ Flash, 4 serisi, Pro ve güncel takma adlar: minimal yok; low → ayarsız.
 */
type Thinking = { thinkingConfig?: { thinkingLevel?: "minimal" | "low"; thinkingBudget?: number } };
const NONE: Thinking = {};
const MINIMAL: Thinking = { thinkingConfig: { thinkingLevel: "minimal" } };
const LOW: Thinking = { thinkingConfig: { thinkingLevel: "low" } };
function ladderOf(model: string): Thinking[] {
  if (/lite/.test(model)) return [NONE];
  if (/gemini-2\.5-flash/.test(model)) return [{ thinkingConfig: { thinkingBudget: 0 } }, MINIMAL, NONE];
  if (/helium/.test(model)) return [MINIMAL, LOW, NONE];
  const v = version(model);
  if (/flash/.test(model) && v >= 3 && v < 3.7) return [MINIMAL, LOW, NONE];
  return /pro|latest/.test(model) || v >= 3 ? [LOW, NONE] : [NONE];
}
const STEP_KEY = "defter.gemini.thinking2";
const step = new Map<string, number>(loadMap(STEP_KEY));

function loadMap(key: string): [string, number][] {
  try {
    return Object.entries(JSON.parse(localStorage.getItem(key) ?? "{}") as Record<string, number>);
  } catch {
    return [];
  }
}
function saveMap(key: string, map: Map<string, number>): void {
  try {
    localStorage.setItem(key, JSON.stringify(Object.fromEntries(map)));
  } catch {
    /* gizli pencere: yalnız bu oturumda hatırlanır */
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
  saveMap(STEP_KEY, step);
  return true;
}

const thinkingRejected = (e: unknown) => e instanceof GeminiError && e.status === 400 && /think/i.test(e.message);

/** Anahtarın kullanabildiği sohbet modelleri (yeniden eskiye). */
export async function listModels(apiKey: string): Promise<{ id: string; label: string }[]> {
  const res = await fetch(`${API}/models?pageSize=200`, { headers: { "x-goog-api-key": apiKey } });
  if (!res.ok) await fail(res);
  const j = (await res.json()) as { models?: { name: string; displayName?: string; supportedGenerationMethods?: string[] }[] };
  return (j.models ?? [])
    .filter((m) => m.supportedGenerationMethods?.includes("generateContent") && /gemini/.test(m.name) && !/embedding|image|tts|audio|live|veo|imagen|robotics|computer|omni|banana|transcribe|customtools/.test(m.name))
    .map((m) => ({ id: m.name.replace(/^models\//, ""), label: m.displayName ?? m.name }))
    .reverse();
}

/** Ses kaydını yazıya dök (Gemini sesi doğrudan dinler). Zaman damgalı satırlar döner. */
export async function transcribe(blob: Blob, mime: string, apiKey: string, model: string, signal: AbortSignal): Promise<{ t: number; text: string }[]> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const r = await stream(model, apiKey, () => ({
    systemInstruction: { parts: [{ text: "Bir üniversite dersinin ses kaydını yazıya dök. Her konuşma parçasını ayrı satıra [dk:sn] zaman damgasıyla yaz, örnek: [03:15] metin. Yalnızca konuşulanı yaz; özet, başlık ya da açıklama ekleme. Anlaşılmayan yer için [anlaşılmıyor] yaz." }] },
    contents: [{ role: "user", parts: [{ inline_data: { mime_type: mime.split(";")[0], data: btoa(bin) } }, { text: "Bu kaydı yazıya dök." }] }],
    generationConfig: { maxOutputTokens: 32000 },
  }), { signal, onText: () => {}, chars: 0, patience: 45_000, silent: 180_000 });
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
        text: `Google ${err.status} döndürdü${err.message ? ` („${err.message.slice(0, 160)}")` : ""}. Diğer Gemini modelleri de denendi. Biraz sonra yeniden dene ya da Ayarlar > AI'dan başka bir model seç.`,
      };
    }
    return { title: "AI cevap veremedi", text: `Gemini ${err.status} hatası döndürdü${err.message ? ` („${err.message.slice(0, 160)}")` : ""}. Biraz sonra yeniden dene.` };
  }
  if (err instanceof TypeError) return { title: "Bağlantı kurulamadı", text: "İnternet bağlantını kontrol edip yeniden dene." };
  return { title: "AI cevap veremedi", text: `Beklenmeyen bir sorun oldu: ${err instanceof Error ? err.message : String(err)}` };
}
