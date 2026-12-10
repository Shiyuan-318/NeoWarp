const http = require('http');
const crypto = require('crypto');
const os = require('os');
const fs = require('fs');
const fsPromises = require('fs/promises');
const path = require('path');
const packageJSON = require('../package.json');

/**
 * 多设备协同「接续」服务
 *
 * 手机版 NeoWarp 扫描桌面端二维码后，与桌面端在同一局域网内直连：
 * - receive（电脑收）：手机发起接续请求，桌面弹原生确认框；同意后手机把
 *   sb3 / js 发上来，桌面保存到「下载/NeoWarp Handoff」并用对应编辑器打开。
 * - send（手机收）：桌面把当前 Scratch 项目或扩展代码导出，手机扫码后下载。
 *
 * 传输可靠性：
 * - 双向都支持断点续传：上传用 Content-Range（按偏移追加写入 .part 临时文件），
 *   下载用 Range；手机端断连后重新连上即可从断点继续，不用重传整个文件。
 * - 续传必须校验 SHA-256：上传结束时整体算摘要，与手机在 offer 里声明的
 *   sha256 比对；下载响应头带整文件摘要供手机端收尾校验。摘要不符即判定
 *   文件有问题，绝不落盘/不使用。
 * - 传输进度以 transfer-progress 事件推给桌面窗口，用于进度框。
 *
 * 安全模型：
 * - 二维码 URL 里带一次性会话令牌（32 字节随机数），窗口关闭即作废，
 *   10 分钟后自动过期；令牌常数时间比较。
 * - 只接受私网来源（应用层校验来源 IP），公网地址一律拒绝。
 * - 接收方向必须经过桌面端原生确认框，令牌泄露也拿不到"静默写入"的能力；
 *   被拒绝的设备进入 60s 冷却，确认框无法被脚本刷屏。
 * - 接续请求（offer）只对发起它的设备可见、可上传，令牌相同的其他设备
 *   既探测不到也无法劫持别人的传输。
 * - 发送方向同样有闸门：每台设备第一次下载整个项目前必须经桌面确认。
 * - 上传体积按类型限死（sb3 512MB / js 16MB），文件名在落盘前清洗
 *   （含 Windows 保留设备名），写入「下载/NeoWarp Handoff」目录，
 *   无法借文件名做路径穿越。
 * - 所有响应 no-store，上传只接受有上限的请求体。
 *
 * HTTP 协议（v1，供手机版适配，详见 docs/handoff-protocol.md）：
 *   GET  /v1/handoff                         会话信息（扫码 URL 本体）
 *   GET  /v1/handoff/info                    会话信息
 *   GET  /v1/handoff/ping                    心跳
 *   POST /v1/handoff/offers                  手机发起接续（receive）
 *   GET  /v1/handoff/offers/<id>             查询接续确认状态与已收字节（receive）
 *   PUT  /v1/handoff/offers/<id>/file        上传文件，支持 Content-Range 续传（receive）
 *   DELETE /v1/handoff/offers/<id>           取消接续并清理临时文件（receive）
 *   GET  /v1/handoff/project                 下载项目，支持 Range 续传（send）
 */

const PROTOCOL_VERSION = 1;
const API_PREFIX = '/v1/handoff';
const TOKEN_PARAM = 'token';

/** 二维码/会话有效期：过期后手机端需要重新扫码 */
const SESSION_TTL_MS = 10 * 60 * 1000;
/** 一次接续请求的确认窗口：用户不点确认就自动失效 */
const OFFER_TTL_MS = 2 * 60 * 1000;
/** 确认通过后，上传（含中途断连后的续传）必须在此窗口内完成 */
const UPLOAD_TTL_MS = 30 * 60 * 1000;
/** 已确认但长时间没有任何上传活动的请求视为被放弃：让出名额并清理临时文件 */
const OFFER_IDLE_MS = 2 * 60 * 1000;

const MAX_SCRATCH_BYTES = 512 * 1024 * 1024;
const MAX_EXTENSION_BYTES = 16 * 1024 * 1024;

/** 进度事件节流：避免每块数据都过 IPC */
const PROGRESS_INTERVAL_MS = 200;
/** 下载分块大小：既能及时回报进度，也不会把主线程卡在大量小写入上 */
const DOWNLOAD_CHUNK_BYTES = 1024 * 1024;

const KINDS = {
  scratch: {
    ext: '.sb3',
    maxBytes: MAX_SCRATCH_BYTES,
    label: 'Scratch 项目'
  },
  extension: {
    ext: '.js',
    maxBytes: MAX_EXTENSION_BYTES,
    label: '扩展代码'
  }
};

/** 鉴权失败限流：压制令牌枚举与扫描噪音 */
const AUTH_RATE_LIMIT = {max: 30, windowMs: 10 * 1000};
/** 接续请求限流：正常操作一次接续只会发一两条 */
const OFFER_RATE_LIMIT = {max: 12, windowMs: 60 * 1000};
/** 被拒绝后的冷却：防止恶意脚本反复弹确认框骚扰桌面用户 */
const DENY_COOLDOWN_MS = 60 * 1000;
/** 已连接设备数状态记录上限（仅用于展示，超出一律不再记录） */
const MAX_TRACKED_PEERS = 256;

const LAN_PATTERNS = [
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
  /^169\.254\./
];

const isLanIp = (ip) => LAN_PATTERNS.some((re) => re.test(ip));

/**
 * 来源对端是否允许访问。0.0.0.0 绑定是为了让手机连任意一块网卡都能通，
 * 公网来源由这里在应用层拒绝。
 * @param {string|undefined} address
 */
const isLanPeer = (address) => {
  if (!address) return false;
  const ip = address.startsWith('::ffff:') ? address.slice(7) : address;
  return ip === '::1' || isLanIp(ip);
};

const peerIp = (req) => {
  const address = (req.socket && req.socket.remoteAddress) || '';
  return address.startsWith('::ffff:') ? address.slice(7) : address;
};

