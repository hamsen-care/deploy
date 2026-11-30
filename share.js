// share.js
// 跨网络联机：用 Cloudflare 快速隧道把本机麻将服务器映射到公网
// 用法：node share.js [端口]   默认端口 3000（网页版）；桌面版可传 3111
// 运行后用手机 Safari / 微信打开控制台打印的 https 地址即可（无需同一局域网）

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, spawnSync } = require('child_process');
const QRCode = require('qrcode');

const PORT = parseInt(process.argv[2] || process.env.PORT || '3000', 10);
const TOOLS_DIR = path.join(__dirname, 'tools');
const isWin = process.platform === 'win32';
const EXE = path.join(TOOLS_DIR, isWin ? 'cloudflared.exe' : 'cloudflared');
const DOWNLOAD_URL = isWin
  ? 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe'
  : 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64';
// 国内访问 GitHub 较慢，优先走加速镜像
const DOWNLOAD_MIRRORS = isWin
  ? ['https://ghfast.top/' + DOWNLOAD_URL, 'https://gh-proxy.com/' + DOWNLOAD_URL, DOWNLOAD_URL]
  : [DOWNLOAD_URL];

function log(msg) { console.log(msg); }

function ensureTools() {
  if (!fs.existsSync(TOOLS_DIR)) fs.mkdirSync(TOOLS_DIR, { recursive: true });
}

function isExeReady() {
  try {
    const fd = fs.openSync(EXE, 'r');
    const buf = Buffer.alloc(2);
    fs.readSync(fd, buf, 0, 2, 0);
    fs.closeSync(fd);
    return buf.toString() === 'MZ'; // Windows PE 头，避免半截文件
  } catch (e) {
    return false;
  }
}

function downloadCloudflared() {
  log('首次使用，正在下载 Cloudflare 隧道工具（约 55MB，请稍候）...');
  for (const url of DOWNLOAD_MIRRORS) {
    log('下载源：' + url);
    const args = ['-L', '--fail', '--silent', '--show-error', '-o', EXE, url];
    const r = isWin
      ? spawnSync('curl.exe', args, { stdio: 'inherit' })
      : spawnSync('curl', args, { stdio: 'inherit' });
    if (r && r.status === 0 && isExeReady()) {
      if (!isWin) {
        try { fs.chmodSync(EXE, 0o755); } catch (e) { /* ignore */ }
      }
      log('下载完成。');
      return true;
    }
  }
  return false;
}

function probeLocal() {
  return new Promise((resolve) => {
    const req = http.get('http://127.0.0.1:' + PORT + '/', (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(2500, () => { req.destroy(); resolve(false); });
  });
}

async function waitLocal(seconds) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    if (await probeLocal()) return true;
    await new Promise(r => setTimeout(r, 500));
  }
  return false;
}

async function main() {
  ensureTools();
  if (!isExeReady()) {
    try { fs.unlinkSync(EXE); } catch (e) { /* ignore */ }
    if (!downloadCloudflared()) {
      log('下载失败。请手动下载 cloudflared.exe 放到：' + TOOLS_DIR);
      log('下载地址：' + DOWNLOAD_URL);
      process.exit(1);
    }
  }

  let alive = await probeLocal();
  if (!alive) {
    log('本地服务器未启动，正在后台启动 server.js（端口 ' + PORT + '）...');
    const child = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
      env: { ...process.env, PORT: String(PORT) },
      stdio: 'ignore',
      detached: false,
    });
    child.unref();
    alive = await waitLocal(15);
  }
  if (!alive) {
    log('无法连接 http://127.0.0.1:' + PORT + '，请先启动服务器：node server.js');
    process.exit(1);
  }

  log('正在建立公网隧道，请稍候...\n');
  const tunnel = spawn(EXE, ['tunnel', '--url', 'http://127.0.0.1:' + PORT, '--no-autoupdate'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let shown = false;
  const onData = (buf) => {
    const text = buf.toString();
    const m = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
    if (m && !shown) {
      shown = true;
      const url = m[0];
      try { fs.writeFileSync(path.join(TOOLS_DIR, 'share-url.txt'), url); } catch (e) { /* ignore */ }
      console.log('\n============================================================');
      console.log('  公网地址（电脑/手机任意网络都能打开）：');
      console.log('  ' + url);
      console.log('');
      console.log('  iPhone：Safari 打开上面的地址即可进大厅打牌');
      console.log('  电脑：把这个地址发给好友，或自己另开浏览器窗口');
      console.log('  按 Ctrl+C 结束分享');
      console.log('============================================================\n');
      // 生成二维码：手机扫码即可进入（文件 + 终端）
      const qrFile = path.join(TOOLS_DIR, 'share-qr.png');
      QRCode.toFile(qrFile, url, {
        width: 560, margin: 2,
        color: { dark: '#0b3d2e', light: '#ffffff' },
      }).then(() => console.log('  手机扫码图已生成：' + qrFile + '\n')).catch(() => {});
      QRCode.toString(url, { type: 'terminal', small: true })
        .then(s => console.log(s)).catch(() => {});
    }
  };
  tunnel.stdout.on('data', onData);
  tunnel.stderr.on('data', onData);

  tunnel.on('exit', (code) => {
    log('\n隧道已结束（退出码 ' + code + '）。若失败可重试，或改用 npx localtunnel --port ' + PORT);
    process.exit(0);
  });

  process.on('SIGINT', () => {
    try { tunnel.kill(); } catch (e) { /* ignore */ }
    process.exit(0);
  });
}

main().catch(e => { console.error('出错了：', e.message); process.exit(1); });
