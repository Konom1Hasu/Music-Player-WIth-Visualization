const { app, BrowserWindow, ipcMain, powerSaveBlocker, globalShortcut, dialog, shell, screen, safeStorage } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { spawn } = require('child_process');

/* ================= 用户数据目录固定（改名 RhineMeow播放器） =================
   app/package.json 的 name 已由 music-player 改为 rhinemeow-player；Electron 默认会把
   userData 切到 %APPDATA%\rhinemeow-player，那样 YG 原有的曲库、B 站本地副本与全部
   rhine-* 设置都会"凭空消失"。所以在任何 app.getPath('userData') 之前就把 userData
   显式钉回旧目录 %APPDATA%\music-player：新旧版本读写的是同一份数据。
   目录不存在（全新机器）时先建出来，再 setPath（Electron 要求该目录已存在）。 */
(function pinUserDataDir() {
  try {
    /* 显式传了 --user-data-dir（如 --recover-library 读另一个 profile）时不覆盖它 */
    const explicitUserData = process.argv.some(function (a) {
      return a === '--user-data-dir' || a.indexOf('--user-data-dir=') === 0;
    });
    if (explicitUserData) return;
    const legacyUserData = path.join(app.getPath('appData'), 'music-player');
    try { fs.mkdirSync(legacyUserData, { recursive: true }); } catch (e) { /* 已存在或无权限创建 */ }
    app.setPath('userData', legacyUserData);
  } catch (e) {
    try { console.error('[userData] 固定旧数据目录失败，退回默认目录：' + String((e && e.message) || e)); } catch (err) { /* ignore */ }
  }
})();

/* ================= 内嵌封面 =================
   cover.js 负责按格式精确定位封面：ID3v2(APIC/PIC，MP3 主力) · FLAC(PICTURE) · MP4/M4A(covr) ·
   OGG/Opus(注释里的 base64) · WAV/AIFF(id3 块) · APE(尾部标签) · 最后退回同目录封面图片。
   图片类型识别也统一用它那份，避免两处实现走偏。 */
const coverLib = require('./cover.js');
const sniffImageMime = coverLib.sniffImageMime;

/* ================= 数据管控（Data Control） =================
   背景：本程序能解出两类"派生数据" —— ① 从 .ncm 解出的 mp3/flac；② 从 B 站缓存里剥掉
   私有头得到的可播放 m4a。这两类数据都属于原平台的受限内容，一旦被随手复制出去，
   就成了非法传播源。因此这里做三层管控：

     ① 最小落盘：NCM 解密结果与"仅供播放用"的临时副本只存在于**本次会话专属**的
        临时目录（SESSION_TMP），进程退出即整体擦除；解密结果本身只走内存
        （Buffer → 渲染进程），**从不写到用户的音乐目录**（音乐目录 = 用户自己
        指定的曲库/下载目录，例如 音乐\\、下载\\）。
        ★ 唯一例外（也是实际发生的事，别按旧注释理解）：**导入**的 B 站缓存音频会被
        固化一份到 <userData>\\library\\audio（见 LIBRARY_AUDIO_DIR / biliOpts().keepDir）。
        那是播放器自己的私有数据目录，不属于"用户的音乐目录"；这么做的原因是源缓存
        随时会被 B 站客户端清掉，不固化就等于让曲目变成永远报错的僵尸条目。
        ★ 这份固化副本**不会被退出擦除**（它就是设计成长期留存的）：所谓"退出即销毁"
        只对 SESSION_TMP 成立。本地保留副本占用可通过 local-audio-info 查询。
     ② 不可导出：程序不提供任何"另存为 / 导出 / 分享"能力，没有任何 IPC 能把派生数据
        写到调用方指定的路径。渲染进程拿到的只有内存中的字节。
     ③ 可追溯：每次解密 / 提取都写一条本地审计记录（时间 + 操作 + 来源文件），
        用户可随时查看与清空。审计文件只在本机 userData 下，不上传、不外发。

   注意：覆盖写入 + 删除只是"尽力而为"的威慑（SSD 的磨损均衡使彻底擦除无法保证），
   真正的保底手段是"根本不长期落盘"——也就是第 ① 层。 */
const APP_VERSION = (function () {
  try { return require('./package.json').version || '0.0.0'; } catch (e) { return '0.0.0'; }
})();

const SESSION_ID = crypto.randomBytes(6).toString('hex');
/* ★★ 临时目录必须用"长路径"（真实事故的修复）★★
   Windows 的 TEMP 环境变量经常是 **8.3 短名**：本机实测
     os.tmpdir() → C:\Users\KONOMI~1\AppData\Local\Temp
   （用户名 KonomiHasu 超过 8 字符，系统给它生成了短名 KONOMI~1）。
   这个短名一旦进入路径，会连锁毁掉两件事：

     ① `file://` URL 变成 file:///C:/Users/KONOMI%7E1/... —— Chromium 的
        file-URL 解析器**不认识 8.3 短名**，会直接判成非法地址
        （实测报 `bad option: --user-data-dir=...KONOMI~1...` 这一类错误）；
     ② 更隐蔽的是它会**存进曲库**：B 站缓存导入时 s.srcUrl 就是带短名的 file://，
        于是每次启动重建会话副本后地址都对不上，表现为"导入的歌点了放不出来"
        （用户反馈的"老是显示无法播放的歌曲"）。

   修法：用 fs.realpathSync.native() 把 TEMP 还原成长名再拼路径
   （Windows 上它就是 GetLongPathName，实测把 KONOMI~1 还原成 KonomiHasu）。
   拿不到就退回原值 —— 拼不出长名也不该让程序起不来。 */
function longPath(p) {
  try { return fs.realpathSync.native(p); } catch (e) { return p; }
}
const SESSION_TMP = path.join(longPath(os.tmpdir()), 'mp-session-' + SESSION_ID);
const SESSION_AUDIO_DIR = path.join(SESSION_TMP, 'audio');

/* ★ 启动自证日志：把"本次进程真正加载的代码指纹 + 算出来的会话路径"落一份记录。
   起因是一次极难排查的误判 —— 用户报"改了还是同样的错"，而根源是**那个进程
   从昨天就没关过**，`SESSION_TMP` 是 const、启动时算一次，之后改多少代码都影响不到它。
   光看报错路径无法区分"代码没改对"和"进程没重启"，于是把这件事写成可查证据：
     · build  = 本次加载的 main.js 的 md5 前 12 位（改没改一眼看出）
     · tmpRaw = os.tmpdir() 的原始值（短名长名）
     · tmpLong= longPath 还原后的值
     · session= 最终会话路径（含 ~ 就是还原失败）
   写到 userData/startup.log，**只保留最近 20 次**，避免无限增长。 */
function writeStartupSelfReport() {
  try {
    const crypto = require('crypto');
    const selfPath = __filename;
    let build = 'unknown';
    try {
      build = crypto.createHash('md5').update(fs.readFileSync(selfPath)).digest('hex').slice(0, 12);
    } catch (e) { /* 读不到就算了，不影响启动 */ }
    const tmpRaw = os.tmpdir();
    const line = JSON.stringify({
      t: new Date().toISOString(),
      v: APP_VERSION,
      build: build,
      sid: SESSION_ID,
      pid: process.pid,
      exec: process.execPath,
      tmpRaw: tmpRaw,
      tmpLong: longPath(tmpRaw),
      session: SESSION_TMP,
      sessionIsShort: SESSION_TMP.indexOf('~') >= 0
    });
    const logPath = path.join(app.getPath('userData'), 'startup.log');
    let prev = [];
    try { prev = fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean); } catch (e) { /* 首次 */ }
    prev.push(line);
    if (prev.length > 20) prev = prev.slice(prev.length - 20);
    fs.writeFileSync(logPath, prev.join('\n') + '\n');
  } catch (e) { /* 自证日志失败绝不能影响启动 */ }
}

/* 本地保留副本目录：导入 B 站缓存时把"可播放副本"留一份在这里，播放就不再依赖源缓存。
   用户反馈"B站缓存在把文件删除/移动进文件夹后就不能播了，没有做到本地音频的解耦" ——
   根因是副本只写在会话临时目录里（退出即销毁），源一没就再也重建不出来。
   这份副本放在 userData 下、跨启动长期保留；删哪一首都可以在设置里看到占用。 */
const LIBRARY_AUDIO_DIR = path.join(app.getPath('userData'), 'library', 'audio');
function ensureLibraryAudio() {
  try { fs.mkdirSync(LIBRARY_AUDIO_DIR, { recursive: true }); } catch (e) { /* ignore */ }
  return LIBRARY_AUDIO_DIR;
}

/* ================= 曲库音频本地加密（DPAPI + AES-256-GCM） =================
   背景：<userData>\library\audio 里的 .m4a 是 B 站缓存的固化副本，明文落盘意味着
   同账号下任何程序、或把这个目录拷走后普通播放器都能原样提取。这里加一层本地
   静态保护（只防顺手拿走/拷走，不防本机反编译）：
     · 密钥：32 字节随机 AES-256 密钥。用 Electron safeStorage（Windows 下底层就是
       DPAPI，绑定当前 Windows 用户）加密成十六进制串后落盘到
       <library audio>\.key（创建后打隐藏属性）；解出来的密钥只缓存在内存里。
     · 密文布局：'RMEOWENC1'(9 字节魔数) + IV(12) + GCM authTag(16) + AES-256-GCM 密文。
       普通播放器双击打不开；文件名/路径保持 <hash>.m4a 不变，IndexedDB 里存的
       s.localPath 无需迁移（存量曲库零改动）。
     · safeStorage 不可用（极端无桌面环境）时整套降级为不加密，绝不因此崩溃。
   所有加解密都在主进程完成，渲染端照旧拿明文字节（read-audio / prepare-bili-audio）。 */
const LIB_KEY_FILE = path.join(LIBRARY_AUDIO_DIR, '.key');
const LIB_ENC_MAGIC = Buffer.from('RMEOWENC1', 'latin1');
const LIB_ENC_IV_LEN = 12;
const LIB_ENC_TAG_LEN = 16;
const LIB_ENC_HEAD_LEN = LIB_ENC_MAGIC.length + LIB_ENC_IV_LEN + LIB_ENC_TAG_LEN; // 37
const LIB_AUDIO_EXT_RE = /\.(m4a|m4s|mp4|mp3|flac|wav|ogg|opus|aac|wma|webm)$/i;
let libKeyCache = null;   // Buffer(32)；false = 本次进程内加密不可用

function libraryEncryptionAvailable() {
  try { return !!safeStorage && safeStorage.isEncryptionAvailable(); } catch (e) { return false; }
}
/* 取（首次则生成）曲库密钥。拿不到就返回 false —— 调用方据此降级，不抛错。
   ★ 密钥文件存在但解不开（换了 Windows 账号/配置文件、文件损坏）时绝不覆盖重生成：
     那会把已有的老密文全变成死数据，宁可整体降级成"不加密/解不开就报错"。 */
function getLibraryKey() {
  if (libKeyCache !== null) return libKeyCache;
  /* safeStorage 不可用不缓存成终态：首调若早于 app ready 还能在下次重试 */
  if (!libraryEncryptionAvailable()) return false;
  try {
    if (fs.existsSync(LIB_KEY_FILE)) {
      const sealed = fs.readFileSync(LIB_KEY_FILE);
      const hex = safeStorage.decryptString(sealed);
      if (!/^[0-9a-f]{64}$/i.test(String(hex || ''))) throw new Error('密钥内容格式不对');
      libKeyCache = Buffer.from(hex, 'hex');
      return libKeyCache;
    }
    ensureLibraryAudio();
    const key = crypto.randomBytes(32);
    const sealed = safeStorage.encryptString(key.toString('hex'));
    atomicWriteFileSync(LIB_KEY_FILE, sealed);   // 密钥文件也必须原子写，半截 .key 会锁死全部密文
    markHidden(LIB_KEY_FILE);
    libKeyCache = key;
    return libKeyCache;
  } catch (e) {
    /* 密钥坏/解不开 → 本进程内降级为不加密并缓存这个结论（别反复撞 DPAPI）：已有密文会在
       读取时报"解密失败"，而不是被悄悄当成明文。 */
    try { console.error('[library-crypto] 密钥不可用，本地副本按未加密处理：' + String((e && e.message) || e)); } catch (err) { /* ignore */ }
    libKeyCache = false;
    return false;
  }
}
function isLibraryEncrypted(buf) {
  return Buffer.isBuffer(buf) && buf.length >= LIB_ENC_HEAD_LEN
    && buf.subarray(0, LIB_ENC_MAGIC.length).equals(LIB_ENC_MAGIC);
}
function isLibraryEncryptedFile(p) {
  try {
    const fd = fs.openSync(p, 'r');
    try {
      if (fs.fstatSync(fd).size < LIB_ENC_HEAD_LEN) return false;   // 与 isLibraryEncrypted 同一判据
      const head = Buffer.alloc(LIB_ENC_MAGIC.length);
      const n = fs.readSync(fd, head, 0, head.length, 0);
      return n === head.length && head.equals(LIB_ENC_MAGIC);
    } finally { fs.closeSync(fd); }
  } catch (e) { return false; }
}
function isInsideLibraryAudio(p) {
  if (!p || typeof p !== 'string') return false;
  try {
    const lib = path.resolve(LIBRARY_AUDIO_DIR).toLowerCase() + path.sep;
    return path.resolve(p).toLowerCase().startsWith(lib);
  } catch (e) { return false; }
}
function sha256Hex(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function encryptLibraryBuffer(buf) {
  const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const key = getLibraryKey();
  if (!key) return raw;   // 降级：不加密
  const iv = crypto.randomBytes(LIB_ENC_IV_LEN);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(raw), cipher.final()]);
  return Buffer.concat([LIB_ENC_MAGIC, iv, cipher.getAuthTag(), body]);
}
function decryptLibraryBuffer(buf) {
  if (!isLibraryEncrypted(buf)) return buf;   // 明文（未迁移/未加密）原样返回
  const key = getLibraryKey();
  if (!key) throw new Error('加密密钥不可用（safeStorage 不可用或密钥文件损坏）');
  const iv = buf.subarray(LIB_ENC_MAGIC.length, LIB_ENC_MAGIC.length + LIB_ENC_IV_LEN);
  const tag = buf.subarray(LIB_ENC_MAGIC.length + LIB_ENC_IV_LEN, LIB_ENC_HEAD_LEN);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(buf.subarray(LIB_ENC_HEAD_LEN)), decipher.final()]);
}
/* 原子写：先写 <目标>.tmp 再改名覆盖，半截文件永远不会顶替原文件。 */
function atomicWriteFileSync(dest, buf) {
  const tmp = dest + '.' + process.pid + '.tmp';   // 唯一临时名：残留的旧 .tmp 不参与改名
  try {
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, dest);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) { /* ignore */ }
    throw e;
  }
}
/* 已加密文件是否"真能用"：头部对、能解开（GCM 校验过）、解出来不是空的。 */
function isUsableEncryptedLibraryFile(p) {
  if (!isLibraryEncryptedFile(p)) return false;
  try {
    const plain = decryptLibraryBuffer(fs.readFileSync(p));
    return plain.length >= 512;   // 与 bili.isSaneAudio 的最短曲目下限一致
  } catch (e) { return false; }
}
/* 把曲库目录里的一份明文就地加密：先验"解回来 SHA256 与原文一致"，再原子替换。
   任何一步失败都保留原文件并清掉 .tmp；加密不可用时返回 false（调用方决定降级或报错）。 */
function protectLibraryFile(filePath) {
  if (!getLibraryKey()) return false;
  let raw;
  try { raw = fs.readFileSync(filePath); } catch (e) { return false; }
  if (isLibraryEncrypted(raw)) return true;
  let enc;
  try { enc = encryptLibraryBuffer(raw); } catch (e) { return false; }
  if (!isLibraryEncrypted(enc)) return false;
  try {
    if (sha256Hex(decryptLibraryBuffer(enc)) !== sha256Hex(raw)) return false;
  } catch (e) { return false; }
  try {
    atomicWriteFileSync(filePath, enc);
  } catch (e) {
    try { console.error('[library-crypto] 加密写盘失败，保留原文件：' + String((e && e.message) || e)); } catch (err) { /* ignore */ }
    return false;
  }
  return true;
}
/* 存量迁移：把 library\audio 下的明文 .m4a 逐个就地加密（已加密/隐藏元数据/.tmp/非音频跳过）。
   只在启动后跑一次；幂等，失败的文件保持原样，绝不损坏曲库。 */