/** 局域网 IPv4：优先常见私网段，过滤虚拟网卡 */
const getLocalIPv4Addresses = () => {
  const preferred = [];
  const others = [];
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name] || []) {
      if (iface.family !== 'IPv4' || iface.internal) continue;
      if (/^(?:VMware|VirtualBox|Hyper-V|vEthernet|docker|br-|veth)/i.test(name)) {
        others.push(iface.address);
      } else if (/^(?:192\.168\.|10\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(iface.address)) {
        preferred.push(iface.address);
      } else {
        others.push(iface.address);
      }
    }
  }
  return [...preferred, ...others];
};

const baseHeaders = (type) => ({
  'Content-Type': type,
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  // 手机端可能是 WebView 或网页调试页，放开 CORS；真正把门的是令牌
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Handoff-Token, X-File-Sha256',
  'Access-Control-Max-Age': '600'
});

const safeEqual = (a, b) => {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
};

/** 十六进制 SHA-256 摘要（手机端在 offer 里声明 / 上传头里携带） */
const HEX_SHA256 = /^[0-9a-f]{64}$/i;

/**
 * Windows 保留设备名（CON、NUL、COM1…）在任何扩展名下都不能当普通文件名，
 * fs 写入时会落到设备而不是磁盘，这里改写成带下划线前缀的普通名字。
 */
const WINDOWS_RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)/i;

const rateLimitHit = (store, key, max, windowMs) => {
  const now = Date.now();
  if (store.size > 512) {
    for (const [k, entry] of store) {
      if (now - entry.start >= windowMs) store.delete(k);
    }
  }
  const entry = store.get(key);
  if (!entry || now - entry.start >= windowMs) {
    store.set(key, {start: now, count: 1});
    return true;
  }
  entry.count += 1;
  return entry.count <= max;
};

/** 整块内存数据的 SHA-256（下载方向直接对导出的 Buffer 计算） */
const sha256OfBuffer = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

/** 磁盘文件的 SHA-256（上传方向在收尾时对 .part 计算，续传也不会漏算） */
const sha256OfFile = (filePath) => new Promise((resolve, reject) => {
  const hash = crypto.createHash('sha256');
  const stream = fs.createReadStream(filePath);
  stream.on('data', (chunk) => hash.update(chunk));
  stream.on('end', () => resolve(hash.digest('hex')));
  stream.on('error', reject);
});

/**
 * 解析 Content-Range: bytes <start>-<end>/<total>
 * 只支持单区间（续传场景足够了）。
 * @returns {{start: number, end: number, total: number|null}|null}
 */
