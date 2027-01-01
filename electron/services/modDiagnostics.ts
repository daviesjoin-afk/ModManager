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
export function computeModDiagnostics(
  game: GameConfig,
  mods: InstalledMod[],
  deployed: DeployedFileRecord[]
): ModDiagnosticMap {
  const map: ModDiagnosticMap = {};
  if (!game.installPath || !fs.existsSync(game.installPath) || deployed.length === 0) return map;

  const push = (modId: string, issue: ModDiagnosticIssue): void => {
    if (!modId) return;
    (map[modId] ??= []).push(issue);
  };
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

  const isWitcher =
    /witcher|巫师/i.test(game.name) ||
    /thewitcher3/i.test(game.installPath) ||
    (game.nexusDomain || '').toLowerCase() === 'thewitcher3';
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
      if (stat.scriptFiles > 0) {
        push(modId, {
          id: 'scripts-need-merge',
          severity: scriptModCount >= 2 ? 'fail' : 'warn',
          title: `包含 ${stat.scriptFiles} 个 .ws 脚本，需要 Script Merger 合并`,
          detail: `mods/${stat.folder}/content/scripts${
            scriptModCount >= 2 ? `（当前共有 ${scriptModCount} 个脚本 Mod，直接叠放几乎必崩）` : ''
          }`,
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