function migrateLibraryAudio() {
  if (!getLibraryKey()) return { ok: false, skipped: 'unavailable', total: 0, migrated: 0, failed: 0 };
  let names = [];
  try { names = fs.readdirSync(LIBRARY_AUDIO_DIR); } catch (e) { return { ok: false, skipped: 'no-dir', total: 0, migrated: 0, failed: 0 }; }
  const stats = { ok: true, total: 0, migrated: 0, failed: 0 };
  for (const name of names) {
    if (name.charAt(0) === '.') continue;
    /* 上次加密写到一半崩掉留下的 <name>.<pid>.tmp：清掉（单实例锁保证没有别的进程在用） */
    if (/\.\d+\.tmp$/i.test(name)) { try { fs.unlinkSync(path.join(LIBRARY_AUDIO_DIR, name)); } catch (e) { /* ignore */ } continue; }
    if (/\.tmp$/i.test(name)) continue;
    if (!LIB_AUDIO_EXT_RE.test(name)) continue;
    const p = path.join(LIBRARY_AUDIO_DIR, name);
    let st = null;
    try { st = fs.statSync(p); } catch (e) { continue; }
    if (!st.isFile()) continue;
    stats.total++;
    if (isLibraryEncryptedFile(p)) continue;    // 已经加密
    if (protectLibraryFile(p)) stats.migrated++;
    else stats.failed++;
  }
  return stats;
}
/* bili-scan 把固化副本直接写进曲库目录（明文），扫完就地加密。失败/不可用不拦导入。 */
function protectScannedLibraryFiles(items) {
  if (!getLibraryKey() || !Array.isArray(items)) return;
  const fileUrlToPath = require('url').fileURLToPath;
  for (const it of items) {
    if (!it || !it.kept || !it.path) continue;
    try {
      const fp = fileUrlToPath(String(it.path));
      if (isInsideLibraryAudio(fp)) protectLibraryFile(fp);   // 只碰曲库目录里的文件，绝不误伤用户原始缓存
    } catch (e) { /* ignore */ }
  }
}

let sessionTmpReady = false;
function ensureSessionTmp() {
  if (!sessionTmpReady) {
    try { fs.mkdirSync(SESSION_AUDIO_DIR, { recursive: true }); } catch (e) { /* ignore */ }
    markHidden(SESSION_TMP);
    sessionTmpReady = true;
  }
  return SESSION_TMP;
}
/* 给临时目录打上隐藏属性：阻止"顺手翻到并拷走"。attrib 不存在时静默跳过。 */
function markHidden(p) {
  try {
    const c = spawn('attrib', ['+h', p], { stdio: 'ignore', windowsHide: true });
    c.on('error', function () { /* ignore */ });
  } catch (e) { /* ignore */ }
}

/* 覆盖写零后再删除。budget 是本次会话允许覆盖的总字节数，超出部分只删不擦，
   避免退出时因为几十个大文件而卡住。 */
const WIPE_BUDGET = 256 * 1024 * 1024;
let wipedBytes = 0;
function wipeFile(p) {
  let st = null;
  try { st = fs.statSync(p); } catch (e) { return; }

  /* ★★ 硬链接保护（真实事故的修复）★★
     链接数 > 1 表示这个目录项和别处共享同一个 inode —— 例如 bili.js 曾经用
     fs.linkSync 把用户的缓存文件"链"进来当可播放副本。此时用 'r+' 整天覆写 0
     会**透过硬链接把源文件也写坏**，而随后的 unlink 只摘掉自己这个目录项，
     源文件还在、内容却已经全变成 0。实测后果：用户的 B 站缓存音频原地变成全零，
     再播放就是 MediaError 4（"格式不支持或文件头异常"）。
     所以这里只摘目录项，绝不覆写别人也指着的 inode。 */
  if (st.isFile() && st.nlink > 1) {
    try { fs.unlinkSync(p); } catch (e) { /* ignore */ }
    return;
  }

  if (st.isFile() && st.size > 0 && wipedBytes < WIPE_BUDGET) {
    try {
      const fd = fs.openSync(p, 'r+');
      const chunk = Buffer.alloc(Math.min(1 << 20, st.size));
      let left = st.size;
      while (left > 0) {
        const n = Math.min(chunk.length, left);
        fs.writeSync(fd, chunk, 0, n);
        left -= n;
      }
      try { fs.fsyncSync(fd); } catch (e) { /* ignore */ }
      fs.closeSync(fd);
      wipedBytes += st.size;
    } catch (e) { /* 打开失败就只删 */ }
  }
  try { fs.unlinkSync(p); } catch (e) { /* ignore */ }
}
function wipeDir(dir) {
  let list = [];
  try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const ent of list) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) wipeDir(p);
    else wipeFile(p);
  }
  try { fs.rmdirSync(dir); } catch (e) { /* ignore */ }
}
/* 启动时清掉上一次异常退出（崩溃/强杀）留下的会话目录。
   ★ base 必须与上面 SESSION_TMP 用的是**同一个** longPath 结果 ——
   否则扫描的是一个短名目录（KONOMI~1\...）、而目录实际建在长名目录下，
   残留的旧会话目录就永远扫不到、也永远清不掉。 */
function sweepStaleSessions() {
  try {
    const base = longPath(os.tmpdir());
    for (const name of fs.readdirSync(base)) {
      if (name.indexOf('mp-session-') !== 0) continue;
      const p = path.join(base, name);
      if (p === SESSION_TMP) continue;
      wipeDir(p);
    }
  } catch (e) { /* ignore */ }
}
/* 升级清理：1.0.x 把 B 站可播放副本长期写在 <userData>\bili_audio，
   那些是派生数据、不该长期驻留。1.1.0 起副本改到会话临时目录，
   这里把历史遗留目录一次性擦除（目录不存在时几乎零开销）。
   注意：只删我们生成的副本，不碰用户的 B 站缓存原文件。 */
function purgeLegacyAudioCache() {
  try {
    const legacy = path.join(app.getPath('userData'), 'bili_audio');
    if (fs.existsSync(legacy)) wipeDir(legacy);
  } catch (e) { /* ignore */ }
}
function shutdownSessionTmp() {
  try { wipeDir(SESSION_TMP); } catch (e) { /* ignore */ }
}

/* ---------- 本地审计日志（只在本机 userData，可查看可清空） ---------- */
const AUDIT_MAX = 500;
function auditFile() { return path.join(app.getPath('userData'), 'audit.log'); }
function audit(event, info) {
  try {
    const rec = {
      t: new Date().toISOString(),
      v: APP_VERSION,
      sid: SESSION_ID,
      event: event
    };
    if (info) {
      if (info.src) rec.src = String(info.src);
      if (info.bytes) rec.bytes = Number(info.bytes) || 0;
      if (info.ext) rec.ext = String(info.ext);
      if (info.result) rec.result = String(info.result);
    }
    const f = auditFile();
    let lines = [];
    try { lines = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean); } catch (e) { lines = []; }
    lines.push(JSON.stringify(rec));
    if (lines.length > AUDIT_MAX) lines = lines.slice(lines.length - AUDIT_MAX);
    fs.writeFileSync(f, lines.join('\n') + '\n', 'utf8');
  } catch (e) { /* 审计失败不影响主流程 */ }
}

/* ---------- NCM 专用：封面在该格式里是明文挂在头部的 ----------
   NCM 布局： CTENFDAM(8) 00 00 keyLen(4) key | metaLen(4) meta | CRC(4) 间隔(5) imgSize(4) img | 加密音频
   标准布局读不出来时，退回"按图片魔术字节扫描 + 按结束标记截断"。 */
function ncmCover(buf) {
  if (!buf || buf.length < 32) return null;
  if (buf.toString('latin1', 0, 8) !== 'CTENFDAM') return null;
  // ① 标准布局
  try {
    const keyLen = buf.readUInt32LE(10);
    let pos = 14 + keyLen;
    const metaLen = buf.readUInt32LE(pos);
    pos += 4 + metaLen + 4 + 5;
    const imgSize = buf.readUInt32LE(pos);
    pos += 4;
    if (imgSize > 512 && imgSize < 20 * 1024 * 1024 && pos + imgSize <= buf.length) {
      const img = buf.subarray(pos, pos + imgSize);
      const mime = sniffImageMime(img);
      if (mime) return { bytes: img, mime: mime };
    }
  } catch (e) { /* 落到扫描兜底 */ }
  // ② 兜底：扫描图片起始魔术字节，再按 JPEG EOI(FFD9) / PNG IEND 截断
  const lim = Math.min(buf.length, 4 * 1024 * 1024);
  for (let i = 0; i < lim - 12; i++) {
    if (buf[i] === 0xFF && buf[i + 1] === 0xD8 && buf[i + 2] === 0xFF) {
      const end = buf.indexOf(Buffer.from([0xFF, 0xD9]), i + 3);
      if (end > i + 512) return { bytes: buf.subarray(i, end + 2), mime: 'image/jpeg' };
    }
    if (buf[i] === 0x89 && buf[i + 1] === 0x50 && buf[i + 2] === 0x4E && buf[i + 3] === 0x47) {
      const end = buf.indexOf(Buffer.from('IEND', 'latin1'), i + 8);
      if (end > i + 512) return { bytes: buf.subarray(i, end + 8), mime: 'image/png' };
    }
  }
  return null;
}
/* NCM 内嵌封面解析（供 read-cover 通道调用） */
function ncmCoverReply(arg) {
  try {
    let buf = null;
    if (arg && arg.path) {
      if (!fs.existsSync(arg.path)) return { error: '文件不存在：' + arg.path };
      buf = fs.readFileSync(arg.path);
    } else if (arg && arg.bytes) {
      buf = Buffer.from(arg.bytes);
    }
    if (!buf) return { error: '没有拿到 NCM 数据' };
    const c = ncmCover(buf);
    if (!c) return { error: '这个 NCM 里没有内嵌封面' };
    return { ok: true, dataUrl: 'data:' + c.mime + ';base64,' + c.bytes.toString('base64'), size: c.bytes.length, mime: c.mime, source: 'ncm' };
  } catch (e) {
    return { error: String((e && e.message) || e) };
  }
}
/* arg: { path }（主进程自己读文件）或 { bytes, name }（渲染层读的用户自选文件） */
ipcMain.handle('read-cover', (e, arg) => {
  if (!isTrustedSender(e)) return UNAUTHORIZED;
  try {
    const name = (arg && arg.name) || (arg && arg.path) || '';
    if (/\.ncm$/i.test(String(name))) return ncmCoverReply(arg);
    const c = coverLib.extractCover({
      path: arg && arg.path, bytes: arg && arg.bytes, name: String(name),
      headBytes: 4 * 1024 * 1024, tailBytes: 2 * 1024 * 1024,
    });
    if (!c || !c.bytes) return { error: '这个文件里没有内嵌封面，也没找到同目录封面图片' };
    return {
      ok: true,
      dataUrl: 'data:' + c.mime + ';base64,' + c.bytes.toString('base64'),
      size: c.bytes.length, mime: c.mime, source: c.source,
    };
  } catch (e) {
    return { error: String((e && e.message) || e) };
  }
});
/* ================= 主进程全局兜底 =================
   任何一处未捕获异常原本都会让整个播放器直接消失。这里把异常写进日志并保持运行，
   避免局部功能出错赔上整个程序。日志：userData/main-error.log */
function logMainError(tag, err) {
  try {
    const p = path.join(app.getPath('userData'), 'main-error.log');
    fs.appendFileSync(p, `[${new Date().toISOString()}] (${tag}) ${(err && err.stack) || err}\n`);
  } catch (e) { /* ignore */ }
  console.error('[主进程 ' + tag + ']', err);
}
process.on('uncaughtException', (err) => logMainError('异常', err));
process.on('unhandledRejection', (reason) => logMainError('未处理的 Promise 拒绝', reason));

// 读取用户设置。GPU 选型与渲染模式都必须在 ready 之前决定，所以放在最前面读。
let userSettings = {};
try {
  const sp = path.join(app.getPath('userData'), 'settings.json');
  if (fs.existsSync(sp)) userSettings = JSON.parse(fs.readFileSync(sp, 'utf8')) || {};
} catch (e) { /* ignore */ }

// 强制 GPU 硬件加速：避免单独启动时 Chromium 退回软件渲染
app.commandLine.appendSwitch('ignore-gpu-blocklist');
// 不设 enable-gpu-rasterization —— 让 2D 画布走 CPU 光栅（Skia）再上传合成：
// 单独运行时 GPU 被系统降频节流，主线程不会被 GPU 光栅回压阻塞，循环保持高帧率。
/* 多显卡机器上让哪块 GPU 跑三维。
   ★ 修正一处一直没生效的旧注释：这里原来写的是
     「不设 force-discrete-gpu —— 用直连显示器的核显（Intel UHD），避免跨显卡回拷」，
   但 force-discrete-gpu 这个开关名在 Windows 的 Chromium 里**根本不存在**
   （在 音乐播放器.exe 里 grep 不到），所以那句注释其实什么都没做 —— 程序既没被
   指定用核显、也没被指定用独显，结果一直落在核显上。
   Electron 自己的开关名是下面这两个（见 Electron 文档 "Electron CLI Flags"）：
     --force_high_performance_gpu   多显卡时用独显
     --force_low_power_gpu          多显卡时用核显
   本机实测为 Intel UHD + RTX 5060 Laptop 混合显卡、屏 2560×1600@165Hz：
   核显撑不住三维档案 → 帧率看门狗把画质降到底 →「性能」档只渲染到设备分辨率的
   约 53%，档案上的刻线就发糊。所以默认改为请求独显。
   退回核显的两种方式：命令行加 --low-power-gpu，或把 settings.json 里
   preferDiscreteGpu 写成 false。若独显下反而出现跨显卡回拷的卡顿，就切回来。 */
const lowPowerGpu =
  process.argv.includes('--low-power-gpu') || userSettings.preferDiscreteGpu === false;
app.commandLine.appendSwitch(
  lowPowerGpu ? 'force_low_power_gpu' : 'force_high_performance_gpu',
);
// 不设 disable-direct-composition —— blt 呈现会把多窗口合成串行化到主进程：
// 开小窗后主窗口 rAF 减半的元凶。保留 flip-model（DComp），它对多窗口是并行呈现。
app.commandLine.appendSwitch('disable-features',
  'CalculateNativeWinOcclusion,BatterySaverMode,IntensiveWakeUpThrottling,ThrottleDisplayFrequency,ThrottleFrameRate');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
// 关键：启用 Chromium 的硬件媒体键处理 + 媒体会话服务。
// Electron 默认关闭该特性（以免与 globalShortcut 抢键），结果耳机/键盘媒体键
// 根本不会送到页面的 Media Session → 单击/双击耳机毫无反应。开启后媒体键才能生效。
app.commandLine.appendSwitch('enable-features', 'HardwareMediaKeyHandling,MediaSessionService');
// 注意：不设 disable-frame-rate-limit / disable-gpu-vsync —— 会把呈现改坏（无节流撕裂）。

/* ================= 软件渲染开关：只认命令行，不再读设置文件 =================
   ★ 真实事故的修复（用户："原始模式下可视化肉眼可见的卡顿"）。
   旧版 app/index.html 上有个「GPU / 软件」按钮，会把 renderMode 写进 settings.json；
   而新版主界面已经换成 RhineLabUI 三维终端，**那个按钮在新界面里根本不存在** ——
   于是这个设置变成只有入口、没有出口的陷阱：用户当初点过一次（本机实测是
   2026-08-25 留下的 {"renderMode":"software"}），此后每次启动 WebGL 都走软件后端
   （SwiftShader），三维场景在 CPU 上跑，帧率被彻底锁死。界面上再怎么调画质档
   都没用，因为瓶颈根本不在画质档，而在"整个场景没用显卡渲染"。
   现在只认显式命令行 `--software-render`：设置文件里的历史值一律忽略，
   不让一个已经删掉的按钮继续遥控新界面。 */
const SOFTWARE_RENDER = process.argv.includes('--software-render');
if (SOFTWARE_RENDER) app.disableHardwareAcceleration();

let mainWin = null;
/* 顶栏配色：Windows 11 隐藏原生标题栏后仍保留最小化/最大化/关闭三键（titleBarOverlay）。
   颜色只由主进程这张固定表决定，渲染端只能告知明暗，不能传任意颜色/尺寸。
   三键区底色全透明 (#00000000)，页面内容真正顶到窗口上沿，只切换三键符号颜色；
   窗口本身的防闪底色另见 TITLEBAR_WINDOW_BG，不跟着 overlay 一起透明。 */
