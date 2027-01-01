import fs from 'node:fs';
import path from 'node:path';
import type {
  DeployedFileRecord,
  GameConfig,
  InstalledMod,
  ModDiagnosticIssue,
  ModDiagnosticMap,
} from '../../shared/types';

/**
 * 每个已安装 Mod 的本地风险提示（显示在「已安装 Mod」列表与详情面板）。
 *
 * 与启动体检里的全局检查使用同一套判定规则，但把结果按 modId 归组：
 * - 0 字节部署文件；
 * - 《巫师3》专项：mods 根目录散落文件、缺少 content/ 目录、.bundle 不在 content/ 下、
 *   包含 .ws 脚本需要 Script Merger 合并、文件夹命名不规范。
 */
export type WitcherEdition = 'nextgen' | 'classic' | 'unknown';

/** 识别《巫师3》是重制版（Next-Gen 4.x，bin/x64_dx12）还是经典版（1.32，bin/x64） */
export function detectWitcherEdition(game: GameConfig): WitcherEdition {
  if (!game.installPath || !fs.existsSync(game.installPath)) return 'unknown';
  if (
    fs.existsSync(path.join(game.installPath, 'bin', 'x64_dx12')) ||
    fs.existsSync(path.join(game.installPath, 'bin', 'x64_dx12', 'witcher3.exe'))
  ) {
    return 'nextgen';
  }
  if (fs.existsSync(path.join(game.installPath, 'bin', 'x64', 'witcher3.exe'))) return 'classic';
  return 'unknown';
}

interface GameScriptIndex {
  identifiers: Set<string>;
  baseLines: Map<string, Set<string>>;
  builtAt: number;
}

const gameScriptIndexCache = new Map<string, GameScriptIndex>();
const GAME_SCRIPT_INDEX_TTL_MS = 10 * 60 * 1000;

/** 读取当前游戏自带的脚本源码（Next-Gen 版随游戏附带 loose .ws），建立标识符集合与按路径的行集合索引 */
function getGameScriptIndex(installPath: string): GameScriptIndex | null {
  const scriptsRoot = path.join(installPath, 'content', 'content0', 'scripts');
  if (!fs.existsSync(scriptsRoot)) return null;
  const cached = gameScriptIndexCache.get(scriptsRoot);
  if (cached && Date.now() - cached.builtAt < GAME_SCRIPT_INDEX_TTL_MS) return cached;

  const identifiers = new Set<string>();
  const baseLines = new Map<string, Set<string>>();
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
        continue;
      }
      if (!entry.name.toLowerCase().endsWith('.ws')) continue;
      let text = '';
      try {
        text = fs.readFileSync(abs, 'utf-8');
      } catch {
        continue;
      }
      for (const m of text.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) identifiers.add(m[0]);
      const rel = path.relative(scriptsRoot, abs).split(path.sep).join('/').toLowerCase();
      const lines = new Set<string>();
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) lines.add(trimmed);
      }
      baseLines.set(rel, lines);
    }
  };
  walk(scriptsRoot);

  const index: GameScriptIndex = { identifiers, baseLines, builtAt: Date.now() };
  gameScriptIndexCache.set(scriptsRoot, index);
  return index;
}

const SCRIPT_KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'return', 'new', 'delete', 'super', 'this',
  'sizeof', 'true', 'false', 'null', 'none', 'else', 'case', 'default', 'break', 'continue',
]);

/**
 * Mod 与当前游戏版本的适配检查（主要针对《巫师3》）：
 * 1) 名称/简介带 CLASSIC / 1.3x 的 Mod 装到重制版（或反之）→ 直接判定不匹配；
 * 2) 脚本调用了当前游戏脚本里不存在的函数 → 大概率是旧版脚本；
 * 3) 覆盖游戏原生脚本的 .ws 与当前游戏同名脚本差异过大 → 可能基于旧版脚本修改。
 */
