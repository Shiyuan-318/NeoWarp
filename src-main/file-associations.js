const {execFile} = require('child_process');
const path = require('path');
const {APP_NAME} = require('./brand');

// 允许用户在桌面设置中勾选关联/取消关联的扩展名。
// .sb3/.np1/.npnp/.viewsb3 是 NeoWarp 支持的工程格式，默认由安装器关联；
// .js 常被其他程序占用（文本编辑器/代码编辑器），因此默认不关联，
// 只在用户主动勾选时写入关联。
//
// 定义必须在这里静态声明，不能在运行时读取 package.json 的 build.fileAssociations：
// electron-builder 打包时会删除应用内 package.json 的 build 字段
// （见 app-builder-lib 的 fileTransformer.js），打包版将拿不到任何定义。
// progId 对应 package.json build.fileAssociations 的 name，修改时需与安装器配置同步。
const MANAGED_EXTENSIONS = [
  {
    ext: 'sb3',
    progId: 'Scratch 3 Project',
    description: 'Scratch 3 Project'
  },
  {
    ext: 'np1',
    progId: 'NeoWarp Project',
    description: 'NeoWarp Project (Uncompressed)'
  },
  {
    ext: 'npnp',
    progId: 'NeoWarp Encrypted Project',
    description: 'NeoWarp Encrypted Project'
  },
  {
    ext: 'viewsb3',
    progId: 'NeoWarp View-only Project',
    description: 'NeoWarp View-only Project (Encrypted)'
  },
  {
    ext: 'js',
    progId: 'JavaScript File',
    description: 'JavaScript File (NeoWarp Extension)'
  }
];

// 与安装器（NSIS，按用户安装时写入 HKCU）保持一致的键布局：
//   HKCU\Software\Classes\.{ext}             默认值 = ProgID
//   HKCU\Software\Classes\.{ext}\OpenWithProgids   值名 = ProgID
//   HKCU\Software\Classes\{ProgID}           默认值 = 描述
//   HKCU\Software\Classes\{ProgID}\shell\open\command
// ProgID 与 package.json build.fileAssociations 的 name 字段一致，
// 也与安装器生成的 FILECLASS 完全一致。
const REG_HKCU_CLASSES = 'HKCU\\Software\\Classes';
const USER_CHOICE_TEMPLATE = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.{ext}\\UserChoice';
const REG_EXE = path.join(
  process.env.SystemRoot || process.env.windir || 'C:\\Windows',
  'System32',
  'reg.exe'
);

const isSupported = () => process.platform === 'win32' && !process.windowsStore;

/**
 * 返回需要管理的扩展名定义。
 * @returns {{ext: string, progId: string, description: string}[]}
 */
const getDefinitions = () => MANAGED_EXTENSIONS.map((definition) => ({...definition}));

/**
 * 执行 reg.exe。查询类调用在键/值不存在时（退出码非 0）视为 null 而不是错误。
 * @param {string[]} args
 * @param {boolean} [allowMissing] 键或值不存在时返回 null
 * @returns {Promise<string|null>} stdout
 */
const runReg = (args, allowMissing) => new Promise((resolve, reject) => {
  execFile(REG_EXE, args, (error, stdout, stderr) => {
    if (error) {
      if (allowMissing) {
        resolve(null);
      } else {
        reject(new Error(String(stderr || error.message).trim()));
      }
      return;
    }
    resolve(stdout);
  });
});

/**
 * 读取注册表字符串值（REG_SZ）。键或值不存在时返回 null。
 * reg.exe 的输出格式与系统语言无关的部分是类型名 REG_SZ，据此解析。
 * @param {string} keyPath
 * @param {string|null} valueName null 表示读取默认值
 */
const readRegString = async (keyPath, valueName) => {
  const args = ['query', keyPath];
  if (valueName === null) {
    args.push('/ve');
  } else {
    args.push('/v', valueName);
  }
  const stdout = await runReg(args, true);
  if (stdout === null) return null;
  for (const line of stdout.split(/\r?\n/)) {
    const typeIndex = line.indexOf('REG_SZ');
    if (typeIndex !== -1) {
      return line.slice(typeIndex + 'REG_SZ'.length).trim();
    }
  }
  return null;
};

/**
 * 读取当前实际生效的扩展名 ProgID：优先查 HKCR 合并视图（同时覆盖
 * 按用户安装写入的 HKCU 与按机器安装写入的 HKLM）。
 */
const getEffectiveProgId = async (ext) => {
  const effective = await readRegString(`HKCR\\.${ext}`, null);
  if (effective !== null) return effective;
  const perUser = await readRegString(`${REG_HKCU_CLASSES}\\.${ext}`, null);
  if (perUser !== null) return perUser;
  return readRegString(`HKLM\\Software\\Classes\\.${ext}`, null);
};

/**
 * 读取用户在系统中手动指定的默认程序（“打开方式”→“始终”）。
 * 该键受系统保护无法写入，但可以删除以恢复由 ProgID 默认值决定的行为。
 */
const getUserChoiceProgId = (ext) =>
  readRegString(USER_CHOICE_TEMPLATE.replace('{ext}', ext), 'ProgId');