/* height 32 必须与 app-rhine/src/style.css 的 #window-drag-strip 高度保持一致（两处注释互相指认） */
const TITLEBAR_THEME = {
  light: { color: '#00000000', symbolColor: '#232722', height: 32 },
  dark: { color: '#00000000', symbolColor: '#e9eef2', height: 32 }
};
/* 窗口首帧渲染前的底色（与页面底色一致，避免开深色主题时闪一下浅色底）：
   它和 overlay 的透明底色是两回事，不能跟着一起设成透明。 */
const TITLEBAR_WINDOW_BG = { light: '#e8e5e1', dark: '#08121f' };
let titlebarDark = false;
function applyTitlebarTheme(win, dark) {
  if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return;
  if (typeof win.setTitleBarOverlay !== 'function') return;
  const theme = dark ? TITLEBAR_THEME.dark : TITLEBAR_THEME.light;
  try {
    win.setTitleBarOverlay(theme);
    // 页面首帧渲染前的窗口底色也一起换，避免开深色主题时闪一下浅色底
    if (typeof win.setBackgroundColor === 'function') {
      win.setBackgroundColor(dark ? TITLEBAR_WINDOW_BG.dark : TITLEBAR_WINDOW_BG.light);
    }
  } catch (e) {
    logMainError('标题栏主题', e);
  }
}

/* ================= 内嵌 UI 静态服务 =================
   app-rhine（Vite 构建的 RhineLabUI 三维终端）用了 ES module + 绝对路径 /assets/...，
   file:// 下两者都失效，所以必须在 localhost 起一个静态服务再 loadURL。
   只监听 127.0.0.1 的随机端口，不对外。 */
const UI_DIR = path.join(__dirname, 'ui');
let uiServer = null;
let uiServerUrl = null;
/* 固定端口：保证 http://127.0.0.1:<port> 这个"源"跨启动稳定，
   否则 IndexedDB 里的曲库 / 收藏 / 播放进度每次重启都会读不到。 */
const UI_PORT = Number(process.env.RHINE_UI_PORT) || 41739;
function startUiServer() {
  return new Promise((resolve, reject) => {
    if (uiServerUrl) return resolve(uiServerUrl);
    if (!fs.existsSync(path.join(UI_DIR, 'index.html'))) {
      return reject(new Error('内嵌 UI 不存在：' + UI_DIR));
    }
    const MIME = {
      '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
      '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
      '.glb': 'model/gltf-binary', '.woff2': 'font/woff2', '.ogg': 'audio/ogg',
      '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.txt': 'text/plain; charset=utf-8',
      '.pdf': 'application/pdf'
    };
    uiServer = http.createServer((req, res) => {
      try {
        let p = decodeURIComponent(String(req.url || '/').split('?')[0].split('#')[0]);
        if (p === '/') p = '/index.html';
        const isRecoverReq = (RECOVER_MODE || INGEST_MODE) && p === '/recover.html';
        const file = isRecoverReq
          ? path.join(__dirname, 'recover.html')
          : path.normalize(path.join(UI_DIR, p));
        if (!isRecoverReq && file !== UI_DIR && !file.startsWith(UI_DIR + path.sep)) {
          res.writeHead(403); res.end('forbidden'); return;
        }
        fs.readFile(file, (err, data) => {
          if (err) { res.writeHead(404); res.end('not found'); return; }
          res.writeHead(200, {
            'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
            'Cache-Control': 'no-cache',
            'X-Content-Type-Options': 'nosniff',
            /* ★ CSP 是按 app/ui 的真实产物一条条核过的，不是抄模板：
               · ui/index.html 只有 <script type="module" src="/assets/index-*.js"> 与
                 一个外链 css，**没有 inline script**（实测 19 行：meta/link/script/body），
                 所以 script-src 可以硬锁 'self'，不需要 'unsafe-eval'；
               · 打包产物里 eval/new Function/WebAssembly 出现次数均为 0（实测 grep），
                 少了这三样脚本就能全锁死；
               · style-src 必须带 'unsafe-inline'：Vite 产物与三维界面会给元素写 style 属性；
               · worker-src 必须带 blob:：频谱分析用的是 new Blob([...]) + new Worker(blobUrl)
                 （打包产物里 createObjectURL 6 处、Blob( 4 处，其中就是这条 Worker）；
               · img-src/media-src 带 data: blob: —— 封面是 data URL、音频是 blob:，
                 media-src 还要带 file: —— 曲库里的固化副本直接以 file:// 喂给 <audio>；
               · font-src 带 data:：MiSans 走 /fonts/*.woff2，但个别回退字形会被内联成 data URL。
               · 例外：仅在 --recover-library / --recover-ingest 模式下访问 /recover.html 时，
                 该页脚本为单文件内联，需要临时放行 'unsafe-inline'。 */
            'Content-Security-Policy': [
              "default-src 'self'",
              isRecoverReq ? "script-src 'self' 'unsafe-inline'" : "script-src 'self'",
              "style-src 'self' 'unsafe-inline'",
              "img-src 'self' data: blob:",
              "media-src 'self' data: blob: file:",
              "connect-src 'self' data: blob:",
              "worker-src 'self' blob:",
              "font-src 'self' data:",
              "object-src 'none'",
              "frame-src 'none'",
              "base-uri 'none'",
              "form-action 'none'"
            ].join('; ')
          });
          res.end(data);
        });
      } catch (e) { res.writeHead(500); res.end(); }
    });
    /* ★ 端口必须固定。界面跑在 http://127.0.0.1:<port>，而 IndexedDB 是按"源"隔离的
       （scheme + host + port 三者一起算）—— 用 listen(0) 每次启动随机端口，
       等于每次都是全新的存储域：曲库、收藏、播放进度全部读不回来。
       端口被占用时才退回随机端口（此时会记一条日志说明本次存储域是新的）。 */
    let settled = false;
    const tryListen = (port, allowFallback) => {
      uiServer.once('error', (err) => {
        if (settled) return;
        if (allowFallback && (err.code === 'EADDRINUSE' || err.code === 'EACCES')) {
          logMainError('UI 服务', new Error(
            '端口 ' + port + ' 不可用，改用随机端口：本次曲库存储域与上次不同'));
          tryListen(0, false);
          return;
        }
        settled = true;
        reject(err);
      });
      uiServer.listen(port, '127.0.0.1', () => {
        if (settled) return;
        settled = true;
        uiServerUrl = 'http://127.0.0.1:' + uiServer.address().port + '/';
        resolve(uiServerUrl);
      });
    };
    tryListen(UI_PORT, true);
  });
}

/* ================= IPC 调用来源校验 =================
   为什么需要：preload 里已经给 send/on 加了白名单，但 **invoke 型通道（handle）**
   仍然可以被"任何拿到了 preload 的窗口"调用 —— 包括被导航过去的第三方页面
   （旧代码没有拦导航、也没有拦 window.open，子窗口还会继承 preload）。
   只要有一个窗口被导航到外部页面，那个页面就能直接调 read-audio / convert-ncm。

   所以下面这些"按调用方给的路径读盘 / 起子进程 / 碰临时目录"的 handle 首行都必须过这一关
   （read-cover、read-audio、audio-exists、find-lyrics、bili-scan、prepare-bili-audio、
   bili-keep、local-audio-info、convert-ncm）：
     · http(s)：必须是本机内嵌 UI 服务（固定端口 41739）这个源，端口/主机精确比对；
     · file：必须是 app 目录下的文件（如 recover.html）；
   其余一律拒。判据用 senderFrame.url —— 它是渲染进程真实所在文档的地址，
   不是页面自己声明的字符串。 */
const APP_DIR = path.normalize(__dirname);
const UNAUTHORIZED = { error: '未授权的调用源' };
function isTrustedUrl(frameUrl) {
  try {
    if (!frameUrl) return false;
    let u = null;
    try { u = new URL(frameUrl); } catch (err) { return false; }
    // ① 本机内嵌 UI 服务
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      if (!uiServerUrl) return false;
      let base = null;
      try { base = new URL(uiServerUrl); } catch (err) { return false; }
      const host = String(u.hostname || '').toLowerCase();
      return u.protocol === base.protocol && host === String(base.hostname).toLowerCase()
        && String(u.port || '') === String(base.port || '');
    }
    // ② app 目录下的 file://
    if (u.protocol === 'file:') {
      let p = u.pathname || '';
      try { p = decodeURIComponent(p); } catch (err) { /* 保留原串 */ }
      p = p.replace(/^\/+/, '').replace(/\//g, path.sep);
      const file = path.normalize(p);
      const lower = process.platform === 'win32' ? file.toLowerCase() : file;
      const dir = process.platform === 'win32' ? APP_DIR.toLowerCase() : APP_DIR;
      return lower === dir || lower.indexOf(dir + path.sep) === 0;
    }
    return false;
  } catch (err) {
    return false;
  }
}
function isTrustedSender(e) {
  return isTrustedUrl(e && e.senderFrame ? e.senderFrame.url : '');
}

/* ================= 恢复页专用来源校验 =================
   曲库恢复的 reader 页必须跑在"旧数据的源"上（file:// 或上一版用过的随机端口），
   这两个都不是本机 UI 服务的源，所以它不能用 isTrustedSender 判。
   判据换成"必须是 recover.html 这个特定页面"：
     · file:// → 仍是 app 目录下的文件（isTrustedUrl 覆盖）；
     · http    → 只认本机 UI 服务端口，或 serveForOrigin 现开的旧端口（下方集合记录）。
   recover-from-reader 会往临时目录写音频明文，这道门不能松。 */
const recoverServePorts = new Set();
function isRecoveryPage(e) {
  try {
    const frameUrl = e && e.senderFrame ? e.senderFrame.url : '';
    if (!frameUrl) return false;
    let u = null;
    try { u = new URL(frameUrl); } catch (err) { return false; }
    if (!/\/recover\.html$/i.test(u.pathname || '')) return false;
    if (u.protocol === 'file:') return isTrustedUrl(frameUrl);
    if (u.protocol !== 'http:') return false;
    const host = String(u.hostname || '').toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost') return false;
    const port = Number(u.port || 80);
    if (uiServerUrl) {
      try { if (Number(new URL(uiServerUrl).port) === port) return true; } catch (err) { /* ignore */ }
    }
    return recoverServePorts.has(port);
  } catch (err) {
    return false;
  }
}

async function createMainWindow() {
  mainWin = new BrowserWindow({
    width: 1380,
    height: 920,
    minWidth: 900,
    minHeight: 640,
    title: 'RhineMeow播放器',
    icon: path.join(__dirname, 'icon.png'),
    backgroundColor: '#e8e5e1',
    autoHideMenuBar: true,
    /* 融顶：去掉 Windows 顶部那条系统标题栏，页面内容直接顶到窗口上沿；
       右上角三键由 titleBarOverlay 画在页面之上（高度 32）。 */
    titleBarStyle: 'hidden',
    titleBarOverlay: { ...TITLEBAR_THEME.light },
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, 'preload.js'),
      spellcheck: false,
      backgroundThrottling: false
    }
  });
  applyTitlebarTheme(mainWin, titlebarDark);
  /* 主界面 = RhineLabUI 三维档案终端（Vite 构建，走 localhost 静态服务）。 */
  try {
    const url = await startUiServer();
    mainWin.loadURL(url);
  } catch (e) {
    logMainError('UI 服务', e);
    try { if (mainWin && !mainWin.isDestroyed()) mainWin.destroy(); } catch (err) { /* ignore */ }
    mainWin = null;
    dialog.showErrorBox(
      '界面资源缺失',
      '无法启动内嵌 UI 服务（app/ui/index.html 缺失或端口不可用）：\n' +
        String((e && e.message) || e) +
        '\n\n请先运行 scripts\\build-portable.ps1 或在 app-rhine 下执行 npm run build 并同步产物到 app\\ui。'
    );
    app.quit();
    return false;
  }
  // 不设 setFrameRate：可视化循环已由页面内定时器自驱动（不依赖 rAF），
  // 显式 setFrameRate 会在双窗口时干扰合成器的 BeginFrame 调度
  // 主窗口最小化/隐藏时把状态告诉页面：可视化循环降频，把 CPU/GPU 让给别的应用。
  // 注意 main.js 里关掉了 CalculateNativeWinOcclusion，所以拿不到"被遮挡"事件，
  // 只能靠 minimize/hide（这已经覆盖了最常见的情况）。
  const pushWinState = () => {
    if (!mainWin || mainWin.isDestroyed()) return;
    let minimized = false;
    try { minimized = mainWin.isMinimized() || !mainWin.isVisible(); } catch (e) { /* ignore */ }
    try { mainWin.webContents.send('win-state', { minimized: minimized }); } catch (e) { /* ignore */ }
  };
  mainWin.on('minimize', pushWinState);
  mainWin.on('restore', pushWinState);
  mainWin.on('hide', pushWinState);
  mainWin.on('show', pushWinState);
  // 切回窗口时补注册：游戏退出/切桌面后往往立刻就能拿回媒体键（幂等，不会误报）
  mainWin.on('focus', () => { try { registerMediaHotkeys(); } catch (e) { /* ignore */ } });
  mainWin.on('closed', () => {
    mainWin = null;
    /* 主窗口是唯一的状态源：主窗关掉后小窗留着只会变成一个没有数据的空壳，一并收掉 */
    closeMiniWindow();
  });
  return true;
}

