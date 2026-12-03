// Кладёт на рабочий стол ярлык «Electron», запускающий локальный бинарник
// Electron с этой папкой как приложением. Ни сборки, ни упаковки: main.js
// сам грузит index.html.
//
// Имя ярлыка нарочно неприметное — оно же у процесса в диспетчере задач.
const { execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const NAME = 'Electron';

const appDir = path.join(__dirname, '..');
const electronExe = path.join(appDir, 'node_modules', 'electron', 'dist', 'electron.exe');

if (process.platform !== 'win32') {
  console.error('create-shortcut: только Windows. Запуск: npx electron .');
  process.exit(1);
}
if (!fs.existsSync(electronExe)) {
  console.error(`create-shortcut: нет бинарника Electron в ${electronExe}\nЗапустите: npm ci`);
  process.exit(1);
}
if (!fs.existsSync(path.join(appDir, 'index.html'))) {
  console.error(`create-shortcut: в ${appDir} нет index.html`);
  process.exit(1);
}

// строки PowerShell в одинарных кавычках: кавычку внутри пути удваиваем
const q = s => "'" + String(s).replace(/'/g, "''") + "'";

const ps = [
  '$desktop = [Environment]::GetFolderPath("Desktop")',
  `$link = Join-Path $desktop ${q(NAME + '.lnk')}`,
  '$s = (New-Object -ComObject WScript.Shell).CreateShortcut($link)',
  `$s.TargetPath = ${q(electronExe)}`,
  `$s.Arguments = '"' + ${q(appDir)} + '"'`,
  `$s.WorkingDirectory = ${q(appDir)}`,
  `$s.IconLocation = ${q(electronExe)} + ',0'`,
  `$s.Description = ${q(NAME)}`,
  '$s.Save()',
  'Write-Output $link'
].join('; ');

const out = execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' });
console.log(`create-shortcut: создан ${out.trim()}`);
