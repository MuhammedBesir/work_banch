import * as client from "../ai/client";
import { contextChars, estimateCost, formatCost, plainText, segment, type AiContext, type Cite, type SavedTurn, type Usage } from "../ai/prompt";
import { num } from "../format";
import type { AiSettings, Color } from "../types";
import { AI_PROVIDERS, aiModelLabel, COLORS } from "../types";
import { icon } from "./icons";
import { ensureKatex, mathReady, mathToPlain, protectMath } from "./math";
import { h, kbd, marker } from "../util";
import { openMenu } from "./menu";
import { toast } from "./toast";

export type Scope = "selection" | "area" | "page" | "section" | "highlights" | "hl2" | "hl4" | "hl24";

export interface AiActions {
  /** Sayfada fareyle / parmakla bir alan seçtir (şekil, formül, tablo dahil). */
  pickArea(): void;
  /** Görüntü gönderebilen sağlayıcı mı (Claude, OpenAI, Gemini). */
  vision(): boolean;
  /** AI'yı kapat (İşaretler paneli önceki haline döner). */
  close?(): void;
  /** AI penceresini tam ekran yap / eski haline getir. */
  fullscreen?(on: boolean): void;
  settings(): AiSettings;
  /** Kapsamın metni; olmazsa nedeni. */
  context(scope: Scope, withImage: boolean | "later"): Promise<AiContext | { error: string }>;
  counts(): { selection: boolean; hl2: number; hl4: number };
  /** Kaynak etiketinin üstüne gelince sayfadaki dayanak metni göster / gizle. */
  citeHover(c: Cite | null): void;
  citeJump(c: Cite): void;
  addNote(page: number, text: string): void;
  openSettings(): void;
  /** Dosya başına sohbet geçmişi (bu tarayıcıda). */
  loadHistory(): Promise<SavedTurn[]>;
  saveHistory(turns: SavedTurn[]): void;
  exportChat(turns: SavedTurn[]): void;
  /** Cevaptaki kaynakların dayanak metnini seçilen renkle vurgula; kaç vurgu eklendiğini döndürür. */
  highlightCites(cites: Cite[], color: Color): Promise<number>;
  colorName(c: Color): string;
  /** Cevaptaki kart önerilerini onay bekleyen kart olarak kaydet; kaç kart çıktığını döndürür. */
  suggestCards(text: string): number;
}

const CARD_PROMPT = `İşaretlediğim yerlerden tekrar kartı öner. En fazla 8 kart.
Her kartı tam olarak şu biçimde yaz, kartlar arasında boş satır bırak, başka hiçbir şey yazma:
S: kısa ve tek bir şey soran soru
C: kısa cevap [s. SAYFA: "alıntı"]`;

/** Cihazdaki küçük modelin bağlam penceresi dar: kapsam bundan uzunsa gönderilmez, söylenir. */
const DEVICE_MAX_CHARS = 6000;

const SCOPES: [Scope, string][] = [["selection", "Seçim"], ["area", "Alan"], ["page", "Bu sayfa"], ["section", "Bölüm"], ["highlights", "Vurgularım"]];

/**
 * AI paneli: ayrı bir sohbet ekranı değil, İşaretler'in yanında bir sekme.
 * Gönderilecek metin ve karakter sayısı her istekte Sor düğmesinin altında görünür; kullanıcı göndermeden kırpabilir.
 */
export class AiPanel {
  readonly el: HTMLElement;
  private fullBtn: HTMLButtonElement;
  private full = false;
  private withImage = true;
  private imgBtn: HTMLButtonElement;
  private scopeBtn: HTMLButtonElement;
  private list: HTMLElement;
  private quick: HTMLElement;
  private input: HTMLTextAreaElement;
  private sendBtn: HTMLButtonElement;
  private sentLine: HTMLElement;
  private preview: HTMLTextAreaElement;

  private mode: HTMLElement;
  private scope: Scope = "page";
  private ctx: AiContext | null = null;
  private edited = false;
  private history: SavedTurn[] = [];
  private historyLoaded = false;
  private spent = 0;
  private spentEl: HTMLElement;
  private abort: AbortController | null = null;
  private previewRun = 0;

