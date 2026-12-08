<p align="center">
  <img src="public/icon.svg" width="112" height="112" alt="Defter logosu">
</p>

<h1 align="center">Defter</h1>

<p align="center">
  Ders PDF'lerini oku, vurgula, elle not al ve sınava tekrar et.<br>
  Tamamen tarayıcıda çalışır; dosyan bilgisayarından çıkmaz.
</p>

<p align="center">
  <a href="https://calisma-masasi-cyan.vercel.app"><b>Uygulamayı aç</b></a> ·
  <a href="docs/ayrintilar.md">Özellikler</a> ·
  <a href="docs/tasarim-sistemi.md">Tasarım sistemi</a>
</p>

<p align="center">
  <img src="docs/media/okuyucu.png" width="900" alt="Defter okuyucusu: ders PDF'inde dört renkte vurgular, sağda İşaretler paneli ve bir not">
</p>

---

Defter, ders slaytlarını ve kitap PDF'lerini tek yerde çalışmak için yapıldı. Sunucusu, hesabı ve reklamı yok. Dosyalar, vurgular ve notlar bu tarayıcıda kalır. Yüklenebilir (PWA) ve çevrimdışı açılır.

> Eski adı **Çalışma Masası**. Kayıtlı dosyalar, vurgular ve eski yedekler olduğu gibi açılır.

## Neler yapar

| Mod | Ne işe yarar |
| --- | --- |
| **Oku** `Alt 1` | Dört renkli vurgu, not, arama, içindekiler, kaldığın yerden devam. |
| **Yaz** `Alt 2` | Kalem, fosforlu, metin kutusu, yapışkan not, şekil, kement, silgi. |
| **Düzenle** `Alt 3` | Sayfaları sırala, döndür, sil, ekle, PDF birleştir; kayıt yeni kopyaya. |
| **Tekrar** `Alt T` | Vurgulardan kartlar ve aralıklı tekrar. |

Ayrıca: dersler halinde Kitaplık, dışa aktarma (Markdown, vurgulu PDF, Word, PowerPoint, PNG), yedek ve paylaşım paketi, taranmış sayfalar için tarayıcıda OCR, ders ses kaydı.

<p align="center"><img src="docs/media/vurgu.gif" width="900" alt="Metin seçilip vurgulanıyor, panelde vurguya not ekleniyor"></p>

<p align="center"><img src="docs/media/yaz.gif" width="900" alt="Yaz modunda formülün etrafına daire çiziliyor, otomatik düzeliyor, ok ve metin kutusu ekleniyor"></p>

<table>
  <tr>
    <td width="50%"><img src="docs/media/kitaplik.png" alt="Kitaplık: kaldığın yerden devam kartı, dersler ve son açılan PDF'ler"><br><sub><b>Kitaplık</b></sub></td>
    <td width="50%"><img src="docs/media/yaz-modu.png" alt="Yaz modu: araç paleti, elips, ok ve el yazısı not"><br><sub><b>Yaz modu</b></sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/media/tekrar.png" alt="Tekrar modu: vurgudan oluşturulmuş soru kartı"><br><sub><b>Tekrar</b></sub></td>
    <td width="50%"><img src="docs/media/koyu.png" alt="Koyu tema: sayfa ters çevrilmeden yumuşatılmış"><br><sub><b>Koyu tema</b></sub></td>
  </tr>
</table>

## AI yardımcısı

Varsayılan olarak kapalı. Açınca sağ panelde (`Ctrl J`) belge hakkında soru sorarsın; cevaplar sayfa etiketiyle gelir, etikete tıklayınca o yere gidilir.

- **Sağlayıcılar:** Gemini, Groq ve OpenRouter (ücretsiz katman), Claude ve OpenAI (kendi anahtarınla), Ollama / LM Studio ya da tamamen bu cihazda (WebGPU).
- **Ne gönderilir:** yalnızca seçtiğin kapsam (seçim, sayfa, bölüm, vurgular ya da çerçevelediğin alan). Gönderilecek metin soruyu sormadan önce görünür.
- **Neler var:** özet, açıklama, sınav sorusu, quiz, kart önerisi, çeviri, alan seçip şekil/formül sorma.

## Gizlilik

- Dosyalar ve işaretler yalnızca bu tarayıcıda (IndexedDB, OPFS) durur.
- Üçüncü taraf script yok. Dışarıya yalnızca seçtiğin AI sağlayıcısına ve cihazda model indirmeye bağlantı açılır.
- API anahtarları yalnızca bu tarayıcıda saklanır, yedeğe girmez.

## Geliştirme

```bash
npm install
npm run dev      # geliştirme sunucusu
npm test         # birim testleri (vitest)
npm run e2e      # uçtan uca testler (Playwright; önce: npx playwright install)
npm run build    # dist/ (herhangi bir statik sunucuda çalışır)
```

`main` branch'ine her push Vercel'de otomatik yayınlanır. Ayrıntılı özellikler [`docs/ayrintilar.md`](docs/ayrintilar.md), etkileşim kuralları ve riskler [`docs/`](docs/) altında; tasarım token'larının tek kaynağı [`design/tokens.json`](design/tokens.json).
