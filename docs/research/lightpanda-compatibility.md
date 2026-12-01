# Kompatibilitas Atlas Bot dengan Lightpanda

Tanggal penilaian: 28 November 2026.

**Catatan historis:** riset ini merekam baseline sebelum migrasi headless.
Lightpanda/fallback desktop tidak dipilih untuk implementasi. Runtime kemudian
dimigrasikan ke Chrome headless dan, pada 30 November 2026, ke Camoufox headless;
lihat [checklist migrasi](../design/headless-linux-checklist.md).

## Kesimpulan

**Kompatibel sebagian, tetapi bukan pengganti langsung Google Chrome untuk implementasi saat ini.** Core Node.js dapat dipertahankan; banyak primitif otomasi DOM sudah tersedia. Penghalang utamanya adalah **banyak context pada satu koneksi browser global**, **workflow operator melalui headed Chrome/noVNC**, dan **user-agent Chrome yang sengaja diabaikan Lightpanda**. [L2][L4][L5]

Rekomendasi: tetap gunakan Chrome sebagai default produksi. Lightpanda layak dievaluasi sebagai backend opsional dengan koneksi/proses terpisah per identitas/context dan fallback Chrome, bukan dengan sekadar mengganti executable atau `channel`.

Baseline Lightpanda: **stable 1.0.6**, dirilis 27 November 2026; tag mengarah ke commit `240f6b81a5d948301cc2c21bbef6d8c5580da09d`. Penilaian ini tidak mengasumsikan fitur PR atau nightly sudah tersedia di stable. [L0]

## Cakupan dan metode

- Audit statis source Atlas Bot pada commit `8fa02583f110e80919d835d67a6208e0de07b02e`.
- Playwright yang terpasang dan terkunci di `package-lock.json`: **1.61.1**; deklarasi dependency di `package.json`: `^1.61.1`.
- Dibandingkan dengan dokumentasi dan source resmi Lightpanda serta dokumentasi Playwright melalui Context7.
- Tidak menjalankan bot, tidak membaca credential atau isi session, tidak melakukan login Shopee/Netflix, dan tidak mengubah implementasi.
- “Kompatibel” pada laporan ini berarti sesuai arsitektur/API yang didokumentasikan, **bukan bukti sudah lulus end-to-end**. Dukungan protokol tidak otomatis membuktikan kecocokan situs, versi client, atau perilaku form.

## 1. Bagian yang sudah kompatibel

### Tidak bergantung pada engine browser

Komponen berikut tidak perlu diganti hanya karena engine browser berubah:

- **Core bisnis aplikasi**: EventBus, SQLite, antrean task, pembatalan melalui AbortSignal, penjadwalan, checkpoint follow-up, recovery order, dan outbox laporan. Konfigurasi pemilihan backend tetap perlu ditambahkan sebagaimana dijelaskan pada kategori 2.
- **HTTP ke Atlas**: pemetaan produk, pembuatan transaksi, pengambilan aturan email, dan pembaruan password/status akun menggunakan `fetch` di Node.js, bukan `page.evaluate(fetch)` atau API request browser. Bukti: `src/modules/shopee-order/api.ts:31,63`; `src/modules/netflix/api.ts:13,44`.
- **WebSocket Atlas dan penerimaan OTP/link reset**: `Connector` menggunakan paket Node `ws` (`src/core/Connector.ts:6,109`); validasi/deduplikasi event Netflix berjalan di server-side TypeScript (`src/modules/netflix/NetflixModule.ts:279–406`). Dukungan WebSocket *di halaman web* Lightpanda adalah persoalan terpisah.
- **Logika murni** seperti parsing harga/produk, penyusunan payload/pesan, pemilihan password, dan sanitasi kunci sesi. Keberhasilan bagian ini tidak membuktikan pengambilan data dari halaman akan berhasil.

### Primitif browser yang sudah mempunyai dukungan

Ini **dukungan tingkat fitur**, bukan klaim seluruh modul sudah dapat berjalan tanpa penyesuaian:

