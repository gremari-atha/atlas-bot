# Checklist implementasi Atlas Bot headless

Dibuat: 29 November 2026.

Status implementasi: **selesai; checklist agent A–E terverifikasi dan siap handoff**. Belum deploy/rilis; status commit/push mengikuti riwayat Git. Workload manual setelah rilis (M01–M03) tetap belum diuji.

**Pembaruan 30 November 2026:** A–E dan log 29 November adalah bukti historis
migrasi Chrome/headless. Pengguna selanjutnya meminta engine Camoufox; perubahan
tersebut menggantikan kewajiban mempertahankan Chrome/UA/flag-nya saja, bukan
polling, concurrency atau workflow. **Implementasi dan verifikasi teknis Camoufox
selesai**, dilacak di **bagian G**. Belum deploy atau uji workload situs nyata.

Acuan: [arsitektur headless Linux](./headless-linux-architecture.md).

## Scope dan aturan progres

- Chrome headless tanpa display/remote desktop, optimasi implementation yang setara perilakunya, dan penghapusan file/config display yang tidak diperlukan.
- Pertahankan polling, concurrency, lifetime page/context, sesi, alur bisnis, retry/circuit breaker/recycle yang ada. Chat Shopee tetap di luar jatah concurrent task.
- **Tidak** menambahkan backoff login, scheduler/budget baru, polling adaptif, request blocking, perubahan fingerprint/flags di luar headless, GPU passthrough, atau engine baru.
- Pengujian workload, benchmark CPU/RAM, dan soak test situs nyata dilakukan **manual oleh pengguna setelah rilis**. Bukan pekerjaan agent dan bukan prasyarat penyelesaian implementasi.
- Agent tetap menjalankan tes otomatis/regresi dan validasi build/packaging yang memungkinkan, tanpa credential atau aksi bisnis produksi.
- Centang ID hanya setelah selesai dan ada bukti/catatan. Jika terblokir, biarkan belum dicentang dan tulis alasannya di log. Untuk kandidat optimasi yang tidak aman/tidak relevan, catat keputusan **tidak diterapkan** beserta alasannya; jangan memaksakan perubahan atau mengklaim percepatan.

## A. Migrasi Chrome ke headless

Pemilik: agent saat implementasi.

- [x] **H01** — Ubah semua jalur launch di `src/utils/browser.ts` menjadi headless-only, termasuk kebijakan merge options; tetap gunakan channel Chrome dan singleton/deduplikasi launch yang ada.
- [x] **H02** — Pertahankan flags lain, `ignoreDefaultArgs`, UA, viewport, locale/timezone, snapshot sesi, dan disconnect/backoff proses browser. Tidak menambahkan field konfigurasi headless baru.
- [x] **H03** — Hapus ketergantungan fokus desktop (`bringPageToFront`/`bringToFront`) dari `BaseModule` dan pemanggil terkait tanpa menambah lock/serialisasi atau mengubah fokus input yang dibutuhkan locator.
- [x] **H04** — Perbarui pesan validasi/config/comment yang mengasumsikan headed; tidak mengubah validasi dan konfigurasi bisnis lain.

## B. Packaging dan penghapusan display

Pemilik: agent saat implementasi.

- [x] **D01** — Ubah `Dockerfile` agar tidak memasang/menjalankan stack Xvfb, Openbox, tint2, x11vnc, noVNC, websockify dan utilitas khusus desktop; hapus setup socket X11 serta COPY artefak display. Tetap sediakan Chrome, dependency runtime dan font yang diperlukan.
- [x] **D02** — Ganti startup Docker dengan exec langsung Node, lalu hapus `start.sh` setelah memastikan tidak ada tanggung jawab/referensi lain yang masih diperlukan. Pertahankan penerusan sinyal dan graceful shutdown.
- [x] **D03** — Hapus `tint2rc` dan `REMOTE_DESKTOP.md`, beserta referensi aktifnya. Jangan menghapus storage, session, atau file pengguna di luar scope.
- [x] **D04** — Bersihkan port noVNC dan environment variable desktop/password pada `docker-compose.yml`; pertahankan non-root, init, healthcheck, volume, CPU/RAM/PID limits, shm dan stop grace period yang ada.
- [x] **D05** — Cari ulang referensi display di source/config/build/tes/dokumen aktif. Tidak boleh tersisa referensi startup ke file yang dihapus. Catatan riset historis bukan konfigurasi aktif dan tidak perlu dihapus hanya karena menyebut keadaan lama.