/* 单实例锁：避免重复启动导致双实例同时播放/渲染 → 卡顿。
   第二次启动（最常见的动作：用户又点了一次桌面快捷方式）必须让已有主窗"看得见地被顶到前面"：
   最小化→restore、隐藏→show、任务栏图标丢了→补回来；只调 focus() 在窗口正被别的程序压在
   后面时，Windows 的前台锁常常只让它任务栏闪一下，用户看到的就是"点快捷方式没反应"。
   所以再借一次短暂的置顶切换（true→false）把窗口真正抬到最前。 */
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWin || mainWin.isDestroyed()) return;
    try {
      if (mainWin.isMinimized()) mainWin.restore();
      if (!mainWin.isVisible()) mainWin.show();
      try { mainWin.setSkipTaskbar(false); } catch (e) { /* ignore */ }
      // Windows 前台锁：短暂置顶把窗口抬到 z 序最前，再恢复普通层级并聚焦
      mainWin.setAlwaysOnTop(true);
      mainWin.setAlwaysOnTop(false);
      mainWin.focus();
    } catch (e) {
      logMainError('second-instance', e);
    }
  });

  /* ================= 子窗口 / 导航收口 =================
     旧代码两个洞（P0）：
       ① 没有任何窗口设 setWindowOpenHandler —— 页面里 window.open / target=_blank
          出来的子窗口会**继承 preload**，等于凭空多一个能直接调 IPC 的窗口；
       ② 没有拦 will-navigate —— 主窗口可以被导航到任意外部站点，而 preload 还在，
          那个页面就成了"合法持有 window.desktop 的第三方页面"。
     统一挂在 web-contents-created 上：对所有 webContents 生效（主窗、小窗、恢复窗、
     以及以后新开的任何窗口）—— 一处挂载比每个 BrowserWindow 各写一遍更不容易漏。 */
  app.on('web-contents-created', (_ev, contents) => {
    /* ① 新窗口：一律 deny。
       返回 { action: 'deny' } 时 Electron 根本不创建窗口，也就不存在"继承 preload 的
       子窗口"。真正的站外链接（http/https、且不是本机 UI 服务自己）顺手交给系统浏览器，
       这样界面里的版权/许可链接照旧能点开。 */
    contents.setWindowOpenHandler(({ url }) => {
      try {
        const target = String(url || '');
        if (/^https?:\/\//i.test(target) && !isTrustedUrl(target)) {
          shell.openExternal(target).catch((err) => logMainError('外链', err));
        }
      } catch (e) { logMainError('外链', e); }
      return { action: 'deny' };
    });
    /* ② 导航：只允许停在本机内嵌 UI 服务或 app 目录下的 file://。
       will-navigate 只对"页面自己发起的导航"触发（点链接、改 location、把文件拖进窗口），
       程序里的 loadURL / loadFile 不触发 —— 所以这一拦不影响正常启动。
       will-redirect 一并拦：3xx 跳转不保证走 will-navigate。 */
    const blockUntrustedNav = (evt, url) => {
      try {
        if (isTrustedUrl(url)) return;
        evt.preventDefault();
        logMainError('导航拦截', new Error('已拦截非受信导航：' + String(url).slice(0, 200)));
      } catch (e) { /* ignore */ }
    };
    contents.on('will-navigate', (evt, url) => blockUntrustedNav(evt, url));
    contents.on('will-redirect', (evt, url) => blockUntrustedNav(evt, url));
  });

  app.whenReady().then(async () => {
    /* 启动自证：记录本次加载的代码指纹与会话路径（排查"进程没重启"这类误判） */
    writeStartupSelfReport();
    // 数据管控：清掉上次崩溃/强杀残留的会话临时目录（派生数据不留宿）
    sweepStaleSessions();
    // 数据管控：再清一遍过期的曲库恢复交接区（那边是明文音频，见函数内注释）
    sweepStaleRecoverBundle();
    // 数据管控：擦除 1.0.x 遗留在 userData 里的长期副本（升级清理）
    purgeLegacyAudioCache();
    /* --recover-library：只跑曲库恢复，不开主界面 */
    if (RECOVER_MODE || INGEST_MODE) {
      const job = RECOVER_MODE ? runRecovery() : runIngest();
      job
        .then((stats) => {
          const mb = (stats.bytes / 1048576).toFixed(1);
          const detail = INGEST_MODE
            ? [
              '从交接区读了 ' + stats.total + ' 条记录，其中音频 ' + stats.files + ' 个（' + mb + ' MB）',
              '写入新版曲库：新增 ' + stats.added + ' 首，跳过重复 ' + stats.skipped + ' 首',
              '交接区已清理。',
              '',
              '重新打开 RhineMeow播放器即可看到这些曲目。',
            ].join('\n')
            : [
              '旧源：' + (stats.origins.length ? stats.origins.join('、') : '（没有找到可恢复的旧源）'),
              '读到记录 ' + stats.total + ' 条，其中音频 ' + stats.files + ' 个（' + mb + ' MB）',
              '写入当前 profile 曲库：新增 ' + stats.added + ' 首，跳过与现有曲目重复的 ' + stats.skipped + ' 首',
              '',
              '跨 profile 的交接区：' + RECOVER_BUNDLE,
              '在"当前 profile"里再跑一次 --recover-ingest 即可把它吃进当前曲库。',
              '旧数据没有被修改，也没有往音乐目录写文件。',
            ].join('\n');
          dialog.showMessageBoxSync({ type: 'info', title: '曲库恢复完成', message: '曲库恢复完成', detail, buttons: ['好'] });
        })
        .catch((e) => {
          dialog.showMessageBoxSync({ type: 'error', title: '曲库恢复失败', message: '曲库恢复失败', detail: String((e && e.message) || e), buttons: ['好'] });
        })
        .finally(() => app.quit());
      return;
    }
    // 阻止显示睡眠 + 应用挂起：保持系统与显卡持续活跃
    powerSaveBlocker.start('prevent-display-sleep');
    powerSaveBlocker.start('prevent-app-suspension');
    const ok = await createMainWindow();
    if (!ok) return;
    registerMediaHotkeys(); // 全局媒体快捷键（独占全屏游戏里也能用）
    /* 数据管控：存量曲库明文副本就地加密（延时跑，不拖慢首屏；已加密的只读 9 字节头） */
    setTimeout(() => {
      try {
        const m = migrateLibraryAudio();
        if (m && m.ok && (m.migrated || m.failed)) {
          try { console.log('[library-crypto] 曲库加密迁移：共 ' + m.total + ' 个，新加密 ' + m.migrated + ' 个，失败 ' + m.failed + ' 个'); } catch (e0) { /* ignore */ }
        }
      } catch (err) { logMainError('曲库加密迁移', err); }
    }, 1500);
    setTimeout(notifyHotkeyState, 1500);   // 媒体键注册失败就提示备用键（不再静默失效）
    try {
      screen.on('display-removed', ensureMiniVisible);
      screen.on('display-metrics-changed', ensureMiniVisible);
    } catch (e) { /* ignore */ }
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createMainWindow(); });
  });
  app.on('window-all-closed', () => { app.quit(); });

  /* 退出前销毁本次会话的派生数据。
     覆盖擦除是同步 I/O，所以先拦住退出，擦完再真正退出；并加 4 秒兜底，
     避免任何异常导致程序关不掉。quitCleanupDone 防止 app.quit() 递归回到这里。 */
  let quitCleanupDone = false;
  app.on('will-quit', (e) => {
    try { globalShortcut.unregisterAll(); } catch (err) { /* ignore */ }
    if (quitCleanupDone) return;
    e.preventDefault();
    const hardExit = setTimeout(() => {
      quitCleanupDone = true;
      try { app.quit(); } catch (err) { app.exit(0); }
    }, 4000);
    setTimeout(() => {
      try { shutdownSessionTmp(); } catch (err) { /* ignore */ }
      clearTimeout(hardExit);
      quitCleanupDone = true;
      try { app.quit(); } catch (err) { app.exit(0); }
    }, 0);
  });
}

/* 媒体键动作：统一转给渲染进程处理（渲染侧带防抖，避免两条通路各触发一次）。
   ★ 一定带上 source（就是那个键名）：渲染侧要把它显示在「设置 → HEADPHONE / MEDIA KEYS」
   那一行里 —— 有线耳机的按键到底被系统认成哪一个媒体键，只有按下时看这一行才知道。 */
function mediaAction(action, source) {
  if (!mainWin || mainWin.isDestroyed()) return;
  hotkeyState.last = { action: action, source: source || 'hotkey', at: Date.now() };
  mainWin.webContents.send('media-key', { action: action, source: hotkeyState.last.source });
}

/* ================= 全局快捷键 =================
   媒体键注册**可能失败**：大型游戏（实测鸣潮、异环这类 UE 游戏）会自己占用
   MediaPlayPause 等键，RegisterHotKey 拿不到，而 `globalShortcut.register` 失败时
   是**静默返回 false** 的 —— 旧代码完全没检查返回值，所以"耳机键突然没用了"
   在程序里毫无痕迹。现在：记录每个键的注册结果、失败就周期性重试（游戏退出/切窗口
   后可能就能拿回来）、并把状态报给界面（首次失败时提示可用的备用键）。 */
const hotkeyState = { media: false, fallback: false, detail: {}, last: null };
let hotkeyRetryTimer = null;
function regHotkey(key, fn) {
  let ok = false;
  try { ok = globalShortcut.register(key, fn); } catch (e) { ok = false; }
  hotkeyState.detail[key] = ok;
  return ok;
}
function registerMediaHotkeys() {
  const d = hotkeyState.detail || {};
  /* ★ 只注册"还没成功"的键。之前每次重试都把全部键重注册一遍，而 Electron 对
     【已被本程序占用】的键会返回 false（GlobalShortcutListener 里有 IsRegistered 检查）——
     于是重试反而把正常状态改写成"失败"：界面误报"被占用"、重试也永不停止。 */
  const tryReg = (key, fn) => (d[key] === true ? true : regHotkey(key, fn));
  /* 有线耳机 / 键盘的媒体键：单击=播放暂停、双击=下一首、三击=上一首（系统把它们映射成媒体键）。
     不同耳机固件发的不一样，所以能注册的几种全注册上 —— 每个都把**键名**当 source 传下去，
     方便用户在设置面板里看出"我的那个键被认成了哪个"。 */
  const m1 = tryReg('MediaPlayPause', () => mediaAction('play', 'MediaPlayPause'));
  const m2 = tryReg('MediaNextTrack', () => mediaAction('next', 'MediaNextTrack'));
  const m3 = tryReg('MediaPreviousTrack', () => mediaAction('prev', 'MediaPreviousTrack'));
  // 部分耳机/驱动发的是单独的"播放 / 暂停 / 停止"媒体键，而不是 MediaPlayPause，一并接住
  const m4 = tryReg('MediaStop', () => mediaAction('pause', 'MediaStop'));
  const m5 = tryReg('MediaPlay', () => mediaAction('play', 'MediaPlay'));
  const m6 = tryReg('MediaPause', () => mediaAction('pause', 'MediaPause'));
  hotkeyState.media = m1 || m2 || m3 || m4 || m5 || m6;
  /* 有线耳机的备用方案：媒体键是**独占资源**，被游戏/别的播放器占走时上面那几个会静默失败。
     不少有线耳机的配套软件（USB 声卡的那种）允许把按键**映射成任意组合键**，
     所以这里留一套"耳机按键可以直接绑"的组合键，语义与耳机三键一致：
       上一首 = Ctrl+Alt+←      播放/暂停 = Ctrl+Alt+空格（或 Ctrl+Alt+P）
       下一首 = Ctrl+Alt+→      音量 ±  = Ctrl+Alt+↑ / ↓
     另外保留 Ctrl+Alt+N / Ctrl+Alt+B 作为上一版方案的别名，老用户不用改习惯。 */
  const f1 = tryReg('CommandOrControl+Alt+Space', () => mediaAction('play', 'Ctrl+Alt+Space'));
  const f2 = tryReg('CommandOrControl+Alt+Right', () => mediaAction('next', 'Ctrl+Alt+Right'));
  const f3 = tryReg('CommandOrControl+Alt+Left', () => mediaAction('prev', 'Ctrl+Alt+Left'));
  const f4 = tryReg('CommandOrControl+Alt+Up', () => mediaAction('volume-up', 'Ctrl+Alt+Up'));
  const f5 = tryReg('CommandOrControl+Alt+Down', () => mediaAction('volume-down', 'Ctrl+Alt+Down'));
  /* 耳机上的**接听 / 挂断**那颗键（有线耳机线控上通常就是那一个多功能键）：
     · 多数固件把它发成 MediaPlayPause / MediaStop，与上面的播放键同路 ✓ 已经在接管；
     · 但也可能被别的东西抢走（Windows 的"手机连接 / Phone Link"、通讯软件、耳机自带软件）——
       这时那颗键按下去在本程序里毫无反应。所以额外给一对接听/挂断语义的组合键，
       耳机配套软件允许改键时直接绑这两个。
     接听 = 播放 / 继续；挂断 = 暂停。 */
  const f6 = tryReg('CommandOrControl+Alt+A', () => mediaAction('play', 'Ctrl+Alt+A（接听）'));
  const f7 = tryReg('CommandOrControl+Alt+H', () => mediaAction('pause', 'Ctrl+Alt+H（挂断）'));
  // 别名（上一版方案），保持可用
  tryReg('CommandOrControl+Alt+P', () => mediaAction('play', 'Ctrl+Alt+P'));
  tryReg('CommandOrControl+Alt+N', () => mediaAction('next', 'Ctrl+Alt+N'));
  tryReg('CommandOrControl+Alt+B', () => mediaAction('prev', 'Ctrl+Alt+B'));
  hotkeyState.fallback = f1 || f2 || f3 || f4 || f5 || f6 || f7;
  // 失败的重试：游戏退出、切到桌面后往往就能拿回来
  if (!hotkeyRetryTimer) {
    hotkeyRetryTimer = setInterval(() => {
      if (hotkeyState.media && hotkeyState.fallback) { clearInterval(hotkeyRetryTimer); hotkeyRetryTimer = null; return; }
      registerMediaHotkeys();
    }, 6000);
  }
  return hotkeyState;
}
/* 把注册状态报给界面（只报一次，避免反复弹提示） */
let hotkeyNoticeSent = false;
function notifyHotkeyState() {
  if (hotkeyNoticeSent) return;
  if (!mainWin || mainWin.isDestroyed()) return;
  if (hotkeyState.media && hotkeyState.fallback) return;
  hotkeyNoticeSent = true;
  try { mainWin.webContents.send('hotkey-status', JSON.parse(JSON.stringify(hotkeyState))); } catch (e) { /* ignore */ }
}

/* ================= 桌面迷你小窗（半透明置顶歌词 / 频谱悬浮窗） =================
   参考网易云桌面歌词，但更精致、不抢视觉焦点：
     · 独立 BrowserWindow：transparent + frame:false + alwaysOnTop('screen-saver') + skipTaskbar +
       focusable:false（默认不抢游戏 / 前台应用焦点，但鼠标点击按钮与 -webkit-app-region 拖拽照常可用）；
     · 锁定态（默认，持久化到 userData/mini-window.json）：setIgnoreMouseEvents(true) 彻底鼠标穿透，
       小窗自己隐藏操作按钮、把底色降到极低透明度，只留带柔和阴影的歌词 / 译文 / 频谱 + 极简歌名；
     · 解锁：小窗打开期间注册的全局快捷键 Ctrl+Alt+L（Alt+Shift+L 兜底），或主窗口播放条 #p-mini 右键；
       小窗关闭立即注销这两个热键，不污染平时；主窗口里再点一下 #p-mini 可直接关掉小窗；
     · 数据只走白名单通道（见 preload.js）：主窗口 → (mini-state / mini-viz) → 主进程转发 miniWin；
       小窗按钮 → mini-control → 主进程转发主窗口执行；主进程只缓存最近一份状态，小窗加载好补发一次。
   位置与大小同存 mini-window.json；每次打开 / 显示器变动都收进当前屏幕工作区，保证找得回来。 */
let miniWin = null;
let lastMiniState = null;
let miniLocked = true;
const MINI_DEFAULT_SIZE = { width: 620, height: 168 };
const MINI_HOTKEYS = ['CommandOrControl+Alt+L', 'Alt+Shift+L'];
const MINI_HOTKEY_LABEL = 'Ctrl+Alt+L';
const MINI_FALLBACK_LABEL = 'Alt+Shift+L';
const miniHotkeyState = { primary: false, fallback: false };
let miniPrefs = { x: null, y: null, width: MINI_DEFAULT_SIZE.width, height: MINI_DEFAULT_SIZE.height, locked: true };
let miniSaveTimer = null;
let miniCreating = null;