| Bagian di Atlas | Dukungan Lightpanda | Batas bukti |
| --- | --- | --- |
| Otomasi melalui Playwright | Integrasi resmi menggunakan `chromium.connectOverCDP()`. [L1] | Launcher Atlas masih harus diubah. Demo resmi yang diperiksa memakai `playwright-core ^1.64.0`, bukan 1.61.1. [L7] |
| CSS/data-attribute locator dan ekstraksi DOM | Contoh resmi memakai `getByText().click()`, CSS locator, `evaluateAll`, dan `getByRole('link')`. Cocok dengan pendekatan locator Atlas yang berbasis DOM. [L7] | Tidak membuktikan seluruh accessible-name/regex/placeholder/hidden-filter pada situs target. |
| Navigasi dan readiness | CDP menyediakan navigate, reload, DOMContentLoaded, load, dan lifecycle events. Atlas terutama memakai `domcontentloaded`. [L6] | Redirect, SPA URL, dan timeout `waitForURL` dengan 1.61.1 perlu diuji. |
| Beberapa page dalam satu context | Implementasi dan demo resmi menjalankan empat page secara bersamaan. [L7] | Halaman order/discovery/chat Shopee pada satu context bukan penghalang struktural; context berbeda tetap dibatasi. |
| JavaScript/DOM evaluation | Runtime evaluation dan mutasi DOM/style tersedia; `offsetHeight` serta `innerText` diimplementasikan. [L8] | `safeClick()` Shopee dapat memakai API tersebut, tetapi kesetaraan visibility/hit testing tidak otomatis terjamin. |
| Input dan keyboard | Input dispatch, penyisipan teks, checkbox, dan Enter memiliki implementasi/tes native; demo keyboard resmi tersedia. [L9] | Tidak sama dengan bukti bahwa `locator.pressSequentially/check/fill` versi 1.61.1 dan event handler Shopee/Netflix lulus. |
| Cookies dan localStorage | Cookie APIs CDP dan storage per origin tersedia. [L10] | Jangan langsung menyimpulkan `storageState()` pasti berhasil; lihat penyesuaian sesi di bawah. |

**Pembaruan penting dibanding informasi lama:** Lightpanda 1.0.6 mempunyai computed style, layout ringan, visibility, geometry, keyboard, dan screenshot PNG. Menyebutnya “tanpa CSS”, “tidak bisa keyboard”, “tidak bisa screenshot”, atau “hanya satu page” tidak akurat. Dukungan ini tetap **bukan kesetaraan rendering/interaksi Chrome**. [L0][L3][L7][L8][L9]

## 2. Bagian yang perlu mengubah implementasi

### A. Launcher, konfigurasi, dan lifecycle — wajib

- `src/utils/browser.ts:15–45,77–80,227–228`: ganti jalur Lightpanda dari `chromium.launch()` menjadi service `lightpanda serve` + `chromium.connectOverCDP()`. Jangan meneruskan `channel: "chrome"`, flag Blink, atau kewajiban `headless: false`. [L1]
- `src/core/ConfigLoader.ts:124–127` menolak `[app.headless]`; saat ini tidak ada konfigurasi provider/CDP endpoint di `src/types/config.type.ts`. Jadi ini bukan migrasi yang selesai hanya dengan mengubah TOML.
- `BrowserProcessManager` dan recycle `TaskManager` harus membedakan **ownership proses**, koneksi terputus, reconnect, dan restart service. Jika tujuannya membebaskan memori, menutup koneksi saja jangan dianggap setara restart proses. [P3]
- Ubah `Dockerfile:32–60`, `start.sh`, `docker-compose.yml`, serta dokumentasi deployment sesuai model service/backend. Jangan hapus stack desktop jika Chrome fallback masih dibutuhkan.

### B. Kepemilikan context dan paralelisme — perubahan arsitektur wajib

Atlas memiliki satu singleton browser (`src/utils/browser.ts:225`) yang dipakai semua `BaseModule.getOrCreateContext()` (`src/core/BaseModule.ts:113–158`). Netflix membuat context per task (`src/modules/netflix/NetflixModule.ts:86–119`), sedangkan Shopee mempertahankan context `shopee`.

