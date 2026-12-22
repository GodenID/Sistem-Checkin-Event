# Hadir — Sistem Check-in Event

Aplikasi web untuk absensi/check-in event berbasis **QR code**. Dibuat untuk alur keluarga/karyawan: peserta login pakai NIK, menampilkan QR, lalu petugas memindai QR untuk mencatat kehadiran.

> Frontend: React + Vite (mobile-first)  
> Penyimpanan saat ini: `localStorage` (per browser/device)

## Fitur Utama

### Peserta (`/`)
- Login menggunakan **NIK**.
- Melihat data peserta: nama, NIK, department, total anggota keluarga.
- Menampilkan **QR check-in** (1 QR untuk 1 keluarga).
- Menampilkan **Registration ID** (contoh: `FD27-00001`) jika tersedia.
- Mendukung QR lama/token lama: jika `qrToken` diisi, QR yang ditampilkan memakai token tersebut.

### Petugas / Scan (`/scan`)
- Login petugas/admin.
- Scan QR via kamera.
- Input manual / scanner USB (fallback).
- Validasi QR internal sistem (`HADIR|...|signature`) dan juga **token QR lama** (`qrToken`).
- Pencatatan jumlah hadir aktual (bisa disesuaikan).

### Dashboard Admin (`/admin`)
- Rekap kehadiran keluarga & total orang.
- Tambah/edit/hapus data peserta.
- Import data CSV/XLS/XLSX + download template.
- Export rekap CSV/XLS.
- Backup/restore data JSON.
- Pengaturan acara (nama, waktu, lokasi, rundown, kontak, background display, sound).
- Cetak/share kartu QR (QR & Undangan).

### Display TV (`/display`)
- Tampilan layar sambutan/check-in untuk TV.
- Update realtime saat check-in (dalam konteks browser/device yang sama).

## Format Data Peserta

Kolom yang didukung (import):

| Kolom | Wajib | Keterangan |
|---|---:|---|
| `NIK` | Ya | Nomor induk karyawan / ID unik peserta |
| `Nama Karyawan` | Ya | Nama peserta/karyawan |
| `Total Keluarga` | Ya | Jumlah orang termasuk karyawan |
| `Department` | Tidak | Departemen/unit |
| `Registration ID` | Tidak | ID registrasi (contoh: `FD27-00001`) |
| `QR Token` | Tidak | Token/isi QR lama (contoh: `F4432...`) agar QR lama bisa divalidasi |

Contoh:

```csv
Registration ID,NIK,Nama Karyawan,Department,Total Keluarga,QR Token
FD27-00001,250526214,DANNY KURNIAWAN,IT,4,F443266493DC43F383569B3A2B7A77FB
```

## Cara Menjalankan (Local)

### Prasyarat
- Node.js 20+ (disarankan)
- npm

### Install & run

```bash
npm install
npm run dev
```

Akses dari device lain di jaringan yang sama:

```bash
npm run dev -- --host 0.0.0.0
```

Lalu buka `http://IP-LAPTOP:5173`.

### Build production

```bash
npm run build
npm run preview
```

## Deploy

### Docker / VPS / Coolify

Project ini sudah disiapkan untuk deploy static build dengan Nginx:

- `Dockerfile` (multi-stage build)
- `nginx.conf` (SPA fallback untuk `/admin`, `/scan`, `/display`)
- `.dockerignore`

Build image:

```bash
docker build -t hadir-event .
docker run -p 8080:80 hadir-event
```

### Netlify / Static Hosting

Untuk SPA routing, pastikan redirect ke `index.html` aktif.
Project ini sudah menyertakan:

- `public/_redirects`
- `public/netlify.toml`

## Catatan Penting

- **Data saat ini tersimpan di `localStorage`** browser/device. Artinya data di laptop dan HP tidak otomatis sinkron.
- Untuk pindah data antar device sementara, gunakan fitur **Backup/Restore** di Admin.
- Untuk kebutuhan multi-gate/multi-device realtime (banyak petugas + banyak TV), dibutuhkan backend/shared storage (mis. API + DB / Supabase / Firebase).
- QR internal sistem ditandatangani (signature) untuk mencegah input manual sembarangan; QR/token lama bisa didukung lewat field `QR Token`.

## Struktur Halaman

- `/` — Login peserta + QR peserta
- `/admin` — Dashboard admin
- `/scan` — Scan/check-in petugas
- `/display` — Layar display/TV

## Scripts

```bash
npm run dev      # jalankan development server
npm run build    # build production
npm run preview  # preview hasil build
npm run lint     # lint (oxlint)
```

## Lisensi

Internal project / sesuaikan kebutuhan penggunaan.