function miniPrefFile() { return path.join(app.getPath('userData'), 'mini-window.json'); }
function miniNum(v, fallback, min, max) {
  const n = typeof v === 'number' && isFinite(v) ? v : NaN;
  if (!isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}
function readMiniPrefs() {
  try {
    const raw = JSON.parse(fs.readFileSync(miniPrefFile(), 'utf8')) || {};
    miniPrefs = {
      x: typeof raw.x === 'number' && isFinite(raw.x) ? Math.round(raw.x) : null,
      y: typeof raw.y === 'number' && isFinite(raw.y) ? Math.round(raw.y) : null,
      width: miniNum(raw.width, MINI_DEFAULT_SIZE.width, 340, 1600),
      height: miniNum(raw.height, MINI_DEFAULT_SIZE.height, 100, 640),
      locked: raw.locked !== false
    };
  } catch (e) { /* 首次运行 / 文件损坏 → 默认尺寸 + 默认锁定 */ }
  miniLocked = miniPrefs.locked !== false;
}
function writeMiniPrefs() {
  if (miniSaveTimer) { clearTimeout(miniSaveTimer); miniSaveTimer = null; }
  try { fs.writeFileSync(miniPrefFile(), JSON.stringify(miniPrefs), 'utf8'); } catch (e) { /* ignore */ }
}
function scheduleMiniPrefsSave() {
  if (miniWin && !miniWin.isDestroyed()) {
    try { miniPrefs = Object.assign({}, miniPrefs, miniWin.getBounds()); } catch (e) { /* ignore */ }
  }
  if (miniSaveTimer) clearTimeout(miniSaveTimer);
  miniSaveTimer = setTimeout(writeMiniPrefs, 280);
}
/* 一份窗口边界是否还不错地落在某块屏幕的工作区里（至少露出 160px 宽、48px 高） */
function miniBoundsOnSomeDisplay(b) {
  try {
    for (const d of screen.getAllDisplays()) {
      const a = d.workArea;
      const overlapW = Math.min(b.x + b.width, a.x + a.width) - Math.max(b.x, a.x);
      const overlapH = Math.min(b.y + b.height, a.y + a.height) - Math.max(b.y, a.y);
      if (overlapW >= Math.min(160, b.width) && overlapH >= Math.min(48, b.height)) return true;
    }
  } catch (e) { /* ignore */ }
  return false;
}
function fitMiniBounds() {
  let area = { x: 0, y: 0, width: 1280, height: 800 };
  try { area = screen.getPrimaryDisplay().workArea; } catch (e) { /* ignore */ }
  const width = miniNum(miniPrefs.width, MINI_DEFAULT_SIZE.width, 340, Math.max(340, Math.min(1600, area.width)));
  const height = miniNum(miniPrefs.height, MINI_DEFAULT_SIZE.height, 100, Math.max(100, Math.min(640, area.height)));
  if (typeof miniPrefs.x === 'number' && typeof miniPrefs.y === 'number' &&
      miniBoundsOnSomeDisplay({ x: miniPrefs.x, y: miniPrefs.y, width: width, height: height })) {
    return { x: miniPrefs.x, y: miniPrefs.y, width: width, height: height };
  }
  // 没记录过 / 跑到屏幕外：默认落在主屏工作区底部居中，离底边留一点呼吸
  return {
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(area.y + area.height - height - Math.round(area.height * 0.09)),
    width: width,
    height: height
  };
}
function ensureMiniVisible() {
  if (!miniWin || miniWin.isDestroyed()) return;
  try {
    const cur = miniWin.getBounds();
    if (miniBoundsOnSomeDisplay(cur)) return;
    miniWin.setBounds(fitMiniBounds());
    scheduleMiniPrefsSave();
  } catch (e) { /* ignore */ }
}

const MINI_STATE_DEFAULT = { title: '', artist: '', lyric: '', trans: '', hasLyrics: false, playing: false, dark: false, lyricSeq: 0, unlockKey: '' };
/* 只收白名单字段并限长：主窗口发来的东西不原样透传给小窗 */
function sanitizeMiniState(s) {
  const o = s && typeof s === 'object' ? s : {};
  const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
  return {
    title: str(o.title, 200),
    artist: str(o.artist, 200),
    lyric: str(o.lyric, 400),
    trans: str(o.trans, 400),
    hasLyrics: o.hasLyrics === true,
    playing: o.playing === true,
    dark: o.dark === true,
    lyricSeq: typeof o.lyricSeq === 'number' && isFinite(o.lyricSeq) ? Math.max(0, Math.floor(o.lyricSeq)) : 0
  };
}
function miniStateForWindow() {
  return Object.assign({}, MINI_STATE_DEFAULT, lastMiniState || {}, {
    locked: miniLocked === true,
    unlockKey: miniHotkeyState.primary ? MINI_HOTKEY_LABEL : miniHotkeyState.fallback ? MINI_FALLBACK_LABEL : ''
  });
}
function pushMiniStateToWindow() {
  if (!miniWin || miniWin.isDestroyed()) return;
  try { miniWin.webContents.send('mini-state', miniStateForWindow()); } catch (e) { /* ignore */ }
}
function applyMiniLock() {
  if (miniWin && !miniWin.isDestroyed()) {
    /* 锁定时彻底鼠标穿透：游戏里鼠标怎么晃怎么点都不会误触 / 挡路 */
    try { miniWin.setIgnoreMouseEvents(miniLocked === true); } catch (e) { logMainError('迷你小窗锁定', e); }
  }
  pushMiniStateToWindow();
}
function notifyMiniWindowState() {
  if (!mainWin || mainWin.isDestroyed()) return;
  try {
    mainWin.webContents.send('mini-window-state', {
      open: !!(miniWin && !miniWin.isDestroyed()),
      locked: miniLocked === true,
      hotkey: { primary: miniHotkeyState.primary, fallback: miniHotkeyState.fallback, key: MINI_HOTKEY_LABEL, fallbackKey: MINI_FALLBACK_LABEL }
    });
  } catch (e) { /* ignore */ }
}
function setMiniLocked(v) {
  const next = v === true;
  if (next === miniLocked) { notifyMiniWindowState(); return; }
  miniLocked = next;
  miniPrefs.locked = next;
  writeMiniPrefs();
  applyMiniLock();
  notifyMiniWindowState();
}
/* 小窗打开期间才注册的解锁热键（关闭立即注销，不污染平时） */
function unregisterMiniHotkeys() {
  for (const key of MINI_HOTKEYS) {
    try { globalShortcut.unregister(key); } catch (e) { /* ignore */ }
  }
  miniHotkeyState.primary = false;
  miniHotkeyState.fallback = false;
}
function registerMiniHotkeys() {
  unregisterMiniHotkeys();
  if (!miniWin || miniWin.isDestroyed()) return;
  for (let i = 0; i < MINI_HOTKEYS.length; i++) {
    let ok = false;
    try { ok = globalShortcut.register(MINI_HOTKEYS[i], () => setMiniLocked(!miniLocked)); } catch (e) { ok = false; }
    if (i === 0) miniHotkeyState.primary = ok; else miniHotkeyState.fallback = ok;
  }
  /* 热键注册结果影响锁定提示里写的解锁键，注册完把最新的 unlockKey 补给小窗 */
  pushMiniStateToWindow();
  notifyMiniWindowState();
}
async function createMiniWindow() {
  if (miniWin && !miniWin.isDestroyed()) {
    try { miniWin.showInactive(); } catch (e) { /* ignore */ }
    notifyMiniWindowState();
    return true;
  }
  /* 单飞：startUiServer() 的 await 期间若连点两次打开，不能各建一个窗口（会泄漏前一个） */
  if (miniCreating) return miniCreating;
  miniCreating = openMiniWindowNow().finally(() => { miniCreating = null; });
  return miniCreating;
}
async function openMiniWindowNow() {
  let url = null;
  try { url = await startUiServer(); } catch (e) { logMainError('迷你小窗', e); notifyMiniWindowState(); return false; }
  if (miniWin && !miniWin.isDestroyed()) return true; // startUiServer 的 await 期间可能已经被另一次调用建好了
  const b = fitMiniBounds();
  let win = null;
  try {
    win = new BrowserWindow({
      x: b.x, y: b.y, width: b.width, height: b.height,
      minWidth: 340, minHeight: 100,
      transparent: true,
      frame: false,
      backgroundColor: '#00000000',
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      hasShadow: false,
      focusable: false,
      show: false,
      title: 'RhineMeow播放器 · 桌面小窗',
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        preload: path.join(__dirname, 'preload.js'),
        spellcheck: false,
        backgroundThrottling: false
      }
    });
  } catch (e) {
    logMainError('迷你小窗', e);
    notifyMiniWindowState();
    return false;
  }
  miniWin = win;
  try { win.setAlwaysOnTop(true, 'screen-saver'); } catch (e) { logMainError('迷你小窗置顶', e); }
  try { win.setIgnoreMouseEvents(miniLocked === true); } catch (e) { logMainError('迷你小窗锁定', e); }
  win.on('move', scheduleMiniPrefsSave);
  win.on('resize', scheduleMiniPrefsSave);
  win.on('close', () => {
    if (miniWin !== win) return;
    try { miniPrefs = Object.assign({}, miniPrefs, win.getBounds()); } catch (e) { /* ignore */ }
    writeMiniPrefs();
  });
  win.on('closed', () => {
    if (miniWin !== win) return;
    miniWin = null;
    unregisterMiniHotkeys();
    notifyMiniWindowState();
  });
  win.once('ready-to-show', () => {
    if (win.isDestroyed()) return;
    try { win.showInactive(); } catch (e) { /* ignore */ }
  });
  win.webContents.on('did-finish-load', () => { pushMiniStateToWindow(); });
  /* 热键在窗口一建好就注册（不等 loadURL 完成）：ready-to-show 先于加载完成时，
     锁定提示里写的解锁键也得是真实可用的那个；loadURL 失败分支与 closed 都会注销 */
  registerMiniHotkeys();
  /* 先把「小窗已打开」告诉主窗口，让它立刻推一份当前状态进主进程缓存；
     mini.html 加载完 did-finish-load 时就能拿到最新状态，不用等打开通知绕一圈 */
  notifyMiniWindowState();
  try {
    await win.loadURL(url + 'mini.html');
  } catch (e) {
    logMainError('迷你小窗', e);
    if (win === miniWin) miniWin = null;
    try { if (!win.isDestroyed()) win.destroy(); } catch (e2) { /* ignore */ }
    unregisterMiniHotkeys();
    notifyMiniWindowState();
    return false;
  }
  return true;
}
function closeMiniWindow() {
  if (miniWin && !miniWin.isDestroyed()) {
    try { miniPrefs = Object.assign({}, miniPrefs, miniWin.getBounds()); } catch (e) { /* ignore */ }
    try { miniWin.close(); } catch (e) { try { miniWin.destroy(); } catch (e2) { /* ignore */ } }
  }
  /* 不在这里立刻 notify：close() 之后窗口还没销毁，此刻发出去的是 open:true 的瞬时错态；
     closed 事件里会发一次正确的 open:false。若窗口本来就已经没了，主窗口的状态本来就是 false。 */
}
function fromMainWinSender(e) { return !!(mainWin && !mainWin.isDestroyed() && e && e.sender === mainWin.webContents); }
function fromMiniWinSender(e) { return !!(miniWin && !miniWin.isDestroyed() && e && e.sender === miniWin.webContents); }

readMiniPrefs();

/* ---- 迷你小窗 IPC：只认对应窗口自己的 webContents，不放开给别的页面 ---- */
ipcMain.on('mini-set-open', (e, open) => {
  if (!fromMainWinSender(e)) return;
  if (open === true) {
    createMiniWindow().catch((err) => logMainError('迷你小窗', err));
  } else {
    closeMiniWindow();
  }
});
ipcMain.on('mini-set-lock', (e, locked) => {
  if (!fromMainWinSender(e)) return;
  setMiniLocked(locked === true);
});
ipcMain.on('mini-state', (e, state) => {
  if (!fromMainWinSender(e)) return;
  lastMiniState = sanitizeMiniState(state);
  pushMiniStateToWindow();
});
ipcMain.on('mini-viz', (e, bars) => {
  if (!fromMainWinSender(e)) return;
  if (!miniWin || miniWin.isDestroyed()) return;
  /* 主进程这层也收口：只透传 0..1 的有限数字（最多 96 根） */
  const safe = Array.isArray(bars)
    ? bars.slice(0, 96).map((v) => (typeof v === 'number' && isFinite(v) ? Math.max(0, Math.min(1, v)) : 0))
    : [];
  try { miniWin.webContents.send('mini-viz', safe); } catch (err) { /* ignore */ }
});
ipcMain.on('mini-control', (e, payload) => {
  if (!fromMiniWinSender(e)) return;
  const action = payload && typeof payload === 'object' ? String(payload.action || '') : '';
  if (action === 'lock') { setMiniLocked(true); return; }
  if (action === 'unlock') { setMiniLocked(false); return; }
  if (action === 'close') { closeMiniWindow(); return; }
  if (action === 'ready') { pushMiniStateToWindow(); notifyMiniWindowState(); return; }
  if (action === 'prev' || action === 'toggle' || action === 'next') {
    if (!mainWin || mainWin.isDestroyed()) return;
    try { mainWin.webContents.send('mini-control', { action: action }); } catch (err) { /* ignore */ }
  }
});

/* ---------------- IPC：快捷键状态 ---------------- */
ipcMain.handle('get-hotkey-status', () => hotkeyState);

/* 自动搜索歌词：在音频文件所在目录及其上级目录查找匹配的 .lrc 文件 */
function normL(s) {
  return (s || '').toLowerCase().replace(/[\s\-_—–~·,，。.()（）\[\]【】"'“”‘’]/g, '');
}
ipcMain.handle('find-lyrics', (e, filePath, title, artist) => {
  // 读的是调用方给的任意路径所在目录 —— 必须先确认调用源是本机界面
  if (!isTrustedSender(e)) return UNAUTHORIZED;
  try {
    if (!filePath || typeof filePath !== 'string') return null;
    const dir = path.dirname(filePath);
    const dirs = [dir, path.dirname(dir)];
    const base = normL(path.basename(filePath).replace(/\.[^.]+$/, ''));
    const nTitle = normL(title), nArtist = normL(artist);
    const matches = (f) => {
      const nb = normL(f.replace(/\.lrc$/i, ''));
      const nbStripped = nb.replace(/^\d+/, ''), baseStripped = base.replace(/^\d+/, '');
      if (nTitle && (nb === nTitle || nb.includes(nTitle) || nTitle.includes(nb))) return true;
      if (nTitle && nArtist && nb.includes(nTitle) && nb.includes(nArtist)) return true;
      if (nbStripped && baseStripped && (nbStripped === baseStripped || nbStripped.includes(baseStripped) || baseStripped.includes(nbStripped))) return true;
      return false;
    };
    for (const d of dirs) {
      let files;
      try { files = fs.readdirSync(d); } catch (e) { continue; }
      const hit = files.find(f => /\.lrc$/i.test(f) && matches(f));
      if (hit) return fs.readFileSync(path.join(d, hit), 'utf8');
    }
    return null;
  } catch (e) { return null; }
});

/* ================= 在线抓词（网易云公开接口） =================
   本地歌词文件找不到时，由主进程代渲染层联网搜歌，把原文 LRC 和译文 tlyric 一并拉回来。
   只用 Node 内置 https，不引第三方依赖；只在主进程发请求，渲染层拿不到任意 URL 的请求能力。
   ★ 接口实测（2026-12-31）：/api/search/get/web 与 /api/song/lyric 带 UA + Referer 直连可用。 */
const NETEASE_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
  'Referer': 'https://music.163.com/',
  'Accept': 'application/json, text/plain, */*',
};
function httpsGetJson(url, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    let done = false;
    let timer = null;
    const finish = (ok, val) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (ok) resolve(val); else reject(val);
    };
    let req;
    try {
      req = https.get(url, { headers: NETEASE_HEADERS }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > 2 * 1024 * 1024) {
            finish(false, new Error('响应过大'));
            try { req.destroy(); } catch (err) { /* ignore */ }
            try { res.destroy(); } catch (err) { /* ignore */ }
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => {
          if (res.statusCode && (res.statusCode < 200 || res.statusCode >= 300)) {
            finish(false, new Error('HTTP ' + res.statusCode));
            return;
          }
          try {
            finish(true, JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch (err) {
            finish(false, new Error('响应解析失败'));
          }
        });
        res.on('error', (err) => finish(false, err));
      });
    } catch (err) {
      finish(false, err);
      return;
    }
    timer = setTimeout(() => {
      finish(false, new Error('请求超时'));
      try { req.destroy(); } catch (err) { /* ignore */ }
    }, timeoutMs);
    req.on('error', (err) => finish(false, err));
  });
}
/* 搜索/匹配用的归一化文本：去空白与常见标点，只比字面内容 */
function lyricNorm(s) {
  return String(s || '').toLowerCase().replace(/[\s\-_—–~·,，。.!！?？'"“”‘’()（）\[\]【】]/g, '');
}
/* 二次回落查询词：去掉括号后缀与 feat. 说明 */
function cleanLyricTitle(t) {
  let s = String(t || '');
  s = s.replace(/[\(（\[【][^\)）\]】]*[\)）\]】]/g, ' ');
  s = s.replace(/\b(?:feat|ft)\.?\s+.*$/i, ' ');
  return s.replace(/\s+/g, ' ').trim();
}
/* 候选打分：歌名/歌手匹配加分，时长接近加分、差太远扣分，伴奏版在非伴奏原曲下扣分 */
function scoreLyricCandidate(item, title, artist, duration) {
  const name = String(item.name || '');
  const artists = (item.artists || item.ar || []).map((a) => (a && a.name) || '').filter(Boolean);
  let score = 0;
  const nName = lyricNorm(name);
  const nTitle = lyricNorm(title);
  if (nTitle && nName) {
    if (nName === nTitle) score += 20;
    else if (nName.includes(nTitle) || nTitle.includes(nName)) score += 12;
  }
  const nArtist = lyricNorm(artist);
  if (nArtist && artists.length) {
    if (artists.some((a) => {
      const na = lyricNorm(a);
      return na && (na === nArtist || na.includes(nArtist) || nArtist.includes(na));
    })) score += 10;
  }
  const durSec = (Number(item.duration || item.dt) || 0) / 1000;
  if (duration > 5 && durSec > 0) {
    const diff = Math.abs(durSec - duration);
    if (diff <= 3) score += 15;
    else if (diff > 15) score -= 10;
  }
  const instRe = /inst\.?|伴奏|off\s*vocal|instrumental|karaoke|カラオケ/i;
  if (!instRe.test(title) && instRe.test(name)) score -= 25;
  return score;
}
function hasLyricText(raw) {
  const s = String(raw || '').trim();
  if (!s) return false;
  if (/\[\d{1,2}:\d{1,2}(?:[.:]\d{1,3})?\]/.test(s)) return true;
  return s.split(/\r?\n/).some((l) => l.trim().length > 0);
}
ipcMain.handle('fetch-online-lyrics', async (e, arg) => {
  if (!isTrustedSender(e)) return UNAUTHORIZED;
  const input = arg && typeof arg === 'object' ? arg : {};
  const title = String(input.title || '').trim();
  const artist = String(input.artist || '').trim();
  const duration = Number(input.duration) || 0;
  let neteaseId = Number(input.neteaseId) || 0;
  let picked = null;
  let candidates = [];
  try {
    if (!(neteaseId > 0)) {
      if (!title) return { ok: false, error: '缺少歌名' };
      const queries = [];
      const q1 = [title, artist].filter(Boolean).join(' ').trim();
      if (q1) queries.push(q1);
      const cleaned = cleanLyricTitle(title);
      if (cleaned && lyricNorm(cleaned) && lyricNorm(cleaned) !== lyricNorm(title)) {
        const q2 = [cleaned, artist].filter(Boolean).join(' ').trim();
        if (q2 && q2 !== q1) queries.push(q2);
      }
      let ranked = null;
      let lastErr = null;
      for (const q of queries) {
        let res;
        try {
          res = await httpsGetJson('https://music.163.com/api/search/get/web?s=' + encodeURIComponent(q) + '&type=1&limit=8');
        } catch (err) {
          lastErr = err;
          continue;
        }
        const songsList = res && res.result && Array.isArray(res.result.songs) ? res.result.songs : [];
        const cands = [];
        for (const item of songsList) {
          if (!item || !item.id || !item.name) continue;
          const artists = (item.artists || item.ar || []).map((a) => (a && a.name) || '').filter(Boolean).join(' / ');
          const durMs = Number(item.duration || item.dt) || 0;
          cands.push({
            id: Number(item.id),
            name: String(item.name),
            artists,
            duration: Math.round(durMs / 1000),
            _score: scoreLyricCandidate(item, title, artist, duration),
          });
        }
        if (!cands.length) continue;
        cands.sort((a, b) => b._score - a._score);
        ranked = cands;
        break;
      }
      if (!ranked || !ranked.length) {
        if (lastErr) return { ok: false, error: '搜索请求失败：' + (lastErr.message || String(lastErr)) };
        return { ok: false, error: '没有搜到匹配的歌曲' };
      }
      picked = ranked[0];
      neteaseId = picked.id;
      candidates = ranked.slice(0, 5).map((c) => ({ id: c.id, name: c.name, artists: c.artists, duration: c.duration }));
    }
    const lr = await httpsGetJson('https://music.163.com/api/song/lyric?id=' + neteaseId + '&lv=1&tv=1&kv=1');
    const lrc = (lr && lr.lrc && lr.lrc.lyric) || '';
    const tlrc = (lr && lr.tlyric && lr.tlyric.lyric) || '';
    if (!hasLyricText(lrc) && !hasLyricText(tlrc)) return { ok: false, error: '该曲目暂无在线歌词' };
    return {
      ok: true,
      id: neteaseId,
      name: picked ? picked.name : title,
      artists: picked ? picked.artists : artist,
      duration: picked ? picked.duration : Math.round(duration),
      lrc,
      tlrc,
      candidates,
    };
  } catch (err) {
    return { ok: false, error: '在线歌词请求失败：' + ((err && err.message) || String(err)) };
  }
});