Lightpanda 1.0.6 menolak context aktif kedua pada **koneksi CDP yang sama**. Solusi yang perlu dirancang: satu koneksi independen per context aktif, atau pool proses Lightpanda per identitas/context. Proses terpisah lebih sederhana untuk batas emulasi dan lifecycle; ini rekomendasi isolasi operasional, bukan klaim semua state pada satu service bocor. Jangan menyatukan akun berbeda ke satu context untuk menghindari error. [L2][L4]

Menurunkan `max_concurrent_tasks` menjadi 1 saja **tidak cukup**: context Shopee dapat tetap hidup saat satu task Netflix memerlukan context lain. Yang perlu diubah adalah kepemilikan koneksi/context, bukan hanya jumlah task yang dijalankan.

### C. Resource loading dan visibility — wajib dikonfigurasi dan diuji

Dalam mode `serve`, stylesheet eksternal tidak dimuat secara default. Aktifkan **`--load-resources stylesheet`** agar aturan CSS ikut menentukan computed styles. Jika diperlukan situs, aktifkan `iframe` dan `worker` secara eksplisit juga; opsi ini dapat diulang dan menggantikan default. Jangan mengaktifkan atau menonaktifkan semuanya tanpa pengujian. [L3]

Ini langsung memengaruhi:

- Login/status Netflix: `src/modules/netflix/helpers/auth.ts:37–66,83–101,213–220`.
- Hasil reset/ganti password: `src/modules/netflix/helpers/reset-password.ts:169–181,239–251,321–336`.
- Pilihan cabang pengiriman Shopee: `src/modules/shopee-order/helpers/order.helper.ts:52–74,186–235`.
- Dropdown/chat dan modal captcha: `src/modules/shopee-order/helpers/chatbox.helper.ts:16–83`.

Tidak perlu menulis ulang seluruh locator di muka. Pertahankan yang lolos fixture; ubah hanya locator/state check yang tidak ekuivalen. Layout ringan Lightpanda bukan Blink, sehingga geometry dan actionability tetap perlu pengujian tersendiri. `force: true` tidak memperbaiki state aplikasi yang salah. [L0][L8][P2]

### D. User-agent, locale, timezone, dan viewport

`src/utils/browser.ts:235–241` meminta Chrome 120/Windows, `id-ID`, dan `Asia/Jakarta`.

- **UA**: string saat ini mengandung `Mozilla`; Lightpanda sengaja mengabaikannya pada CDP. Pakai identitas Lightpanda yang valid atau hapus override untuk backend ini; jangan menganggap hasil context creation yang sukses berarti UA berhasil diterapkan. Mempertahankan UA Chrome persis seperti sekarang tidak didukung. [L3][L4]
- **Locale**: `setLocaleOverride` merupakan no-op untuk Intl; `Accept-Language`/navigator mendapat jalur tersendiri. Set **`--locale id-ID`** pada proses agar default Intl konsisten, bukan hanya mengandalkan `newContext({ locale })`. [L4]
- **Timezone**: default CDP override diterima tetapi diabaikan tanpa opt-in. Untuk kebutuhan Atlas yang sama di semua context, gunakan **`--timezone Asia/Jakarta`** pada proses. `--cdp-allow-timezone-override` mengaktifkan perubahan runtime tetapi efeknya **process-global**, bukan timezone independen per context. [L0][L4]
- **Viewport**: override ukuran diimplementasikan, jadi `1366×768` bukan otomatis blocker. Tetap periksa `window`, media query, dan geometry pada fixture. [L4]

### E. Sesi dan pemulihan autentikasi

Pertahankan desain snapshot JSON Atlas jika round-trip `newContext({ storageState })` → `storageState({ path })` lulus dengan Playwright 1.61.1. Belum ada bukti yang cukup untuk menyebut jalur tepat ini pasti kompatibel atau pasti tidak kompatibel. Playwright melakukan lebih dari satu perintah: cookies, halaman tambahan, utility-world evaluation, dan internal routing untuk memulihkan/mengambil localStorage. [L10]

Jika jalur snapshot gagal, diperlukan adapter cookies + storage per origin yang eksplisit, tanpa menghilangkan pemisahan sesi. Lightpanda punya native `--cookie`/`--cookie-jar`, tetapi format cookie-array tersebut **bukan** objek Playwright `{ cookies, origins }`, dan native cookie jar tidak otomatis menggantikan localStorage. Gunakan file berbeda per pemilik sesi agar penulis terakhir tidak menimpa sesi lain. [L3][L10]

