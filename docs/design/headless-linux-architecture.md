# Desain Atlas Bot untuk Ubuntu Server tanpa desktop

> **Catatan historis (30 November 2026):** keputusan engine Chrome di dokumen ini
> digantikan oleh migrasi Camoufox atas permintaan pengguna. Batas headless-only,
> ownership/lifecycle, polling dan concurrency tetap berlaku. Implementasi terbaru
> dan bukti verifikasi ada pada [bagian G checklist](./headless-linux-checklist.md#g-migrasi-engine-ke-camoufox--30-november-2026)
> dan panduan aktif di `scripts/README.md`; flag/installer Chrome di bawah bukan
> petunjuk deployment terbaru.

Tanggal: 28 November 2026; diperbarui 29 November 2026. Status: **migrasi source/deployment diterapkan; validasi dan progres tersedia pada checklist**.

Pelacakan implementasi: [checklist headless Linux](./headless-linux-checklist.md).

## Batas scope revisi

Ini migrasi **infrastruktur browser/display**, bukan redesign cara kerja bot. Rekomendasi sebelumnya tentang budget bersama task/loop, batas page baru, polling adaptif, eviction, dan BrowserRuntime baru **ditarik dari scope**. Chat Shopee tetap independen dari jatah concurrent task; interval polling dan alur bisnis dipertahankan.

Scope yang dipilih: **Chrome headless tanpa display/remote desktop + optimasi implementation yang mempertahankan perilaku + penghapusan file/konfigurasi display yang tidak lagi digunakan saat implementasi**. **Tidak ada implementasi backoff login**. Source/deployment sudah dimigrasikan, file desktop usang dihapus; data sesi/storage pengguna tidak diubah. Deploy/rilis dan workload situs nyata belum dijalankan.

Pengujian workload, benchmark CPU/RAM, dan soak test situs nyata dilakukan **manual oleh pengguna setelah rilis**, bukan oleh agent. Agent hanya menangani implementasi yang disepakati, tes otomatis/regresi, dan validasi teknis build/packaging yang memungkinkan. Workload manual bukan prasyarat handoff implementasi; hasilnya tetap belum terverifikasi sampai pengguna menjalankannya.

## 1. Tujuan dan keputusan yang diusulkan

Tujuan utamanya adalah menjalankan Atlas Bot secara efisien pada Ubuntu Server, termasuk mesin i3-8100T dengan RAM 8 GB. Mengganti Chrome bukan tujuan tersendiri. Pengguna tidak memerlukan desktop/noVNC untuk operasi rutin.

Rekomendasi: **pertahankan arsitektur sekarang, jalankan Chrome headless, dan hapus seluruh stack display/remote desktop**. Tetap gunakan BrowserProcessManager, satu browser global, named context, page discovery/chat/task, TaskManager, SQLite, EventBus, Connector, serta recovery yang ada. Tidak ada modul pengganti atau engine baru yang diperlukan.

Optimasi hanya memperbaiki implementation sambil mempertahankan perilaku yang diamati pemanggil. Tidak ada retry/backoff login baru, klasifikasi error autentikasi baru, atau state autentikasi baru. Backoff proses browser yang sudah ada tetap dipertahankan; itu berbeda dari backoff login.

Chrome headless berjalan tanpa display server. Headless modern berbagi implementasi dengan Chrome headed, bukan engine DOM ringan seperti Lightpanda; JavaScript, layout, networking, dan subprocess tetap membutuhkan resource. Menghapus desktop menghilangkan pekerjaan yang tidak dibutuhkan, tetapi **bukan janji CPU/RAM turun ke angka tertentu**. [S1][S2]

Tidak ada akses atau reproduksi beban pada server pengguna dalam pekerjaan ini. Angka CPU 100%/RAM >6 GB belum didiagnosis; dokumen ini tidak menetapkan virtual display, GPU, memory leak, atau situs tertentu sebagai akar masalah. Diagnosis performa lanjutan memerlukan baseline dan uji diferensial pada workload yang benar-benar mereproduksi gejala.

## 2. Fakta baseline sebelum migrasi (historis)

Tabel berikut merekam hasil audit **sebelum implementasi**; nomor baris dan referensi file desktop merupakan bukti historis, bukan petunjuk startup saat ini. Runtime sekarang memaksa headless dan tidak memakai file desktop yang dihapus. Panduan operasional terbaru ada di `scripts/README.md`; hasil validasi ada di checklist.

| Fakta | Bukti | Implikasi desain |
| --- | --- | --- |
| Browser selalu headed, bahkan jika launcher diberi `headless: true` | `src/utils/browser.ts:15–45` | Konfigurasi headless memerlukan perubahan kode, bukan environment variable saja. |
| Config menolak `[app.headless]` | `src/core/ConfigLoader.ts:124–127` | Bila produksi ditetapkan headless-only, tidak perlu menambah field konfigurasi baru; cukup perbarui pesan validasi dan dokumentasi headed-only. |
| Mematikan remote desktop hanya melewati x11vnc/websockify | `start.sh:15–39,59–64` | Xvfb/Openbox/tint2 tetap berjalan. `ATLAS_REMOTE_DESKTOP_ENABLED=false` bukan mode tanpa display. |
| Satu instance browser global sudah ada | `src/utils/browser.ts:62–149,225` | Pertahankan deduplikasi launch; tidak perlu satu browser per task/akun. Browser ini tetap memiliki banyak proses OS. |
| Satu iterasi loop menunggu selesai sebelum menjadwalkan iterasi berikutnya | `src/core/TaskManager.ts:337–386` | Tidak ada dasar untuk menuduh iterasi loop yang sama overlap. Pertahankan invariant ini. |
| Batas concurrent task hanya menghitung `runningTasks` | `src/core/TaskManager.ts:589–640` | Ini desain yang diinginkan: loop discovery/chat tetap di luar jatah concurrent task. |
| Discovery Shopee default setiap 10 detik; auto-reply 5 detik jika aktif | `src/modules/shopee-order/ShopeeOrderModule.ts:199–211` | Pertahankan default dan override interval yang sudah ada; tidak ada polling adaptif atau jitter baru. |
| Discovery mencoba refresh; reload jika tombol gagal | `src/modules/shopee-order/ShopeeOrderModule.ts:337–341`; `helpers/order.helper.ts:257–263` | Bedakan refresh parsial dengan full reload; ukur frekuensi fallback. Chat loop tidak reload setiap 5 detik pada jalur normal. |
| Shopee mempertahankan discovery/chat page dan membuka page task | `src/modules/shopee-order/ShopeeOrderModule.ts:219–241,349–402,723–742` | Dua context tidak sama dengan dua page. Page idle juga masih dapat menjalankan JavaScript situs. |
| Netflix menutup page dan context dalam `finally` | `src/modules/netflix/NetflixModule.ts:260–275` | Pertahankan cleanup; jangan mendesain seolah seluruh context saat ini bocor. |
| Status sudah menghitung context/page dan durasi loop | `src/core/TaskManager.ts:1267–1325` | Perluas metrik yang ada, jangan membuat sistem observabilitas besar dari nol. |
| Compose mendeklarasikan `mem_limit: 3g`, `cpus: 2.0`, `shm_size: 1gb`, `init: true` | `docker-compose.yml:8–16` | Jika limit benar-benar efektif, >6 GB perlu dijelaskan sebagai metrik host/agregat, shared-memory double counting, deployment berbeda, atau konfigurasi lain; jangan membandingkan angka tanpa scope. |
| Konfigurasi PM2 mendefinisikan dev dan prod | `ecosystem.config.cjs` | Deployment harus memilih satu, bukan tanpa sengaja menjalankan keduanya. PM2 memory restart Node bukan limit seluruh process tree Chrome. |

Tidak ada bukti dari audit statis bahwa situs tertentu hanya dapat dijalankan headed. Sebaliknya, belum ada hasil uji yang membuktikan seluruh login, challenge, chat, dan reset password berhasil headless.

## 3. Bentuk deployment

```text
Ubuntu Server
└── Docker + init                  (atau systemd; pilih satu supervisor)
    └── Node.js Atlas Bot
        ├── Connector / SQLite / task queue / EventBus
        ├── TaskManager: task dan named loops
        └── BrowserProcessManager yang sudah ada
            └── satu Chrome headless instance / process tree
                ├── context Shopee: toko A
                │   ├── discovery page: warm bila diperlukan
                │   ├── chat page: hanya bila auto-reply diperlukan
                │   └── task page: sementara
                ├── context Shopee: toko B
                └── context Netflix: hanya selama task aktif
```

Tidak ada Xvfb, Openbox, tint2, x11vnc, noVNC, websockify, port VNC, atau `DISPLAY` pada jalur produksi. Tidak ada CDP server yang diekspos ke publik. Playwright terhubung ke proses yang diluncurkannya sendiri.

Gunakan Docker minimal dahulu karena project sudah memilikinya: Docker di Linux bukan VM terpisah dan tidak perlu ditinggalkan untuk menghapus desktop. systemd langsung di host adalah alternatif valid bila distribusi browser/dependency lebih mudah dikelola di host; bukan jaminan penghematan besar dengan sendirinya.

Pertahankan non-root user, init/reaping, graceful shutdown, library OS dan font yang memang diperlukan browser. Jika sandbox diaktifkan, verifikasi dukungan namespace/seccomp: `USER node` saja tidak membuktikan sandbox Playwright sudah aktif. Jangan menambahkan privileged/SYS_ADMIN pada produksi sebagai optimasi. [S3]

## 4. Perubahan wajib: migrasi headless dan penghapusan display

Rincian desain berikut sudah diterapkan. Status tes/build/image dan keputusan optimasi ada di checklist; penyebutan file desktop di inventaris adalah catatan penghapusan, bukan dependensi deployment aktif.

1. `src/utils/browser.ts`: semua launcher produksi memakai `headless: true`; hapus pemaksaan headed. Pertahankan singleton, deduplikasi launch, disconnect/backoff proses browser, context options, serta snapshot sesi.
2. `src/core/BaseModule.ts` dan pemanggilnya: hilangkan kewajiban fokus desktop pada jalur produksi. Helper `bringPageToFront()` dapat dihapus dari call site atau menjadi no-op internal untuk headless. Jangan menggantinya dengan lock, permit, atau serialisasi baru. Locator Playwright tetap melakukan fokus input bila aksi memerlukannya.
3. `Dockerfile`: hapus paket dan artefak khusus desktop/remote desktop, tetapi pertahankan instalasi Chrome, library runtime dan font yang diperlukan. Library grafis dependency Chrome bukan alasan untuk tetap menjalankan display server.
4. `start.sh`: seluruh tanggung jawab sekarang hanya menyiapkan desktop lalu menjalankan Node. Rencanakan penghapusan file ini dan ubah CMD Docker langsung menjalankan Node dalam exec form; pertahankan `init: true` dan graceful shutdown. Verifikasi referensi dan isi file sekali lagi saat implementasi agar tidak menghapus tanggung jawab baru milik pengguna.
5. `docker-compose.yml`: hapus environment variable desktop/password dan publish port noVNC. Pertahankan limit CPU/RAM/PID, shm, init, volume, dan stop grace period dahulu agar perbandingan adil.
6. Hapus `REMOTE_DESKTOP.md` dan `tint2rc` saat implementasi karena fiturnya dihapus, bukan menyisakan runbook/config desktop mati. Update tes yang sengaja mewajibkan headed, pesan ConfigLoader, dan komentar config. Tidak perlu field headless baru untuk deployment headless-only.

### Inventaris pembersihan saat implementasi

| Target | Tindakan yang direncanakan |
| --- | --- |
| `tint2rc` | Hapus file dan instruksi COPY/referensinya. |
| `REMOTE_DESKTOP.md` | Hapus runbook desktop; instruksi menjalankan headless ditempatkan di dokumentasi deployment yang masih relevan. |
| `start.sh` | Hapus setelah CMD exec langsung Node menggantikannya dan tidak ada referensi tersisa. |
| `Dockerfile` | Hapus instalasi desktop/remote desktop, pembuatan socket X11, COPY script/config desktop, dan komentar yang usang. Dependency Chrome/font tetap berdasarkan kebutuhan nyata; `dbus-x11` tidak dipertahankan hanya demi desktop yang dihapus. |
| `docker-compose.yml` | Hapus port 6080, environment password/desktop, serta komentar Xvfb. Pertahankan init, healthcheck, limits, volume, dan stop grace period yang masih relevan. |
| Source/config/tes/dokumen aktif | Hapus asumsi headed/fokus desktop dan referensi environment `ATLAS_REMOTE_DESKTOP_*`, `ATLAS_NOVNC_PORT`, `ATLAS_DISPLAY_NUMBER` yang tidak lagi digunakan. |

Pencarian referensi dilakukan ulang setelah perubahan; build image baru harus berhasil tanpa file yang dihapus. Catatan riset historis boleh menyebut keadaan lama asalkan jelas diposisikan sebagai historis, bukan petunjuk deployment aktif. Tidak menghapus `session_data`, storage, font/library yang masih dibutuhkan Chrome, atau file pengguna yang tidak terkait display.

## 5. Yang tidak berubah

- Chat Shopee tetap di luar `max_concurrent_tasks`.
- Interval discovery/chat, override konfigurasi, dan mekanisme schedule setelah iterasi selesai tetap sama.
- Jumlah task paralel, jenis page, lifetime page/context, session naming dan penyimpanan sesi tetap sama.
- Alur login, verifikasi WhatsApp, MFA email, fallback reset password, pengiriman, chat, follow-up, checkpoint dan outbox tetap sama.
- Retry task, circuit breaker dan recycle terjadwal tetap sama.
- Penanganan gagal login/verifikasi tetap sama; tidak ada backoff login baru.
- Tidak ada shared browser-work budget, live-page budget baru, eviction, pembekuan tab, polling adaptif, tab pool, API/webhook pengganti, atau perpindahan ke Lightpanda.

Satu keterbatasan infrastruktur yang memang berubah: operator tidak dapat lagi berinteraksi lewat desktop yang dihapus. Ini konsekuensi headless yang diterima dalam scope pengguna, bukan alasan membuat fallback desktop baru.

## 6. Optimasi implementation yang masuk rencana, bukan perubahan konsep

Area berikut menjadi batas audit/optimasi. Batch pembacaan ID order dan cleanup waiter socket sudah diterapkan; kandidat lain beserta alasan tidak diterapkan dicatat pada checklist. Belum ada bottleneck workload produksi yang dikonfirmasi:

- Kurangi round-trip Node ↔ browser saat mengekstrak banyak data DOM dalam satu iterasi dengan batch read yang setara. Pertahankan scope locator, waiting, normalisasi teks, urutan, dan validasi hasil. Jangan memindahkan efek bisnis ke page evaluation.
- Pastikan listener, timer, dan waiter yang dibuat berulang tidak tertinggal setelah operasi selesai/abort. `Promise.race()` tidak membatalkan promise yang kalah; ukur dahulu apakah waiter memang menumpuk. Jangan mengganti wait dengan busy polling atau mengubah definisi sukses/gagal.
- Perkuat cleanup resource yang sudah seharusnya ditutup tanpa mengubah lifetime yang dirancang. Deduplikasi launch/context creation yang sudah ada dipertahankan, bukan ditulis ulang seolah belum tersedia.
- Gunakan metrik agregat yang sudah ada untuk mengecek page/context stabil, jumlah fallback reload, dan durasi iterasi. Tidak menyalakan trace/HAR/video terus-menerus; artefak autentikasi harus dirahasiakan.

Request blocking **bukan bagian migrasi ini**. Memblokir CSS/image/font dapat mengubah layout/login dan `route()` menonaktifkan HTTP cache; itu tidak otomatis optimasi yang mempertahankan perilaku. [S4]

### Browser flags dan GPU

Gunakan satu konfigurasi baseline sederhana:

```ts
await chromium.launch({ channel: "chrome", headless: true });
```

Kedua launcher dan `mergeLaunchOptions()` kini memaksa `headless: true`. Contoh ringkas ini tidak menggantikan konfigurasi flags/context yang dipertahankan. Playwright lockfile tidak dengan sendirinya mem-pin pembaruan Google Chrome channel; installer tetap mengambil Chrome stable. Catat versi binary/image/digest untuk perbandingan yang sah. [S2]

Pisahkan eksperimen flags dari perpindahan headless. Kode sekarang mengabaikan beberapa argumen default Playwright untuk memulihkan kebijakan Chrome; itu **bukan** bukti semua background throttling dinonaktifkan. Tidak perlu mempertahankan seluruh kumpulan flag lama tanpa alasan, tetapi jangan menggantinya sekaligus saat ingin mengukur dampak headless.

Jangan menggunakan `--single-process`, mematikan site isolation/sandbox, atau menonaktifkan GPU secara membabi buta sebagai resep hemat RAM. Pertahankan flags, UA, viewport, locale, dan timezone saat migrasi awal; evaluasi konfigurasi lama dalam pekerjaan tersendiri jika memang diperlukan. Perubahan fingerprint tidak diselipkan ke migrasi display.

GPU bukan prasyarat untuk headless dan akses GPU tidak otomatis diberikan Docker. Kebijakan dan batas validasinya dijelaskan di bagian berikut. Jangan menyimpulkan Xvfb adalah penyebab 6 GB hanya karena tidak memakai GPU.

## 7. Docker, akses hardware/GPU, dan keamanan

### Aman dijalankan tidak sama dengan otomatis optimal

Chrome headless dapat bekerja tanpa GPU fisik dan tanpa display. Docker Linux tidak mengemulasikan seluruh komputer: proses menggunakan CPU/kernel host, dengan isolasi dan resource limits. Akses GPU/device host tetap memerlukan izin/exposure yang sesuai; CPU tersedia tanpa memasang desktop. Tidak ada risiko kerusakan hardware khusus yang merupakan syarat menjalankan Chrome headless, tetapi isolasi container bukan jaminan absolut terhadap bug kernel/driver atau gangguan akibat kehabisan resource. [S1][S6]

Compose project saat ini tidak memetakan GPU. Karena itu **jangan menganggap iGPU host otomatis digunakan hanya karena Chrome berjalan di Docker**, dan jangan menganggap proses bernama GPU Process berarti rendering menggunakan GPU fisik. Chrome dapat memakai jalur software tergantung build, driver, flags, dan backend. [S7][S9]

### Baseline yang dipilih untuk migrasi ini

- Tidak menambahkan GPU passthrough, privileged mode, SYS_ADMIN, host X11 socket, atau display server.
- Tidak menambahkan `--disable-gpu` maupun kumpulan flags GPU eksperimental. Pertahankan konfigurasi di luar perubahan headed → headless dahulu.
- Pertahankan non-root, init, CPU/memory/PID limits, serta /dev/shm yang ada; ukur apakah limit efektif. Jangan menganggap CPU/RAM limit adalah kuota penggunaan engine GPU.
- Verifikasi launch arguments dan sandbox aktual. Pada source Playwright **1.61.1**, launcher menambahkan `--no-sandbox` kecuali `chromiumSandbox: true`; `USER node` saja tidak membuktikan Chrome sandbox aktif. Jangan mengklaim deployment sudah hardened hanya karena container non-root. Perubahan sandbox/security profile bukan optimasi diam-diam; bila diperlukan, rencanakan dan validasi secara eksplisit. [S3][S9]

Ini baseline yang valid untuk mengukur penghapusan display, **bukan kesimpulan bahwa software rendering paling efisien untuk semua halaman**.

### Bila nanti akselerasi GPU terbukti dibutuhkan

Ini panduan evaluasi terpisah, bukan pekerjaan yang sudah disetujui atau perubahan Compose saat ini:

1. Pastikan driver kernel host dan iGPU tersedia, lalu userspace driver yang kompatibel tersedia di container. Library GPU tidak sama dengan desktop environment.
2. Berikan akses sesempit mungkin ke render node yang benar, misalnya `/dev/dri/renderD128` jika memang itu perangkat target; jangan memetakan seluruh `/dev` atau memakai privileged mode. User container harus mempunyai akses file/group yang benar, termasuk GID host yang relevan. Render node mendukung render tanpa hak modesetting/display dan tidak memerlukan compositor/X server pada tingkat DRM. [S6][S8]
3. Exposure device **belum membuktikan Chrome berhasil menggunakan hardware**. Dokumentasi Chromium menyatakan GPU headless bergantung konfigurasi; autodetection OpenGL Linux yang dijelaskan membutuhkan X11, sedangkan jalur Vulkan bekerja tanpa X11 pada sebagian konfigurasi. Jangan menyalin flags NVIDIA/Vulkan sebagai preset universal untuk Intel. Tidak mengembalikan Xvfb untuk memenuhi konfigurasi yang gagal—pilih jalur tanpa display yang teruji atau tetap gunakan baseline. [S7]
4. Periksa backend/renderer aktual melalui diagnostik Chrome/CDP, bukan sekadar nama proses, lalu cocokkan dengan pemakaian engine GPU host. Uji kedua mode dengan workload, versi, interval dan jumlah page sama.
5. Ukur total CPU/RAM host dan container, pemakaian GPU, error/latency, serta keberhasilan task. Rendering tertentu dapat dipindahkan ke GPU, tetapi JavaScript, DOM traversal, polling, dan sebagian layout tetap membebani CPU. GPU bukan jaminan menyelesaikan konsumsi RAM besar.
6. Tetap gunakan akses minimal dan kernel/driver/browser yang diperbarui. Render node mengurangi hak dibanding akses device luas tetapi tetap membuka antarmuka driver host; manfaat performa harus sepadan dengan tambahan akses tersebut.

Keputusan arsitektur saat ini: **Chrome headless dalam container tanpa display dan tanpa perluasan akses hardware**. Evaluasi GPU tidak mengubah desain bisnis dan hanya dibuka jika pengukuran menunjukkan manfaat yang relevan.

## 8. Resource guardrail dan pemulihan

Gunakan limit cgroup sebagai pagar, bukan target pemakaian dan bukan bukti optimasi. `shm_size: 1gb` adalah kapasitas maksimum /dev/shm, bukan prealokasi 1 GB RSS. `pids_limit` juga menghitung thread Linux; nilai terlalu kecil dapat membuat Chrome gagal membuat thread. [S3][S5]

Pertahankan **3 GB hard limit dan dua core yang sudah ada** selama pengukuran awal; ini pagar, bukan target pemakaian atau jaminan cukup. Tidak menambahkan admission control, eviction, priority scheduling, atau recycle berdasarkan tekanan memori. Recycle periodik dan prosedur drain yang ada tetap dipertahankan.

Jangan restart browser mendadak ketika sedang mengirim pesan/pengiriman/reset password lalu mengulang seluruh task tanpa mengecek checkpoint. Metrik baseline: memory/cpu cgroup seluruh bot, PSS browser process tree bila tersedia, RSS/heap Node terpisah, context/page count, durasi loop, reload/error/retry, CPU throttling, dan keberhasilan task. `/proc`/cgroup tidak perlu dilog bersama command line/env yang berisi rahasia.

## 9. Validasi implementasi dan pengujian manual setelah rilis

### Tanggung jawab agent saat implementasi

1. **Headless-only**: ubah forced-headed + tes/config; hilangkan display stack tanpa mengubah interval, flags lain, atau resource policy.
2. **Kesetaraan perilaku**: tes otomatis memastikan chat/discovery tetap independen dari jatah concurrent task, interval tidak berubah, dan lifecycle/retry/circuit/recycle tetap sesuai kontrak yang ada.
3. **Optimasi implementation**: tes batch DOM read, cleanup listener/timer/waiter, serta error/abort terhadap hasil dan urutan efek yang sama. Tidak menambahkan backoff login atau mengubah penanganan autentikasi.
4. **Pembersihan dan packaging**: pastikan file/config display yang dihapus tidak direferensikan lagi; jalankan tes/build dan validasi image/Compose jika tool tersedia. Smoke test tanpa DISPLAY boleh memakai fixture lokal terisolasi, bukan akun/workload produksi.
5. **Handoff**: tandai progres dan bukti pada checklist; tulis validasi yang tidak dapat dijalankan karena keterbatasan lingkungan. Tidak menjalankan deploy/rilis tanpa instruksi dan tidak mengklaim penghematan resource sebelum pengukuran pengguna.

Kriteria penyelesaian implementasi: perubahan sesuai scope, cleanup file lengkap, hasil tes/build dicatat, dan keterbatasan validasi transparan. Workload situs nyata tidak menjadi gate pekerjaan agent. Tes otomatis bukan pengganti validasi situs nyata oleh pengguna.

### Tanggung jawab pengguna setelah rilis

Pengguna menjalankan workload biasa pada server, memeriksa fungsi Shopee/Netflix yang digunakan, dan mengamati CPU/RAM/error/stabilitas selama penggunaan normal. Hasilnya dicatat terpisah di checklist. Diagnosis atau optimasi tambahan berdasarkan temuan tersebut menjadi pekerjaan lanjutan, bukan scope implisit implementasi awal.

Angka CPU/RAM absolut belum ditetapkan atau dijanjikan. Dua dashboard SPA berat dapat jauh lebih mahal daripada dua blank context; hasil GPU/sandbox dan stabilitas workload tidak diasumsikan tanpa pengujian aktual. Bagian metrik pada dokumen ini merupakan panduan observasi manual, bukan kewajiban agent melakukan benchmark.

### Cara menafsirkan angka awal pengguna

- i3-8100T mempunyai empat core; pada tool yang menghitung per-core, 100% satu proses dapat berarti satu core, sedangkan total host penuh berbeda. Catat tool dan denominasi; jangan menyamakan semua persentase.
- Bedakan memori host, cgroup bot, RSS proses, PSS, dan cache. Menjumlah RSS subprocess Chrome dapat menghitung shared pages berkali-kali. Docker CLI juga mengurangi inactive file cache dari angka memory, berbeda dengan raw API/cgroup. [S5]
- Jika bot dibatasi dua core di Compose, metrik CPU/throttling cgroup harus dibaca terhadap limit itu dan kapasitas host, bukan dianggap Chrome mendapat semua core.
- VM/swap, service lain, browser lama, serta instance dev/prod harus dicatat bila ada; keberadaannya belum diperiksa dan bukan diagnosis.

## 10. Peta file implementasi

| Tahap | File utama |
| --- | --- |
| Headless/config | `src/utils/browser.ts`, pesan `src/core/ConfigLoader.ts`, `config.example.toml`, `tests/browser-lifecycle.test.ts`, tes validasi config; tidak perlu field AppConfig baru untuk headless-only |
| Packaging dan pembersihan tanpa desktop | `Dockerfile`/`docker-compose.yml`; `REMOTE_DESKTOP.md`, `tint2rc`, dan `start.sh` telah dihapus dan digantikan CMD Node exec langsung |
| Ketergantungan fokus desktop | `src/core/BaseModule.ts` dan pemanggil `bringPageToFront()`; tidak mengubah scheduler atau lifecycle page |
| Optimasi implementation | Helper ekstraksi DOM, cleanup listener/timer/waiter dan resource; lokasi perubahan ditentukan audit, dengan tes kesetaraan perilaku, tanpa backoff login |
| Validasi tanpa redesign | Tes browser lifecycle, named loops, config, chat, task/recovery; status browser/loop yang sudah ada untuk baseline |

## Referensi primer

- **[S1]** [Chrome Headless](https://developer.chrome.com/docs/chromium/headless): unattended tanpa UI, unified headless/headful sejak Chrome 112; headless shell terpisah sejak Chrome 132.
- **[S2]** [Playwright browsers](https://playwright.dev/docs/browsers#google-chrome--microsoft-edge), [new Chromium headless](https://playwright.dev/docs/browsers#chromium-new-headless-mode), [BrowserType.launch](https://playwright.dev/docs/api/class-browsertype#browser-type-launch): pilihan channel, headless, opsi launch. Dokumentasi Playwright 1.61.1 juga diperiksa melalui Context7.
- **[S3]** [Playwright Docker](https://playwright.dev/docs/docker): init, shared memory, non-root/seccomp/sandbox. Tidak berarti harus memakai privileged mode atau host IPC untuk desain ini.
- **[S4]** [BrowserContext.route](https://playwright.dev/docs/api/class-browsercontext#browser-context-route): routing menonaktifkan HTTP cache dan pengecualian request Service Worker.
- **[S5]** [Docker stats](https://docs.docker.com/reference/cli/docker/container/stats/): memory/cache accounting dan PIDS termasuk kernel threads.
- **[S6]** [Docker run: runtime privilege and Linux capabilities](https://docs.docker.com/engine/containers/run/#runtime-privilege-and-linux-capabilities), [Compose devices](https://docs.docker.com/reference/compose-file/services/#devices), [group_add](https://docs.docker.com/reference/compose-file/services/#group_add): akses device selektif, supplemental groups, dan risiko privileged. Diperiksa juga melalui Context7 `/docker/docs`.
- **[S7]** [Chromium: Using GPU Hardware in Headless Chrome](https://chromium.googlesource.com/chromium/src/+/HEAD/docs/gpu/using-gpu-hardware-in-headless-chrome.md): GPU headless tidak otomatis, batas autodetection OpenGL/X11 dan jalur Vulkan pada sebagian konfigurasi; bukan panduan khusus iGPU server pengguna.
- **[S8]** [Linux DRM: Render nodes](https://www.kernel.org/doc/html/latest/gpu/drm-uapi.html#render-nodes): render tanpa compositor/display server, pengaturan akses filesystem, dan pemisahan dari modesetting.
- **[S9]** [Playwright Chromium launcher 1.61.1](https://github.com/microsoft/playwright/blob/v1.61.1/packages/playwright-core/src/server/chromium/chromium.ts), [default switches](https://github.com/microsoft/playwright/blob/v1.61.1/packages/playwright-core/src/server/chromium/chromiumSwitches.ts): flags aktual framework, termasuk software-rendering support dan kebijakan sandbox; tetap periksa argumen proses yang benar-benar berjalan.