## C. Optimasi implementation tanpa perubahan konsep

Pemilik: agent saat implementasi. Tiap optimasi harus dibuktikan melalui tes, bukan benchmark workload produksi.

- [x] **O01** — Identifikasi pembacaan DOM berulang yang aman dibatch dan catat jalur yang dipilih/tidak dipilih. Pertahankan scope locator, waiting, normalisasi teks, urutan, validasi, dan error behavior.
- [x] **O02** — Implementasikan batch read pada jalur yang memenuhi kesetaraan tersebut; tambahkan tes hasil/edge case dan, bila memungkinkan, bukti berkurangnya round-trip pada fixture. Tidak memindahkan efek bisnis ke browser evaluation.
- [x] **O03** — Audit dan perbaiki cleanup listener/timer/waiter pada success/error/abort, termasuk promise yang kalah dalam `Promise.race` bila relevan. Jangan memakai pembatalan semu yang hanya menyelesaikan wrapper sementara operasi dasarnya tetap berjalan tanpa batas.
- [x] **O04** — Pastikan resource sementara yang memang harus ditutup dibersihkan tepat sekali; page discovery/chat yang sengaja dipertahankan tetap hidup sesuai desain. Pertahankan deduplikasi context/launch dan cleanup Netflix yang sudah benar.
- [x] **O05** — Catat hasil tiap kandidat optimasi: diterapkan + tes, atau tidak diterapkan + alasan. Tidak menambah tracing/monitoring berat, polling baru, eviction, tab pool, atau perubahan error/login path.

## D. Tes otomatis dan validasi teknis

Pemilik: agent saat implementasi. Ini **bukan** pengujian workload pengguna.

- [x] **T01** — Perbarui tes browser lifecycle untuk headless-only, sambil mempertahankan cakupan satu launch untuk permintaan bersamaan, ignored args, stale disconnect, backoff proses browser, dan close saat launch berlangsung.
- [x] **T02** — Tambahkan/perbarui tes kesetaraan batch DOM read dan cleanup listener/timer/waiter/resource, termasuk error/abort serta data kosong/tidak valid yang relevan.
- [x] **T03** — Pastikan tes named loops/config membuktikan chat/discovery tetap independen dari jatah concurrent task dan interval/override tidak berubah. Pertahankan regresi order recovery, chat, follow-up checkpoint, dan outbox.
- [x] **T04** — Jalankan `npm test` dan catat hasil/failure. Jangan menandai lolos jika ada kegagalan yang belum dijelaskan.
- [x] **T05** — Jalankan `npm run build` dan pemeriksaan statis yang sesuai repo pada perubahan; catat hasilnya.
- [x] **T06** — Validasi Compose dan build image baru jika Docker tersedia; pastikan image tidak bergantung pada file display yang dihapus. Jika tool/dependency tidak tersedia, catat validasi yang belum dijalankan sebagai keterbatasan handoff, bukan hasil lulus.
- [x] **T07** — Jika lingkungan mendukung, jalankan smoke test browser terisolasi dengan fixture lokal tanpa `DISPLAY`, akun nyata, dan workload produksi. Verifikasi launch/navigasi DOM/close tanpa X server. Bila belum dapat dijalankan, catat secara eksplisit.

## E. Dokumentasi dan handoff implementasi

Pemilik: agent saat implementasi. Melakukan deploy/rilis tetap memerlukan instruksi pengguna.