Login manual di Chrome lalu transfer snapshot ke Lightpanda merupakan **eksperimen tersendiri**, bukan workaround yang terbukti: token/session mungkin terikat karakteristik client atau ditolak server setelah engine berubah. Jangan menganggap file JSON yang berhasil dibaca sebagai bukti masih login. [P4]

### F. Fokus halaman, form, dan pengujian

- `bringToFront()` dijawab sukses sebagai **no-op** oleh Lightpanda. Pemanggilan saat ini bukan blocker CDP, tetapi tidak membuat halaman terlihat oleh operator. Buat helper ini capability-aware dan ubah ekspektasi UI/runbook. [L6]
- Uji jalur Shopee `fill` → `press("Enter")` → `inputValue()`, termasuk multiline/emoji; serta Netflix `pressSequentially`, `isChecked`, dan `check`. Belum ada alasan sumber untuk langsung mengganti semua API tersebut. [L9]
- Adaptasi tes headed-only dan tambahkan integration/contract tests browser nyata. Tes stub yang ada tidak dapat memvalidasi kombinasi Lightpanda 1.0.6 + Playwright 1.61.1. [L7]

## 3. Bagian yang tidak kompatibel dengan Lightpanda 1.0.6

Kategori ini menyebut **perilaku yang tidak dapat dipertahankan sebagaimana sekarang**, bukan menyatakan semua fitur bisnis mustahil dipindahkan.

| Perilaku yang dibutuhkan sekarang | Ketidakcocokan yang terkonfirmasi | Implikasi |
| --- | --- | --- |
| Beberapa context aktif melalui satu objek browser/koneksi global | `Target.createBrowserContext` kedua menghasilkan `-32000: Cannot have more than one browser context at a time`. [L2] | Model banyak akun/modul/tugas Atlas tidak dapat dipertahankan pada satu koneksi. Perlu redesign seperti kategori 2, bukan retry error. PR multi-context yang diperiksa belum merge/release. [L12] |
| Headed browser yang dapat dioperasikan lewat Xvfb/noVNC | Lightpanda bukan desktop Chrome dan tidak menyediakan jendela interaktif untuk runbook yang ada. [L5] | Login, captcha, atau recovery manual pada page yang sama melalui noVNC tidak tersedia. `headless: false`/`bringToFront` tidak menambahkan GUI. |
| UA Mozilla/Chrome persis seperti yang di-hardcode Atlas | Kebijakan CLI melarang `Mozilla`; CDP mengabaikan nilai tersebut dengan warning. [L3][L4] | Strategi identitas Chrome sekarang tidak bisa dipertahankan lewat opsi Playwright biasa. Ini tidak otomatis membuktikan Shopee/Netflix akan menolak Lightpanda—penerimaan situs masih belum diuji. |
| Interaksi visual manusia yang memerlukan gambar/canvas seperti browser penuh | Tidak ada GUI; image loading hanya mengambil metadata/dimensi, bukan decoding gambar, dan canvas painting bukan rendering Chrome. Screenshot PNG yang ada tidak mengubah hal ini. [L0][L3][L11] | Jalur captcha visual/slider melalui desktop yang sekarang diandalkan tidak dapat direplikasi apa adanya. Bukan klaim bahwa semua jenis captcha pasti mustahil. |

**Yang tidak tepat dimasukkan sebagai “tidak kompatibel”:** seluruh CSS, seluruh `getByRole`, seluruh input keyboard, semua session persistence, banyak page dalam satu context, atau modul Netflix hanya karena Netflix memakai DRM untuk video. Project ini mengelola akun/password; tidak ada pemutaran video/DRM dalam source yang diaudit. [L7][L8][L9][L10]

**Yang masih belum diketahui:** keberhasilan login/anti-bot Shopee dan Netflix, seluruh contract chat realtime, kompatibilitas snapshot 1.61.1, dan kesetaraan locator/form pada DOM aktual. Catat sebagai *belum terverifikasi*, bukan mengklaim situs tersebut pasti kompatibel atau pasti tidak kompatibel.

## Penilaian per modul

