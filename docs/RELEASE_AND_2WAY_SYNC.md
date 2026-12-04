# Panduan Manajemen Rilis (Changesets) & 2-Way Sync Repo

Dokumen ini menjelaskan konfigurasi dan langkah penerapan alur rilis **Changesets** serta **2-Way Sync** antara repositori **Privat** (termasuk website & Cloudflare Pages) dan repositori **Publik** (`Zeejs/zee`).

---

## 1. Ringkasan Perubahan yang Diterapkan

### A. Manajemen Versi & Rilis dengan Changesets
- **`.changeset/config.json` & `.changeset/README.md`**: Mengikat seluruh 14 paket `@zee-js/*` dalam mode *fixed lockstep* agar versi SemVer, tag `vX.Y.Z`, dan `peerDependencies` selalu seragam, serta mengabaikan package website privat (`react-example`).
- **Skrip `package.json` & `scripts/release.mjs --sync-peers`**:
  - `npm run changeset` untuk membuat catatan perubahan per PR.
  - `npm run changeset:status` untuk memeriksa antrian perubahan dan estimasi bump versi.
  - `npm run changeset:version` untuk menaikkan versi seluruh 14 paket, memperbarui `CHANGELOG.md` tiap paket + root `CHANGELOG.md`, menyelaraskan `peerDependencies`, serta me-regenerate dokumentasi AI-agent.
- **Workflow `.github/workflows/release-changeset.yml`**: Secara otomatis membuka/memperbarui PR **`chore(release): version packages vX.Y.Z`** ketika ada changeset di `main`, lalu membuat git tag `vX.Y.Z` dan memicu publikasi ke **npm** dan **GitHub Packages** setelah PR rilis di-merge.

### B. 2-Way Sync (Privat ↔ Publik)
- **Skrip Terpadu `scripts/sync-repos.mjs`**:
  - Mode `to-public` (`npm run sync:to-public`): Menyinkronkan perubahan monorepo (`packages/`, `examples/`, `docs/`, `scripts/`, `.changeset/`, file komunitas & workflow publik) secara **inkremental** ke `Zeejs/zee` tanpa merusak riwayat commit atau memaksa overwrite dengan `git push --force`.
  - Mode `to-private` (`npm run sync:to-private`): Mengambil snapshot PR yang sudah **di-approve** atau **di-merge** di repo publik dan otomatis membuka/memperbarui **Sync PR** di repo privat (`sync/public-pr-<nomor>`), sambil melindungi penuh kode website privat (`src/`, `public/`, `vite.config.ts`, `wrangler.*`, dan dependency web di `package.json`).
- **Workflow `.github/workflows/sync-to-private.yml` & `sync-public.yml`**:
  - Mencegah infinite loop sinkronisasi menggunakan penanda `[skip sync]`.
  - Melindungi eksekusi dari fork berbahaya: workflow selalu dijalankan dari kode `main` terpercaya, menggunakan `--ignore-scripts` pada pembaruan lockfile, dan menunda sinkronisasi file `.github/workflows/*` sampai PR benar-benar di-merge oleh maintainer.

---

## 2. Panduan Penerapan di GitHub (Wajib Dilakukan Sekali)

### Langkah 1 — Siapkan Personal Access Token (PAT)
Buat **Fine-grained PAT** (atau dua token terpisah agar hak akses minimal):
1. **`PUBLIC_REPO_PAT`** (disimpan di **Repo Privat** → *Settings → Secrets and variables → Actions*):
   - Repository access: pilih hanya **`Zeejs/zee`** (publik).
   - Permissions: `Contents: Read & Write`, `Workflows: Read & Write`.
2. **`PRIVATE_REPO_PAT`** (disimpan di **Repo Publik `Zeejs/zee`** → *Settings → Secrets and variables → Actions*):
   - Repository access: pilih hanya **repo privat Anda** (mis. `zeejs/zeejs`).
   - Permissions: `Contents: Read & Write`, `Pull requests: Read & Write`, `Workflows: Read & Write`, `Metadata: Read`.
