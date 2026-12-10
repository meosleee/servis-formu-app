// Mac'te otomatik güncelleme (2026-12-10).
//
// electron-updater'ın Mac yolu (Squirrel.Mac) yeni sürümün Apple Developer ID ile
// imzalı olmasını şart koşuyor; uygulama imzasız olduğu için Mac'te güncelleme hiç
// çalışmıyordu (Mac 1.0.5'te takılı kalmıştı). Burada Squirrel'ı tamamen atlıyoruz:
// electron-updater sadece "yeni sürüm var mı" kontrolü için kullanılıyor
// (latest-mac.yml), zip'i kendimiz indirip sha512 ile doğruluyoruz, açıyoruz ve
// uygulama kapandıktan sonra küçük bir kabuk betiği eski .app'in yerine yenisini
// koyup (istenirse) yeniden açıyor.

const { app, dialog, net } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { execFile, spawn } = require('child_process');
const { promisify } = require('util');
const log = require('electron-log');

const REPO = 'meosleee/servis-formu-app';

// /Applications/Petsis Servis Formu.app/Contents/MacOS/Petsis Servis Formu → .app
function uygulamaYolu() {
  return path.resolve(process.execPath, '..', '..', '..');
}

async function indirVeDogrula(url, hedef, beklenenSha512) {
  const cevap = await net.fetch(url);
  if (!cevap.ok) throw new Error(`İndirme başarısız: HTTP ${cevap.status} (${url})`);
  const hash = crypto.createHash('sha512');
  const yaz = fs.createWriteStream(hedef);
  const kaynak = Readable.fromWeb(cevap.body);
  kaynak.on('data', (parca) => hash.update(parca));
  await pipeline(kaynak, yaz);
  const gercek = hash.digest('base64');
  if (gercek !== beklenenSha512) throw new Error('İndirilen dosyanın sha512 özeti tutmuyor, güncelleme iptal.');
}

// Kurulum betiği: uygulama (PID) tamamen kapanınca eski .app'i siler, yenisini
// koyar, karantina işaretini temizler, istenirse yeniden açar. Uygulama kapandıktan
// SONRA çalışması gerektiği için ayrı (detached) süreç olarak başlatılıyor.
function kurulumBetigiYaz(klasor) {
  const betik = path.join(klasor, 'kur.sh');
  fs.writeFileSync(betik, `#!/bin/bash
PID="$1"; YENI="$2"; HEDEF="$3"; AC="$4"; LOG="$5"
exec >>"$LOG" 2>&1
echo "[$(date '+%F %T')] [mac-guncelleme] kurulum betiği başladı, PID $PID bekleniyor"
for i in $(seq 1 120); do kill -0 "$PID" 2>/dev/null || break; sleep 0.5; done
YEDEK="$HEDEF.eski-$$"
if mv "$HEDEF" "$YEDEK" && ditto "$YENI" "$HEDEF"; then
  rm -rf "$YEDEK"
  xattr -dr com.apple.quarantine "$HEDEF" 2>/dev/null
  echo "[$(date '+%F %T')] [mac-guncelleme] yeni sürüm yerine kondu: $HEDEF"
else
  echo "[$(date '+%F %T')] [mac-guncelleme] HATA: kopyalama başarısız, eski sürüm geri alınıyor"
  rm -rf "$HEDEF"; mv "$YEDEK" "$HEDEF"
fi
[ "$AC" = "1" ] && open "$HEDEF"
rm -rf "$(dirname "$YENI")"
`, { mode: 0o755 });
  return betik;
}

let hazirGuncelleme = null; // { yeniApp, betik, surum }
let kurulumBasladi = false;

function kurulumuBaslat(yenidenAc) {
  if (!hazirGuncelleme || kurulumBasladi) return;
  kurulumBasladi = true;
  const { yeniApp, betik, surum } = hazirGuncelleme;
  const logDosyasi = log.transports.file.getFile().path;
  log.info(`[mac-guncelleme] ${surum} kuruluyor (yeniden aç: ${yenidenAc})`);
  const cocuk = spawn('/bin/bash', [betik, String(process.pid), yeniApp, uygulamaYolu(), yenidenAc ? '1' : '0', logDosyasi], {
    detached: true,
    stdio: 'ignore',
  });
  cocuk.unref();
}

async function guncellemeyiHazirla(bilgi) {
  const hedefApp = uygulamaYolu();
  if (!hedefApp.endsWith('.app')) { log.warn('[mac-guncelleme] .app yolu bulunamadı:', hedefApp); return; }
  try {
    fs.accessSync(path.dirname(hedefApp), fs.constants.W_OK);
  } catch {
    log.warn('[mac-guncelleme] Uygulama klasörüne yazma izni yok, otomatik kurulum yapılamıyor:', path.dirname(hedefApp));
    return;
  }

  const zip = (bilgi.files || []).find((f) => f.url.endsWith('.zip') && (f.url.includes(process.arch) || !/arm64|x64/.test(f.url)));
  if (!zip) { log.warn('[mac-guncelleme] Release\'te bu Mac için zip yok:', JSON.stringify(bilgi.files)); return; }

  const klasor = fs.mkdtempSync(path.join(os.tmpdir(), 'petsis-guncelleme-'));
  const zipYolu = path.join(klasor, 'guncelleme.zip');
  const url = `https://github.com/${REPO}/releases/download/v${bilgi.version}/${encodeURIComponent(zip.url)}`;
  log.info('[mac-guncelleme] İndiriliyor:', url);
  await indirVeDogrula(url, zipYolu, zip.sha512);

  const acilan = path.join(klasor, 'acilan');
  fs.mkdirSync(acilan);
  await promisify(execFile)('/usr/bin/ditto', ['-x', '-k', zipYolu, acilan]);
  fs.rmSync(zipYolu);
  const appAdi = fs.readdirSync(acilan).find((a) => a.endsWith('.app'));
  if (!appAdi) throw new Error('Zip içinde .app bulunamadı');

  hazirGuncelleme = { yeniApp: path.join(acilan, appAdi), betik: kurulumBetigiYaz(klasor), surum: bilgi.version };
  log.info('[mac-guncelleme] Güncelleme indirildi ve hazır:', bilgi.version);

  const secim = await dialog.showMessageBox({
    type: 'info',
    title: 'Güncelleme hazır',
    message: `Petsis Servis Formu için yeni bir sürüm indirildi (${bilgi.version}).`,
    detail: 'Şimdi yeniden başlatıp kurulsun mu? "Daha sonra" dersen uygulamayı kapattığında kurulur.',
    buttons: ['Şimdi kur', 'Daha sonra'],
    defaultId: 0,
    cancelId: 1,
  });
  if (secim.response === 0) {
    kurulumuBaslat(true);
    app.quit();
  }
}

// main.js'teki electron-updater kurulumundan çağrılır (sadece Mac'te).
function macGuncellemeKur(autoUpdater) {
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.on('update-available', (bilgi) => {
    guncellemeyiHazirla(bilgi).catch((e) => log.error('[mac-guncelleme] Başarısız:', e));
  });
  // "Daha sonra" denmişse: uygulama kapanırken kur, yeniden açma.
  app.on('will-quit', () => kurulumuBaslat(false));
}

module.exports = { macGuncellemeKur };