/* ================= NCM 解密（整合 ncmdump 功能） =================
   .ncm 标准布局：
     ① "CTENFDAM"(8) + 00 00(2) + keyLen(4) + keyData(keyLen)
     ② metaLen(4) + metaData(metaLen)
     ③ CRC(4) + 间隔(5) + imgSize(4) + imageData(imgSize)
     ④ audioData(剩余)  ← 音频在这一段，必须跳过 ②③ 才能拿到正确起点
   之前实现直接从 ① 之后取音频，等于把元数据和封面当成音频解密 → 大量文件解析失败。 */
/* AES-128-ECB 解密（不自动填充；长度非 16 整数倍时截断，避免抛异常） */
function aesEcbDecrypt(key, data) {
  const len = data.length - (data.length % 16);
  if (len <= 0) return Buffer.alloc(0);
  const d = crypto.createDecipheriv('aes-128-ecb', key, null);
  d.setAutoPadding(false); // 手动处理 PKCS7 填充
  return Buffer.concat([d.update(data.subarray(0, len)), d.final()]);
}
/* 判断解出来的字节是否像音频（fLaC / ID3 / MPEG 帧同步） */
function looksLikeAudio(b) {
  if (!b || b.length < 4) return false;
  if (b[0] === 0x66 && b[1] === 0x4C && b[2] === 0x61 && b[3] === 0x43) return true; // "fLaC"
  if (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) return true;                  // "ID3"
  if (b[0] === 0xFF && (b[1] & 0xE0) === 0xE0) return true;                          // MPEG 帧同步
  return false;
}
/* 解密 .ncm 字节 → 明文音频（mp3/flac）+ 元数据 */
function decryptNcmBuffer(buf) {
  const CORE = Buffer.from('687A4852416D736F356B496E4562616F', 'hex');
  const META = Buffer.from('2331346C6A6B5F215C5D26306C343935', 'hex');
  if (buf.length < 14 || buf.toString('latin1', 0, 8) !== 'CTENFDAM') throw new Error('非有效的 NCM 文件');

  // ---- ① 密钥段 ----
  const keyLen = buf.readUInt32LE(10);
  let pos = 14;
  if (keyLen <= 0 || pos + keyLen > buf.length) throw new Error('NCM 头损坏');
  let keyData = Buffer.from(buf.subarray(pos, pos + keyLen)); pos += keyLen;
  for (let i = 0; i < keyData.length; i++) keyData[i] ^= 0x64;
  keyData = aesEcbDecrypt(META, keyData);
  if (keyData.length < 21) throw new Error('密钥段解密失败');
  keyData = keyData.subarray(17); // 去掉 "neteasecloudmusic"
  const klen = keyData.readUInt32LE(0);
  if (klen <= 0 || 4 + klen > keyData.length) throw new Error('密钥长度异常');
  let key = aesEcbDecrypt(CORE, keyData.subarray(4, 4 + klen));
  if (key.length < 16) throw new Error('AES 密钥解密失败');
  key = key.subarray(0, 16);
  // 候选音频起点：标准布局（跳过 ②③）与两种回退布局，取第一个能解出音频头的
  const cands = [pos];

  // ---- ② 元数据段（同时得到标准布局的下一个偏移） ----
  let meta = { title: '', artist: '', album: '' };
  try {
    const metaLen = buf.readUInt32LE(pos);
    pos += 4;
    if (metaLen > 0 && pos + metaLen <= buf.length) {
      const mdRaw = Buffer.from(buf.subarray(pos, pos + metaLen));
      pos += metaLen;
      cands.push(pos); // 回退方案：只跳过元数据、不跳 CRC/封面
      const md = Buffer.from(mdRaw);
      for (let i = 0; i < md.length; i++) md[i] ^= 0x63;
      // 去 "163 key(Don't modify):"（22 字节）→ base64 解码 → AES 解密 → 去 "music:"（6 字节）
      const plain = aesEcbDecrypt(META, Buffer.from(md.subarray(22).toString('utf8'), 'base64'));
      const j = JSON.parse(plain.subarray(6).toString('utf8'));
      const artist = Array.isArray(j.artist)
        ? j.artist.map(a => (Array.isArray(a) ? a[0] : a)).filter(Boolean).join(' / ')
        : '';
      meta = { title: j.musicName || j.name || '', artist, album: j.album || '' };
    }
  } catch (e) { /* 元数据失败不影响音频 */ }

  // ---- ③ CRC(4) + 间隔(5) + 封面 ----
  try {
    pos += 4 + 5;
    const imgSize = buf.readUInt32LE(pos); pos += 4;
    if (imgSize > 0 && pos + imgSize <= buf.length) pos += imgSize;
    cands.unshift(pos); // 标准布局优先级最高
  } catch (e) { /* 忽略 */ }

  // ---- ④ 音频段：按候选起点逐个尝试，取能解出合法音频头的 ----
  let usedStart = -1;
  const tryStart = (start) => {
    if (start < 0 || start + 16 > buf.length) return false;
    const blk = aesEcbDecrypt(key, buf.subarray(start, start + 16));
    if (!looksLikeAudio(blk)) return false;
    usedStart = start;
    return true;
  };
  for (const start of cands) { if (tryStart(start)) break; }
  // 兜底扫描：加密音频长度必为 16 的整数倍 → 起点满足 (fileSize - off) % 16 === 0，
  // 只需按 16 对齐在头部区域试解第一块。覆盖各种 NCM 变体的字段差异。
  if (usedStart < 0) {
    const scanLimit = Math.min(buf.length - 16, 14 + keyLen + 1024 * 1024);
    let off = 14 + keyLen;
    off += (16 - ((buf.length - off) % 16)) % 16;
    for (; off <= scanLimit; off += 16) { if (tryStart(off)) break; }
  }
  if (usedStart < 0) throw new Error('未找到音频段起点（keyLen=' + keyLen + '，可能是不受支持的 NCM 变体）');
  let audio = aesEcbDecrypt(key, Buffer.from(buf.subarray(usedStart)));
  if (!audio.length) throw new Error('音频段解密失败');
  if (audio.length > 16) {
    const pad = audio[audio.length - 1];
    if (pad >= 1 && pad <= 16) audio = audio.subarray(0, audio.length - pad);
  }
  if (!looksLikeAudio(audio)) throw new Error('音频段解密异常（格式不受支持或被截断）');
  const isFlac = audio[0] === 0x66 && audio[1] === 0x4C && audio[2] === 0x61 && audio[3] === 0x43;
  return { bytes: audio, ext: isFlac ? 'flac' : 'mp3', title: meta.title || '', artist: meta.artist || '', album: meta.album || '' };
}
/* ---------- 随包携带的 ncmdump.exe（官方实现，兼容所有 NCM 变体） ----------
   ncmdump 会把解出的 mp3/flac 连同完整 ID3（标题/歌手/专辑/封面）一起写出，
   所以这里只需返回音频字节，元数据交给渲染端的 ID3 解析即可。

   数据管控：解出的文件只写在【本次会话专属】的临时目录里，读完立刻覆盖擦除并删除；
   全程不碰用户的音乐目录，也不返回任何可写盘的句柄。 */
function convertNcmWithExe(buf) {
  return new Promise(resolve => {
    const exe = path.join(__dirname, 'ncmdump.exe');
    if (!fs.existsSync(exe)) return resolve(null);
    let root;
    try { root = fs.mkdtempSync(path.join(ensureSessionTmp(), 'ncm-')); } catch (e) { return resolve(null); }
    const ncmPath = path.join(root, 'in.ncm');
    const outDir = path.join(root, 'out');
    try {
      fs.writeFileSync(ncmPath, buf);
      fs.mkdirSync(outDir, { recursive: true });
    } catch (e) { wipeDir(root); return resolve(null); }
    let settled = false;
    /* ★ 定时器必须能清掉。旧写法 setTimeout 从来不 clearTimeout：
       每一次成功的转换都会留下一个 120 秒后才触发的定时器 —— Node 里挂着的定时器
       会让进程多活两分钟（用户感受就是"点了退出，程序卡一会儿才消失"）。
       现在正常完成 / 出错都 clearTimeout，只有真的超时才走那条分支。 */
    let timer = null;
    const finish = v => {
      if (settled) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = null; }
      resolve(v);
    };
    let child;
    try {
      // stdio:'ignore' —— 不需要它的输出，也避免管道在某些环境下受限
      child = spawn(exe, ['-o', outDir, ncmPath], { stdio: 'ignore', windowsHide: true });
    } catch (e) { wipeDir(root); return finish(null); }
    child.on('error', () => { wipeDir(root); finish(null); });
    child.on('exit', code => {
      try {
        if (settled) { try { wipeDir(root); } catch (e2) { /* ignore */ } return; }   // 超时分支已收尾：补一次擦除即可，别再读
        if (code !== 0) { wipeDir(root); return finish(null); }
        const files = fs.readdirSync(outDir).filter(f => /\.(mp3|flac)$/i.test(f));
        if (!files.length) { wipeDir(root); return finish(null); }
        const name = files[0];
        const bytes = fs.readFileSync(path.join(outDir, name));
        const ext = /\.flac$/i.test(name) ? 'flac' : 'mp3';
        wipeDir(root);   // 覆盖擦除 + 删除，不等 GC
        finish(bytes.length ? { bytes, ext, title: '', artist: '', album: '' } : null);
      } catch (e) { wipeDir(root); finish(null); }
    });
    /* 超时保护（大文件也给足时间）。★ 擦除顺序是这里的关键：
       旧写法 kill() 之后**立刻**同步 wipeDir(root) —— 可 ncmdump 可能还攥着 out/ 里
       文件的句柄，Windows 上 unlink 会 EBUSY/EPERM 失败，目录就留在那儿了；
       而 wipeDir 是同步调用、失败只是静默吞掉，随后 finish(null) 走人，再没人回来擦。
       结果：超时一次，明文 mp3/flac 就长期躺在临时目录里（违反数据管控第 ① 条）。
       现在改成：kill → 等 exit（进程真退出了句柄才释放）→ 再擦；
       exit 迟迟不来或进程早已消失，1500ms 后兜底重试擦除；5 秒后无论如何收尾，
       保证这个 Promise 不会永远挂着。 */
    timer = setTimeout(() => {
      if (settled) return;
      try { child.kill(); } catch (e) { /* ignore */ }
      let wiped = false;
      const doWipe = () => {
        if (wiped) return;
        wiped = true;
        try { wipeDir(root); } catch (e) { /* ignore */ }
      };
      try {
        child.once('exit', () => { doWipe(); finish(null); });
      } catch (e) { doWipe(); finish(null); }
      // 兜底一：exit 没等到（进程僵死 / 已被系统回收）→ 1.5 秒后再擦一次
      setTimeout(() => { if (!wiped) { try { child.kill(); } catch (e) { /* ignore */ } doWipe(); } }, 1500);
      // 兜底二：无论如何 5 秒内必须给调用方一个结果，不许挂死
      setTimeout(() => { doWipe(); finish(null); }, 5000);
    }, 120000);
  });
}
/* ---------- NCM 解密的准入闸门 ----------
   · 输入上限 200MB：.ncm 再大也就百兆级，超过的一律不接 —— 这条通道会把整个
     Buffer 读进主进程、再写一份到临时目录、再被 ncmdump 读一遍，等于三倍内存/磁盘开销；
     没有上限时一次误拖（拖进来一个安装包/镜像）就能把主进程顶到卡死。
   · 并发上限 2：每次解密都会 spawn 一个 ncmdump.exe。原来多少个请求就起多少个进程，
     用户批量拖 30 个 .ncm 就是 30 个进程同时抢盘 + 各自一份明文临时目录。
     超出的请求排队（FIFO），不是丢弃 —— 排队的曲目最后都会轮到。 */
const NCM_MAX_BYTES = 200 * 1024 * 1024;
const NCM_MAX_CONCURRENT = 2;
let ncmRunning = 0;
const ncmWaiters = [];
function acquireNcmSlot() {
  if (ncmRunning < NCM_MAX_CONCURRENT) { ncmRunning++; return Promise.resolve(); }
  return new Promise((r) => { ncmWaiters.push(r); });
}
function releaseNcmSlot() {
  const next = ncmWaiters.shift();
  if (next) { next(); return; }         // 名额直接转交给排队者，ncmRunning 不增不减
  ncmRunning = Math.max(0, ncmRunning - 1);
}
ipcMain.handle('convert-ncm', async (e, arr) => {
  if (!isTrustedSender(e)) {
    audit('ncm-decrypt', { result: 'rejected:untrusted-origin' });
    return UNAUTHORIZED;
  }
  /* 输入可能是 Buffer / TypedArray / ArrayBuffer / 甚至普通对象（畸形调用）。
     先把长度取出来做上限判断，再交给 Buffer.from —— 但 Buffer.from 本身也可能抛
     （比如传进来一个纯对象），所以这一段单独 try 住，不让异常穿透成 invoke 拒绝。 */
  let rawLen = 0;
  try {
    rawLen = Buffer.isBuffer(arr) ? arr.length
      : (arr && typeof arr.byteLength === 'number' ? arr.byteLength : 0);
  } catch (e) { rawLen = 0; }
  if (rawLen > NCM_MAX_BYTES) {
    audit('ncm-decrypt', { result: 'rejected:too-large', bytes: rawLen });
    return { error: '文件过大（>200MB），已拒绝解密：' + Math.round(rawLen / 1048576) + 'MB' };
  }
  let buf = null;
  try {
    buf = Buffer.isBuffer(arr) ? arr : Buffer.from(arr);
  } catch (e) {
    audit('ncm-decrypt', { result: 'rejected:bad-payload' });
    return { error: '解密输入格式不对（期望二进制字节）' };
  }
  // 先校验容器魔数：只处理真正的 NCM，不做"拿任意文件来试解"的通用解密器
  if (!buf || buf.length < 32 || buf.toString('latin1', 0, 8) !== 'CTENFDAM') {
    audit('ncm-decrypt', { result: 'rejected:not-ncm', bytes: buf ? buf.length : 0 });
    return { error: '不是有效的 NCM 文件（缺少 CTENFDAM 头）' };
  }
  await acquireNcmSlot();
  try {
    // 首选：随包 ncmdump.exe（官方实现，兼容性最好）
    try {
      const viaExe = await convertNcmWithExe(buf);
      if (viaExe && viaExe.bytes && viaExe.bytes.length) {
        audit('ncm-decrypt', { result: 'ok:exe', bytes: viaExe.bytes.length, ext: viaExe.ext });
        return viaExe;
      }
    } catch (e) { /* 继续回退 */ }
    // 回退：内置 JS 解密（结果同样只在内存里）
    try {
      const r = decryptNcmBuffer(buf);
      audit('ncm-decrypt', { result: 'ok:builtin', bytes: r && r.bytes ? r.bytes.length : 0, ext: r && r.ext });
      return r;
    }
    catch (e) {
      audit('ncm-decrypt', { result: 'failed' });
      return { error: String((e && e.message) || e) };
    }
  } finally {
    releaseNcmSlot();
  }
});