- [x] **R01** — Perbarui dokumentasi deployment yang masih relevan untuk startup headless dan hilangnya remote desktop; hapus petunjuk password/port/display lama. Tidak membuat fallback desktop baru.
- [x] **R02** — Review diff terhadap scope: tidak ada backoff login baru, perubahan polling/concurrency/lifetime/alur bisnis, GPU/privilege tambahan, ataupun file/data di luar scope yang dihapus.
- [x] **R03** — Lengkapi log progres, hasil tes/build, keterbatasan lingkungan, dan daftar file yang dihapus. Nyatakan tidak ada benchmark/workload situs nyata yang dijalankan agent dan tidak ada klaim penghematan terukur.
- [x] **R04** — Serahkan ringkasan perubahan dan panduan singkat pengujian manual setelah rilis kepada pengguna; perbarui status implementasi di bagian atas dokumen berdasarkan pekerjaan yang benar-benar selesai.

**Selesai implementasi** berarti checklist agent telah diselesaikan atau keterbatasan yang belum tervalidasi telah disebutkan dengan jelas pada handoff; tidak menyatakan validasi yang terblokir sebagai lulus. **Workload manual belum diuji** tetap dicatat terpisah dan tidak menghalangi handoff implementasi.

## F. Pengujian manual setelah rilis — pengguna

Pemilik: **pengguna**, bukan agent. Tidak termasuk progres implementasi A–E dan tidak dijalankan otomatis oleh agent.

- [ ] **M01** — Jalankan workload Shopee/Netflix yang biasa digunakan pada server setelah rilis; periksa fungsi order/chat/follow-up/login/MFA/reset yang digunakan.
- [ ] **M02** — Amati CPU/RAM, error, dan stabilitas pada penggunaan normal; bandingkan dengan pengamatan sebelum migrasi bila tersedia.
- [ ] **M03** — Catat hasil dan masalah pada log progres berikut tanpa credential, OTP, cookie, atau data pelanggan sensitif.

## Log progres / hasil verifikasi

Gunakan ID checklist agar perubahan status mudah ditelusuri. Tambahkan baris saat pekerjaan dilakukan; sertakan ringkasan hasil dan referensi file/tes/commit bila tersedia.