function checkModCompatibility(
  mod: InstalledMod,
  filesDir: string | null,
  edition: WitcherEdition,
  index: GameScriptIndex | null
): ModDiagnosticIssue[] {
  const issues: ModDiagnosticIssue[] = [];
  const label = [mod.name, mod.fullName, mod.description].filter(Boolean).join(' ');
  const saysClassic = /\bclassic\b|1\.3[0-2]/i.test(label);
  const saysNextGen = /next[\s-]?gen|重制版|次世代|4\.0[0-9]/i.test(label);

  if (edition === 'nextgen' && saysClassic && !saysNextGen) {
    issues.push({
      id: 'compat-classic-on-nextgen',
      severity: 'fail',
      title: '标注为 CLASSIC（旧版 1.32）的 Mod，与当前重制版游戏不匹配',
      detail:
        '当前游戏是重制版（Next-Gen 4.x），该 Mod 标注为 CLASSIC 版，旧版脚本/资源在重制版上通常会在加载存档时闪退。',
      recommendation: '换用该 Mod 的 Next-Gen / 重制版适配版，或禁用此 Mod。',
    });
  } else if (edition === 'classic' && saysNextGen && !saysClassic) {
    issues.push({
      id: 'compat-nextgen-on-classic',
      severity: 'warn',
      title: '标注为 Next-Gen / 重制版的 Mod，当前游戏是经典版（1.32）',
      detail: '当前游戏未检测到 bin/x64_dx12（经典版结构），该 Mod 标注为 Next-Gen / 重制版适配。',
      recommendation: '换用经典版（CLASSIC）的 Mod 文件，或确认游戏已升级到重制版。',
    });
  }

  if (!filesDir || !index) return issues;

  const scriptFiles = (mod.files || []).filter((f) => f.toLowerCase().endsWith('.ws'));
  if (scriptFiles.length === 0) return issues;

  const defined = new Set<string>();
  const contents: Array<{ rel: string; text: string }> = [];
  for (const rel of scriptFiles) {
    const abs = path.join(filesDir, ...rel.split(/[\\/]/));
    let text = '';
    try {
      if (!fs.existsSync(abs)) continue;
      text = fs.readFileSync(abs, 'utf-8');
    } catch {
      continue;
    }
    contents.push({ rel, text });
    for (const m of text.matchAll(/\b(?:function|event)\s+([A-Za-z_][A-Za-z0-9_]*)/g)) defined.add(m[1]);
    for (const m of text.matchAll(/\bclass\s+([A-Za-z_][A-Za-z0-9_]*)/g)) defined.add(m[1]);
  }
  if (contents.length === 0) return issues;

  const missing = new Set<string>();
  for (const { text } of contents) {
    for (const m of text.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) {
      const name = m[1];
      if (SCRIPT_KEYWORDS.has(name) || defined.has(name)) continue;
      if (!index.identifiers.has(name)) missing.add(name);
    }
  }
  if (missing.size > 0) {
    issues.push({
      id: 'compat-missing-symbols',
      severity: 'warn',
      title: `脚本引用了当前游戏版本里不存在的 ${missing.size} 个函数`,
      detail: Array.from(missing).slice(0, 8).join('、') + (missing.size > 8 ? ' 等' : ''),
      recommendation: '该脚本可能按旧版游戏编写，建议换用适配当前版本的版本，或不要启用它的脚本。',
    });
  }

  for (const { rel, text } of contents) {
    const match = rel.replace(/\\/g, '/').match(/content\/scripts\/(.+)$/i);
    if (!match) continue;
    const baseLines = index.baseLines.get(match[1].toLowerCase());
    if (!baseLines || baseLines.size === 0) continue;
    const modLines = new Set<string>();
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) modLines.add(trimmed);
    }
    if (modLines.size < 40) continue;
    let common = 0;
    for (const line of modLines) if (baseLines.has(line)) common += 1;
    const ratio = common / modLines.size;
    if (ratio < 0.5) {
      issues.push({
        id: 'compat-script-outdated',
        severity: 'warn',
        title: `${path.basename(rel)} 与当前游戏版本脚本差异很大（仅 ${Math.round(ratio * 100)}% 行一致）`,
        detail: rel,
        recommendation:
          '这个脚本很可能是按旧版游戏脚本修改的，直接覆盖到新版游戏容易在加载时闪退；建议换用适配当前版本的版本。',
      });
    }
  }

  return issues;
}

