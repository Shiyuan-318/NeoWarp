const vm = require('vm');

/**
 * 积木预览：解析 TurboWarp 扩展 JS 代码中 getInfo() 返回的积木定义。
 *
 * 渲染层 CSP 为 script-src 'self'（禁 eval），因此解析在主进程用 node:vm
 * 沙箱执行：mock 掉 Scratch 全局后运行代码，捕获 extensions.register()
 * 收到的扩展对象，再逐个调用 getInfo() 并把结果归一化成纯数据结构，
 * 方便通过 IPC 传给渲染层显示积木预览。
 *
 * 所有执行均带 500ms 超时与 try/catch，恶意/异常代码不会挂死主进程。
 */

const EXEC_TIMEOUT_MS = 500;

const DEFAULT_COLOR1 = '#4C97FF';

const HEX_COLOR_RE = /^#([0-9a-f]{3,8})$/i;

const UNTITLED_EXTENSION_NAME = '未命名扩展';
const UNTITLED_BLOCK_TEXT = '未命名积木';

// 通过 vm 执行 getInfo：扩展对象可能是类（先尝试实例化，失败则直接当对象用），
// 单个 getInfo 抛错或死循环（触发超时）只跳过该项，不影响其它扩展。
const GET_INFO_SCRIPT = `(function () {
  try {
    var o = __extObj;
    if (typeof o === "function") {
      try {
        o = new o();
      } catch (err) {
        /* 实例化失败则直接当对象用 */
      }
    }
    if (o && typeof o.getInfo === "function") {
      return o.getInfo();
    }
    return null;
  } catch (err) {
    return null;
  }
})()`;

/**
 * 万能 stub：可调用、可 new，任意属性链可继续取。
 * Symbol.toPrimitive / toString / valueOf 返回空串，避免字符串拼接等场景崩溃。
 */
const createStub = () => {
  const children = new Map();
  const stubFn = function stub () {};
  return new Proxy(stubFn, {
    get (target, prop) {
      if (prop === Symbol.toPrimitive) {
        return () => '';
      }
      if (prop === 'toString' || prop === 'valueOf') {
        return () => '';
      }
      if (!children.has(prop)) {
        children.set(prop, createStub());
      }
      return children.get(prop);
    },
    apply () {
      return createStub();
    },
    construct () {
      return createStub();
    }
  });
};

/**
 * 从 translations 中挑选与 locale 最匹配的语言表：
 * 先精确匹配，再匹配主语言（zh-cn → zh），最后匹配同主语言的任意方言。
 */
const pickTranslationTable = (translations, locale) => {
  if (!translations || typeof translations !== 'object') return null;
  const target = typeof locale === 'string' && locale ? locale.toLowerCase() : 'en';
  if (translations[target] && typeof translations[target] === 'object') {
    return translations[target];
  }
  const base = target.split(/[-_]/)[0];
  for (const key of Object.keys(translations)) {
    if (key.toLowerCase() === base && typeof translations[key] === 'object') {
      return translations[key];
    }
  }
  for (const key of Object.keys(translations)) {
    if (key.toLowerCase().startsWith(`${base}-`) && typeof translations[key] === 'object') {
      return translations[key];
    }
  }
  return null;
};

/**
 * TurboWarp 扩展的 Scratch.translate 沙箱实现。
 * 生成式扩展在文件开头调用 Scratch.translate.setup(翻译表)，
 * 之后 getInfo 里用 Scratch.translate('文本') / Scratch.translate({id, default})
 * 取当前语言文本；缺失翻译时回退原文（此前 mock 成万能 stub，导致积木名
 * 解析成「未命名积木」）。
 */
