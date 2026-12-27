import type { Card, FileRecord, Highlight, Mark, Recording, Settings } from "./types";
import { DEFAULT_SETTINGS } from "./types";

// Tüm veri bu tarayıcıda, IndexedDB'de yaşar. Hiçbir şey ağa gitmez.

// Eski adla (Çalışma Masası) kalır: değişirse mevcut kullanıcıların kayıtlı verisi görünmez.
const DB_NAME = "calisma-masasi";
const VERSION = 4;

let dbPromise: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, VERSION);
    req.onupgradeneeded = (e) => {
      const db = req.result;
      if (e.oldVersion < 1) {
        db.createObjectStore("files", { keyPath: "hash" });
        const hl = db.createObjectStore("highlights", { keyPath: "id" });
        hl.createIndex("fileHash", "fileHash");
        db.createObjectStore("meta");
      }
      if (e.oldVersion < 2) {
        // Yaz modu işaretleri (v1.1)
        db.createObjectStore("marks", { keyPath: "id" }).createIndex("fileHash", "fileHash");
      }
      if (e.oldVersion < 3) {
        // Tekrar modu kartları ve plan
        db.createObjectStore("cards", { keyPath: "id" }).createIndex("fileHash", "fileHash");
      }
      if (e.oldVersion < 4) {
        // Ders ses kayıtları (işaretler kaydın içindeki ana bağlanır)
        db.createObjectStore("recordings", { keyPath: "id" }).createIndex("fileHash", "fileHash");
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function wrap<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// ---------- Otomatik kayıt göstergesi ----------
// Her yazma işlemi sayılır: arayüz "Kaydediliyor… / Kaydedildi" gösterir, çıkışta bekleyen kayıtlar beklenir.
export const saveState = new EventTarget();
let pending = 0;
let lastError: unknown = null;
const idleWaiters: (() => void)[] = [];
function track(tx: IDBTransaction, counted = false): IDBTransaction {
  if (!counted) {
    pending++;
    saveState.dispatchEvent(new Event("change"));
  }
  let done = false;
  const end = (err?: unknown) => {
    if (done) return;
    done = true;
    pending--;
    if (err) lastError = err;
    saveState.dispatchEvent(new Event("change"));
    if (!pending) idleWaiters.splice(0).forEach((f) => f());
  };
  tx.addEventListener("complete", () => end());
  tx.addEventListener("error", () => end(tx.error ?? new Error("Kayıt hatası")));
  tx.addEventListener("abort", () => end(tx.error ?? new Error("Kayıt iptal")));
  return tx;
}
/** Bekleyen yazma var mı; son hata (varsa). */
export function saveStatus(): { pending: number; error: unknown } {
  return { pending, error: lastError };
}
/** Bütün bekleyen kayıtlar bitince çözülür. */
export function whenSaved(): Promise<void> {
  return pending ? new Promise((resolve) => idleWaiters.push(resolve)) : Promise.resolve();
}
/** "Tüm verileri sil" başladı: arka planda süren iş (OCR, AI cevabı, ses kaydı) sildikten sonra yeniden yazamasın. */
let sealed = false;
export function sealWrites(on: boolean): void {
  sealed = on;
}
export const isSealed = (): boolean => sealed;
/** Kalıcı silinen dosyalar: geç biten iş onlara kayıt ekleyemez. Dosya yeniden açılırsa (putFile) kalkar. */
const gone = new Set<string>();

/** Yazma, veritabanı açılmayı beklerken de "bekleyen" sayılır: whenSaved() onu da bekler. */
async function rw(name: string): Promise<IDBTransaction> {
  if (sealed) throw new Error("Veriler siliniyor; yeni kayıt yazılmaz");
  pending++;
  saveState.dispatchEvent(new Event("change"));
  let db: IDBDatabase;
  try {
    db = await open();
  } catch (err) {
    pending--;
    lastError = err;
    saveState.dispatchEvent(new Event("change"));
    if (!pending) idleWaiters.splice(0).forEach((f) => f());
    throw err;
  }
  return track(db.transaction(name, "readwrite"), true);
}

async function store(name: string, mode: IDBTransactionMode = "readonly") {
  if (mode === "readwrite") return (await rw(name)).objectStore(name);
  return (await open()).transaction(name, mode).objectStore(name);
}

export async function getFile(hash: string): Promise<FileRecord | undefined> {
  return wrap((await store("files")).get(hash));
}

export async function putFile(rec: FileRecord): Promise<void> {
  gone.delete(rec.hash);
  await wrap((await store("files", "readwrite")).put(rec));
}

export async function allFiles(): Promise<FileRecord[]> {
  const files: FileRecord[] = await wrap((await store("files")).getAll());
  return files.sort((a, b) => b.lastOpened - a.lastOpened);
}

export async function deleteFile(hash: string): Promise<void> {
  await wrap((await store("files", "readwrite")).delete(hash));
}

export async function highlightsFor(fileHash: string): Promise<Highlight[]> {
  const s = await store("highlights");
  return wrap(s.index("fileHash").getAll(fileHash));
}

export async function allHighlights(): Promise<Highlight[]> {
  return wrap((await store("highlights")).getAll());
}

export async function putHighlight(h: Highlight): Promise<void> {
  await wrap((await store("highlights", "readwrite")).put(h));
}

export async function putHighlights(list: Highlight[]): Promise<void> {
  const tx = await rw("highlights");
  const s = tx.objectStore("highlights");
  for (const h of list) s.put(h);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function deleteHighlight(id: string): Promise<void> {
  await wrap((await store("highlights", "readwrite")).delete(id));
}

export async function countHighlights(fileHash: string): Promise<number> {
  const s = await store("highlights");
  return wrap(s.index("fileHash").count(fileHash));
}

export async function marksFor(fileHash: string): Promise<Mark[]> {
  return wrap((await store("marks")).index("fileHash").getAll(fileHash));
}

export async function allMarks(): Promise<Mark[]> {
  return wrap((await store("marks")).getAll());
}

export async function putMark(m: Mark): Promise<void> {
  await wrap((await store("marks", "readwrite")).put(m));
}

export async function putMarks(list: Mark[]): Promise<void> {
  const tx = await rw("marks");
  const s = tx.objectStore("marks");
  for (const m of list) s.put(m);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function deleteMark(id: string): Promise<void> {
  await wrap((await store("marks", "readwrite")).delete(id));
}

export async function cardsFor(fileHash: string): Promise<Card[]> {
  return wrap((await store("cards")).index("fileHash").getAll(fileHash));
}

export async function allCards(): Promise<Card[]> {
  return wrap((await store("cards")).getAll());
}

export async function putCards(list: Card[]): Promise<void> {
  const tx = await rw("cards");
  const s = tx.objectStore("cards");
  for (const c of list) s.put(c);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function deleteCard(id: string): Promise<void> {
  await wrap((await store("cards", "readwrite")).delete(id));
}

/** Küçük yardımcı kayıtlar (AI sohbet geçmişi, hatırlatma zamanları…). */
export async function getMeta<T>(key: string): Promise<T | undefined> {
  return wrap((await store("meta")).get(key));
}

export async function deleteMeta(key: string): Promise<void> {
  await wrap((await store("meta", "readwrite")).delete(key));
}

/** Önekle başlayan meta anahtarları. */
export async function metaKeys(prefix: string): Promise<string[]> {
  const keys = (await wrap((await store("meta")).getAllKeys())) as IDBValidKey[];
  return keys.filter((k): k is string => typeof k === "string" && k.startsWith(prefix));
}

export async function putMeta(key: string, value: unknown): Promise<void> {
  if (gone.has(key.slice(key.indexOf(":") + 1))) return;
  await wrap((await store("meta", "readwrite")).put(value, key));
}

export async function loadSettings(): Promise<Settings> {
  const saved: Partial<Settings> | undefined = await wrap((await store("meta")).get("settings"));
  return {
    ...DEFAULT_SETTINGS,
    ...saved,
    names: { ...DEFAULT_SETTINGS.names, ...saved?.names },
    ai: migrateAi(saved?.ai),
    pen: { ...DEFAULT_SETTINGS.pen, ...saved?.pen },
  };
}

/** v2 öncesi AI ayarı ({ mode: "cloud", apiKey, model }) yeni biçime çevrilir. */
function migrateAi(saved: unknown): Settings["ai"] {
  const d = DEFAULT_SETTINGS.ai;
  if (!saved || typeof saved !== "object") return structuredClone(d);
  const old = saved as { mode?: string; apiKey?: string; model?: string } & Partial<Omit<Settings["ai"], "mode">>;
  if (old.apiKey !== undefined || old.mode === "cloud") {
    return {
      ...structuredClone(d),
      mode: old.mode === "cloud" ? "anthropic" : "off",
      keys: { ...d.keys, anthropic: old.apiKey ?? "" },
      models: { ...d.models, ...(old.model ? { anthropic: old.model } : {}) },
    };
  }
  const { apiKey: _k, model: _m, ...rest } = old;
  const models = { ...d.models, ...old.models };
  // Bir kez: uygulamanın kendi seçtiği büyük Flash modelleri ücretsiz katmanda sık sık cevapsız kalıyor; hızlı modele geçilir.
  // Sonradan elle seçilen model korunur (ayar "rev" ile kaydedilir).
  if (!old.rev && /^gemini-(flash-latest|[23](\.\d)?-flash)$/.test(models.gemini)) models.gemini = d.models.gemini;
  return { ...d, ...rest, rev: 1, keys: { ...d.keys, ...old.keys }, models } as Settings["ai"];
}

export async function recordingsFor(fileHash: string): Promise<Recording[]> {
  const list: Recording[] = await wrap((await store("recordings")).index("fileHash").getAll(fileHash));
  return list.sort((a, b) => a.createdAt - b.createdAt);
}

export async function putRecording(r: Recording): Promise<void> {
  if (gone.has(r.fileHash)) return;
  await wrap((await store("recordings", "readwrite")).put(r));
}

export async function deleteRecording(id: string): Promise<void> {
  await wrap((await store("recordings", "readwrite")).delete(id));
}

const FILE_META = ["ai", "ocr", "hw", "thumb", "quiz"];

/** Dosya (başka sekmede) kalıcı silindi: bu sekmenin geç biten işi ona kayıt yazmasın. */
export function markGone(hash: string): void {
  gone.add(hash);
}

/** Dosyayı ve ona bağlı her şeyi (vurgu, yazı, kart, ses kaydı, sohbet, tanınan metin, kapak) tek işlemde siler. */
export async function deleteFileData(hash: string): Promise<void> {
  gone.add(hash);
  const lists = ["highlights", "marks", "cards", "recordings"];
  const tx = track((await open()).transaction(["files", "meta", ...lists], "readwrite"));
  for (const name of lists) {
    const s = tx.objectStore(name);
    const keys = s.index("fileHash").getAllKeys(hash);
    keys.onsuccess = () => keys.result.forEach((k) => s.delete(k));
  }
  for (const k of FILE_META) tx.objectStore("meta").delete(`${k}:${hash}`);
  tx.objectStore("files").delete(hash);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}

/** Dosyanın içeriği değişince (not defterine sayfa eklendi) bütün verisini yeni özete taşı. */
export async function moveFileData(from: string, to: string): Promise<void> {
  const db = await open();
  for (const name of ["highlights", "marks", "cards", "recordings"]) {
    const list: { fileHash: string }[] = await wrap(db.transaction(name).objectStore(name).index("fileHash").getAll(from));
    if (!list.length) continue;
    const tx = track(db.transaction(name, "readwrite"));
    for (const x of list) tx.objectStore(name).put({ ...x, fileHash: to });
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
  for (const k of FILE_META) {
    const v = await getMeta(`${k}:${from}`);
    if (v === undefined) continue;
    await putMeta(`${k}:${to}`, v);
    await wrap((await store("meta", "readwrite")).delete(`${k}:${from}`));
  }
}

/** Dosya başına meta kayıtları (ör. `quiz:`, `hw:`): yedek için anahtar → değer. */
export async function metaWithPrefix(prefixes: string[]): Promise<Record<string, unknown>> {
  const s = await store("meta");
  const keys = (await wrap(s.getAllKeys())) as IDBValidKey[];
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    if (typeof k === "string" && prefixes.some((p) => k.startsWith(p))) {
      const v = await getMeta(k);
      if (v !== undefined && v !== null) out[k] = v;
    }
  }
  return out;
}

export async function saveSettings(s: Settings): Promise<void> {
  await wrap((await store("meta", "readwrite")).put(s, "settings"));
}

export async function clearAll(): Promise<void> {
  const stores = ["files", "highlights", "marks", "cards", "recordings", "meta"];
  const tx = track((await open()).transaction(stores, "readwrite"));
  for (const name of stores) tx.objectStore(name).clear();
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/** Safari 7 gün kullanılmayan sitenin verisini silebilir: kalıcı saklama iste. */
export async function requestPersistence(): Promise<boolean> {
  try {
    return (await navigator.storage?.persist?.()) ?? false;
  } catch {
    return false;
  }
}