/* ================= B 站缓存解析（IPC 层） =================
   解析逻辑全在 ./bili.js（不依赖 Electron，可离线用 node 直接测试）。
   这里只负责：弹文件夹选择框 → 调用 bili.scan → 把结果交给渲染进程。

   ★ 固化策略（"解析一份到播放器内部，与源缓存解耦"）：
     · **导入扫描时**，剥好头的可播放副本直接固化进曲库目录
       <userData>\library\audio（见 biliOpts().keepDir）——
       B 站缓存在用户自己的 Videos\bilibili 下，随时会被 B 站客户端或用户清掉；
       固化一份到播放器内部之后，源没了照播、重启也在。
     · **播放时**的临时副本仍走【本次会话专属】临时目录，退出即销毁
       （那份只为喂给 <audio>，不需要长期驻留）。
     · 封面缓存只是图片，仍在 userData。 */
const bili = require('./bili');

function biliOpts() {
  ensureSessionTmp();
  /* ★ keepDir = 曲库目录：扫描出来的副本直接就固化在这儿，不经过会话临时目录。
     一次解析、一次落盘（以前是 scan 写会话目录、bili-keep 再复制一遍，白写一份盘），
     而且从源头保证曲库里的音源地址是长效的。详见 bili.js 的 scan() 注释。 */
  ensureLibraryAudio();
  return {
    userDataDir: app.getPath('userData'),
    audioDir: SESSION_AUDIO_DIR,
    keepDir: LIBRARY_AUDIO_DIR
  };
}

/* ★★ 扫描目录必须先还原成长路径（真实事故的第二处）★★
   第 ① 处修复（longPath 包住 os.tmpdir）只解决了"副本落在哪里"，
   但**源路径本身**同样会带短名 —— 系统文件夹选择框返回的路径在 Windows 上
   可能是 8.3 短名（实测同样是 C:\Users\KONOMI~1\...）。这个短名一旦成为
   bili.scan 的根，会顺着 path.join 传染给每一条 audioPath：
     · 拼出的 file:// URL 带 %7E1 → Chromium 判非法 → MediaError 4；
     · ensureM4a 用 md5(源路径) 当副本文件名，长短名算出**两个名字**,
       于是同一个源每次都当成新文件重做，缓存形同虚设。
   所以扫之前先把它拧成长名。还原失败就退回原值（行为不比改动前差）。 */
function longDir(d) {
  try {
    if (!d || typeof d !== 'string') return d;
    const fixed = longPath(d);
    return fixed || d;
  } catch (e) {
    return d;
  }
}

ipcMain.handle('bili-scan', async (e, presetDir) => {
  // 校验放在最前面：不通过就不弹文件夹选择框（别为一个不受信的调用弹系统对话框）
  if (!isTrustedSender(e)) return UNAUTHORIZED;
  let dir = longDir(presetDir);
  if (!dir) {
    const r = await dialog.showOpenDialog(mainWin, {
      title: '选择 B 站缓存文件夹（含 entry.json / audio.m4s）',
      buttonLabel: '扫描这个文件夹',
      properties: ['openDirectory']
    });
    if (r.canceled || !r.filePaths || !r.filePaths.length) return { canceled: true };
    dir = longDir(r.filePaths[0]);
  }
  try {
    const items = await bili.scan(dir, biliOpts());
    /* 固化副本落盘即加密：scan 直接把可播放副本写进 LIBRARY_AUDIO_DIR（明文），
       扫完当场上锁，别让明文在曲库里留着。失败不拦导入 —— 读取端明文/密文都认。 */
    protectScannedLibraryFiles(items);
    audit('bili-scan', { src: dir, result: 'ok', bytes: items.length });
    return { ok: true, dir: dir, items: items };
  } catch (e) {
    audit('bili-scan', { src: dir, result: 'failed' });
    return { error: String((e && e.message) || e) };
  }
});

/* 把 B 站缓存的原始 .m4s 变成"可播放副本"，供渲染进程在播放前调用。
   force = true 时强制重建（播放报"格式不支持"时的自愈路径）。
   注意：旧版本留下的副本是硬链接，与源文件共享 inode —— 绝不能直接覆盖，
   bili.ensureM4a 内部会先摘掉目录项再写新文件，源缓存不受影响。
   ★ 落点要说准（旧注释写"一律不写 userData"，与事实不符）：
     · **本通道**（prepare-bili-audio）的副本确实只落会话临时目录 SESSION_AUDIO_DIR，
       退出即擦 —— 它只为"这一次播放"服务；
     · 但**导入扫描**（bili-scan → bili.scan，keepDir=LIBRARY_AUDIO_DIR）
       和 **bili-keep** 会把副本固化进 <userData>\library\audio，那是长期留存的。
     两处是同一个 ensureM4a、不同目标目录，别混着理解。 */
ipcMain.handle('prepare-bili-audio', (e, originalPath, force) => {
  if (!isTrustedSender(e)) return UNAUTHORIZED;
  try {
    if (!originalPath || typeof originalPath !== 'string') return { error: '缺少原始路径' };
    /* 曲库里的老记录可能存着 8.3 短名（扫描目录修复之前导入的），先拧成长名再判存在。
       顺带好处：副本文件名 = md5(长名)，与扫描阶段算出的那个一致，不会重复生成。 */
    const srcPath = longPath(originalPath);
    /* 报错里给**还原后的**路径 —— 那才是实际去查找的位置，用户照着核对时用得上。
       （以前给 originalPath，遇到 8.3 短名时会显示一串 KONOMI~1，反而看糊涂。） */
    if (!fs.existsSync(srcPath)) return { error: '原始文件不存在（可能已在 B 站缓存里被删除）：' + srcPath };
    ensureSessionTmp();
    /* 曲库里的固化副本现在是密文（RMEOWENC1）：若要的"源"本身就在曲库目录里（或是任何
       已加密音频），解密一份到本次会话临时目录（<hash>.m4a，文件名不变）再返回它的
       file:// URL；退出时随 SESSION_TMP 一起覆写擦除。 */
    if (LIB_AUDIO_EXT_RE.test(srcPath) && (isInsideLibraryAudio(srcPath) || isLibraryEncryptedFile(srcPath))) {
      const target = path.join(SESSION_AUDIO_DIR, path.basename(srcPath));
      const outExt = (audioExtOf(srcPath).slice(1) || 'm4a');
      try {
        const plain = decryptLibraryBuffer(fs.readFileSync(srcPath));
        atomicWriteFileSync(target, plain);
        audit('bili-extract', { src: srcPath, bytes: plain.length, ext: outExt, result: 'ok' });
        return { ok: true, path: target, url: require('url').pathToFileURL(target).href, size: plain.length };
      } catch (e2) {
        return { error: '解密本地副本失败：' + String((e2 && e2.message) || e2) };
      }
    }
    const out = bili.ensureM4a(srcPath, SESSION_AUDIO_DIR, !!force);
    if (!out) return { error: '生成可播放副本失败' };
    const size = fs.statSync(out).size;
    audit('bili-extract', { src: srcPath, bytes: size, ext: 'm4a', result: 'ok' });
    return { ok: true, path: out, url: require('url').pathToFileURL(out).href, size: size };
  } catch (e) {
    return { error: String((e && e.message) || e) };
  }
});

/* 把"可播放副本"固化一份到曲库目录（与源缓存解耦）。
   ★ 现在导入扫描时已经直接固化（见 biliOpts 的 keepDir），所以这个接口的
     主职责变成**补救存量曲目**：早期版本导入的曲目只有 s.path（裸依赖外部缓存），
     源一删就永远播不了（《scualee》就是这么变成僵尸条目的）。渲染端在
     "设置 → 固化全部"或播放时才发现副本缺失的情况下逐首调用它补齐。
   幂等：同一个源算出的目标文件名固定，已存在就直接返回，不重复占盘。
   源缓存已被删掉时调用会失败（原始文件不存在）—— 渲染侧据此标"音源缺失"，
   而不是静默无声。 */
ipcMain.handle('bili-keep', (e, originalPath) => {
  if (!isTrustedSender(e)) return UNAUTHORIZED;
  try {
    if (!originalPath || typeof originalPath !== 'string') return { error: '缺少原始路径' };
    const srcPath = longPath(originalPath);
    if (!fs.existsSync(srcPath)) return { error: '原始文件不存在（可能已在 B 站缓存里被删除）：' + srcPath };
    ensureLibraryAudio();
    /* 已经固化且已加密的目标：直接复用。bili.ensureM4a 只认明文容器头，会把密文当坏副本
       删掉重写一遍（徒增一次明文落盘）。文件名规则与 bili.js 的 ensureM4a 保持一致：
       md5(源路径) 前 16 位 + .m4a。 */
    const keepDest = path.join(LIBRARY_AUDIO_DIR,
      crypto.createHash('md5').update(String(srcPath)).digest('hex').slice(0, 16) + '.m4a');
    if (isUsableEncryptedLibraryFile(keepDest)) {
      const st0 = fs.statSync(keepDest);
      audit('bili-keep', { src: srcPath, bytes: st0.size, ext: 'm4a', result: 'ok' });
      return { ok: true, path: keepDest, url: require('url').pathToFileURL(keepDest).href, size: st0.size, sane: true };
    }
    /* ensureM4a 只认明文容器头，目标若是坏密文/旧明文会重建；记一下原本是不是已有明文副本，
       万一后面加密失败，别把先前就在盘上的明文当"这次新写的"删掉。 */
    const preExistedPlain = fs.existsSync(keepDest);
    const out = bili.ensureM4a(srcPath, LIBRARY_AUDIO_DIR, false);
    /* ensureM4a 内部已做完整性校验（存在 / 大小 / 容器头），返回 null 即"没拿到可用音频"。
       区分一下原因：源在、但副本做不出来，多半是源损坏或写盘失败。 */
    if (!out) return { error: '生成本地副本失败（源文件可能已损坏，或磁盘写入失败）' };
    /* 落盘即加密：明文副本一刻都不留在曲库里。加密不可用（safeStorage 不可用）才退回明文；
       加密失败则删掉这份明文并明确报错，绝不让明文假装"固化成功"。 */
    if (getLibraryKey() && !protectLibraryFile(out)) {
      if (preExistedPlain) {
        /* 盘上原本就有明文副本：留着总比丢了强 —— 读取端明文/密文都认，下次启动迁移会再试 */
        audit('bili-keep', { src: srcPath, result: 'failed' });
        return { error: '本地副本加密失败（明文副本已保留，下次启动会重试加密）' };
      }
      try { fs.unlinkSync(out); } catch (e2) { /* ignore */ }
      audit('bili-keep', { src: srcPath, result: 'failed' });
      return { error: '本地副本加密失败，已放弃本次固化' };
    }
    const size = fs.statSync(out).size;
    audit('bili-keep', { src: srcPath, bytes: size, ext: 'm4a', result: 'ok' });
    return { ok: true, path: out, url: require('url').pathToFileURL(out).href, size: size, sane: true };
  } catch (e) {
    return { error: String((e && e.message) || e) };
  }
});

/* 本地保留副本的占用情况（设置面板里显示"本地副本 N 个 · X MB"） */
ipcMain.handle('local-audio-info', (e) => {
  if (!isTrustedSender(e)) return { error: '未授权的调用源' };
  try {
    ensureLibraryAudio();
    let count = 0, bytes = 0;
    for (const name of fs.readdirSync(LIBRARY_AUDIO_DIR)) {
      /* .key 等隐藏元数据、.tmp 中间文件与非音频文件都不是"本地副本"，不算占用 */
      if (name.charAt(0) === '.' || /\.tmp$/i.test(name)) continue;
      if (!LIB_AUDIO_EXT_RE.test(name)) continue;
      try {
        const st = fs.statSync(path.join(LIBRARY_AUDIO_DIR, name));
        if (st.isFile()) { count++; bytes += st.size; }
      } catch (e) { /* ignore */ }
    }
    return { ok: true, count: count, bytes: bytes, dir: LIBRARY_AUDIO_DIR };
  } catch (e) {
    return { error: String((e && e.message) || e) };
  }
});

/* ================= 曲库恢复（--recover-library） =================
   背景：新版把界面从"随机端口"改成了固定端口 41739（IndexedDB 按"源"隔离，
   随机端口等于每次启动都换存储域）。而旧版留下来的曲库分散在三处：
     · 当前 profile 的 file:// 源（早期独立播放器，音频以 Blob 存在 IndexedDB 里）
     · 当前 profile 的若干 http://127.0.0.1:<随机端口> 源（1.4.0 之前的终端界面）
     · 另一个 profile（%APPDATA%\music-player-desktop）的 file:// 源
   本模式把这几处的东西读出来、写进新版自己的曲库 —— 全程只读旧数据，
   也不往音乐目录写文件（派生数据不导出的约束，见文件头的数据管控说明）。

   用法：
     RhineMeow播放器.exe --recover-library                       # 恢复当前 profile 的全部旧源
     RhineMeow播放器.exe --user-data-dir="<旧 profile>" --recover-library   # 恢复另一个 profile
*/
const RECOVER_MODE = process.argv.includes('--recover-library');
const INGEST_MODE = process.argv.includes('--recover-ingest');
/* 跨 profile 的交接区：旧 profile 恢复出来的东西先放这里（系统临时目录），
   由当前 profile 再吃进去 —— 与已有的"会话临时目录"同一套做法，绝不写进音乐目录，
   吃完即删。路径同样要过长名（见上面 longPath 的说明）：这个目录会被
   recover.html 以 file:// 直接加载，短名会让 Chromium 认不出地址。 */
const RECOVER_BUNDLE = path.join(longPath(os.tmpdir()), 'rhine-recover');
/* 启动时清掉**过期**的恢复交接区 —— 这里是明文音频的落脚点：
   上次 --recover-library 被中途打断（关窗 / 崩溃 / 强杀）之后，解出来的 mp3/flac
   会原地留在系统临时目录里，没人再管它，那就是最典型的"派生数据长期留宿"。
   两条判据，缺一不可：
     · 恢复 / 吃入模式（--recover-library、--recover-ingest）下**绝不动**：
       跨 profile 的两步恢复中间可能隔着一次普通启动，正在用的交接区不能被清掉；
     · 其余情况只在**过期**（超过 6 小时没被改动）时清，给"刚中断、马上重试"留余地。
   擦除走 wipeDir（覆盖写零 + 删除），不是简单 rm。

   ★ 为什么这个函数定义在这儿、而不是并进 sweepStaleSessions()：
     RECOVER_BUNDLE / RECOVER_MODE / INGEST_MODE 都是文件后段的 const。若在它们
     初始化之前调用到，会撞 TDZ 抛 ReferenceError —— 而外层 catch 会把异常一起吞掉，
     表现就是"残留永远清不掉、日志里一个字都没有"。定义放在常量之后、由
     whenReady 显式调用，顺序一目了然，不依赖"调的时候应该已经初始化了吧"。 */
function sweepStaleRecoverBundle() {
  try {
    if (RECOVER_MODE || INGEST_MODE) return;
    let st = null;
    try { st = fs.statSync(RECOVER_BUNDLE); } catch (e) { return; }
    if (!st.isDirectory()) return;
    const age = Date.now() - (st.mtimeMs || 0);
    if (age < 6 * 60 * 60 * 1000) return;
    wipeDir(RECOVER_BUNDLE);
  } catch (e) { logMainError('恢复交接区', e); }
}
let recoverWriter = null;
let recoverStats = { origins: [], total: 0, files: 0, bytes: 0, added: 0, skipped: 0, finished: 0, bundle: RECOVER_BUNDLE };