| Tanggal | ID | Pemilik | Hasil / bukti / blocker |
| --- | --- | --- | --- |
| 2026-11-29 | Persiapan | Agent | Checklist dibuat; implementasi dan penghapusan file runtime belum dimulai. Workload manual setelah rilis ditugaskan kepada pengguna. |
| 2026-11-29 | H01–H04, T01 | Agent | Kedua entry point launch memaksa headless, termasuk bila caller meminta headed. Channel/flags/context options tidak diubah. Helper dan call site fokus desktop dihapus; abort check tetap ada. Tes lifecycle/config diperbarui; smoke kedua entry point lulus. |
| 2026-11-29 | D01–D05, R01 | Agent | Docker memakai CMD Node exec; Compose tidak lagi menyediakan env/port desktop. `start.sh`, `tint2rc`, `REMOTE_DESKTOP.md` dihapus. Installer `playwright install chrome` memasang Chrome stable beserta dependency apt; tidak memakai `--with-deps` yang memasukkan Xvfb. Font, USER node, heartbeat, limits/init/shm/volume/grace period tetap. Panduan deployment di `scripts/README.md`. Pencarian referensi aktif bersih; mock `bringToFront` hanya membuktikan tidak dipanggil. |
| 2026-11-29 | O01–O05, T02 | Agent | Lihat inventaris keputusan di bawah; batch ID order dan guard settled socket waiter diterapkan. Tes batch/cleanup success/error/abort/timeout lulus, termasuk reconnect terlambat dan concurrent module cleanup. Tidak ada klaim penghematan CPU/RAM. |
| 2026-11-29 | T03–T05 | Agent | Baseline 33/33 tes lulus; hasil akhir `npm test` 47/47 lulus, tanpa skip/failure. `npm run build`, `tsc --noEmit`, `git diff --check` dan Biome pada 13 file kode yang diubah/ditambahkan lulus (temuan formatting awal sudah diperbaiki). Tes memastikan default Shopee 10s/5s, override dan loop independen saat slot task penuh; scheduler tidak diubah. |
| 2026-11-29 | T06 | Agent | `docker compose config --quiet` dan build image final `docker build --progress=plain -t atlas-bot:headless-check .` lulus. Iterasi awal timeout 120s; image berikutnya masih menarik utilitas X11 via rekomendasi apt. Rekomendasi dinonaktifkan hanya selama instalasi Chrome, lalu config apt sementara dihapus. Kegagalan curl karena CA tidak ikut terpasang diperbaiki dengan dependency `ca-certificates` eksplisit. Image final tidak memasang paket display/utilitas desktop yang dihapus. |
| 2026-11-29 | T07 | Agent | `env -u DISPLAY node --import tsx scripts/check-headless.mts` lulus di Chrome 157.0.8103.38: singleton + direct launch, navigasi fixture HTTP lokal, DOM IDs sama dengan transformasi lama, input locator dan page/context/browser close. Tidak memulai bot atau memakai sesi akun. |
| 2026-11-29 | R02 | Agent | Review diff: TaskManager, polling/concurrency, session/cleanup Netflix, retry/circuit/recycle dan alur login tidak diubah; tidak ada GPU/privilege/request blocking baru. File pengguna/config aktual/storage/session tidak dihapus. |
| 2026-11-29 | T06–T07 | Agent | Smoke image final lulus dengan `docker run --rm --init --shm-size=1g --memory=3g --cpus=2 --pids-limit=250 --network=none` dan script fixture terisolasi `/tmp/opencode/atlas-headless-image-smoke.mjs` di-mount read-only ke `/app/check-headless-image.mjs`. UID 1000, Chrome 158.0.8127.88, navigasi/input/DOM/close lokal dan SQLite in-memory native lulus. Dpkg memastikan tidak ada Xvfb/Openbox/tint2/x11vnc/noVNC/websockify/dbus-x11/x11-utils/x11-xserver-utils/zutty; file desktop dan direktori socket X11 tidak ada. Inspect image memastikan USER node, CMD Node exec dan tanpa exposed port. |
| 2026-11-29 | R03–R04 | Agent | Handoff: seluruh A–E selesai; panduan deployment dan langkah workload manual ada di `scripts/README.md`. Tidak ada deploy, workload situs nyata, benchmark atau klaim penghematan terukur. `npm ci/prune` saat build melaporkan 2 advisory moderate pada dependency yang sudah ada; tidak menjalankan audit fix/upgrade di luar scope. Login/challenge/MFA dan stabilitas situs nyata tetap untuk validasi pengguna setelah rilis. |

Image lokal yang divalidasi: `atlas-bot:headless-check`, ID `sha256:39fee835328fb4f97611aefc36e329b234f55aa54afb839bd5376a5ceddb853b` (linux/amd64). Google Chrome channel stable tidak dipin oleh lockfile; rebuild di waktu lain dapat memasang versi lain. Image hanya dibangun/diuji lokal, belum dirilis.

## Inventaris keputusan optimasi