3. **`PRIVATE_REPO_SLUG`** (disimpan di **Repo Publik `Zeejs/zee`** → *Secrets*):
   - Nilai: `owner-anda/nama-repo-privat` (mis. `zeejs/zeejs`).
4. *(Opsional)* **`RELEASE_TAG_PAT`** di **Repo Publik `Zeejs/zee`**:
   - Jika ingin tag `vX.Y.Z` yang dibuat otomatis oleh bot langsung memicu workflow `publish-npm.yml` & `publish-github.yml` tanpa perlu manual dispatch (karena GitHub memblokir trigger berantai dari `GITHUB_TOKEN` bawaan).
5. *(Opsional)* Repository Variable **`SYNC_AUTO_MERGE`** di **Repo Publik `Zeejs/zee`**:
   - Set ke `true` jika Sync PR yang berasal dari PR publik yang sudah **di-merge** ingin langsung di-squash merge otomatis di repo privat (pastikan *Allow auto-merge* / merge permission di repo privat aktif).

### Langkah 2 — Pastikan URL Repo Publik di Repo Privat
Di **Repo Privat**, cek apakah perlu mengatur secret `PUBLIC_REPO_URL` (default sudah mengarah ke `github.com/Zeejs/zee.git`).

### Langkah 3 — Aktifkan Branch Protection di Kedua Repo
- Lindungi branch `main` di repo publik & privat agar setiap PR wajib melewati `CI` dan `PR Quality & Security Review` serta minimal 1 *maintainer approval*.

---

## 3. Cara Penggunaan Sehari-hari

### Alur Kontributor / PR Fitur Baru
1. Setelah mengubah kode paket di `packages/*`, buat changeset:
   ```bash
   npm run changeset
   ```
2. Pilih paket yang berubah (seluruh 14 paket akan otomatis naik bersama sesuai bump terbesar karena konfigurasi `fixed`), pilih `patch` / `minor` / `major`, lalu tulis ringkasan perubahan.
3. Commit file `.changeset/<nama-acak>.md` bersama kode PR dan verifikasi lokal:
   ```bash
   npm run review:pr -- --strict
   npm run typecheck:packages
   npm run test:node && npm run test:bun
   ```

### Alur 2-Way Sync Saat PR Publik Di-Approve / Di-Merge
1. Maintainer melakukan **Approve** pada PR di repo publik (`Zeejs/zee`).
2. Workflow **`Sync Public PRs to Private Repository`** otomatis berjalan dan membuat/memperbarui PR **`chore(sync): Sync public PR #<nomor> into private repo`** di repo privat.
3. Begitu PR di repo publik di-merge (atau PR sync di repo privat di-merge), commit sinkronisasi membawa tag `[skip sync]` sehingga tidak memicu pantulan balik ke repo publik.
4. Untuk sinkronisasi manual secara lokal kapan saja:
   ```bash
   # Simulasi (dry-run) sinkronisasi PR publik #42 ke repo privat
   PRIVATE_REPO_SLUG="owner/repo-privat" PRIVATE_REPO_PAT="ghp_..." node scripts/sync-repos.mjs to-private --pr 42 --dry-run

   # Simulasi (dry-run) sinkronisasi dari repo privat ke repo publik
   PUBLIC_REPO_PAT="ghp_..." node scripts/sync-repos.mjs to-public --dry-run
   ```

### Alur Rilis Versi Baru ke npm & GitHub Packages
1. Ketika satu atau lebih `.changeset/*.md` masuk ke `main` repo publik, workflow **`Changesets Release Management`** otomatis membuka PR **`chore(release): version packages vX.Y.Z`**.
2. Review PR tersebut (yang berisi pembaruan versi 14 paket, `CHANGELOG.md`, dan `peerDependencies`), lalu klik **Merge**.
3. Setelah PR rilis di-merge, workflow otomatis membuat tag `vX.Y.Z` dan men-trigger publikasi ke **npm** (`@zee-js/*`) serta **GitHub Packages** (`@zeejs/*`).
4. Untuk menaikkan versi secara manual di lokal:
   ```bash
   npm run changeset:version
   npm run release:check
   ```