ipcMain.handle('recover-from-reader', (e, payload) => {
  /* 恢复流程里的 reader 页跑在"旧源"上（file:// 或旧端口），都不是本机 UI 服务的源，
     所以这里不能直接用 isTrustedSender —— 判据换成"必须是 recover.html 这个页面"：
     它要么是 app 目录下的 file://，要么是 serveForOrigin 起的临时旧端口（同样只发
     recover.html）。两者之外的一律拒，别让这条能往临时目录写明文的通道对外敞着。 */
  if (!isRecoveryPage(e)) return { ok: false, error: '未授权的调用源' };
  try {
    if (!payload) return { ok: false };
    if (payload.done) {
      const s = payload.summary || {};
      recoverStats.origins.push(s.origin || '?');
      recoverStats.total += s.total || 0;
      recoverStats.files += s.files || 0;
      recoverStats.bytes += s.bytes || 0;
      return { ok: true };
    }
    /* 顺手留一份跨 profile 交接件（只在临时目录，且由 ingest 或下次启动清理） */
    try {
      fs.mkdirSync(RECOVER_BUNDLE, { recursive: true });
      if (payload.bytes && payload.bytes.byteLength) {
        const name = String(payload.fileName || ('track-' + (payload.index + 1) + '.' + (payload.ext || 'mp3')))
          .replace(/[\\/:*?"<>|]/g, '_').slice(-120);
        const file = path.join(RECOVER_BUNDLE, String(recoverStats.files).padStart(5, '0') + '-' + name);
        fs.writeFileSync(file, Buffer.from(payload.bytes));
        payload.bundleFile = path.basename(file);
      }
      if (payload.cover && payload.cover.byteLength) {
        const cfile = path.join(RECOVER_BUNDLE, 'cover-' + String(payload.index) + '-' + Math.random().toString(36).slice(2, 8) + '.bin');
        fs.writeFileSync(cfile, Buffer.from(payload.cover));
        payload.bundleCover = path.basename(cfile);
      }
      if (payload.bundleFile || payload.bundleCover) {
        fs.appendFileSync(path.join(RECOVER_BUNDLE, '清单.jsonl'), JSON.stringify({
          file: payload.bundleFile || null, cover: payload.bundleCover || null,
          origin: payload.origin, db: payload.db, store: payload.store, index: payload.index,
          fields: payload.fields || {}, fileName: payload.fileName || null, ext: payload.ext || null
        }) + '\n');
      }
    } catch (e) { logMainError('曲库恢复', e); }
    if (recoverWriter && !recoverWriter.isDestroyed()) recoverWriter.webContents.send('recover-to-writer', payload);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
});
ipcMain.on('recover-ack', (_e, payload) => {
  if (!payload) return;
  if (typeof payload.added === 'number') recoverStats.added = payload.added;
  if (typeof payload.skipped === 'number') recoverStats.skipped = payload.skipped;
  if (payload.finished) recoverStats.finished++;
});
/* 标题栏三键配色跟随深浅主题。只接受受信页面（本机 UI 服务 / app 目录 file://），
   只收一个布尔值；颜色与高度一律取主进程里的 TITLEBAR_THEME，不接受页面自带参数。 */
ipcMain.on('set-titlebar-theme', (e, dark) => {
  if (!isTrustedSender(e)) return;
  titlebarDark = dark === true;
  applyTitlebarTheme(mainWin, titlebarDark);
});

const RECOVER_PRELOAD = path.join(__dirname, 'preload.js');
function makeRecoverWindow() {
  return new BrowserWindow({
    width: 900, height: 700, show: true, title: '曲库恢复 · RhineMeow播放器',
    backgroundColor: '#14150f',
    webPreferences: { contextIsolation: true, nodeIntegration: false, preload: RECOVER_PRELOAD, spellcheck: false }
  });
}
/* 在某个 http 源上临时起一个只读静态服务（旧端口上的数据只有在该源里才读得到）。
   ★ 旧实现是"把 __dirname 整目录静态托管"：main.js、preload.js、package.json、
     以及随包解密器 ncmdump.exe 全部出现在 http://127.0.0.1:<旧端口>/ 下。
     端口号来自 IndexedDB 的目录名（上一版用过的随机端口），本机任何进程扫一遍就能
     把 ncmdump.exe 和主进程源码取走 —— 恢复模式只活几十秒，但这几十秒是敞着的。
   现在只放行恢复页自己：recover.html（样式与脚本全部内联，不需要任何外部资源），
   其余路径一律 404，连 403 都不给（不泄露"这个路径存在"）。 */
const RECOVER_SERVE_ALLOW = new Set(['/recover.html']);
function serveForOrigin(port, dir) {
  return new Promise((resolve) => {
    const recoverHtml = path.join(dir, 'recover.html');
    const srv = http.createServer((q, s) => {
      let p = '';
      try { p = decodeURIComponent(String(q.url || '/').split('?')[0].split('#')[0]); }
      catch (e) { s.writeHead(400); s.end('bad request'); return; }
      if (!RECOVER_SERVE_ALLOW.has(p)) { s.writeHead(404); s.end('not found'); return; }
      const file = path.normalize(path.join(dir, p.replace(/^\/+/, '')));
      if (file !== recoverHtml) { s.writeHead(404); s.end('not found'); return; }
      fs.readFile(file, (err, data) => {
        if (err) { s.writeHead(404); s.end('not found'); return; }
        s.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff'
        });
        s.end(data);
      });
    });
    srv.on('close', () => { try { recoverServePorts.delete(port); } catch (e) { /* ignore */ } });
    srv.on('error', () => resolve(null));
    srv.listen(port, '127.0.0.1', () => { recoverServePorts.add(port); resolve(srv); });
  });
}
async function runRecovery() {
  /* ① 先开"写入端"：新版自己的源（固定端口） */
  const baseUrl = await startUiServer().catch(() => null);
  if (!baseUrl) throw new Error('无法启动内嵌 UI 服务，写不进新版曲库');
  recoverWriter = makeRecoverWindow();
  await recoverWriter.loadURL(baseUrl + 'recover.html?mode=write');
  /* ② 找出所有旧源 */
  const idbDir = path.join(app.getPath('userData'), 'IndexedDB');
  const oldPorts = [];
  try {
    for (const name of fs.readdirSync(idbDir)) {
      const m = /^http_127\.0\.0\.1_(\d+)\.indexeddb\.leveldb$/.exec(name);
      if (!m) continue;
      const port = Number(m[1]);
      if (port === UI_PORT) continue; // 新版自己的源，跳过
      oldPorts.push(port);
    }
  } catch (e) { logMainError('曲库恢复', e); }
  const servers = [];
  const targets = [];
  if (fs.existsSync(path.join(idbDir, 'file__0.indexeddb.leveldb'))) {
    targets.push({
      label: 'file://（独立播放器）',
      origin: 'file://',
      url: 'file://' + path.join(__dirname, 'recover.html').replace(/\\/g, '/') + '?mode=read',
    });
  }
  for (const port of oldPorts) {
    const srv = await serveForOrigin(port, __dirname);
    if (!srv) continue;
    servers.push(srv);
    const origin = 'http://127.0.0.1:' + port;
    targets.push({ label: origin, origin, url: origin + '/recover.html?mode=read' });
  }
  logMainError('曲库恢复', new Error('待恢复的旧源：' + (targets.map((t) => t.label).join('、') || '无')));
  /* ③ 逐个源读出来（顺序执行，避免同时搬几 GB） */
  for (const t of targets) {
    const win = makeRecoverWindow();
    try {
      await win.loadURL(t.url);
      // 该源读完时 reader 会送来 { done: true, summary:{ origin } }，主进程据此收尾
      const deadline = Date.now() + 1000 * 60 * 30;
      while (!recoverStats.origins.includes(t.origin) && !win.isDestroyed() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 500));
      }
    } catch (e) {
      logMainError('曲库恢复', e);
    } finally {
      if (!win.isDestroyed()) win.close();
    }
  }
  /* ④ 等写入端把队列写完 */
  const deadline = Date.now() + 1000 * 60 * 5;
  let last = -1;
  let stable = 0;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1000));
    if (recoverStats.added === last) {
      if (++stable >= 4) break;
    } else {
      stable = 0;
      last = recoverStats.added;
    }
  }
  servers.forEach((s) => { try { s.close(); } catch (e) { /* ignore */ } });
  if (recoverWriter && !recoverWriter.isDestroyed()) recoverWriter.close();
  return recoverStats;
}

/* --recover-ingest：把交接区里的东西吃进"当前 profile"的曲库（跨 profile 恢复的第二步） */
async function runIngest() {
  const baseUrl = await startUiServer().catch(() => null);
  if (!baseUrl) throw new Error('无法启动内嵌 UI 服务');
  if (!fs.existsSync(RECOVER_BUNDLE)) {
    throw new Error('交接区不存在：' + RECOVER_BUNDLE + '\n（先跑一次 --recover-library）');
  }
  recoverWriter = makeRecoverWindow();
  await recoverWriter.loadURL(baseUrl + 'recover.html?mode=write');
  const manifestPath = path.join(RECOVER_BUNDLE, '清单.jsonl');
  const lines = fs.existsSync(manifestPath) ? fs.readFileSync(manifestPath, 'utf8').split('\n').filter(Boolean) : [];
  recoverStats.total = lines.length;
  for (const line of lines) {
    let meta;
    try { meta = JSON.parse(line); } catch (e) { continue; }
    const payload = { fields: meta.fields || {}, origin: 'bundle', db: 'bundle', store: 'bundle', index: meta.index || 0, fileName: meta.fileName || undefined, ext: meta.ext || undefined };
    try {
      if (meta.file) {
        const p = path.resolve(RECOVER_BUNDLE, String(meta.file));
        if (p.startsWith(path.resolve(RECOVER_BUNDLE) + path.sep)) {
          const buf = fs.readFileSync(p);
          payload.bytes = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
          recoverStats.files++;
          recoverStats.bytes += buf.length;
        }
      }
      if (meta.cover) {
        const p = path.resolve(RECOVER_BUNDLE, String(meta.cover));
        if (p.startsWith(path.resolve(RECOVER_BUNDLE) + path.sep) && fs.existsSync(p)) {
          const buf = fs.readFileSync(p);
          payload.cover = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
        }
      }
    } catch (e) { logMainError('曲库恢复', e); continue; }
    if (recoverWriter.isDestroyed()) break;
    recoverWriter.webContents.send('recover-to-writer', payload);
    if (recoverStats.files % 25 === 0) await new Promise((r) => setTimeout(r, 300)); // 别把写入端淹了
  }
  recoverWriter.webContents.send('recover-to-writer', { done: true });
  /* 等写入端把队列写完（added 连续 5 秒不再增长就认为收尾） */
  const deadline = Date.now() + 1000 * 60 * 10;
  let last = -1;
  let stable = 0;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1000));
    if (recoverStats.added === last) { if (++stable >= 5) break; } else { stable = 0; last = recoverStats.added; }
  }
  if (recoverWriter && !recoverWriter.isDestroyed()) recoverWriter.close();
  /* 吃干净了再删交接区 */
  try { fs.rmSync(RECOVER_BUNDLE, { recursive: true, force: true }); } catch (e) { logMainError('曲库恢复', e); }
  return recoverStats;
}

/* 把"库里存的路径"还原成规范的长路径。
   老版本导入 B 站缓存时把 C:\Users\KONOMI~1\... 这种 8.3 短名存进了曲库
   （见上面 longPath 的说明）。

   ★★ 必须【无条件】先还原，不能只在 existsSync 失败时才还原 ★★
   这里踩过一个真坑：8.3 短名在 Node 的 fs 里**是能访问的**（existsSync 返回 true），
   所以"读不到才还原"的写法会让短名原样穿透到 read-audio —— 文件读得出来，
   但拼出的 file:// URL 带 %7E1，Chromium 判为非法地址，
   最终报 MediaError 4（格式不支持或文件头异常）。
   换言之：**能不能被 Node 读到**和**能不能被 Chromium 加载**是两回事，
   而 8.3 短名恰好在第一关上通过、第二关上失败。
   所以判据不能是"能不能读"，只能是"是不是规范的长名" —— 一律还原。
   还原失败（路径本就不存在等）就退回原值，行为与改动前一致。 */
function resolveReadablePath(p) {
  if (!p || typeof p !== 'string') return p;
  const fixed = longPath(p);
  return fixed || p;
}

/* 常见音频扩展名白名单：这条通道会把整个文件读进内存再塞给渲染进程，
   不设边界就等于"任意路径 + 任意大小"的通用读文件接口（.exe / .db / 密钥文件都能被读走）。
   白名单只列播放器真的会喂给 <audio> 的那些格式。 */
const AUDIO_EXT_ALLOW = new Set([
  '.mp3', '.flac', '.wav', '.m4a', '.m4s', '.mp4', '.ogg', '.opus', '.aac', '.wma', '.webm'
]);
function audioExtOf(p) {
  const m = /(\.[A-Za-z0-9]+)$/.exec(String(p || ''));
  return m ? m[1].toLowerCase() : '';
}
ipcMain.handle('read-audio', async (e, p) => {
  if (!isTrustedSender(e)) return UNAUTHORIZED;
  try {
    if (!p || typeof p !== 'string') return { error: '文件不存在' };
    const real = resolveReadablePath(p);
    /* 扩展名先判：不在白名单就直接拒（判在 existsSync 之前，省一次盘 IO）。
       曲库里的固化副本是 <md5>.m4a、B 站原始缓存是 *.m4s，都在名单内。 */
    const ext = audioExtOf(real);
    if (!AUDIO_EXT_ALLOW.has(ext)) {
      return { error: '只接受音频文件（' + Array.from(AUDIO_EXT_ALLOW).join(' / ') + '），收到：' + (ext || '无扩展名') };
    }
    if (!fs.existsSync(real)) return { error: '文件不存在：' + p };
    /* ★ 全部改成异步 IO。原来是 statSync + readFileSync 一口气读几十 MB：
       这几百毫秒到几秒里主进程是**完全冻住**的（窗口不响应、托盘、小窗全停）。
       网络盘 / 休眠中的 USB 盘上更狠，能直接把界面卡到"未响应"。 */
    const st = await fs.promises.stat(real);
    if (!st.isFile()) return { error: '不是文件：' + p };
    if (st.size > 300 * 1024 * 1024) return { error: '文件过大（>300MB）' };
    const rawBuf = await fs.promises.readFile(real);
    /* 曲库固化副本是 RMEOWENC1 密文：在内存里解开再交回渲染端（明文不落盘）。 */
    let buf = rawBuf;
    let size = st.size;
    if (isLibraryEncrypted(rawBuf)) {
      try {
        buf = decryptLibraryBuffer(rawBuf);
        size = buf.length;
      } catch (e3) {
        return { error: '本地副本解密失败：' + String((e3 && e3.message) || e3) };
      }
    }
    const mime = ext === '.m4a' || ext === '.m4s' || ext === '.mp4' ? 'audio/mp4'
      : (ext === '.flac' ? 'audio/flac'
        : (ext === '.wav' ? 'audio/wav'
          : (ext === '.ogg' || ext === '.opus' ? 'audio/ogg' : 'audio/mpeg')));
    return { bytes: buf, mime: mime, size: size };
  } catch (e2) {
    return { error: String((e2 && e2.message) || e2) };
  }
});

/* 轻量探活：只 stat，不读字节。
   渲染端在采用本地保留副本（s.localPath）之前用它确认那份副本还在盘上 ——
   否则会拿着一份失效引用去 read-audio，弹出一条指向老短路径的
   "文件不存在：C:\Users\KONOMI~1\..."（用户实测反馈的报错）。
   同时也把还原后的真实路径回传，方便曲库就地修好。 */
ipcMain.handle('audio-exists', (e, p) => {
  if (!isTrustedSender(e)) return { ok: false, error: '未授权的调用源' };
  try {
    if (!p || typeof p !== 'string') return { ok: false };
    const real = resolveReadablePath(p);
    if (!fs.existsSync(real)) return { ok: false, error: '文件不存在：' + p };
    const st = fs.statSync(real);
    if (!st.isFile()) return { ok: false, error: '不是文件：' + p };
    return { ok: true, path: real, size: st.size, fixed: real !== p };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
});