| Kandidat | Keputusan dan bukti |
| --- | --- |
| `extractOrderIds` | Diterapkan: setelah wait visible pertama yang sama, satu `evaluateAll` pada scope `a.order-card` mengambil atribut mentah. Mengganti `.all()` + N pembacaan atribut dengan satu pembacaan snapshot DOM. Normalisasi Node, urutan, duplikat, null/empty/trailing slash, query dan error/timeout handler tetap. Tes unit menghitung satu read; fixture Chrome membandingkan hasil dengan per-card read pada DOM stabil. Tidak ada penambahan retry/wait/polling. |
| `extractProducts` | Tidak dibatch: setiap field punya locator, first match, timeout 1s dan fallback null sendiri. Snapshot langsung berisiko melewatkan field yang baru muncul. Normalisasi/validasi produk tidak disentuh. |
| `getAllNewChat` | Tidak dibatch: menggunakan scope locator badge, `innerText` dan locator row yang dipakai lagi untuk click. Tanpa bukti ekuivalensi timing/locator pada perubahan DOM, optimasi ini tidak dipaksakan. |
| `BaseModule.waitForSocketEvent` | Diterapkan: guard settled mencegah callback reconnect yang selesai terlambat mendaftarkan ulang listener setelah success/abort/timeout, dan mengabaikan error callback setelah settlement. Timer/listener event/socket/abort tetap dibersihkan. Operasi reconnect yang sudah berjalan tidak diklaim dibatalkan. |
| `sleep` / drain TaskManager | Tidak perlu perubahan runtime: sleep sudah menghapus timer dan abort listener; drain sudah clear timer setelah race. Tes audit sleep ditambahkan; timeout/drain policy tidak diubah. |
| Race locator/URL/click pada login, MFA, reset, shipping | Tidak ditulis ulang: API wait/click yang digunakan tidak menyediakan pembatalan per-operasi yang setara. Timeout yang ada dan cleanup page tetap dipertahankan; tidak memakai pseudo-cancel wrapper, polling baru, atau menutup warm page untuk membatalkan loser. Bukan klaim bahwa seluruh waiter race telah dieliminasi. |
| Lifecycle context/page | Tidak dirombak: launch/context deduplication tetap; module cleanup yang idempotent dibuktikan menutup context sekali meski dipanggil bersamaan. `finally` task Shopee/Netflix, abort-close dan warm discovery/chat page dipertahankan. Smoke lokal membuktikan cleanup resource browser fixture, bukan soak situs nyata. |

## G. Migrasi engine ke Camoufox — 30 November 2026

Pemilik implementasi: agent. Deploy dan workload situs nyata tetap pengguna.

- [x] **C01** — Periksa dokumentasi TypeScript resmi yang diberikan pengguna,
  metadata npm, API rilis yang dipasang dan batas versi Playwright.
- [x] **C02** — Pin `camoufox@0.5.9` dan `playwright-core@1.61.1`; hapus package
  `playwright` yang tidak diperlukan, alihkan import type/errors ke core yang sama.
- [x] **C03** — Ganti singleton dan direct launcher dengan `Camoufox()`, tetap
  memaksa headless. Hapus channel, flag dan ignored args khusus Chrome.
- [x] **C04** — Hapus UA Chrome/Windows; biarkan Camoufox memilih identitas Firefox
  sesuai host OS. Tetap satu identitas browser dengan named context yang terisolasi,
  viewport 1366x768, `id-ID`, `Asia/Jakarta`, dan storage-state JSON yang sama.
- [x] **C05** — Nonaktifkan humanization dan kecualikan uBlock Origin bawaan;
  tidak menambahkan request blocking, GeoIP/proxy atau display/GPU.
- [x] **C06** — Ganti installer Docker dengan fetch Camoufox/data sebagai user
  `node`, dan shared library Firefox/GTK/Mesa eksplisit tanpa Xvfb. Pertahankan
  CMD Node, non-root, healthcheck, init, resource limits, shm, volume dan grace period.
- [x] **C07** — Regresi lifecycle/business loops, modal dua judul, identitas Firefox,
  context isolation serta save/restore cookie/localStorage memakai fixture lokal.
- [x] **C08** — Build, typecheck, Compose dan smoke source tanpa DISPLAY.
- [x] **C09** — Build image final dan smoke non-root offline dengan limit Compose;
  periksa tidak ada Chrome/Xvfb/remote desktop serta startup tanpa download.
- [x] **C10** — Perbarui setup guide dan tandai desain lama sebagai historis;
  jangan ubah config aktual, session_data, storage atau data pengguna.

### Keputusan dan hasil

