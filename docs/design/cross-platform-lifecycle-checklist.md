# Restart dan standby lintas platform

Tanggal: 5 Desember 2026. Status: **implementasi dan validasi Linux selesai**;
status commit/push mengikuti riwayat Git. Belum deploy; validasi Windows langsung
masih manual.

## Kontrak

- Satu launcher Node untuk dev, bundle langsung dan Docker. Bot berjalan sebagai
  satu child yang dimiliki launcher; tidak ada detached spawn atau deteksi Docker.
- Restart disengaja: drain task/loop, simpan sesi, tutup browser/socket/database,
  lalu launcher menunggu child lama selesai sebelum membuat satu child pengganti.
- Stop/Ctrl+C: cleanup yang sama tanpa respawn. Shutdown Windows memakai IPC,
  bukan bergantung pada SIGTERM child yang dapat mematikan proses secara paksa.
- Crash/startup gagal tidak diulang tanpa batas oleh launcher. Docker/external
  supervisor tetap dapat menangani kegagalan launcher sesuai deployment-nya.
- Standby/resume tetap in-process, tidak memutus kanal kontrol atau mengubah
  pending task, polling, concurrency, checkpoint, recovery dan bisnis.
- Restart dari standby kembali ke ACTIVE setelah startup, sesuai perilaku lama.
- ACK restart berarti permintaan diterima, bukan bukti child baru siap. Kesiapan
  proses baru ditandai startup selesai dan koneksi kontrol normal.

## Checklist

- [x] L01 — Diagnosis: restart lama hanya exit(0); uji handler nyata membuktikan
  tidak ada replacement pada Node langsung maupun tsx watch. Error cleanup tetap
  exit 0; dua permintaan bersamaan memanggil cleanup dua kali.
- [x] L02 — Standby: 2 tes existing dan 2 siklus browser Camoufox fixture lokal
  lulus tanpa Docker; tidak membuktikan semua workflow/Windows sudah diuji.
- [x] L03 — Launcher: satu child, restart handshake/exit khusus, stop IPC,
  penanganan parent disconnect dan dev watch tanpa batas paksa tsx 5 detik.
- [x] L04 — Pusatkan application cleanup dan deduplikasi restart/stop. Tutup
  watcher/timer dan tunggu config update yang sedang berjalan sebelum drain.
- [x] L05 — Connector delegasi restart; ACK tidak mengklaim startup sukses,
  tidak ada process.exit atau cleanup database di Connector.
- [x] L06 — Selaraskan package scripts, output bundle/release, Docker dan PM2.
- [x] L07 — Tes deterministik process lifecycle: fresh PID, repeated/duplicate
  restart, stop saat restart, IPC shutdown, error cleanup, crash/no respawn,
  cwd/path dengan spasi, dev file reload, pending/session dan standby/resume.
- [x] L08 — Full test, browser fixtures, build/typecheck/Biome/Compose; smoke
  bundle/container offline bila memungkinkan. Tidak menjalankan akun nyata.
- [x] L09 — Dokumentasi operasi, hasil aktual dan keterbatasan Windows.

## Log progres