const parseContentRange = (header) => {
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(header || '').trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = match[3] === '*' ? null : Number(match[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return null;
  if (total !== null && !Number.isSafeInteger(total)) return null;
  return {start, end, total};
};

/**
 * 解析 Range: bytes=<start>-<end>（支持后缀区间与开放区间），只支持单区间。
 * @returns {{start: number, end: number}|{unsatisfiable: true}|null} null = 无效/多区间，按整文件处理
 */
const parseRange = (header, total) => {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(String(header || '').trim());
  if (!match) return null;
  if (match[1] === '' && match[2] === '') return null;
  let start;
  let end;
  if (match[1] === '') {
    // 后缀区间：最后 N 字节
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
    start = Math.max(0, total - suffix);
    end = total - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === '' ? total - 1 : Math.min(Number(match[2]), total - 1);
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null;
  if (start >= total) return {unsatisfiable: true};
  if (start > end) return null;
  return {start, end};
};

/**
 * 清洗上传文件名：去掉目录与非法字符，强制成协议约定的扩展名。
 * 只做 basename，因此 `../../evil.sb3` 最终也只会落在保存目录里。
 * @param {string} name
 * @param {'scratch'|'extension'} kind
 */
const sanitizeFileName = (name, kind) => {
  const info = KINDS[kind];
  let base = path.basename(String(name || '').replace(/\\/g, '/')).normalize('NFKC');
  base = base
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '')
    .replace(/^\.+/, '')
    .trim();
  if (!base) base = `handoff${info.ext}`;
  if (WINDOWS_RESERVED.test(base)) {
    base = `_${base}`;
  }
  if (!new RegExp(`${info.ext.replace('.', '\\.')}$`, 'i').test(base)) {
    base = `${base.replace(/\.(sb3|js)$/i, '')}${info.ext}`;
  }
  if (base.length > 120) {
    base = `${base.slice(0, 120 - info.ext.length)}${info.ext}`;
  }
  return base;
};

/** 在保存目录里找一个不冲突的文件名：project.sb3 / project (1).sb3 / ... */
const uniqueFilePath = async (dir, fileName) => {
  const ext = path.extname(fileName);
  const stem = path.basename(fileName, ext);
  for (let index = 0; index < 1000; index++) {
    const candidate = path.join(
      dir,
      index === 0 ? fileName : `${stem} (${index})${ext}`
    );
    try {
      await fsPromises.access(candidate);
    } catch (e) {
      return candidate;
    }
  }
  throw new Error('无法生成不重复的文件名');
};

/** 读取文件头用于格式校验 */
const readHead = async (filePath, length) => {
  const handle = await fsPromises.open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const {bytesRead} = await handle.read(buffer, 0, length, 0);
    return buffer.slice(0, bytesRead);
  } finally {
    await handle.close();
  }
};

const fileExists = (filePath) => fsPromises.access(filePath).then(() => true, () => false);

class HttpError extends Error {
  constructor (status, code, message, extra) {
    super(message);
    this.status = status;
    this.code = code;
    /** 附加到错误响应体里的字段（例如 receivedBytes，方便手机端续传对位） */
    this.extra = extra || null;
  }
}

class HandoffServer {
  /**
   * @param {object} options
   * @param {'receive'|'send'} options.mode
   * @param {string} options.saveDir 接收文件的保存目录
   * @param {() => {name: string, kind: 'scratch'|'extension'}|null} options.getProjectInfo
   * @param {() => Promise<{name: string, data: ArrayBuffer|Buffer|string, kind: 'scratch'|'extension'}>} options.getProject
   * @param {(offer: object) => Promise<boolean>} options.decideOffer 桌面端确认框
   * @param {(info: object) => Promise<boolean>} [options.decideDownload] send 模式：桌面端下载确认框；
   *   未提供时跳过确认（仅测试/兼容用）。每个设备 IP 每次会话只需确认一次。
   * @param {(info: {filePath: string, offer: object}) => Promise<void>|void} options.onFileSaved 用编辑器打开收到的文件
   * @param {(status: object) => void} options.onStatus
   */
  constructor (options) {
    this.mode = options.mode;
    this.saveDir = options.saveDir;
    this.getProjectInfo = options.getProjectInfo || (() => null);
    this.getProject = options.getProject;
    this.decideOffer = options.decideOffer;
    this.decideDownload = options.decideDownload || null;
    this.onFileSaved = options.onFileSaved;
    this.onStatus = options.onStatus || (() => {});

    this.server = null;
    this.port = 0;
    this.addresses = [];
    this.token = '';
    this.createdAt = 0;
    this.expiresAt = 0;
    /** @type {Map<string, object>} */
    this.offers = new Map();
    this.activeOfferId = null;
    this.connectedPeers = new Set();
    /** send 模式：已被桌面确认可下载的设备 IP（会话内有效） */
    this.approvedDownloadPeers = new Set();
    /** 被拒绝接续后的冷却截止时间（按 IP），防止确认框被脚本刷屏 */
    this.denyCooldowns = new Map();
    /** 未完成的 .part 临时文件，关闭服务时统一清理 */
    this.tempFiles = new Set();
    /** 进度事件节流时间戳（按方向） */
    this.progressAt = {upload: 0, download: 0};
    this.exportInFlight = null;
    this.authHits = new Map();
    this.offerHits = new Map();
    this.stopped = false;
    /** 启动/停止代际：stop() 在 listen 完成前到达时，用它在启动收尾阶段自我取消 */
    this.startId = 0;
  }

  /**
   * 启动服务并生成新令牌。
   * @returns {Promise<{success: boolean, port?: number, urls?: string[], token?: string, error?: string}>}
   */
  async start () {
    if (this.server) {
      return {
        success: true,
        port: this.port,
        urls: this.getUrls()
      };
    }
    const startId = ++this.startId;

    this.token = crypto.randomBytes(32).toString('base64url');
    this.createdAt = Date.now();
    this.expiresAt = this.createdAt + SESSION_TTL_MS;
    this.addresses = getLocalIPv4Addresses();
    this.progressAt = {upload: 0, download: 0};
    try {
      await fsPromises.mkdir(this.saveDir, {recursive: true});
    } catch (e) {
      return {success: false, error: `无法创建保存目录：${e.message}`};
    }

    const server = http.createServer((req, res) => {
      this.handle(req, res).catch((error) => {
        console.error('[handoff] request failed:', error);
        if (!res.headersSent) {
          this.sendJson(res, 500, {error: {code: 'internal', message: '内部错误'}});
        } else {
          try { res.end(); } catch (e) { /* ignore */ }
        }
      });
    });
    server.keepAliveTimeout = 5000;
    // 大工程（512MB）在较慢的 Wi-Fi 上可能传十几分钟，放宽请求超时
    server.requestTimeout = 15 * 60 * 1000;

    const result = await new Promise((resolve) => {
      const onError = (error) => {
        server.removeListener('listening', onListening);
        resolve({success: false, error: error.message});
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve({success: true});
      };
      server.once('error', onError);
      server.once('listening', onListening);
      // 随机端口：避免与其他服务冲突；绑定所有网卡，来源由 isLanPeer 兜底
      server.listen(0, '0.0.0.0');
    });

    if (!result.success) {
      return result;
    }

    // listen 期间 stop() 已经到达：不要留下一个没人管的监听端口
    if (startId !== this.startId) {
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections && server.closeAllConnections();
        setTimeout(resolve, 500);
      });
      return {success: false, error: '接续会话已取消'};
    }

    this.server = server;
    this.port = server.address().port;
    this.stopped = false;
    return {
      success: true,
      port: this.port,
      urls: this.getUrls()
    };
  }

  async stop () {
    this.startId++;
    this.stopped = true;
    this.token = '';
    this.expiresAt = 0;
    for (const offer of this.offers.values()) {
      offer.status = 'expired';
    }
    this.offers.clear();
    this.activeOfferId = null;
    this.connectedPeers.clear();
    this.approvedDownloadPeers.clear();
    this.denyCooldowns.clear();
    const server = this.server;
    this.server = null;
    this.port = 0;
    // 没传完的 .part 不能留在下载目录里
    for (const tempPath of this.tempFiles) {
      try { await fsPromises.unlink(tempPath); } catch (e) { /* 已不存在 */ }
    }
    this.tempFiles.clear();
    if (!server) return;
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections && server.closeAllConnections();
      setTimeout(resolve, 1000);
    });
  }

  /** 手机端可访问的 URL（含会话令牌） */
  getUrls () {
    if (!this.port) return [];
    return this.addresses.map(
      (address) => `http://${address}:${this.port}${API_PREFIX}?${TOKEN_PARAM}=${this.token}`
    );
  }

  getExpiresAt () {
    return this.expiresAt || 0;
  }

  emitStatus (status) {
    if (this.stopped) return;
    try {
      this.onStatus(status);
    } catch (e) {
      console.error('[handoff] status callback failed:', e);
    }
  }

  /** 进度事件节流：完成时必定发一次，中间按间隔发 */
  emitProgress (direction, payload) {
    const now = Date.now();
    const finished = payload.currentBytes >= payload.totalBytes;
    if (!finished && now - (this.progressAt[direction] || 0) < PROGRESS_INTERVAL_MS) return;
    this.progressAt[direction] = now;
    this.emitStatus({
      type: 'transfer-progress',
      direction,
      ...payload
    });
  }

  /* ------------------------------------------------------------------ */
  /* 鉴权与工具                                                          */
  /* ------------------------------------------------------------------ */

  /** 令牌只从请求头或查询串读；二维码本身就是带 token 的 URL */
  getRequestToken (req, url) {
    const authorization = String(req.headers.authorization || '');
    if (/^Bearer\s+/i.test(authorization)) {
      return authorization.replace(/^Bearer\s+/i, '').trim();
    }
    const header = req.headers['x-handoff-token'];
    if (typeof header === 'string' && header) return header;
    return url.searchParams.get(TOKEN_PARAM) || '';
  }

  checkToken (req, url) {
    if (!this.token || Date.now() > this.expiresAt) return false;
    return safeEqual(this.getRequestToken(req, url), this.token);
  }

  getSessionInfo () {
    const project = this.mode === 'send' ? this.getProjectInfo() : null;
    return {
      protocolVersion: PROTOCOL_VERSION,
      app: {
        name: 'NeoWarp Desktop',
        version: packageJSON.version
      },
      mode: this.mode,
      desktop: {
        name: os.hostname(),
        platform: process.platform,
        locale: (require('./l10n').getLocale() || 'en')
      },
      session: {
        createdAt: this.createdAt,
        expiresAt: this.expiresAt
      },
      project,
      receive: this.mode === 'receive' ? {
        allowedKinds: Object.keys(KINDS),
        maxBytes: {
          scratch: KINDS.scratch.maxBytes,
          extension: KINDS.extension.maxBytes
        },
        resumable: true,
        checksum: 'sha256'
      } : null,
      send: this.mode === 'send' ? {
        resumable: true,
        checksum: 'sha256'
      } : null
    };
  }

  sendJson (res, status, payload, extraHeaders) {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    res.writeHead(status, {
      ...baseHeaders('application/json; charset=utf-8'),
      ...(extraHeaders || {}),
      'Content-Length': body.length
    });
    res.end(body);
  }

  sendError (res, status, code, message, extra, extraHeaders) {
    this.sendJson(res, status, {
      error: {code, message},
      ...(extra || {})
    }, extraHeaders);
  }

  /** 读取 JSON 请求体，限制体积避免被当作上传通道 */
  readJsonBody (req, limit) {
    return new Promise((resolve, reject) => {
      let body = '';
      let aborted = false;
      req.on('data', (chunk) => {
        if (aborted) return;
        body += chunk;
        if (Buffer.byteLength(body) > limit) {
          aborted = true;
          reject(new HttpError(413, 'too_large', '请求体过大'));
          req.destroy();
        }
      });
      req.on('end', () => {
        if (aborted) return;
        try {
          resolve(body ? JSON.parse(body) : {});
        } catch (e) {
          reject(new HttpError(400, 'invalid_json', '请求体不是合法 JSON'));
        }
      });
      req.on('error', (error) => {
        if (!aborted) reject(error);
      });
    });
  }

  /* ------------------------------------------------------------------ */
  /* 接续请求（receive）                                                  */
  /* ------------------------------------------------------------------ */

  pruneOffers () {
    const now = Date.now();
    for (const [id, offer] of this.offers) {
      // 正在传输的请求不做过期处理：断点续传可能跨越多分钟
      if (offer.uploading) continue;
      const maxAge = offer.status === 'approved' ? UPLOAD_TTL_MS : OFFER_TTL_MS;
      if (now - offer.createdAt > maxAge + 60 * 1000) {
        if (offer.status === 'pending') offer.status = 'expired';
        if (offer.status !== 'pending' && offer.status !== 'approved') {
          this.offers.delete(id);
          this.dropTempFile(offer);
        }
      }
      if (offer.status === 'pending' && now - offer.createdAt > OFFER_TTL_MS) {
        offer.status = 'expired';
        if (this.activeOfferId === id) this.activeOfferId = null;
        this.emitStatus({type: 'offer-expired', offerId: id});
      }
      if (offer.status === 'approved' && offer.decidedAt &&
          now - offer.decidedAt > UPLOAD_TTL_MS) {
        offer.status = 'expired';
        if (this.activeOfferId === id) this.activeOfferId = null;
        this.dropTempFile(offer);
        this.emitStatus({type: 'offer-expired', offerId: id});
      }
      // 手机端掉线后不再回来：超过空闲窗口就释放名额，避免一条半截请求堵住后续接续
      if (offer.status === 'approved' && !offer.uploading && offer.lastActivityAt &&
          now - offer.lastActivityAt > OFFER_IDLE_MS) {
        offer.status = 'expired';
        if (this.activeOfferId === id) this.activeOfferId = null;
        this.dropTempFile(offer);
        this.emitStatus({type: 'offer-expired', offerId: id});
      }
    }
  }

  getTempPath (offer) {
    return path.join(this.saveDir, `.incoming-${offer.id}.part`);
  }

  dropTempFile (offer) {
    const tempPath = this.getTempPath(offer);
    this.tempFiles.delete(tempPath);
    fsPromises.unlink(tempPath).catch(() => {});
  }

  async createOffer (req, res, url, body) {
    this.pruneOffers();
    const peer = peerIp(req);
    if (!rateLimitHit(this.offerHits, peer, OFFER_RATE_LIMIT.max, OFFER_RATE_LIMIT.windowMs)) {
      throw new HttpError(429, 'rate_limited', '请求过于频繁，请稍后再试');
    }
    // 刚被拒绝过的设备冷却一段时间：恶意脚本没法靠反复发起请求刷确认框
    const cooldownUntil = this.denyCooldowns.get(peer) || 0;
    if (Date.now() < cooldownUntil) {
      throw new HttpError(429, 'cooldown', '上一次接续请求被拒绝，请稍后再试');
    }
    const kind = typeof body.kind === 'string' ? body.kind : '';
    if (!KINDS[kind]) {
      throw new HttpError(400, 'unsupported_kind', '只支持 scratch 或 extension');
    }
    const sizeBytes = Number(body.sizeBytes);
    if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || Math.floor(sizeBytes) !== sizeBytes) {
      throw new HttpError(400, 'invalid_size', 'sizeBytes 必须是正整数');
    }
    if (sizeBytes > KINDS[kind].maxBytes) {
      throw new HttpError(413, 'too_large', `文件超过上限（${KINDS[kind].maxBytes} 字节）`);
    }
    if (body.fileName !== undefined && typeof body.fileName !== 'string') {
      throw new HttpError(400, 'invalid_name', 'fileName 必须是字符串');
    }
    // 整文件摘要：续传收尾时据此判定文件是否完整无损（强烈建议携带）
    let sha256 = null;
    if (body.sha256 !== undefined && body.sha256 !== null) {
      if (typeof body.sha256 !== 'string' || !HEX_SHA256.test(body.sha256)) {
        throw new HttpError(400, 'invalid_checksum', 'sha256 必须是 64 位十六进制摘要');
      }
      sha256 = body.sha256.toLowerCase();
    }
    if (this.activeOfferId && this.offers.has(this.activeOfferId)) {
      const active = this.offers.get(this.activeOfferId);
      if (active.status === 'pending' || active.status === 'approved') {
        throw new HttpError(409, 'busy', '已有一个接续请求正在处理');
      }
    }

    const id = crypto.randomBytes(12).toString('base64url');
    const offer = {
      id,
      fileName: sanitizeFileName(body.fileName || `handoff${KINDS[kind].ext}`, kind),
      kind,
      sizeBytes,
      sha256,
      receivedBytes: 0,
      status: 'pending',
      peer,
      userAgent: String(req.headers['user-agent'] || '').slice(0, 200),
      createdAt: Date.now()
    };
    this.offers.set(id, offer);
    this.activeOfferId = id;

    this.emitStatus({
      type: 'offer',
      offerId: id,
      fileName: offer.fileName,
      kind,
      sizeBytes,
      peer
    });

    this.sendJson(res, 200, {
      protocolVersion: PROTOCOL_VERSION,
      offer: this.serializeOffer(offer)
    });

    // 确认框异步走：手机端立即拿到 offerId，之后轮询状态
    this.resolveOffer(offer);
  }

  serializeOffer (offer) {
    return {
      id: offer.id,
      status: offer.status,
      fileName: offer.fileName,
      kind: offer.kind,
      sizeBytes: offer.sizeBytes,
      sha256: offer.sha256,
      // 已落盘字节数：手机断连后据此决定从哪个偏移续传
      receivedBytes: offer.receivedBytes || 0
    };
  }

  async resolveOffer (offer) {
    let approved = false;
    try {
      approved = await this.decideOffer({
        id: offer.id,
        fileName: offer.fileName,
        kind: offer.kind,
        sizeBytes: offer.sizeBytes,
        peer: offer.peer
      });
    } catch (e) {
      console.error('[handoff] decideOffer failed:', e);
      approved = false;
    }
    if (this.stopped || !this.offers.has(offer.id)) return;
    if (offer.status !== 'pending') return;
    offer.status = approved ? 'approved' : 'denied';
    offer.decidedAt = Date.now();
    offer.lastActivityAt = offer.decidedAt;
    if (!approved && this.activeOfferId === offer.id) {
      this.activeOfferId = null;
      // 只有真的弹过确认框且被用户拒绝才冷却；超时/异常不算，避免误伤正常重试
      this.denyCooldowns.set(offer.peer, Date.now() + DENY_COOLDOWN_MS);
    }
    this.emitStatus({
      type: approved ? 'offer-approved' : 'offer-denied',
      offerId: offer.id,
      fileName: offer.fileName,
      kind: offer.kind
    });
  }

  getOffer (req, res, id) {
    this.pruneOffers();
    const offer = this.offers.get(id);
    // offer 只对发起它的设备可见：别的设备即使拿到令牌也探测不到别人的请求
    if (!offer || offer.peer !== peerIp(req)) {
      throw new HttpError(404, 'offer_not_found', '接续请求不存在或已过期');
    }
    this.sendJson(res, 200, {
      protocolVersion: PROTOCOL_VERSION,
      offer: this.serializeOffer(offer)
    });
  }

  /**
   * 手机端主动取消接续（用户放弃 / 换网络）：释放名额并删掉半截临时文件。
   */
  cancelOffer (req, res, id) {
    const offer = this.offers.get(id);
    if (!offer || offer.peer !== peerIp(req)) {
      throw new HttpError(404, 'offer_not_found', '接续请求不存在或已过期');
    }
    if (offer.status === 'completed') {
      throw new HttpError(409, 'already_completed', '文件已接收完成，无法取消');
    }
    if (offer.uploading) {
      throw new HttpError(409, 'busy', '文件正在上传中');
    }
    offer.status = 'expired';
    if (this.activeOfferId === offer.id) this.activeOfferId = null;
    this.dropTempFile(offer);
    this.emitStatus({type: 'offer-cancelled', offerId: offer.id, fileName: offer.fileName});
    this.sendJson(res, 200, {protocolVersion: PROTOCOL_VERSION, ok: true});
  }

  /**
   * 上传文件本体。支持两种形态：
   * - 整文件：PUT 无 Content-Range，从 0 开始写入；
   * - 续传：PUT 带 `Content-Range: bytes <start>-<end>/<total>`，从 start 追加。
   * 断连不会让请求失效：已收字节保留在 .part 里，手机端重新连上后从
   * `receivedBytes` 继续即可。
   */
  async uploadOfferFile (req, res, id) {
    this.pruneOffers();
    const offer = this.offers.get(id);
    if (!offer || offer.peer !== peerIp(req)) {
      throw new HttpError(404, 'offer_not_found', '接续请求不存在或已过期');
    }
    if (offer.status !== 'approved') {
      const status = offer.status === 'pending' ? 409 : 403;
      throw new HttpError(status, 'offer_not_approved',
        offer.status === 'pending' ? '接续请求尚未确认' : '接续请求已被拒绝或过期');
    }
    if (offer.uploading) {
      throw new HttpError(409, 'busy', '文件正在上传中');
    }

    const maxBytes = KINDS[offer.kind].maxBytes;
    const range = parseContentRange(req.headers['content-range']);
    const offset = range ? range.start : 0;
    if (range && range.total !== null && range.total !== offer.sizeBytes) {
      throw new HttpError(400, 'size_mismatch', 'Content-Range 的总长度与声明的 sizeBytes 不一致');
    }
    if (offset > offer.sizeBytes) {
      throw new HttpError(400, 'invalid_range', '起始偏移超出文件长度');
    }
    const receivedBefore = offer.receivedBytes || 0;
    if (offset > receivedBefore) {
      // 手机端以为传得比实际多：让它回到已落盘的位置重试
      throw new HttpError(409, 'offset_mismatch',
        `起始偏移超出已接收长度（已接收 ${receivedBefore} 字节）`,
        {receivedBytes: receivedBefore});
    }

    const contentLength = Number(req.headers['content-length']);
    if (Number.isFinite(contentLength) && contentLength > 0) {
      if (offset + contentLength > maxBytes || offset + contentLength > offer.sizeBytes) {
        throw new HttpError(413, 'too_large', `文件超过上限（${maxBytes} 字节）`);
      }
    }

    const tempPath = this.getTempPath(offer);
    const hasTemp = await fileExists(tempPath);
    if (offset > 0 && !hasTemp) {
      // 临时文件被清掉了：只能从头再来
      offer.receivedBytes = 0;
      throw new HttpError(409, 'offset_mismatch', '续传数据已失效，请从头重新上传',
        {receivedBytes: 0});
    }

    offer.uploading = true;
    offer.lastActivityAt = Date.now();
    this.tempFiles.add(tempPath);
    this.emitStatus({
      type: 'receiving',
      offerId: offer.id,
      fileName: offer.fileName,
      kind: offer.kind,
      sizeBytes: offer.sizeBytes,
      receivedBytes: offset
    });
    this.progressAt.upload = 0;

    let position = offset;
    let fatal = null;
    let interrupted = false;
    let handle = null;
    try {
      // 从 0 开始则覆盖旧临时文件；续传则在原文件指定位置继续写
      handle = await fsPromises.open(tempPath, offset === 0 ? 'w' : 'r+');
      if (offset === 0) offer.receivedBytes = 0;
      try {
        for await (const chunk of req) {
          const writeAt = position;
          position += chunk.length;
          if (position > maxBytes || position > offer.sizeBytes) {
            fatal = new HttpError(413, 'too_large', `文件超过上限（${maxBytes} 字节）`);
            break;
          }
          await handle.write(chunk, 0, chunk.length, writeAt);
          offer.receivedBytes = position;
          offer.lastActivityAt = Date.now();
          this.emitProgress('upload', {
            fileName: offer.fileName,
            kind: offer.kind,
            currentBytes: position,
            totalBytes: offer.sizeBytes
          });
        }
      } catch (error) {
        // 客户端断连 / 网络错误：保留已收部分，等待手机端续传
        interrupted = true;
        console.warn('[handoff] upload interrupted:', error && error.message);
      }
    } finally {
      if (handle) {
        try { await handle.close(); } catch (e) { /* ignore */ }
      }
      offer.uploading = false;
    }

    if (fatal) {
      offer.status = 'failed';
      if (this.activeOfferId === offer.id) this.activeOfferId = null;
      this.dropTempFile(offer);
      this.emitStatus({
        type: 'error',
        fileName: offer.fileName,
        kind: offer.kind,
        message: fatal.message
      });
      throw fatal;
    }

    if (interrupted || position < offer.sizeBytes) {
      // 分片/断连：告诉手机端已落盘到哪了，它接着传
      const received = offer.receivedBytes;
      this.emitStatus({
        type: interrupted ? 'transfer-interrupted' : 'transfer-progress',
        direction: 'upload',
        offerId: offer.id,
        fileName: offer.fileName,
        kind: offer.kind,
        currentBytes: received,
        totalBytes: offer.sizeBytes
      });
      if (!res.destroyed && !res.writableEnded) {
        this.sendJson(res, 200, {
          protocolVersion: PROTOCOL_VERSION,
          ok: true,
          completed: false,
          receivedBytes: received,
          fileName: offer.fileName,
          kind: offer.kind,
          sizeBytes: offer.sizeBytes
        });
      }
      return;
    }

    await this.finalizeUpload(offer, req, res);
  }

  /** 收尾：格式校验 + SHA-256 校验，通过后才改名落盘并打开编辑器 */
  async finalizeUpload (offer, req, res) {
    const tempPath = this.getTempPath(offer);
    try {
      const head = await readHead(tempPath, 8192);
      if (offer.kind === 'scratch' && !(head[0] === 0x50 && head[1] === 0x4b)) {
        throw new HttpError(415, 'invalid_file', '不是有效的 sb3（zip）文件');
      }

      this.emitStatus({
        type: 'verifying',
        offerId: offer.id,
        fileName: offer.fileName,
        kind: offer.kind,
        sizeBytes: offer.sizeBytes
      });

      // 续传场景下不能只靠请求头里的摘要：整文件重新算一遍，与声明值比对
      const digest = await sha256OfFile(tempPath);
      if (offer.sha256 && !safeEqual(digest, offer.sha256)) {
        throw new HttpError(400, 'checksum_mismatch', '文件校验失败，请重新发送',
          {sha256: digest});
      }
      // 请求头里的摘要（可选）：整文件续传时同样以整文件摘要为准
      const headerSum = String(req.headers['x-file-sha256'] || '').toLowerCase();
      if (HEX_SHA256.test(headerSum) && !safeEqual(digest, headerSum)) {
        throw new HttpError(400, 'checksum_mismatch', '文件校验失败，请重新发送',
          {sha256: digest});
      }

      const finalPath = await uniqueFilePath(this.saveDir, offer.fileName);
      await fsPromises.rename(tempPath, finalPath);
      this.tempFiles.delete(tempPath);
      offer.status = 'completed';
      offer.savedAs = path.basename(finalPath);
      offer.sha256 = digest;
      if (this.activeOfferId === offer.id) this.activeOfferId = null;

      const savedName = path.basename(finalPath);
      this.emitStatus({
        type: 'received',
        offerId: offer.id,
        fileName: savedName,
        kind: offer.kind,
        sizeBytes: offer.sizeBytes,
        sha256: digest
      });
      this.sendJson(res, 200, {
        protocolVersion: PROTOCOL_VERSION,
        ok: true,
        completed: true,
        fileName: savedName,
        kind: offer.kind,
        sizeBytes: offer.sizeBytes,
        sha256: digest
      });

      // 文件已落盘；打开编辑器是桌面端后续动作，失败不影响手机端结果
      Promise.resolve()
        .then(() => this.onFileSaved({filePath: finalPath, offer}))
        .catch((error) => {
          console.error('[handoff] open received file failed:', error);
          this.emitStatus({
            type: 'open-failed',
            fileName: savedName,
            message: String((error && error.message) || error)
          });
        });
    } catch (error) {
      offer.status = 'failed';
      if (this.activeOfferId === offer.id) this.activeOfferId = null;
      this.dropTempFile(offer);
      this.emitStatus({
        type: 'error',
        fileName: offer.fileName,
        kind: offer.kind,
        message: String((error && error.message) || error)
      });
      throw error;
    }
  }

  /* ------------------------------------------------------------------ */
  /* 项目导出（send）                                                     */
  /* ------------------------------------------------------------------ */

  normalizeProjectData (project) {
    if (!project || !project.data) throw new Error('项目数据为空');
    let buffer;
    if (Buffer.isBuffer(project.data)) {
      buffer = project.data;
    } else if (project.data instanceof ArrayBuffer) {
      buffer = Buffer.from(project.data);
    } else if (ArrayBuffer.isView(project.data)) {
      buffer = Buffer.from(project.data.buffer, project.data.byteOffset, project.data.byteLength);
    } else if (typeof project.data === 'string') {
      buffer = Buffer.from(project.data, 'utf8');
    } else {
      throw new Error('不支持的项目数据类型');
    }
    const kind = project.kind === 'extension' ? 'extension' : 'scratch';
    return {
      name: sanitizeFileName(project.name || `handoff${KINDS[kind].ext}`, kind),
      kind,
      data: buffer,
      // 整文件摘要随响应头下发：手机端续传拼接后据此校验，避免拼出坏文件
      sha256: sha256OfBuffer(buffer)
    };
  }

  exportProjectOnce () {
    if (this.exportInFlight) return this.exportInFlight;
    const promise = Promise.resolve()
      .then(() => this.getProject())
      .then((project) => this.normalizeProjectData(project))
      .finally(() => {
        this.exportInFlight = null;
      });
    this.exportInFlight = promise;
    return promise;
  }

  async downloadProject (req, res) {
    const peer = peerIp(req);
    // send 模式的最后一道闸：下载整个项目必须经过桌面确认（每设备每会话一次）。
    // 没有这一步，二维码被拍下/令牌泄露就意味着整个工程被静默拖走。
    if (!this.approvedDownloadPeers.has(peer)) {
      const info = this.mode === 'send' ? this.getProjectInfo() : null;
      let approved = false;
      if (this.decideDownload) {
        try {
          approved = await this.decideDownload({
            peer,
            fileName: info ? info.name : '',
            kind: info ? info.kind : 'scratch'
          });
        } catch (e) {
          console.error('[handoff] decideDownload failed:', e);
          approved = false;
        }
      } else {
        approved = true; // 未配置确认回调时放行（仅测试/兼容场景）
      }
      if (!approved) {
        this.emitStatus({
          type: 'download-denied',
          peer
        });
        throw new HttpError(403, 'download_denied', '桌面端拒绝了这次下载请求');
      }
      // 会话期内同一设备不再重复确认；窗口关闭即全部作废
      this.approvedDownloadPeers.add(peer);
      this.emitStatus({
        type: 'download-approved',
        peer
      });
    }

    let project;
    try {
      project = await this.exportProjectOnce();
    } catch (error) {
      this.emitStatus({
        type: 'error',
        message: String((error && error.message) || error)
      });
      throw error;
    }

    const total = project.data.length;
    const rangeHeader = req.headers.range;
    const range = rangeHeader ? parseRange(rangeHeader, total) : null;
    if (range && range.unsatisfiable) {
      this.sendError(res, 416, 'range_not_satisfiable', '请求的区间超出文件范围', null, {
        'Content-Range': `bytes */${total}`
      });
      return;
    }

    const start = range ? range.start : 0;
    const end = range ? range.end : total - 1;
    const length = total === 0 ? 0 : end - start + 1;
    const encodedName = encodeURIComponent(project.name);
    const contentType = project.kind === 'extension' ?
      'text/javascript; charset=utf-8' :
      'application/octet-stream';

    res.writeHead(range ? 206 : 200, {
      ...baseHeaders(contentType),
      'Content-Disposition': `attachment; filename*=UTF-8''${encodedName}`,
      'Accept-Ranges': 'bytes',
      'X-NeoWarp-File-Name': encodedName,
      'X-NeoWarp-Kind': project.kind,
      'X-NeoWarp-Size': total,
      'X-NeoWarp-Sha256': project.sha256,
      'Content-Length': length,
      ...(range ? {'Content-Range': `bytes ${start}-${end}/${total}`} : {})
    });

    this.emitStatus({
      type: 'download-started',
      fileName: project.name,
      kind: project.kind,
      sizeBytes: total,
      offset: start
    });
    this.progressAt.download = 0;

    let sent = start;
    res.on('close', () => {
      if (res.writableFinished) {
        this.emitStatus({
          type: 'downloaded',
          fileName: project.name,
          kind: project.kind,
          sizeBytes: total,
          sha256: project.sha256
        });
      } else {
        // 手机端中途断掉：它可以带 Range 回来接着下
        this.emitStatus({
          type: 'transfer-interrupted',
          direction: 'download',
          fileName: project.name,
          kind: project.kind,
          currentBytes: sent,
          totalBytes: total
        });
      }
    });

    if (req.method === 'HEAD') {
      res.end();
      return;
    }

    // 分块写出：既能及时回报进度，也能在客户端断开时立刻停下
    for (let offset = start; offset <= end; offset += DOWNLOAD_CHUNK_BYTES) {
      if (res.destroyed) break;
      const size = Math.min(DOWNLOAD_CHUNK_BYTES, end - offset + 1);
      const chunk = project.data.subarray(offset, offset + size);
      const ok = res.write(chunk);
      sent = offset + size;
      this.emitProgress('download', {
        fileName: project.name,
        kind: project.kind,
        currentBytes: sent,
        totalBytes: total
      });
      if (!ok && !res.destroyed) {
        await new Promise((resolve) => {
          const done = () => {
            res.removeListener('drain', done);
            res.removeListener('close', done);
            resolve();
          };
          res.once('drain', done);
          res.once('close', done);
        });
      }
    }
    if (!res.destroyed) res.end();
  }

  /* ------------------------------------------------------------------ */
  /* HTTP 路由                                                           */
  /* ------------------------------------------------------------------ */

  async handle (req, res) {
    if (!isLanPeer(req.socket && req.socket.remoteAddress)) {
      this.sendError(res, 403, 'forbidden', '只允许局域网设备访问');
      return;
    }

    let url;
    try {
      url = new URL(req.url || '/', `http://127.0.0.1:${this.port || 80}`);
    } catch (e) {
      this.sendError(res, 400, 'invalid_url', '无效请求地址');
      return;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204, baseHeaders('text/plain; charset=utf-8'));
      res.end();
      return;
    }

    const peer = peerIp(req);
    if (!this.checkToken(req, url)) {
      if (!rateLimitHit(this.authHits, peer, AUTH_RATE_LIMIT.max, AUTH_RATE_LIMIT.windowMs)) {
        this.sendError(res, 429, 'rate_limited', '尝试过于频繁，请重新扫码');
      } else if (!this.token || Date.now() > this.expiresAt) {
        this.sendError(res, 401, 'session_expired', '接续会话已过期，请在电脑端刷新二维码');
      } else {
        this.sendError(res, 401, 'unauthorized', '令牌无效');
      }
      return;
    }

    // 首次带有效令牌访问 = 手机已连上（仅记录状态用于展示，超过上限不再记录）
    if (!this.connectedPeers.has(peer) && this.connectedPeers.size < MAX_TRACKED_PEERS) {
      this.connectedPeers.add(peer);
      this.emitStatus({
        type: 'client-connected',
        peer,
        userAgent: String(req.headers['user-agent'] || '').slice(0, 200)
      });
    }

    const pathname = url.pathname.replace(/\/+$/, '') || '/';

    try {
      if (req.method === 'GET' &&
          (pathname === API_PREFIX || pathname === `${API_PREFIX}/`)) {
        this.sendJson(res, 200, this.getSessionInfo());
        return;
      }

      if (req.method === 'GET' && pathname === `${API_PREFIX}/info`) {
        this.sendJson(res, 200, this.getSessionInfo());
        return;
      }

      if (req.method === 'GET' && pathname === `${API_PREFIX}/ping`) {
        this.sendJson(res, 200, {
          protocolVersion: PROTOCOL_VERSION,
          ok: true,
          mode: this.mode,
          serverTime: Date.now()
        });
        return;
      }

      if (this.mode === 'receive') {
        if (req.method === 'POST' && pathname === `${API_PREFIX}/offers`) {
          const body = await this.readJsonBody(req, 64 * 1024);
          await this.createOffer(req, res, url, body);
          return;
        }
        const offerMatch = pathname.match(/^\/v1\/handoff\/offers\/([A-Za-z0-9_-]{1,64})$/);
        if (req.method === 'GET' && offerMatch) {
          this.getOffer(req, res, offerMatch[1]);
          return;
        }
        if (req.method === 'DELETE' && offerMatch) {
          this.cancelOffer(req, res, offerMatch[1]);
          return;
        }
        const uploadMatch = pathname.match(
          /^\/v1\/handoff\/offers\/([A-Za-z0-9_-]{1,64})\/file$/
        );
        if (req.method === 'PUT' && uploadMatch) {
          await this.uploadOfferFile(req, res, uploadMatch[1]);
          return;
        }
      } else if (this.mode === 'send') {
        if ((req.method === 'GET' || req.method === 'HEAD') &&
            pathname === `${API_PREFIX}/project`) {
          await this.downloadProject(req, res);
          return;
        }
      }

      this.sendError(res, 404, 'not_found', '接口不存在');
    } catch (error) {
      if (error instanceof HttpError) {
        this.sendError(res, error.status, error.code, error.message, error.extra);
        return;
      }
      console.error('[handoff] handler error:', error);
      this.sendError(res, 500, 'internal', '服务器内部错误');
    }
  }
}

module.exports = HandoffServer;
module.exports.PROTOCOL_VERSION = PROTOCOL_VERSION;
module.exports.KINDS = KINDS;
module.exports.getLocalIPv4Addresses = getLocalIPv4Addresses;
module.exports.sanitizeFileName = sanitizeFileName;