const createTranslate = (state) => {
  const translate = (message, args) => {
    let text = '';
    let id = '';
    if (typeof message === 'string') {
      text = message;
      id = `_${message}`;
    } else if (message && typeof message === 'object') {
      text = typeof message.default === 'string' ? message.default : '';
      id = typeof message.id === 'string' ? message.id : (text ? `_${text}` : '');
    }
    if (!text && !id) return '';
    const table = pickTranslationTable(state.translations, state.locale);
    let result = text || id;
    if (table) {
      const translated = table[id] !== undefined ? table[id] : table[text];
      if (typeof translated === 'string' && translated) {
        result = translated;
      }
    }
    if (args && typeof args === 'object') {
      result = result.replace(/\{(\w+)\}/g, (match, key) => (
        args[key] !== undefined ? String(args[key]) : match
      ));
    }
    return result;
  };
  translate.setup = (translations) => {
    if (translations && typeof translations === 'object') {
      state.translations = translations;
    }
  };
  translate.locale = state.locale;
  return translate;
};

/**
 * Scratch 全局 mock。已知常量取 TurboWarp 真实取值；
 * 其余属性（vm、Cast、IconType 等）宽容处理，返回万能 stub。
 * extensions.register 挂在基础对象上，每次 get 返回同一函数。
 */
const createScratchMock = (registered, locale) => {
  const base = {
    ArgumentType: {
      NUMBER: 'number',
      STRING: 'string',
      BOOLEAN: 'Boolean',
      ANGLE: 'angle',
      COLOR: 'color',
      MATRIX: 'matrix'
    },
    BlockType: {
      COMMAND: 'command',
      REPORTER: 'reporter',
      BOOLEAN: 'Boolean',
      HAT: 'hat',
      EVENT: 'event',
      CONDITIONAL: 'conditional',
      LOOP: 'loop',
      LABEL: 'label',
      BUTTON: 'button',
      XML: 'xml'
    },
    CostumeType: {
      BITMAP: 'bitmap',
      VECTOR: 'vector'
    },
    SoundType: {
      WAV: 'wav',
      MP3: 'mp3'
    },
    TargetType: {
      SPRITE: 'sprite',
      STAGE: 'stage'
    },
    extensions: {
      register: (extensionObject) => {
        registered.push(extensionObject);
      },
      // 部分扩展（如 Box2D）在非 unsandboxed 环境会直接抛错拒绝加载；
      // 预览沙箱里按 unsandboxed 处理，保证 getInfo 能被解析
      unsandboxed: true
    },
    translate: createTranslate({locale, translations: null})
  };
  const children = new Map();
  return new Proxy(base, {
    get (target, prop) {
      if (Object.prototype.hasOwnProperty.call(target, prop)) {
        return target[prop];
      }
      if (prop === Symbol.toPrimitive) {
        return () => '';
      }
      if (prop === 'toString' || prop === 'valueOf') {
        return () => '';
      }
      if (!children.has(prop)) {
        children.set(prop, createStub());
      }
      return children.get(prop);
    }
  });
};

/**
 * 在独立 vm 上下文中实例化并调用 getInfo，带超时保护。
 * @param {object|Function} extObject 注册的扩展对象（或类）。
 * @returns {object|null} getInfo 的返回值；失败/超时返回 null。
 */
const callGetInfo = (extObject) => {
  try {
    const context = vm.createContext({__extObj: extObject});
    return vm.runInContext(GET_INFO_SCRIPT, context, {
      timeout: EXEC_TIMEOUT_MS,
      displayErrors: true
    });
  } catch (e) {
    return null;
  }
};

/**
 * 从 locale 键对象中挑选字符串：
 * zh 开头的 locale 依次找以 zh 开头的键，随后回退 en 键、任意第一个 string 值。
 * 其它 locale 同理按前缀匹配。string 原样返回，数组取第一项。
 */