| Area | Penilaian | Alasan utama |
| --- | --- | --- |
| Core Node.js, database, komunikasi Atlas, validasi OTP/link | Dapat dipertahankan | Di luar engine browser. |
| Netflix login/MFA/reset/change password | Kandidat uji setelah adapter context, locale/timezone, CSS, dan sesi | Form DOM; tidak membutuhkan video. Task paralel tetap memerlukan pemisahan koneksi. Semua jalur autentikasi masih harus diuji di akun uji. |
| Shopee order discovery dan ekstraksi | Kandidat uji pada sesi yang valid | CSS/DOM dan navigasi tersedia; multi-page satu context didukung. Hidden state dan pemulihan login tetap berisiko. |
| Shopee pengiriman/chat/auto-reply/follow-up | Risiko migrasi lebih tinggi | Tindakan mengubah state bisnis, keyboard/event handler dan layanan realtime harus benar; captcha/operator recovery tidak tersedia seperti sekarang. |
| Verifikasi WhatsApp | Menunggu link dikonfirmasi dari perangkat lain belum tentu bermasalah | Timer/URL wait bukan kebutuhan GUI. Namun setiap langkah yang memerlukan klik/scan/visual di browser membutuhkan jalur pengganti; belum diuji. |
| Operasional manual noVNC | Tidak dapat digantikan Lightpanda | Memerlukan browser desktop interaktif. |

## Peta ketergantungan browser di project

| Area | Bukti source | Perilaku sekarang |
| --- | --- | --- |
| Peluncuran browser | `src/utils/browser.ts:15–45,77–80,225–246` | Google Chrome melalui `chromium.launch()`, `headless: false` dipaksakan, flag khusus Chromium/Blink, viewport, user-agent, locale, dan timezone. |
| Sesi dan isolasi | `src/utils/browser.ts:231–266`; `src/core/BaseModule.ts:113–158,215–237` | Named context per instance/tugas, pemulihan dan penyimpanan cookies/localStorage lewat `storageState` JSON. Bukan profil Chrome persisten/user-data-dir. |
| Paralelisme | `src/modules/shopee-order/ShopeeOrderModule.ts:219–241,349–402,723–742`; `src/modules/netflix/NetflixModule.ts:86–128` | Shopee mempunyai halaman discovery, chat, dan task; Netflix memakai context tersendiri per task dengan nama penyimpanan sesi per email. |
| Fokus halaman | `src/core/BaseModule.ts:161–178,773–784` | `bringToFront()` dipanggil saat eksekusi task, selain pemanggilan langsung dari modul. |
| Shopee | `src/modules/shopee-order/helpers/{login,order,chatbox}.helper.ts`; `src/modules/shopee-order/locators/` | CSS/data attribute, role/text/placeholder locator, navigasi, tunggu visible/hidden/attached, klik, isi textarea, Enter, baca input dan teks. |
| Netflix | `src/modules/netflix/helpers/{auth,reset-password}.ts`; `src/modules/netflix/locators/` | Form login/reset password/MFA, `pressSequentially`, checkbox, role alert, tunggu URL dan visibility. Tidak ada pemutaran video/DRM dalam implementasi ini. |
| Intervensi manusia | `REMOTE_DESKTOP.md:3–5,37–47`; `src/modules/shopee-order/helpers/login.helper.ts:66–95` | Desktop Xvfb + noVNC untuk login/captcha/pemulihan; verifikasi WhatsApp menunggu sampai 10 menit. |
| Lifecycle | `src/core/TaskManager.ts:1044–1082,1117–1175`; `src/utils/browser.ts:62–223` | Satu browser global, disconnect/retry/backoff, penyimpanan sesi dan penutupan context sebelum recycle berkala. |
| Layanan non-browser | `src/core/{Connector,Database,EventBus,TaskManager}.ts`; `src/modules/{netflix,shopee-order}/api.ts` | WebSocket `ws`, HTTP `fetch`, SQLite, antrean, checkpoint, logging, dan validasi event email berjalan di Node.js. |

## Batas interpretasi Playwright

Playwright menyebut koneksi CDP memiliki fidelity lebih rendah daripada protokol native Playwright. Karena Lightpanda menyediakan implementasi CDP sendiri, keberhasilan `connectOverCDP()` tidak membuktikan seluruh API Playwright mempunyai perilaku sama dengan Chrome. [P1]