const removeUserChoice = (ext) =>
  runReg(
    ['delete', USER_CHOICE_TEMPLATE.replace('{ext}', ext), '/f'],
    true
  );

/**
 * 当前是否由 NeoWarp 处理该扩展名：生效 ProgID 匹配、ProgID 的打开命令
 * 仍然存在，且用户没有在系统里为它指定其他程序。
 * 检查打开命令是为了识别「扩展名默认值指向一个已被删除的 ProgID」这种
 * 残留状态（例如旧版卸载/升级后留下的 .js 关联）。
 * @param {{ext: string, progId: string}} definition
 * @returns {Promise<boolean>}
 */
const isAssociated = async (definition) => {
  const effectiveProgId = await getEffectiveProgId(definition.ext);
  if (effectiveProgId !== definition.progId) return false;
  const command = await readRegString(`HKCR\\${definition.progId}\\shell\\open\\command`, null);
  if (!command) return false;
  const userChoice = await getUserChoiceProgId(definition.ext);
  if (userChoice && userChoice !== definition.progId) return false;
  return true;
};

/**
 * 写入关联，键布局与安装器一致。
 * @param {{ext: string, progId: string, description: string}} definition
 */
const enableAssociation = async (definition) => {
  const exe = process.execPath;
  const commandText = `Open with ${APP_NAME}`;
  const command = `"${exe}" "%1"`;
  const icon = `"${exe},0"`;
  const extKey = `${REG_HKCU_CLASSES}\\.${definition.ext}`;
  const progIdKey = `${REG_HKCU_CLASSES}\\${definition.progId}`;
  await runReg(['add', extKey, '/ve', '/d', definition.progId, '/f']);
  await runReg(['add', `${extKey}\\OpenWithProgids`, '/v', definition.progId, '/t', 'REG_NONE', '/d', '', '/f']);
  await runReg(['add', progIdKey, '/ve', '/d', definition.description, '/f']);
  await runReg(['add', `${progIdKey}\\DefaultIcon`, '/ve', '/d', icon, '/f']);
  await runReg(['add', `${progIdKey}\\shell`, '/ve', '/d', 'open', '/f']);
  await runReg(['add', `${progIdKey}\\shell\\open`, '/ve', '/d', commandText, '/f']);
  await runReg(['add', `${progIdKey}\\shell\\open\\command`, '/ve', '/d', command, '/f']);
  // 用户曾在系统中指定过其他程序时，UserChoice 优先于 ProgID 默认值，
  // 删除它让刚写入的关联立即生效
  const userChoice = await getUserChoiceProgId(definition.ext);
  if (userChoice && userChoice !== definition.progId) {
    await removeUserChoice(definition.ext);
  }
};

/**
 * 移除关联。只清理属于 NeoWarp 的键，不碰其他程序写入的关联；
 * 按机器安装（关联在 HKLM）时删除按用户键后会回落到 HKLM，
 * 因此写入空的按用户默认值将其屏蔽。
 * @param {{ext: string, progId: string}} definition
 */
const disableAssociation = async (definition) => {
  const extKey = `${REG_HKCU_CLASSES}\\.${definition.ext}`;
  const progIdKey = `${REG_HKCU_CLASSES}\\${definition.progId}`;
  await runReg(['delete', progIdKey, '/f'], true);
  await runReg(['delete', `${extKey}\\OpenWithProgids`, '/v', definition.progId, '/f'], true);
  const perUserProgId = await readRegString(extKey, null);
  if (perUserProgId === definition.progId) {
    await runReg(['delete', extKey, '/ve', '/f'], true);
  }
  const effectiveProgId = await getEffectiveProgId(definition.ext);
  if (effectiveProgId === definition.progId) {
    await runReg(['add', extKey, '/ve', '/d', '', '/f'], true);
  }
  // UserChoice 指向已被删除的 ProgID 时会悬空，删除它让系统重新询问
  const userChoice = await getUserChoiceProgId(definition.ext);
  if (userChoice === definition.progId) {
    await removeUserChoice(definition.ext);
  }
};

/**
 * 查询所有受管扩展名的关联状态。
 * @returns {Promise<{ext: string, associated: boolean}[]>}
 */
const getAssociations = async () => {
  const definitions = getDefinitions();
  return Promise.all(definitions.map(async (definition) => ({
    ext: definition.ext,
    associated: await isAssociated(definition)
  })));
};

/**
 * 启用或禁用一个扩展名的关联。
 * @param {string} ext
 * @param {boolean} enabled
 * @returns {Promise<{ext: string, associated: boolean}[]>} 修改后的全部状态
 */
const setAssociation = async (ext, enabled) => {
  const definition = getDefinitions().find((item) => item.ext === ext);
  if (!definition) {
    throw new Error(`Unknown extension: ${ext}`);
  }
  if (enabled) {
    await enableAssociation(definition);
  } else {
    await disableAssociation(definition);
  }
  return getAssociations();
};

module.exports = {
  isSupported,
  getAssociations,
  setAssociation
};