const pickLocalized = (value, locale) => {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value) && value.length > 0 && typeof value[0] === 'string') {
    return value[0];
  }
  if (value && typeof value === 'object') {
    // 扩展直接塞入 {id, default} 消息对象（未经过 translate）时的兜底
    if (typeof value.default === 'string') {
      return value.default;
    }
    const prefix = typeof locale === 'string' && locale ?
      locale.toLowerCase().split(/[-_]/)[0] : '';
    const keys = Object.keys(value);
    if (prefix) {
      for (const key of keys) {
        if (
          key.toLowerCase().startsWith(prefix) &&
          typeof value[key] === 'string'
        ) {
          return value[key];
        }
      }
    }
    if (typeof value.en === 'string') {
      return value.en;
    }
    for (const key of keys) {
      if (typeof value[key] === 'string') {
        return value[key];
      }
    }
  }
  return undefined;
};

const isHexColor = (value) =>
  typeof value === 'string' && HEX_COLOR_RE.test(value);

/**
 * 归一化单个积木定义。数组形式 keyOpcode 为 undefined，对象形式为键名。
 * 非对象项返回 null（调用方跳过）。
 */
const normalizeBlock = (block, keyOpcode, locale) => {
  if (!block || typeof block !== 'object') {
    return null;
  }
  const text = pickLocalized(block.text, locale);
  return {
    opcode: block.opcode !== undefined && block.opcode !== null ?
      block.opcode : keyOpcode,
    blockType: String(block.blockType || ''),
    text: typeof text === 'string' ? text : UNTITLED_BLOCK_TEXT,
    arguments: block.arguments && typeof block.arguments === 'object' ?
      block.arguments : undefined
  };
};

/**
 * 归一化 blocks：数组原样逐项处理；对象（opcode 为键）按 Object.entries 展开，
 * 积木 opcode 缺省时用键名补齐。
 */
const normalizeBlocks = (blocks, locale) => {
  const result = [];
  if (Array.isArray(blocks)) {
    for (const item of blocks) {
      const normalized = normalizeBlock(item, undefined, locale);
      if (normalized) {
        result.push(normalized);
      }
    }
  } else if (blocks && typeof blocks === 'object') {
    for (const opcode of Object.keys(blocks)) {
      const normalized = normalizeBlock(blocks[opcode], opcode, locale);
      if (normalized) {
        result.push(normalized);
      }
    }
  }
  return result;
};

/**
 * 归一化 menus，只保留可结构化克隆（IPC 可传）的纯数据菜单项。
 * 动态菜单（函数 / 常量名字符串）无法在预览里展开，直接略过。
 */
const normalizeMenus = (menus, locale) => {
  if (!menus || typeof menus !== 'object') {
    return undefined;
  }
  const result = {};
  for (const name of Object.keys(menus)) {
    const entry = menus[name];
    const items = Array.isArray(entry) ? entry : (entry && entry.items);
    if (!Array.isArray(items)) {
      continue;
    }
    const normalizedItems = [];
    for (const item of items) {
      if (typeof item === 'string' || typeof item === 'number') {
        normalizedItems.push(item);
      } else if (item && typeof item === 'object' && item.value !== undefined) {
        const text = pickLocalized(item.text, locale);
        normalizedItems.push({
          text: text !== undefined ? text : String(item.value),
          value: item.value
        });
      }
    }
    if (normalizedItems.length) {
      result[name] = {items: normalizedItems};
    }
  }
  return Object.keys(result).length ? result : undefined;
};

/**
 * 归一化单个 getInfo() 返回值，只保留纯数据字段，方便 IPC 结构化克隆。
 */
const normalizeInfo = (info, locale) => {
  const result = {
    id: typeof info.id === 'string' && info.id ? info.id : 'extension',
    name: UNTITLED_EXTENSION_NAME,
    color1: isHexColor(info.color1) ? info.color1 : DEFAULT_COLOR1,
    color2: isHexColor(info.color2) ? info.color2 : undefined,
    blocks: normalizeBlocks(info.blocks, locale)
  };
  const name = pickLocalized(info.name, locale);
  if (typeof name === 'string') {
    result.name = name;
  }
  const menus = normalizeMenus(info.menus, locale);
  if (menus) {
    result.menus = menus;
  }
  return result;
};