Khusus project ini, visibility merupakan bagian logika bisnis: `Promise.race()` menentukan login berhasil/gagal, status pengiriman, dan hasil reset password berdasarkan elemen visible/hidden. Playwright mendefinisikan visible melalui bounding box tidak kosong dan computed style bukan `visibility:hidden`; karena itu kesetaraan DOM saja belum cukup. [P2]

Lifecycle juga perlu dibedakan: dokumentasi `browser.close()` membedakan browser hasil launch dengan browser yang dihubungkan ke server. Jangan menganggap penutupan koneksi CDP otomatis memenuhi tujuan recycle proses dan pemulihan memori; ownership proses/service harus jelas. [P3]

State JSON yang sekarang disimpan mencakup cookies dan localStorage; kode tidak mengaktifkan opsi snapshot IndexedDB. Ini bukan salinan profil Chrome lengkap, dan format yang bisa dibaca lintas browser tidak menjamin server menerima session setelah engine/fingerprint berubah. Bagian pertama mengikuti API Playwright; penerimaan session oleh Shopee/Netflix tetap harus diuji. [P4]

**Jangan mengganti semua `visible` menjadi `attached` secara mekanis.** Elemen pesan error atau tombol tahap lain bisa tetap berada di DOM tetapi disembunyikan. Perubahan semacam itu dapat membuat cabang `Promise.race()` yang salah menang. Pilih indikator state aplikasi yang eksplisit dan verifikasi efek server bila tersedia.

## Validasi yang wajib dilakukan sebelum produksi

1. **Pin kombinasi versi** binary/image Lightpanda dan Playwright 1.61.1. Uji koneksi, context creation dengan semua opsi aktual, serta pemutusan koneksi. Jangan menganggap dukungan Playwright generik sebagai sertifikasi versi ini.
2. **Fixture DOM lokal**: jalankan locator CSS, role + accessible name, regex name, text, placeholder, locator bertingkat, dan strictness ketika DOM menyimpan elemen tersembunyi. Uji state attached/visible/hidden secara terpisah.
3. **Form dan event**: input bertahap, `fill`, Enter, emoji/multiline, checkbox, navigasi/redirect, serta perubahan form berbasis JavaScript. Pastikan pesan benar-benar terkirim; input kosong saja bukan bukti server sudah menerima.
4. **Isolasi dan sesi**: pastikan pembuatan context kedua pada satu koneksi ditolak; kemudian uji adapter dengan dua akun/domain pada koneksi/proses terpisah, beberapa page dalam satu context, serta ekspor-impor cookies dan localStorage setelah close/restart. Sertakan origin tanpa page aktif karena snapshot Playwright dapat membuka page/routing internal untuk origin itu. Gunakan akun uji; session merupakan data sensitif.
5. **Netflix di lingkungan/akun uji**: login, MFA email, request reset, link reset, ubah password, logout semua perangkat, verifikasi hasil dan pelaporan ke API. Jangan menjalankan pengujian yang mengubah password akun produksi tanpa persetujuan.
6. **Shopee di lingkungan/akun uji**: login, verifikasi WhatsApp dari perangkat lain, discovery, kedua jalur pengiriman, chat, auto-reply, follow-up. Siapkan jalur operator bila captcha muncul; jangan menguji pengiriman pesanan atau pesan ke pembeli nyata tanpa persetujuan.
7. **Ketahanan**: crash proses, putus CDP, timeout, abort task, recycle, dan recovery checkpoint/outbox. Ukur RAM/CPU serta tingkat keberhasilan pada beban yang sama dengan Chrome; klaim benchmark vendor bukan pengukuran workload ini.

Tes browser yang ada memakai `FakeBrowser`/stub locator (`tests/browser-lifecycle.test.ts`, `tests/shopee-chat-send.test.ts`), sehingga belum membuktikan interoperabilitas dengan browser nyata. Ada pula tes yang sengaja mewajibkan headed mode (`tests/browser-lifecycle.test.ts:47–63`); tes itu perlu mengikuti kebijakan provider jika dukungan Lightpanda ditambahkan.