  constructor(private actions: AiActions) {
    this.mode = h("span", { class: "cm-ai__mode cm-ai__mode--cloud" });
    this.quick = h("div", { class: "cm-quick", role: "group", "aria-label": "Hızlı istekler" });
    this.list = h("div", { class: "cm-list cm-ai__list", "aria-live": "polite" });
    // Kapsam: tek düğme, menüden seçilir (Seçim, Alan, Bu sayfa, Bölüm, Vurgularım).
    this.scopeBtn = h("button", { class: "cm-ai__chip", "aria-haspopup": "menu", title: "Kapsam: AI'ya neyin gönderileceği", onclick: () => openMenu(this.scopeBtn, SCOPES.map(([sc, label]) => ({
      label, on: this.scope === sc, run: () => (sc === "area" ? this.actions.pickArea() : this.setScope(sc)),
    }))) });
    this.imgBtn = h("button", { class: "cm-ai__iconbtn", "aria-pressed": "true", "aria-label": "Görüntüsünü de gönder", title: "Görüntüsünü de gönder: şekil, formül ve tabloları AI da görsün", onclick: () => {
      this.withImage = !this.withImage;
      this.imgBtn.setAttribute("aria-pressed", String(this.withImage));
      void this.loadPreview();
    } }, icon("image"));
    this.input = h("textarea", { class: "cm-ai__input", rows: 1, placeholder: "Bu belgeye sor…", "aria-label": "AI'ya sor" });
    this.input.addEventListener("input", () => this.growInput());
    this.input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter" && !e.shiftKey) (e.preventDefault(), this.submit());
      else if (e.key === "Escape") (e.preventDefault(), this.stop());
    });
    this.sendBtn = h("button", { class: "cm-ai__sendbtn", "aria-label": "Sor (Enter)", title: "Sor (Enter)", onclick: () => (this.abort ? this.stop() : this.submit()) }, icon("send"));
    this.preview = h("textarea", { class: "cm-ai__preview", "aria-label": "Gönderilecek metin (kırpabilirsin)", hidden: true, rows: 6 });
    this.preview.addEventListener("input", () => {
      this.edited = true;
      this.renderSent();
    });
    this.preview.addEventListener("keydown", (e) => e.stopPropagation());
    this.sentLine = h("div", { class: "cm-ai__sent" });
    this.fullBtn = h("button", { class: "cm-ai__iconbtn", "aria-label": "Tam ekran", title: "Tam ekran (genişletmek için sol kenarı da sürükleyebilirsin)", "aria-pressed": "false", onclick: () => this.setFull(!this.full) }, icon("expand"));
    this.spentEl = h("span", { class: "cm-num cm-muted", title: "Bu oturumdaki tahmini AI harcaması" });
    // Tek satır başlık: model rozeti solda, simge düğmeler sağda.
    const iconBtn = (name: string, label: string, run: () => void) =>
      h("button", { class: "cm-ai__iconbtn", "aria-label": label, title: label, onclick: run }, icon(name));
    const head = h("div", { class: "cm-ai__head" },
      this.mode,
      this.spentEl,
      h("div", { class: "cm-ai__tools" },
        iconBtn("bolt", "Hızlı istekler", () => this.quickMenu()),
        iconBtn("download", "Sohbeti dışa aktar (.md)", () => (this.history.length ? this.actions.exportChat(this.history) : toast("Dışa aktaracak sohbet yok."))),
        iconBtn("trash", "Sohbeti temizle", () => this.clear()),
        this.fullBtn,
        ...(this.actions.close ? [h("button", { class: "cm-ai__iconbtn cm-ai__close", "aria-label": "AI'yı kapat", title: "AI'yı kapat (Ctrl J)", onclick: () => this.actions.close!() }, icon("close"))] : []),
      ),
    );
    // Yazma kutusu: üstte kapsam ve araçlar, ortada soru, sağda gönder; altında gönderilecek özeti.
    const send = h("div", { class: "cm-ai__send" },
      h("div", { class: "cm-ai__box" },
        h("div", { class: "cm-ai__boxbar" },
          this.scopeBtn,
          h("button", { class: "cm-ai__iconbtn", "aria-label": "Alan seç (Shift A)", title: "Alan seç: sayfada sormak istediğin yeri çerçevele; şekil, formül ve tablolar da görülür (Shift A)", onclick: () => this.actions.pickArea() }, icon("area")),
          this.imgBtn,
        ),
        h("div", { class: "cm-ai__row" }, this.input, this.sendBtn),
      ),
      this.sentLine,
      this.preview,
    );
    this.el = h("aside", { class: "cm-panel cm-ai", "aria-label": "AI" }, head, this.list, send);
    this.renderScope();
    this.renderEmpty();
  }

  /** Paneli göstermeden önce: kapsamı, sayıları ve gönderilecek satırını tazele. */
  refresh(): void {
    const s = this.actions.settings();
    if (s.mode === "off") return;
    // Mod rozeti yalnızca nerede çalıştığını söyler: cihazda / yerelde yeşil daire, bulut turuncu kare.
    const cloud = AI_PROVIDERS[s.mode].cloud;
    this.mode.className = `cm-ai__mode${cloud ? " cm-ai__mode--cloud" : ""}`;
    this.mode.textContent = `${cloud ? "Bulut" : AI_PROVIDERS[s.mode].short} · ${aiModelLabel(s)}`;
    this.renderQuick();
    this.renderScope();
    preconnect(s.mode);
    void this.loadPreview();
    if (!this.historyLoaded) {
      this.historyLoaded = true;
      void this.actions.loadHistory().then((turns) => {
        if (!turns.length || this.history.length) return;
        this.history = turns;
        this.list.replaceChildren();
        for (const t of turns) this.renderTurn(t);
        this.appendWarning();
      });
    }
  }

  /** Dosya kapanınca/değişince yeni dosyanın geçmişi yüklensin. */
  reset(): void {
    this.history = [];
    this.historyLoaded = false;
    this.renderEmpty();
  }

  private clear(): void {
    if (this.abort) return;
    this.history = [];
    this.actions.saveHistory([]);
    this.renderEmpty();
    toast("Sohbet temizlendi");
  }

  private renderTurn(t: SavedTurn): void {
    const turn = h("div", { class: "cm-ai__turn" },
      h("div", { style: "display:flex;flex-direction:column" },
        h("div", { class: "cm-ai__ctx", style: "align-self:flex-end", text: `${t.label} · ${num(t.chars)} karakter gönderildi` }),
        h("div", { class: "cm-ai__q", text: t.question }),
      ),
    );
    const answer = h("div", { class: "cm-ai__a" });
    this.renderAnswer(answer, t.answer, true);
    turn.append(answer, this.usageLine(t.model, t.usage), this.answerActions(t.answer, t.question, "page"));
    this.list.append(turn);
  }

  /** Her cevabın altında: kaç token, yaklaşık ne kadar (fiyatı bilinen modellerde). */
  private usageLine(model: string, u?: Usage, time?: { first: number | null; total: number }): HTMLElement {
    const parts: string[] = [];
    // Süre: yavaşlık modelden mi (ilk kelime geç) yoksa uzun cevaptan mı (toplam uzun) anlaşılsın.
    const sec = (ms: number) => `${(ms / 1000).toFixed(1).replace(".", ",")} sn`;
    if (time) parts.push(time.first !== null ? `ilk kelime ${sec(time.first)} · toplam ${sec(time.total)}` : `toplam ${sec(time.total)}`);
    if (u) {
      const cost = estimateCost(model, u);
      parts.push(`${num(u.input)} giriş + ${num(u.output)} çıkış token${cost !== null ? ` · yaklaşık ${formatCost(cost)}` : ""}`);
    }
    if (!parts.length) return h("span");
    return h("div", { class: "cm-ai__usage cm-num", title: "İlk kelime: soruyu gönderdikten sonra cevabın ilk parçasının geldiği an" }, parts.join(" · "));
  }

  private appendWarning(): void {
    const warn = this.list.querySelector(".cm-ai__warn")
      ?? h("p", { class: "cm-muted cm-ai__warn", style: "margin:0;font-size:12px;line-height:16px", text: "AI yanılabilir. Sadece kaynak gösterdiği yerlere güven; kaynağı olmayan (soluk) cümleyi kontrol et." });
    this.list.append(warn);
  }

  /** Alan seçildi: kapsam Alan olur, imleç girişte. */
  areaPicked(): void {
    this.setScope("area");
    this.input.focus();
  }

  /** Seçim araç çubuğundaki Sor (A): seçim kapsam olarak girişe yerleşir, imleç girişte. */
  askAboutSelection(): void {
    this.setScope("selection");
    this.input.focus();
  }

  focus(): void {
    this.input.focus();
  }

  /** Sayfa değişince "Bu sayfa" kapsamı da değişir. */
  pageChanged(): void {
    if (!(this.scope === "page" || this.scope === "section") || this.abort) return;
    // Kaydırırken her sayfada değil, durunca: bölüm kapsamında onlarca sayfanın metni okunur.
    clearTimeout(this.pageTimer);
    this.pageTimer = window.setTimeout(() => void this.loadPreview(), 250);
  }
  private pageTimer = 0;

  selectionChanged(): void {
    if (this.scope === "selection" && !this.abort) void this.loadPreview();
  }

  private setScope(s: Scope): void {
    this.scope = s;
    this.renderScope();
    void this.loadPreview();
  }

  private renderScope(): void {
    const label = SCOPES.find(([s]) => s === this.scope)?.[1] ?? "Bu sayfa";
    this.scopeBtn.replaceChildren(icon(this.scope === "area" ? "area" : "doc"), h("span", { text: label }), icon("chev"));
    this.scopeBtn.setAttribute("aria-label", `Kapsam: ${label}`);
    // Görüntü düğmesi yalnızca görüntü gönderilebilen kapsam ve sağlayıcıda.
    this.imgBtn.hidden = !(this.actions.vision() && (this.scope === "page" || this.scope === "area"));
  }

  /** Sohbet varken hızlı istekler başlıktaki şimşek menüsünde. */
  private quickMenu(): void {
    const items = [...this.quick.querySelectorAll<HTMLButtonElement>("button")].map((b) => ({ label: b.textContent?.replace(/\s*\d+$/, "").trim() ?? "", run: () => b.click(), disabled: b.disabled }));
    const anchor = this.el.querySelector<HTMLElement>(".cm-ai__tools .cm-ai__iconbtn")!;
    openMenu(anchor, items.filter((i) => !i.disabled), "right");
  }

  private growInput(): void {
    this.input.style.height = "auto";
    this.input.style.height = `${Math.min(160, this.input.scrollHeight)}px`;
  }

  /** Tam ekran: AI sütunu belge alanının yerini alır; Esc ya da aynı düğme geri getirir. */
  setFull(on: boolean): void {
    this.full = on;
    this.fullBtn.replaceChildren(icon(on ? "collapse" : "expand"));
    this.fullBtn.setAttribute("aria-label", on ? "Tam ekrandan çık" : "Tam ekran");
    this.fullBtn.title = on ? "Tam ekrandan çık (Esc)" : "Tam ekran";
    this.fullBtn.setAttribute("aria-pressed", String(on));
    this.actions.fullscreen?.(on);
  }

  get isFull(): boolean {
    return this.full;
  }

  private renderQuick(): void {
    const c = this.actions.counts();
    const chip = (label: Node[], scope: Scope, q: string, disabled = false) =>
      h("button", { class: "cm-ai__suggest", disabled, onclick: () => this.run(q, scope) }, ...label);
    this.quick.replaceChildren(
      chip([document.createTextNode("Bu sayfayı özetle")], "page", "Bu sayfayı kısa maddeler halinde özetle."),
      chip([marker(2), document.createTextNode(" Anlamadıklarımı açıkla "), h("span", { class: "cm-num", text: num(c.hl2) })], "hl2",
        "\"Anlamadım\" olarak işaretlediğim yerleri tek tek, basitçe ve birer örnekle açıkla.", c.hl2 === 0),
      chip([document.createTextNode("Sınav sorusu üret")], "page", "Bu sayfadan 3 sınav sorusu üret. Her birinin altına kısa cevabını ve kaynağını yaz."),
      chip([marker(4), document.createTextNode(" Tanımları açıkla "), h("span", { class: "cm-num", text: num(c.hl4) })], "hl4",
        "\"Tanım\" olarak işaretlediğim tanımları kendi cümlelerinle, birer örnekle açıkla.", c.hl4 === 0),
      chip([document.createTextNode("Kart öner "), h("span", { class: "cm-num", text: num(c.hl2 + c.hl4) })], "hl24", CARD_PROMPT, c.hl2 + c.hl4 === 0),
      chip([document.createTextNode("Notlarımı düzenle")], "highlights",
        "Vurgularımı, notlarımı ve yazdıklarımı düzenli bir çalışma notuna dönüştür: konulara göre grupla, her grubun başına kısa bir başlık satırı yaz, altına maddeler. Sayfa sırasını koru, tekrarları birleştir, her maddeye kaynağını ekle."),
      chip([document.createTextNode("Bu sayfayı çevir")], "page",
        "Bu sayfanın metnini Türkçeye çevir; metin zaten Türkçeyse İngilizceye çevir. Teknik terimlerin aslını parantez içinde bırak. Paragraf paragraf ilerle."),
    );
  }

  private renderEmpty(): void {
    this.list.replaceChildren(
      h("div", { class: "cm-ai__empty" },
        h("div", { class: "cm-ai__emptyicon", "aria-hidden": "true" }, icon("sparkle")),
        h("p", { class: "cm-ai__emptytitle", text: "Bu belge hakkında sor" }),
        h("p", { class: "cm-muted", text: "Cevaplar sayfa etiketiyle gelir; etikete gelince dayandığı yer sayfada gösterilir." }),
        this.quick,
        h("p", { class: "cm-ai__hint" }, kbd("Shift A"), " alan seç · ", kbd("A"), " seçimi sor · ", kbd("Ctrl J"), " paneli aç"),
      ),
    );
  }

  private async loadPreview(): Promise<void> {
    const run = ++this.previewRun;
    this.sentLine.textContent = "Gönderilecek metin hazırlanıyor…";
    const ctx = await this.actions.context(this.scope, this.withImage && "later");
    if (run !== this.previewRun) return;
    if ("error" in ctx) {
      this.ctx = null;
      this.sentLine.replaceChildren(h("span", { class: "cm-ai__err", text: ctx.error }));
      this.preview.hidden = true;
      return;
    }
    this.ctx = ctx;
    this.edited = false;
    this.preview.value = ctx.pages.map((p) => p.text.trim()).join("\n\n");
    this.renderSent();
  }

  /** Gönderilecek: sayfa 112 metni · 1.240 karakter — her istekte, Sor'un hemen altında. */
  private renderSent(): void {
    if (!this.ctx) return;
    const chars = this.edited ? this.preview.value.trim().length : contextChars(this.ctx);
    const toggle = h("button", { class: "cm-linkbtn", "aria-expanded": String(!this.preview.hidden), onclick: () => {
      this.preview.hidden = !this.preview.hidden;
      this.renderSent();
    } }, this.preview.hidden ? "Göster" : "Gizle");
    // Sade özet: "sayfa 15 · 48 karakter + görüntü · Göster"; alan seçiliyse küçük önizleme.
    this.sentLine.replaceChildren(
      ...(this.ctx.image ? [h("img", { class: "cm-ai__mini", src: this.ctx.image.thumb, alt: "" })] : []),
      h("span", { text: `${this.ctx.label}${this.edited ? " (kırpıldı)" : ""} · ${num(chars)} karakter${this.ctx.image || this.ctx.imageLater ? " + görüntü" : ""}` }),
      toggle,
    );
  }

  /** Gönderilecek kapsam: kullanıcı önizlemeyi kırptıysa kırpılmış metin. */
  private outgoing(): AiContext | null {
    if (!this.ctx) return null;
    if (!this.edited) return this.ctx;
    const page = this.ctx.pages[0]?.page ?? 0;
    return { label: `${this.ctx.label} (kırpıldı)`, pages: [{ page, text: this.preview.value }], image: this.ctx.image, imageLater: this.ctx.imageLater };
  }

  private submit(): void {
    const q = this.input.value.trim();
    if (!q) {
      this.input.focus();
      return;
    }
    this.input.value = "";
    void this.run(q, this.scope, true);
  }

  private stop(): void {
    this.abort?.abort();
  }

  private async run(question: string, scope: Scope, useCurrent = false): Promise<void> {
    if (this.abort) return;
    const s = this.actions.settings();
    if (!client.ready(s)) {
      toast("Önce Ayarlar > AI'dan API anahtarını gir.");
      this.actions.openSettings();
      return;
    }
    let ctx: AiContext | null;
    if (useCurrent || scope === this.scope) {
      ctx = this.outgoing();
    } else {
      const c = await this.actions.context(scope, this.withImage);
      if ("error" in c) {
        toast(c.error);
        return;
      }
      ctx = c;
    }
    if (!ctx) {
      toast("Bu kapsamda gönderilecek metin yok. Başka bir kapsam seç.");
      return;
    }
    if (ctx.imageLater && !ctx.image) {
      // Önizlemede çizilmeyen sayfa görüntüsü şimdi hazırlanır (kırpılmış metin korunur).
      const full = await this.actions.context(scope, true);
      ctx = { ...ctx, image: "error" in full ? undefined : full.image, imageLater: false };
    }
    if (s.mode === "device" && contextChars(ctx) > DEVICE_MAX_CHARS) {
      toast(`Cihazdaki model en fazla ${num(DEVICE_MAX_CHARS)} karakter okuyabilir; bu kapsam ${num(contextChars(ctx))}. Seçim ya da Bu sayfa kapsamını kullan, ya da metni kırp.`, undefined, 7000);
      return;
    }
    // İlk soruda boş durum (öneriler) kalkar; öneriler başlıktaki şimşek menüsünde kalır.
    if (this.list.querySelector(".cm-ai__turn") === null) this.list.replaceChildren();

    const turn = h("div", { class: "cm-ai__turn" },
      h("div", { style: "display:flex;flex-direction:column" },
        h("div", { class: "cm-ai__ctx" },
          ctx.image ? h("img", { class: "cm-ai__thumb", src: ctx.image.thumb, alt: "Gönderilen görüntü" }) : null,
          h("span", { text: `${ctx.label} · ${num(contextChars(ctx))} karakter${ctx.image ? " + görüntü" : ""}` })),
        h("div", { class: "cm-ai__q", text: question }),
      ),
    );
    const answer = h("div", { class: "cm-ai__a" }, h("p", { class: "cm-ai__thinking", "aria-label": "Düşünüyor" }, h("i"), h("i"), h("i")));
    turn.append(answer);
    this.list.append(turn);
    turn.scrollIntoView({ block: "end" });

    this.abort = new AbortController();
    this.sendBtn.replaceChildren(icon("stop"));
    this.sendBtn.setAttribute("aria-label", "Durdur (Esc)");
    this.sendBtn.title = "Durdur (Esc)";
    this.sendBtn.classList.add("is-stop");
    let text = "";
    let frame = 0;
    const t0 = performance.now();
    let first: number | null = null;
    const model = s.mode === "off" ? "" : s.models[s.mode];
    try {
      const res = await client.ask(s, {
        history: this.history,
        ctx,
        question,
        image: ctx.image ? { base64: ctx.image.base64, mediaType: ctx.image.mediaType } : undefined,
        signal: this.abort.signal,
        // Cevap parça parça gelir; her parçada baştan çizmek uzun cevapta arayüzü kasar: en çok ~12 kez/sn çizilir.
        onText: (d) => {
          text += d;
          first ??= performance.now() - t0;
          if (frame) return;
          frame = window.setTimeout(() => {
            frame = 0;
            this.renderAnswer(answer, text, false);
          }, text.length < 400 ? 30 : 80);
        },
        onNotice: (t) => turn.append(h("p", { class: "cm-ai__usage", text: t })),
        // Cihazda: ilk cevapta model indirilip hazırlanırken ilerleme.
        onProgress: (ratio, info) => {
          answer.replaceChildren(
            h("p", { class: "cm-muted", text: `Model hazırlanıyor · %${Math.round(ratio * 100)} — ilk seferde indirilir, sonra bu tarayıcıda kalır.` }),
            h("div", { class: "cm-drop__progress" }, h("div", { style: `width:${Math.round(ratio * 100)}%` })),
            h("p", { class: "cm-ai__usage", text: info }),
          );
        },
      });
      clearTimeout(frame);
      if (res.stop === "refusal" && !res.text.trim()) {
        this.renderError(answer, { title: "AI bu isteği cevaplamadı", text: "Soruyu ya da kapsamı değiştirip yeniden dene." });
      } else {
        this.renderAnswer(answer, res.text, true);
        const saved: SavedTurn = { question, answer: res.text, label: ctx.label, chars: contextChars(ctx), at: Date.now(), model, usage: res.usage };
        this.history.push(saved);
        this.actions.saveHistory(this.history);
        if (res.usage) {
          this.spent += estimateCost(model, res.usage) ?? 0;
          this.spentEl.textContent = this.spent ? formatCost(this.spent) : "";
        }
        turn.append(this.usageLine(model, res.usage, { first, total: performance.now() - t0 }), this.answerActions(res.text, question, scope));
        if (question === CARD_PROMPT) {
          const n = this.actions.suggestCards(res.text);
          if (!n) answer.append(h("p", { class: "cm-muted", text: "Cevapta kart biçimi bulunamadı; yeniden üretmeyi dene." }));
        }
        if (res.stop === "max_tokens") answer.append(h("p", { class: "cm-muted", text: "Cevap uzunluk sınırında kesildi." }));
        // Gemini, belgeden uzun alıntıyı telif kaygısıyla keser (RECITATION): yazılan kısım kalır, nedeni söylenir.
        if (res.stop === "recitation" || res.stop === "refusal") answer.append(h("p", { class: "cm-muted", text: "Sağlayıcı cevabı yarıda kesti (belgeden uzun alıntı ya da içerik kuralı). Yeniden üret ya da soruyu \"kendi cümlelerinle açıkla\" diye sor." }));
      }
    } catch (err) {
      clearTimeout(frame);
      if (text) this.renderAnswer(answer, text, true);
      this.renderError(answer, await client.friendlyError(s, err), !!text);
      if (text) turn.append(this.answerActions(text, question, scope));
    } finally {
      this.abort = null;
      this.sendBtn.replaceChildren(icon("send"));
      this.sendBtn.setAttribute("aria-label", "Sor (Enter)");
      this.sendBtn.title = "Sor (Enter)";
      this.sendBtn.classList.remove("is-stop");
      this.appendWarning();
    }
  }

  private renderError(answer: HTMLElement, e: { title: string; text: string }, keep = false): void {
    const box = h("div", { class: "cm-notice cm-notice--err", role: "alert" },
      h("span", { class: "cm-notice__sym", "aria-hidden": "true", text: "×" }),
      h("div", {}, h("p", { class: "cm-notice__title", text: e.title }), h("p", { class: "cm-notice__text", style: "margin:0", text: e.text })),
    );
    if (keep) answer.append(box);
    else answer.replaceChildren(box);
  }

  /** Cevap: paragraflar ve maddeler; her kaynak bir sayfa etiketi, kaynaksız cümle soluk. */
  private renderAnswer(el: HTMLElement, text: string, final: boolean): void {
    // Matematik ($…$) yer tutucuyla korunur: cümle bölme ve kaynak etiketleri onu bölmesin.
    const original = text;
    const math = protectMath(original);
    if (math.text !== original && !mathReady()) void ensureKatex().then(() => final && el.isConnected && this.renderAnswer(el, original, true));
    text = math.text;
    const frag = document.createDocumentFragment();
    let list: HTMLUListElement | null = null;
    for (const block of text.split(/\n{2,}/)) {
      for (const line of block.split("\n")) {
        if (!line.trim() || /^\s*([-*_])\1{2,}\s*$/.test(line)) continue;
        // Model istemi dinlemeyip Markdown başlığı yazarsa (# Başlık) kalın paragraf olur, "#" görünmez.
        const heading = /^\s*#{1,6}\s+/.test(line);
        const bullet = !heading && /^\s*[-•*+]\s+/.test(line);
        const p = bullet ? h("li") : h("p", heading ? { class: "cm-ai__h" } : {});
        for (const s of segment(line.replace(/^\s*(?:#{1,6}|[-•*+])\s+/, ""))) {
          const span = h("span", { class: final && !s.cites.length ? "cm-ai__nosrc" : "" }, s.text);
          for (const c of s.cites) span.append(" ", this.citeChip(c));
          p.append(span, " ");
        }
        if (bullet) {
          list ??= frag.appendChild(h("ul"));
          list.append(p);
        } else {
          list = null;
          frag.append(p);
        }
      }
      list = null;
    }
    el.replaceChildren(frag);
    math.restore(el);
    inlineMarkdown(el, final);
  }

  private citeChip(c: Cite): HTMLElement {
    const b = h("button", { class: "cm-src", title: c.quote ? `„${c.quote}"` : `Sayfa ${c.page + 1}`, onclick: () => this.actions.citeJump(c) }, `s. ${num(c.page + 1)}`);
    b.addEventListener("mouseenter", () => this.actions.citeHover(c));
    b.addEventListener("focus", () => this.actions.citeHover(c));
    b.addEventListener("mouseleave", () => this.actions.citeHover(null));
    b.addEventListener("blur", () => this.actions.citeHover(null));
    return b;
  }

  /** AI çıktısı kullanıcının verisine onaysız girmez: not yalnızca açık bir tıkla ve "AI" etiketiyle eklenir. */
  private answerActions(text: string, question: string, scope: Scope): HTMLElement {
    const cites = segment(text.replace(/\n/g, " ")).flatMap((s) => s.cites);
    const page = cites[0]?.page ?? this.ctx?.pages[0]?.page ?? 0;
    const quoted = cites.filter((c) => c.quote);
    // Cevap altı: tek sıra, simgeli küçük düğmeler (ad ipucunda).
    const act = (name: string, label: string, run: () => void, extra: Record<string, string | boolean> = {}) =>
      h("button", { class: "cm-ai__act", "aria-label": label, title: label, onclick: run, ...extra }, icon(name), h("span", { text: label }));
    const hlBtn = act("highlight", "Kaynakları vurgula", () => {}, { "aria-haspopup": "menu", disabled: !quoted.length });
    if (!quoted.length) hlBtn.title = "Bu cevapta alıntılı kaynak yok";
    hlBtn.addEventListener("click", () => openMenu(hlBtn, COLORS.map((c) => ({
      label: `${this.actions.colorName(c)} · ${c}`,
      run: () => void this.actions.highlightCites(quoted, c).then((n) => toast(n ? `${num(n)} kaynak vurgulandı` : "Alıntılar sayfada birebir bulunamadı.")),
    }))));
    return h("div", { class: "cm-ai__acts" },
      act("sticky", "Not olarak ekle", () => this.actions.addNote(page, mathToPlain(plainText(text)))),
      hlBtn,
      act("copy", "Kopyala", () => void navigator.clipboard.writeText(mathToPlain(plainText(text))).then(() => toast("Kopyalandı"), () => toast("Kopyalanamadı"))),
      act("undo", "Yeniden üret", () => {
        this.history = this.history.filter((t) => t.answer !== text);
        this.actions.saveHistory(this.history);
        void this.run(question, scope);
      }),
    );
  }
}

/**
 * Cevaptaki satır içi Markdown (**kalın**, *eğik*, `kod`): işaretler ekranda görünmesin.
 * Matematik öğelerine dokunulmaz. Akış bitince eşi kalmamış "**" de silinir.
 */
function inlineMarkdown(root: HTMLElement, final: boolean): void {
  const MD = /\*\*(?=\S)([^*]+?)\*\*|__(?=\S)([^_]+?)__|(?<![\w*])\*(?=\S)([^*\n]+?)\*(?![\w*])|`([^`\n]+)`/g;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement?.closest(".cm-math, .cm-src") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  const nodes: Text[] = [];
  while (walker.nextNode()) if (/[*_`]/.test((walker.currentNode as Text).data)) nodes.push(walker.currentNode as Text);
  for (const node of nodes) {
    const data = node.data;
    MD.lastIndex = 0;
    if (!MD.test(data)) {
      if (final && data.includes("**")) node.data = data.replace(/\*\*/g, "");
      continue;
    }
    MD.lastIndex = 0;
    const frag = document.createDocumentFragment();
    let last = 0;
    for (const m of data.matchAll(MD)) {
      frag.append(data.slice(last, m.index));
      const [, b1, b2, it, code] = m;
      frag.append(code !== undefined ? h("code", { text: code }) : it !== undefined ? h("em", { text: it }) : h("strong", { text: b1 ?? b2 }));
      last = m.index! + m[0].length;
    }
    const rest = data.slice(last);
    frag.append(final ? rest.replace(/\*\*/g, "") : rest);
    node.replaceWith(frag);
  }
}

/** Panel açılınca sağlayıcıya bağlantı (DNS + TLS) önceden kurulur: ilk sorudaki bekleme kısalır. */
const ORIGINS: Partial<Record<string, string>> = {
  anthropic: "https://api.anthropic.com", openai: "https://api.openai.com", gemini: "https://generativelanguage.googleapis.com",
  groq: "https://api.groq.com", openrouter: "https://openrouter.ai",
};
function preconnect(mode: string): void {
  const href = ORIGINS[mode];
  if (!href || document.head.querySelector(`link[rel="preconnect"][href="${href}"]`)) return;
  document.head.append(h("link", { rel: "preconnect", href, crossorigin: "anonymous" }));
}