| Tanggal | ID | Hasil |
| --- | --- | --- |
| 2026-12-05 | L01–L02 | Diagnosis selesai pada percakapan sebelumnya, working tree bersih sebelum implementasi. User mengizinkan implementasi penuh dan meminta progres dicatat. |
| 2026-12-05 | L03–L06 | Launcher + worker IPC, exit restart khusus 75, satu cleanup aplikasi, watch dev tanpa tsx watch, dua bundle, PM2 shutdown message/grace 12 menit. Tes awal 14/14 lulus; npm test 68 lulus + 13 browser skipped. |
| 2026-12-05 | L07–L08 | Smoke bundle nyata lewat WebSocket lokal membuktikan 2 restart ganda, 3 PID worker berbeda, maksimum 1 koneksi, standby/resume, IPC stop dan heartbeat. Assertion flush log awal gagal: Winston finish mendahului flush stream file DailyRotateFile. Setelah menunggu stream file juga, smoke lulus. Context7 tidak memiliki entri DailyRotateFile yang tepat; perilaku diperiksa pada dependency terkunci. |
| 2026-12-05 | L07–L08 | Full suite dengan `ATLAS_BROWSER_TESTS=1` lulus 83/83 termasuk 2 siklus browser standby/resume nyata. Compose config valid. Docker build pertama terhenti karena deadline tool 120 detik saat apt/npm prune (bukan kegagalan kode); diulang dengan deadline 15 menit. |
| 2026-12-05 | L07–L08 | Setelah tambahan regresi ACK gagal, logger child/file flush, restart drain/PENDING, worker kehilangan launcher dan stop saat startup: full suite **88/88**, tanpa skip. Build terbaru, typecheck, Biome (19 berkas), diff check, smoke source+dev reload, smoke bundle dan headless singleton/direct lulus. Build memakai process.execPath tanpa shell/.cmd agar path Windows dengan spasi tidak memerlukan quoting shell. |
| 2026-12-05 | L08 | Bundle terbaru juga lulus smoke dalam image runtime Camoufox existing, non-root UID 1000, `--init --network none`, hanya mount dist/script read-only; 2 restart remote, standby/resume, fresh PID, 1 koneksi, IPC stop, flush dan heartbeat. Tidak ada kredensial/data nyata atau koneksi eksternal. Fresh Dockerfile build masih berjalan terpisah. |
| 2026-12-05 | L07–L09 | Tambahan tes menunggu config update dan resolusi root: full suite terbaru **90/90**. Smoke menyalin bundle/source ke path berspasi dengan ancestor `src`; perbaikan deteksi source root hanya mengenali akhiran `src/utils`, bukan setiap ancestor bernama `src`. Source smoke sempat melewati deadline 20 detik saat banyak tes/build berjalan paralel; deadline fixture dinaikkan ke 90 detik, rerun lulus tanpa perubahan runtime. |
| 2026-12-05 | L08 | Probe Docker CMD nyata dengan dist terbaru ter-mount dalam image runtime existing: non-root node, init, network none, config fixture tanpa modul; `docker stop --timeout 30` menghasilkan cleanup log dan exit 0, tidak OOM. Container dan config sementara dibersihkan. |
| 2026-12-05 | L08–L09 | Full Dockerfile build berhasil (`atlas-bot:lifecycle-check`). Karena edit akhir ACK/root path terjadi saat build berjalan, dist final disalin ke image turunan `atlas-bot:lifecycle-final-check`, bukan diklaim identik dengan snapshot awal. Image final tanpa mount dist lulus smoke WebSocket (UID 1000, network none/init) dan actual CMD + docker stop exit 0. Biome final 21 berkas, typecheck, diff check dan Compose valid; seluruh L01–L09 selesai. Tidak commit/push/deploy. |
| 2026-12-05 | L04/L08 | Pemeriksaan akhir menambahkan guard shutdown Connector: transport yang belum terautentikasi dibatalkan agar config reconfigure tidak membuat drain menunggu autentikasi selamanya; socket yang sudah connected tetap dipertahankan. Regresi lulus dan full suite terbaru **91/91** tanpa skip. Build/typecheck/Biome, source/bundle smoke dan image turunan yang diperbarui dengan dist terakhir kembali lulus. |
| 2026-12-05 | Publikasi | User meminta commit dan push seluruh perubahan lifecycle yang telah divalidasi. Commit/push tidak mencakup deploy atau push image Docker. |

## Bukti pengujian final

```bash
env -u DISPLAY ATLAS_BROWSER_TESTS=1 npm test # 91/91, 0 skipped
npm run build
./node_modules/.bin/tsc --noEmit
node scripts/check-lifecycle.mjs
node scripts/check-lifecycle.mjs --source
env -u DISPLAY node --import tsx scripts/check-headless.mts
docker compose config --quiet
git diff --check
```

- Biome final: 21 berkas berubah/new, tanpa error/warning.
- Docker full build dan offline smoke final berhasil seperti log di atas; image
  lokal untuk validasi saja, tidak dipush. Resource Compose/mount produksi tidak
  dipakai oleh probe. Browser/akun bisnis tidak dijalankan.
- Log tool lokal berada di `/tmp/opencode/atlas-lifecycle-tests.log`,
  `atlas-lifecycle-build.log`, `atlas-lifecycle-docker-build.log` dan
  `atlas-lifecycle-final-image.log`; bukan artefak release.

## Operasi

- Dev: `npm run dev`; produksi source: `npm run build` lalu `npm start` atau
  `node dist/bundle/index.js`; release: `node bundle/index.js` dari folder release.
- Bundle kini berisi launcher `index.js` dan `worker/index.js`: deploy seluruh
  direktori bundle, jangan hanya satu berkas. Worker bukan entry point publik.
- Docker requested restart mengganti worker dalam container yang sama. Crash
  mengakhiri launcher agar kebijakan deployment yang ada dapat mengambil alih.
- PM2 memakai IPC shutdown dan grace 720000 ms; limit memori PM2 launcher bukan
  jaminan batas aggregate worker/browser. Resource limit Compose tidak berubah.
- `scripts/README.md` berisi kontrak ACK, caveat Windows/force kill, serta perintah
  smoke bundle/source. Log file di-flush; HTTP log delivery tetap best-effort.
- Session-save error masih mengikuti kebijakan best-effort BaseModule yang ada;
  tidak menambah retry/session recovery atau mengubah workflow bisnis.

## Validasi manual Windows (belum tersedia di host Linux)

- npm run dev dan node bundle: restart berulang, standby/resume, Ctrl+C ketika
  task aktif, path dengan spasi dan tidak ada dua bot/browser yatim.
- Menutup terminal paksa/Task Manager atau power loss tidak menjamin drain/cleanup.