## Rancangan migrasi yang disarankan

Ini rekomendasi, bukan perubahan yang sudah diterapkan:

1. Pisahkan **provider browser** dari modul bisnis. Provider Chrome tetap `launch`; provider Lightpanda mengelola service/proses dan koneksi CDP. Kontrak provider menjelaskan dukungan desktop, emulasi, sesi, dan recycle.
2. Hilangkan kewajiban fokus desktop untuk provider nonvisual. `bringPageToFront()` menjadi capability-aware; no-op CDP bukan GUI.
3. Ganti banyak context pada satu koneksi dengan koneksi/proses yang dimiliki masing-masing context/identitas. Uji opsi context dan round-trip `storageState` sebelum memigrasikan session. Jangan mengganti pemisahan akun dengan satu default context bersama hanya karena contoh koneksi memakai `browser.contexts()[0]`.
4. Pertahankan jalur Chrome untuk pekerjaan yang membutuhkan operator. Jika hybrid dipilih, gunakan pool/manager **per provider**: arsitektur sekarang hanya punya satu singleton global (`src/utils/browser.ts:225`; `src/core/BaseModule.ts:139`), jadi belum bisa memilih engine per modul hanya lewat konfigurasi.
5. Evaluasi Netflix sebagai kandidat uji awal untuk otomasi form, kemudian Shopee setelah sesi, chat realtime, dan jalur verifikasi terbukti. Ini urutan investigasi, bukan klaim Netflix pasti menerima Lightpanda.
6. Pisahkan error ketidakcocokan capability/protokol dari disconnect sementara. Backoff/retry yang ada tidak dapat memperbaiki fitur yang memang tidak didukung.
7. Sederhanakan image/startup hanya jika pindah sepenuhnya ke nonvisual; jika hybrid, Chrome/Xvfb/noVNC masih dibutuhkan. Batasi akses endpoint CDP pada loopback/jaringan internal, bukan port publik.

## Referensi Lightpanda

Sumber source browser dipatok ke tag **1.0.6**. Dokumentasi web dan status PR dapat berubah setelah tanggal laporan.