export function computeModDiagnostics(
  game: GameConfig,
  mods: InstalledMod[],
  deployed: DeployedFileRecord[],
  getStagingFilesDir?: (modId: string) => string | null
): ModDiagnosticMap {
  const map: ModDiagnosticMap = {};
  const push = (modId: string, issue: ModDiagnosticIssue): void => {
    if (!modId) return;
    (map[modId] ??= []).push(issue);
  };

  const isWitcher =
    /witcher|巫师/i.test(game.name) ||
    /thewitcher3/i.test(game.installPath || '') ||
    (game.nexusDomain || '').toLowerCase() === 'thewitcher3';

  // 0) 游戏版本适配检查（按 Mod 归组，不要求已部署）
  if (isWitcher) {
    const edition = detectWitcherEdition(game);
    const index = game.installPath ? getGameScriptIndex(game.installPath) : null;
    for (const mod of mods) {
      const filesDir = getStagingFilesDir ? getStagingFilesDir(mod.id) : null;
      for (const issue of checkModCompatibility(mod, filesDir, edition, index)) {
        push(mod.id, issue);
      }
    }
  }

  if (!game.installPath || !fs.existsSync(game.installPath) || deployed.length === 0) return map;

  const relOf = (rec: DeployedFileRecord): string => rec.relativePath.replace(/\\/g, '/');

  // 1) 0 字节部署文件
  for (const rec of deployed) {
    try {
      const st = fs.statSync(path.join(game.installPath, rec.relativePath));
      if (st.isFile() && st.size === 0) {
        push(rec.modId, {
          id: 'zero-byte-file',
          severity: 'fail',
          title: '部署文件为 0 字节',
          detail: rec.relativePath,
          recommendation: '重新部署或重新导入该 Mod；0 字节文件会导致游戏加载资源时闪退。',
        });
      }
    } catch {
      // 文件缺失由体检里的「已部署文件丢失」统一提示
    }
  }

  if (!isWitcher) return map;

  interface FolderStat {
    folder: string;
    files: number;
    contentFiles: number;
    scriptFiles: number;
    bundlesOutsideContent: number;
  }
  const perMod = new Map<string, { folders: Map<string, FolderStat>; loose: string[] }>();

  for (const rec of deployed) {
    const rel = relOf(rec);
    if (!rel.toLowerCase().startsWith('mods/')) continue;
    const rest = rel.slice('mods/'.length);
    const segments = rest.split('/');
    const entry = perMod.get(rec.modId) ?? { folders: new Map<string, FolderStat>(), loose: [] };
    perMod.set(rec.modId, entry);
    if (segments.length < 2) {
      entry.loose.push(rel);
      continue;
    }
    const folder = segments[0];
    const sub = segments.slice(1).join('/');
    const stat = entry.folders.get(folder) ?? {
      folder,
      files: 0,
      contentFiles: 0,
      scriptFiles: 0,
      bundlesOutsideContent: 0,
    };
    stat.files += 1;
    if (/^content\//i.test(sub)) stat.contentFiles += 1;
    if (/\.ws$/i.test(sub)) stat.scriptFiles += 1;
    if (/\.bundle$/i.test(sub) && !/^content\//i.test(sub)) stat.bundlesOutsideContent += 1;
    entry.folders.set(folder, stat);
  }

  // 全局：有多少个 Mod 含 .ws 脚本（≥2 时每个都按 fail 提示）
  let scriptModCount = 0;
  for (const entry of perMod.values()) {
    if (Array.from(entry.folders.values()).some((f) => f.scriptFiles > 0)) scriptModCount += 1;
  }

  for (const [modId, entry] of perMod.entries()) {
    if (entry.loose.length > 0) {
      push(modId, {
        id: 'loose-files-in-mods-root',
        severity: 'warn',
        title: `mods 根目录有 ${entry.loose.length} 个散落文件`,
        detail: entry.loose.slice(0, 3).join('、') + (entry.loose.length > 3 ? ' 等' : ''),
        recommendation:
          '《巫师3》只识别 mods/<Mod名>/content 结构，散落文件建议删除或移入对应 Mod 文件夹。',
      });
    }
    for (const stat of entry.folders.values()) {
      if (stat.files > 0 && stat.contentFiles === 0) {
        push(modId, {
          id: 'missing-content-dir',
          severity: 'warn',
          title: `mods/${stat.folder} 下没有 content/ 目录`,
          detail: `已部署 ${stat.files} 个文件，但都不在 content/ 下。`,
          recommendation:
            '《巫师3》Mod 必须是 mods/<Mod名>/content/... 结构，否则可能不被识别或读取阶段崩溃。',
        });
      }
      if (stat.bundlesOutsideContent > 0) {
        push(modId, {
          id: 'bundle-outside-content',
          severity: 'fail',
          title: `.bundle 资源包不在 content/ 目录下（${stat.bundlesOutsideContent} 个）`,
          detail: `mods/${stat.folder}`,
          recommendation: '把 content/ 整体放到 Mod 文件夹下；位置放错会在加载资源包时直接闪退。',
        });
      }
      // 只有 2 个及以上脚本 Mod 并存时才需要 Script Merger；单个脚本 Mod 不报此提示（是否过旧由适配检查判断）
      if (stat.scriptFiles > 0 && scriptModCount >= 2) {
        push(modId, {
          id: 'scripts-need-merge',
          severity: 'fail',
          title: `包含 ${stat.scriptFiles} 个 .ws 脚本，需要 Script Merger 合并`,
          detail: `mods/${stat.folder}/content/scripts（当前共有 ${scriptModCount} 个脚本 Mod，直接叠放几乎必崩）`,
          recommendation: '脚本类 Mod 必须用 Script Merger 合并冲突脚本，否则读取存档时会闪退。',
        });
      }
      if (!/^mod[a-z0-9_\-]+$/i.test(stat.folder)) {
        push(modId, {
          id: 'bad-mod-folder-name',
          severity: 'warn',
          title: `Mod 文件夹命名不符合规范：${stat.folder}`,
          detail: '《巫师3》只稳定加载 mod 开头的纯英文/数字文件夹。',
          recommendation: '把文件夹重命名为 mod 开头的英文名（如 modBikiniWardrobe）。',
        });
      }
    }
  }

  // mods 参数保留用于后续按 Mod 元数据补充检查
  void mods;
  return map;
}