/**
 * 沙箱全局环境：补上 console / 定时器 / 浏览器对象等扩展顶层代码常见依赖，
 * 避免因 ReferenceError 导致整个扩展解析失败（定时器与网络为空实现，
 * 预览只关心 getInfo 的同步结果）。
 */
const createSandboxGlobals = (mock, locale) => {
  const browserStub = createStub();
  const noopPromise = () => new Promise(() => {});
  const globals = {
    Scratch: mock,
    console: {
      log: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {}
    },
    setTimeout: () => 0,
    setInterval: () => 0,
    clearTimeout: () => {},
    clearInterval: () => {},
    queueMicrotask: () => {},
    // 浏览器环境常见对象：宽容 stub，保证顶层代码能继续执行到 register/getInfo
    window: browserStub,
    document: browserStub,
    location: browserStub,
    localStorage: browserStub,
    sessionStorage: browserStub,
    MutationObserver: function MutationObserverStub () {
      return createStub();
    },
    ResizeObserver: function ResizeObserverStub () {
      return createStub();
    },
    IntersectionObserver: function IntersectionObserverStub () {
      return createStub();
    },
    Image: function ImageStub () {
      return createStub();
    },
    Audio: function AudioStub () {
      return createStub();
    },
    XMLHttpRequest: function XMLHttpRequestStub () {
      return createStub();
    },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    navigator: {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) NeoWarp',
      language: locale || 'en',
      languages: [locale || 'en'],
      platform: 'Win32',
      onLine: true
    },
    fetch: noopPromise
  };
  // 宿主自带的构造函数/工具（存在才暴露，兼容老运行时）
  for (const name of ['URL', 'URLSearchParams', 'TextEncoder', 'TextDecoder', 'atob', 'btoa', 'Blob']) {
    if (typeof globalThis[name] !== 'undefined') {
      globals[name] = globalThis[name];
    }
  }
  return globals;
};

/**
 * 临时吞掉预览沙箱产生的异步 rejection：个别扩展在 async 顶层代码里
 * 直接 throw（如「must be run unsandboxed」），会变成 unhandledRejection，
 * 触发主进程的全局错误弹窗。只在下一次事件循环内忽略并记录。
 */
const withRejectionGuard = (fn) => {
  const swallow = (error) => {
    console.error('[extension-preview] ignored async rejection:', error && error.message || error);
  };
  process.on('unhandledRejection', swallow);
  try {
    return fn();
  } finally {
    setImmediate(() => {
      process.removeListener('unhandledRejection', swallow);
    });
  }
};

/**
 * 解析扩展代码，提取所有 getInfo() 的积木定义。
 * @param {string} code 扩展 JS 源码。
 * @param {string} locale 用于挑选多语言 name/text 的区域设置（如 'zh-CN'）。
 * @returns {{ok: boolean, extensions: Array|null, error: string|null}}
 */
const extractExtensionInfos = (code, locale) => {
  if (typeof code !== 'string' || code.trim().length === 0) {
    return {ok: false, extensions: null, error: 'empty'};
  }

  const registered = [];
  const mock = createScratchMock(registered, locale);
  try {
    withRejectionGuard(() => {
      vm.runInNewContext('"use strict";\n' + code, createSandboxGlobals(mock, locale), {
        timeout: EXEC_TIMEOUT_MS,
        displayErrors: true
      });
    });
  } catch (e) {
    return {ok: false, extensions: null, error: String(e && e.message || e)};
  }

  if (registered.length === 0) {
    return {ok: false, extensions: null, error: 'no-register'};
  }

  const infos = [];
  for (let i = 0; i < registered.length; i++) {
    const info = callGetInfo(registered[i]);
    if (info && typeof info === 'object') {
      infos.push(info);
    }
  }
  if (infos.length === 0) {
    return {ok: false, extensions: null, error: 'no-info'};
  }

  return {
    ok: true,
    extensions: infos.map((info) => normalizeInfo(info, locale)),
    error: null
  };
};

module.exports = {extractExtensionInfos};