- **[L0]** [Release 1.0.6](https://github.com/lightpanda-io/browser/releases/tag/1.0.6), [metadata rilis resmi](https://api.github.com/repos/lightpanda-io/browser/releases/tags/1.0.6): tanggal, screenshot/layout, emulasi timezone.
- **[L1]** [Playwright melalui CDP](https://lightpanda.io/docs/usage/cdp/playwright): mekanisme integrasi resmi.
- **[L2]** [CDP Target implementation/tests](https://github.com/lightpanda-io/browser/blob/1.0.6/src/server/cdp/domains/target.zig#L117-L145): penolakan context kedua, target creation/disposal, activateTarget no-op.
- **[L3]** [Common CLI options](https://lightpanda.io/docs/reference/cli/common-options), [Config.zig](https://github.com/lightpanda-io/browser/blob/1.0.6/src/Config.zig): resource defaults, locale/timezone, UA, cookie files, image behavior.
- **[L4]** [CDP Emulation implementation/tests](https://github.com/lightpanda-io/browser/blob/1.0.6/src/server/cdp/domains/emulation.zig): kebijakan UA, locale no-op, timezone process-global/opt-in, viewport.
- **[L5]** [What is Lightpanda?](https://lightpanda.io/docs/core-concepts/what-is-lightpanda), [README 1.0.6](https://github.com/lightpanda-io/browser/blob/1.0.6/README.md): arsitektur dan perbedaan dari browser desktop.
- **[L6]** [CDP Page implementation](https://github.com/lightpanda-io/browser/blob/1.0.6/src/server/cdp/domains/page.zig): navigasi/lifecycle, bringToFront no-op, screenshot PNG.
- **[L7]** Demo resmi pada commit `7c4cefaef855cb76bd4c2d52847fb2b4f8b1f726`: [package.json](https://github.com/lightpanda-io/demo/blob/7c4cefaef855cb76bd4c2d52847fb2b4f8b1f726/package.json), [multi_targets.js](https://github.com/lightpanda-io/demo/blob/7c4cefaef855cb76bd4c2d52847fb2b4f8b1f726/playwright/multi_targets.js), [click.js](https://github.com/lightpanda-io/demo/blob/7c4cefaef855cb76bd4c2d52847fb2b4f8b1f726/playwright/click.js), [links.js](https://github.com/lightpanda-io/demo/blob/7c4cefaef855cb76bd4c2d52847fb2b4f8b1f726/playwright/links.js), [visibility](https://github.com/lightpanda-io/demo/blob/7c4cefaef855cb76bd4c2d52847fb2b4f8b1f726/playwright/custom_element_defined.js).
- **[L8]** [StyleManager](https://github.com/lightpanda-io/browser/blob/1.0.6/src/browser/StyleManager.zig), [Element](https://github.com/lightpanda-io/browser/blob/1.0.6/src/browser/webapi/Element.zig), [Html](https://github.com/lightpanda-io/browser/blob/1.0.6/src/browser/webapi/element/Html.zig), [layout engine](https://github.com/lightpanda-io/browser/blob/1.0.6/src/browser/layout.zig), [Runtime](https://github.com/lightpanda-io/browser/blob/1.0.6/src/server/cdp/domains/runtime.zig): style/geometry, innerText, DOM evaluation, batas layout ringan.
- **[L9]** [CDP Input implementation/tests](https://github.com/lightpanda-io/browser/blob/1.0.6/src/server/cdp/domains/input.zig), [input element](https://github.com/lightpanda-io/browser/blob/1.0.6/src/browser/webapi/element/html/Input.zig), [demo keyboard](https://github.com/lightpanda-io/demo/blob/7c4cefaef855cb76bd4c2d52847fb2b4f8b1f726/playwright/keyboard_keycode.js): text input, Enter, checkbox, keyboard events.
- **[L10]** [Session](https://github.com/lightpanda-io/browser/blob/1.0.6/src/browser/Session.zig), [web storage](https://github.com/lightpanda-io/browser/blob/1.0.6/src/browser/webapi/storage/storage.zig), [CDP Storage](https://github.com/lightpanda-io/browser/blob/1.0.6/src/server/cdp/domains/storage.zig), [native cookies](https://github.com/lightpanda-io/browser/blob/1.0.6/src/cookies.zig), [Playwright 1.61.1 BrowserContext source](https://github.com/microsoft/playwright/blob/v1.61.1/packages/playwright-core/src/server/browserContext.ts): kemampuan penyimpanan dan implementasi internal storageState.
- **[L11]** [CanvasRenderingContext2D](https://github.com/lightpanda-io/browser/blob/1.0.6/src/browser/webapi/canvas/CanvasRenderingContext2D.zig), [canvas state](https://github.com/lightpanda-io/browser/blob/1.0.6/src/browser/webapi/canvas/context2d.zig): API canvas tidak sama dengan painting gambar seperti Chrome.
- **[L12]** [PR concurrent contexts #4151](https://github.com/lightpanda-io/browser/pull/4151): pekerjaan belum dirilis pada baseline yang diperiksa; bukan bukti stable sudah mendukung banyak context.

Catatan kualitas sumber: sebagian cuplikan Context7 Lightpanda masih menyebut screenshot text-only. Laporan ini mengutamakan release/source **1.0.6** yang lebih baru, bukan menyalin batasan versi lama atau judul issue historis sebagai matriks kompatibilitas sekarang.

## Referensi Playwright

- **[P1]** [BrowserType.connectOverCDP](https://playwright.dev/docs/api/class-browsertype#browser-type-connect-over-cdp): perbedaan CDP dengan protokol Playwright dan peringatan fidelity.
- **[P2]** [Actionability: visible](https://playwright.dev/docs/actionability#visible): definisi visibility dan pemeriksaan actionability.
- **[P3]** [Browser.close](https://playwright.dev/docs/api/class-browser#browser-close): perbedaan close pada hasil launch dan browser server yang dihubungkan.
- **[P4]** [Authentication: reusing signed-in state](https://playwright.dev/docs/auth#reusing-signed-in-state) dan [BrowserContext.storageState](https://playwright.dev/docs/api/class-browsercontext#browser-context-storage-state): isi snapshot dan ketergantungan pada model autentikasi aplikasi.