- Sumber utama: [dokumentasi TypeScript Camoucore/Camoufox](https://raw.githubusercontent.com/CamouBrowser/camoucore/refs/heads/main/typescript/camoufox/docs/README.md),
  Context7 `/daijro/camoufox`, metadata npm dan source package yang terpasang.
  README branch main menjelaskan wrapper Camoucore yang lebih baru; rilis stabil
  npm saat implementasi adalah `camoufox@0.5.9`, launcher mandiri dengan API
  `Camoufox()` yang sama. Tidak memilih prerelease npm/Git main.
- Package stabil tersebut memasangkan binary **158.0.1-beta.41**. Sufiks beta
  adalah versi binary yang dipasangkan upstream, bukan penggunaan npm dist-tag next.
  Playwright core dipin di 1.61.1, memenuhi peer dependency `<1.63`.
- `NewContext()` tidak diperlukan: named context tetap `browser.newContext()`
  untuk mempertahankan ownership/lifetime dan satu identitas browser, bukan
  menghasilkan identitas acak baru setiap context. Tidak ada profil persisten baru.
- Snapshot sesi tetap cookies/localStorage, bukan profil Firefox penuh. Format
  JSON dapat dibaca tidak membuktikan server menerima sesi Chrome sebelumnya.
  Backup sebelum deploy; login ulang mungkin diperlukan. Tidak menjamin CAPTCHA,
  OTP, login Shopee/Netflix, DRM/media playback atau penghematan CPU/RAM.
- Pada validasi migrasi awal, Camoufox mengeluarkan `LeakWarning` karena timezone Jakarta dipertahankan
  secara eksplisit tanpa GeoIP. Warning tidak disembunyikan dan tidak dijadikan
  alasan menambah IP lookup/proxy atau mengubah timezone aplikasi.
  Pembaruan 3 Desember 2026 atas permintaan pengguna: launcher memakai
  `i_know_what_im_doing: true` untuk mengakui pengaturan manual dan meredam warning
  terkait. Timezone tetap Jakarta tanpa mengikuti IP; tidak mengoreksi mismatch
  lokasi yang sebenarnya atau menonaktifkan seluruh warning Node.
- Verifikasi awal: **62/62 tes lulus**, termasuk 13 tes Camoufox-backed (11 modal,
  2 context/session); source smoke singleton/direct launch tanpa DISPLAY lulus,
  browser 158.0.1-beta.41. `npm run build`, `tsc --noEmit`, Compose lulus.
- `npm test` tanpa flag browser: 49 lulus, 13 skip sesuai desain. Biome pada 29
  file kode/JSON yang berubah lulus dengan dua warning `any` lama di
  `chatbox.helper.ts` (perubahan file itu hanya import). Scan seluruh repo masih
  menemukan formatting lama `send-new-password.ts` dan lint HTML fixture modal;
  keduanya tidak diubah untuk menghindari perubahan di luar scope.
- Build Docker pertama timeout 120 detik ketika mengunduh archive browser
  sekitar 1.3 GB; diulang dengan batas waktu lebih panjang. Status image final
  **lulus**: `atlas-bot:camoufox-check`, ID
  `sha256:546448536c9bd52d6c2400db8e0634289fea2297975edc6c25741d6cb4111610`
  (linux/amd64). Binary Camoufox 158.0.1-beta.41 tersedia di cache user node.
- Smoke image **lulus** dengan `--network=none --init --shm-size=1g --memory=3g
  --cpus=2 --pids-limit=250`, tanpa bind mount config/storage/session pengguna.
  UID 1000, direktori runtime writable, SQLite native dengan WAL, navigasi fixture
  HTTP loopback, DOM read, input/click dan close pada singleton/direct launcher
  berhasil tanpa DISPLAY atau download saat runtime. Script sementara
  `/tmp/opencode/atlas-camoufox-image-check.mjs` dan fixture source yang dibundle
  `/tmp/opencode/atlas-camoufox-image-smoke.mjs` di-mount read-only ke `/app`.
- Dpkg image memastikan Chrome/Chromium/stock Firefox, Xvfb/Xorg, Openbox/tint2,
  noVNC/x11vnc/websockify dan utilitas desktop lama tidak terpasang. Image config
  tetap `USER node`, CMD Node langsung, healthcheck; tidak ada exposed port.
  SHA-256 bundle image sama dengan build source terakhir:
  `f85d46252cba15da74b73859221d6debb6473e629957420cce0e06ad3b6a1e2c`.
- Tidak menjalankan bot utama, login nyata, request OTP atau aksi bisnis.
  Workload/soak/performance M01–M03 tetap belum diverifikasi.
