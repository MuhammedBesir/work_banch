import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import * as db from "../src/db";
import { createBackup, parseBackup, restoreBackup } from "../src/backup";

describe("yedek", () => {
  it("yedek alır, siler ve geri yükler", async () => {
    await db.putFile({ hash: "h1", name: "a.pdf", size: 10, pageCount: 3, lastPage: 2, lastOpened: 1, bookmarks: [1] });
    await db.putHighlight({ id: "x", fileHash: "h1", page: 0, color: 2, rects: [[0, 0, 1, 1]], text: "t", note: "n", createdAt: 1, updatedAt: 1 });
    await db.putMark({ id: "m", fileHash: "h1", page: 0, kind: "text", color: "blue", box: [0.1, 0.1, 0.3, 0.05], text: "Z = standartlaştırma", createdAt: 1, updatedAt: 1 });
    await db.putMeta("quiz:h1", [{ id: "q", title: "Quiz", createdAt: 1, summary: "", questions: [] }]);
    await db.putMeta("backupDir", "yedeğe girmemeli");
    const s = await db.loadSettings();
    await db.saveSettings({ ...s, ai: { ...s.ai, mode: "anthropic", keys: { gemini: "", anthropic: "sk-ant-gizli", openai: "sk-gizli2", groq: "gsk_gizli3", openrouter: "sk-or-gizli4" } } });
    const b = parseBackup(JSON.stringify(await createBackup()));
    expect(JSON.stringify(b)).not.toContain("sk-ant-gizli"); // anahtarlar yedeğe girmez
    expect(JSON.stringify(b)).not.toContain("sk-gizli2");
    expect(JSON.stringify(b)).not.toContain("gsk_gizli3");
    expect(JSON.stringify(b)).not.toContain("sk-or-gizli4");
    expect(b.highlights).toHaveLength(1);

    await db.clearAll();
    expect(await db.highlightsFor("h1")).toEqual([]);

    const r = await restoreBackup(b);
    expect(r).toEqual({ highlights: 1, files: 1, marks: 1 });
    expect((await db.marksFor("h1"))[0]).toMatchObject({ kind: "text", text: "Z = standartlaştırma" });
    expect((await db.highlightsFor("h1"))[0].note).toBe("n");
    expect((await db.getFile("h1"))?.bookmarks).toEqual([1]);
    expect((await db.loadSettings()).ai.mode).toBe("anthropic");
    // Quizler yedekle döner; yedek dışı meta (klasör tutamacı gibi) yedeğe girmez.
    expect(await db.getMeta("quiz:h1")).toMatchObject([{ title: "Quiz" }]);
    expect(b.meta?.backupDir).toBeUndefined();
  });

  it("yabancı dosyayı açık bir mesajla reddeder", () => {
    expect(() => parseBackup("not json")).toThrow(/okunamadı/);
    expect(() => parseBackup('{"foo":1}')).toThrow(/Defter yedeği değil/);
  });

  it("eski yavaş Gemini varsayılanı bir kez hızlı modele geçer; sonradan elle seçilen korunur", async () => {
    const s = await db.loadSettings();
    const { rev: _r, ...old } = { ...s.ai, models: { ...s.ai.models, gemini: "gemini-flash-latest" } };
    await db.saveSettings({ ...s, ai: old });
    const now = await db.loadSettings();
    expect(now.ai.models.gemini).toBe("gemini-flash-lite-latest");
    await db.saveSettings({ ...now, ai: { ...now.ai, models: { ...now.ai.models, gemini: "gemini-flash-latest" } } });
    expect((await db.loadSettings()).ai.models.gemini).toBe("gemini-flash-latest");
  });

  it("kalıcı silme dosyaya bağlı her şeyi siler; geç biten iş geri yazamaz; diğer dosyalar durur", async () => {
    const file = (hash: string) => ({ hash, name: `${hash}.pdf`, size: 1, pageCount: 1, lastPage: 0, lastOpened: 1, bookmarks: [] });
    for (const h of ["nb", "diger"]) {
      await db.putFile(file(h));
      await db.putHighlight({ id: `x-${h}`, fileHash: h, page: 0, color: 1, rects: [[0, 0, 1, 1]], text: "t", note: "", createdAt: 1, updatedAt: 1 });
      await db.putMark({ id: `m-${h}`, fileHash: h, page: 0, kind: "text", color: "blue", box: [0, 0, 1, 1], text: "gizli", createdAt: 1, updatedAt: 1 });
      await db.putMeta(`ai:${h}`, ["sohbet"]);
      await db.putMeta(`ocr:${h}`, { 0: "metin" });
    }
    await db.deleteFileData("nb");
    await db.putMeta("ocr:nb", { 0: "geç kalan" });
    expect(await db.getFile("nb")).toBeUndefined();
    expect([...(await db.highlightsFor("nb")), ...(await db.marksFor("nb"))]).toEqual([]);
    expect([await db.getMeta("ai:nb"), await db.getMeta("ocr:nb")]).toEqual([undefined, undefined]);
    expect(await db.marksFor("diger")).toHaveLength(1);
    expect(await db.getMeta("ai:diger")).toEqual(["sohbet"]);
  });

  it("tüm verileri silerken süren iş yazamaz", async () => {
    db.sealWrites(true);
    await db.clearAll();
    await expect(db.putMeta("ocr:diger", 1)).rejects.toThrow();
    db.sealWrites(false);
    expect(await db.getMeta("ocr:diger")).toBeUndefined();
    expect(db.saveStatus().pending).toBeFalsy();
  });
});
