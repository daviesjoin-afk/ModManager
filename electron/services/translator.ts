import fs from 'node:fs';
import path from 'node:path';
import { smartFetch } from './httpClient';

const MAX_CACHE_ENTRIES = 5000;
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0';

function hasMostlyChinese(text: string): boolean {
  const cleaned = text.replace(/[\s\d\p{P}\p{S}]/gu, '');
  if (!cleaned) return true;
  const cjk = (cleaned.match(/[\u4e00-\u9fff]/g) ?? []).length;
  return cjk / cleaned.length >= 0.35;
}

export function cleanModTextForTranslation(raw: string): string {
  return raw
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/\[(?:\/?(?:b|i|u|s|size|color|font|center|left|right|url|img|quote|code|list|spoiler|\*)[^\]]*)\]/gi, '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export class TranslatorService {
  private cachePath: string;
  private cache = new Map<string, string>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  /** 各翻译源连续失败次数与冷却截止时间（毫秒时间戳），失败的源短时间内不再参与竞速 */
  private providerFailures: Record<string, number> = {};
  private providerCooldownUntil: Record<string, number> = {};
  /** 微软 Edge 翻译免费令牌（约 10 分钟有效） */
  private edgeToken: { token: string; expiresAt: number } | null = null;

  constructor(userDataDir: string) {
    this.cachePath = path.join(userDataDir, 'translation-cache.json');
    this.loadCache();
  }

  private loadCache(): void {
    try {
      if (!fs.existsSync(this.cachePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.cachePath, 'utf-8')) as Record<string, string>;
      if (raw && typeof raw === 'object') {
        for (const [k, v] of Object.entries(raw)) {
          if (typeof v === 'string' && v) this.cache.set(k, v);
        }
      }
    } catch {
      // ignore corrupt cache
    }
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      try {
        while (this.cache.size > MAX_CACHE_ENTRIES) {
          const oldestKey = this.cache.keys().next().value;
          if (!oldestKey) break;
          this.cache.delete(oldestKey);
        }
        fs.mkdirSync(path.dirname(this.cachePath), { recursive: true });
        fs.writeFileSync(
          this.cachePath,
          JSON.stringify(Object.fromEntries(this.cache.entries())),
          'utf-8'
        );
      } catch {
        // non-fatal
      }
    }, 600);
  }

  private async translateBatchGoogle(
    texts: string[],
    targetLang: string,
    signal?: AbortSignal
  ): Promise<string[] | null> {
    if (texts.length === 0) return [];
    const body = new URLSearchParams();
    for (const t of texts) body.append('q', t);

    const res = await smartFetch(
      `https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=auto&tl=${encodeURIComponent(targetLang)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        },
        body: body.toString(),
        timeoutMs: 7000,
        signal,
      }
    );

    if (!res.ok) return null;
    const json = (await res.json()) as unknown;
    if (!Array.isArray(json)) return null;

    // Single input sometimes returns [["translated", "en"]] or ["translated"]
    if (texts.length === 1 && typeof json[0] === 'string') {
      return [json[0]];
    }

    const out: string[] = [];
    for (let i = 0; i < texts.length; i++) {
      const entry = json[i];
      if (typeof entry === 'string') {
        out.push(entry);
      } else if (Array.isArray(entry) && typeof entry[0] === 'string') {
        out.push(entry[0]);
      } else {
        out.push(texts[i]);
      }
    }
    return out;
  }

  private markProviderFailure(name: string): void {
    const fails = (this.providerFailures[name] ?? 0) + 1;
    this.providerFailures[name] = fails;
    if (fails >= 2) {
      this.providerCooldownUntil[name] = Date.now() + 3 * 60 * 1000;
    }
  }

  private markProviderSuccess(name: string): void {
    this.providerFailures[name] = 0;
    this.providerCooldownUntil[name] = 0;
  }

  /** 微软 Edge 浏览器自带的免费翻译令牌（约 10 分钟有效，无需任何 Key） */
  private async getEdgeTranslateToken(signal?: AbortSignal): Promise<string | null> {
    if (this.edgeToken && this.edgeToken.expiresAt > Date.now() + 30_000) {
      return this.edgeToken.token;
    }
    const res = await smartFetch('https://edge.microsoft.com/translate/auth', {
      headers: { 'User-Agent': BROWSER_UA },
      timeoutMs: 5000,
      signal,
    });
    if (!res.ok) return null;
    const token = (await res.text()).trim();
    if (!token.startsWith('ey')) return null;
    let expiresAt = Date.now() + 8 * 60 * 1000;
    try {
      const payload = JSON.parse(
        Buffer.from(token.split('.')[1], 'base64url').toString('utf-8')
      ) as { exp?: number };
      if (payload.exp) expiresAt = payload.exp * 1000;
    } catch {
      // ignore malformed JWT payload, keep default expiry
    }
    this.edgeToken = { token, expiresAt };
    return token;
  }

  private async translateBatchEdge(
    texts: string[],
    targetLang: string,
    signal?: AbortSignal
  ): Promise<string[] | null> {
    if (texts.length === 0) return [];
    const token = await this.getEdgeTranslateToken(signal);
    if (!token) return null;
    const to = targetLang === 'zh-CN' ? 'zh-Hans' : 'en';
    const res = await smartFetch(
      `https://api-edge.cognitive.microsofttranslator.com/translate?api-version=3.0&to=${to}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'User-Agent': BROWSER_UA,
        },
        body: JSON.stringify(texts.map((t) => ({ Text: t }))),
        timeoutMs: 6000,
        signal,
      }
    );
    if (!res.ok) return null;
    const json = (await res.json()) as Array<{ translations?: Array<{ text?: string }> }>;
    if (!Array.isArray(json) || json.length !== texts.length) return null;
    return json.map((item, i) => item?.translations?.[0]?.text?.trim() || texts[i]);
  }

  /** 腾讯 TranSmart 交互翻译（国内直连、免费、批量） */
  private async translateBatchTransmart(
    texts: string[],
    targetLang: string,
    signal?: AbortSignal
  ): Promise<string[] | null> {
    if (texts.length === 0) return [];
    const res = await smartFetch('https://transmart.qq.com/api/imt', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Referer: 'https://transmart.qq.com/zh-CN/index',
        Origin: 'https://transmart.qq.com',
        'User-Agent': BROWSER_UA,
      },
      body: JSON.stringify({
        header: { fn: 'auto_translation', client_key: 'browser-chrome-131.0' },
        type: 'plain',
        model_category: 'normal',
        source: { lang: 'auto', text_list: texts },
        target: { lang: targetLang === 'zh-CN' ? 'zh-CN' : 'en' },
      }),
      timeoutMs: 6000,
      signal,
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { auto_translation?: unknown };
    if (!Array.isArray(json.auto_translation) || json.auto_translation.length !== texts.length) {
      return null;
    }
    return (json.auto_translation as unknown[]).map((t, i) =>
      typeof t === 'string' && t.trim() ? t.trim() : texts[i]
    );
  }

  /**
   * 多个免费翻译源并发竞速：谁先返回合法结果就用谁，其余请求立即中止。
   * 连续失败的源冷却 3 分钟，避免每个批次都白等超时。
   */
  private async translateBatchFast(texts: string[], targetLang: string): Promise<string[] | null> {
    const providers: Array<{ name: string; run: (signal: AbortSignal) => Promise<string[] | null> }> = [
      { name: 'google', run: (s) => this.translateBatchGoogle(texts, targetLang, s) },
      { name: 'edge', run: (s) => this.translateBatchEdge(texts, targetLang, s) },
      { name: 'transmart', run: (s) => this.translateBatchTransmart(texts, targetLang, s) },
    ];
    const now = Date.now();
    const active = providers.filter((p) => (this.providerCooldownUntil[p.name] ?? 0) <= now);
    if (active.length === 0) return null;

    const controllers = active.map(() => new AbortController());
    const attempts = active.map((p, idx) =>
      p
        .run(controllers[idx].signal)
        .then((res) => {
          if (
            !res ||
            res.length !== texts.length ||
            res.some((t) => typeof t !== 'string' || !t.trim())
          ) {
            throw new Error(`${p.name}: invalid result`);
          }
          this.markProviderSuccess(p.name);
          return { texts: res, idx };
        })
        .catch((err) => {
          this.markProviderFailure(p.name);
          throw err;
        })
    );

    try {
      const winner = await Promise.any(attempts);
      controllers.forEach((c, i) => {
        if (i !== winner.idx) c.abort();
      });
      return winner.texts;
    } catch {
      return null;
    }
  }

  private async translateSingleMyMemory(
    text: string,
    langPair: string,
    signal?: AbortSignal
  ): Promise<string | null> {
    try {
      const res = await smartFetch(
        `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text.slice(0, 480))}&langpair=${encodeURIComponent(langPair)}`,
        {
          headers: { 'User-Agent': 'Star_Modmanager/1.0.0' },
          timeoutMs: 6000,
          signal,
        }
      );
      if (!res.ok) return null;
      const json = (await res.json()) as {
        responseStatus?: number;
        responseData?: { translatedText?: string };
      };
      const translated = json.responseData?.translatedText?.trim();
      if (json.responseStatus === 200 && translated && !/MYMEMORY WARNING/i.test(translated)) {
        return translated;
      }
    } catch {
      // non-fatal
    }
    return null;
  }

  async translateTexts(
    inputs: string[],
    targetLang: 'zh-CN' | 'en' = 'zh-CN'
  ): Promise<Record<string, string>> {
    const result: Record<string, string> = {};
    const toFetch: Array<{ original: string; cleaned: string; cacheKey: string }> = [];
    const seenPending = new Set<string>();

    for (const raw of inputs) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      if (!trimmed) continue;

      const cleaned = cleanModTextForTranslation(trimmed).slice(0, 1800);
      if (!cleaned) {
        result[raw] = raw;
        continue;
      }

      // Skip already-localized strings cleanly
      if (targetLang === 'zh-CN' && hasMostlyChinese(cleaned)) {
        result[raw] = cleaned;
        continue;
      }
      if (targetLang === 'en' && !/[\u4e00-\u9fff]/.test(cleaned)) {
        result[raw] = cleaned;
        continue;
      }

      const cacheKey = `${targetLang}::${cleaned}`;
      const cached = this.cache.get(cacheKey);
      if (cached) {
        result[raw] = cached;
        continue;
      }

      if (!seenPending.has(cacheKey)) {
        seenPending.add(cacheKey);
        toFetch.push({ original: raw, cleaned, cacheKey });
      }
    }

    if (toFetch.length === 0) return result;

    // Group into larger batches (max 24 items or ~4500 chars per POST request)
    const batches: Array<typeof toFetch> = [];
    let currentBatch: typeof toFetch = [];
    let currentChars = 0;

    for (const item of toFetch) {
      if (
        currentBatch.length >= 24 ||
        (currentBatch.length > 0 && currentChars + item.cleaned.length > 4500)
      ) {
        batches.push(currentBatch);
        currentBatch = [];
        currentChars = 0;
      }
      currentBatch.push(item);
      currentChars += item.cleaned.length;
    }
    if (currentBatch.length > 0) batches.push(currentBatch);

    // Execute up to 4 batches in parallel for snappy UI updates
    const langPair = targetLang === 'zh-CN' ? 'en|zh-CN' : 'zh-CN|en';
    const processBatch = async (batch: typeof toFetch) => {
      let translatedList: string[] | null = null;
      try {
        translatedList = await this.translateBatchFast(
          batch.map((b) => b.cleaned),
          targetLang
        );
      } catch {
        translatedList = null;
      }

      if (translatedList && translatedList.length === batch.length) {
        for (let i = 0; i < batch.length; i++) {
          const t = translatedList[i]?.trim();
          if (t) {
            this.cache.set(batch[i].cacheKey, t);
            result[batch[i].original] = t;
          }
        }
        this.scheduleSave();
        return;
      }

      // Last resort: MyMemory（并发 4 路，尽量缩短等待）
      const items = batch.slice(0, 12);
      const fallbacks: Array<string | null> = new Array(items.length).fill(null);
      let cursor = 0;
      const workers = Array.from({ length: Math.min(4, items.length) }, async () => {
        while (cursor < items.length) {
          const idx = cursor++;
          const item = items[idx];
          try {
            fallbacks[idx] = await this.translateSingleMyMemory(item.cleaned, langPair);
          } catch {
            fallbacks[idx] = null;
          }
        }
      });
      await Promise.all(workers);
      for (let i = 0; i < items.length; i++) {
        const fb = fallbacks[i];
        if (fb) {
          this.cache.set(items[i].cacheKey, fb);
          result[items[i].original] = fb;
        }
      }
      this.scheduleSave();
    };

    for (let i = 0; i < batches.length; i += 4) {
      await Promise.all(batches.slice(i, i + 4).map(processBatch));
    }

    // Fill any duplicate inputs sharing the same cleaned text
    for (const raw of inputs) {
      if (result[raw] || typeof raw !== 'string') continue;
      const cleaned = cleanModTextForTranslation(raw.trim()).slice(0, 1800);
      const cached = this.cache.get(`${targetLang}::${cleaned}`);
      if (cached) result[raw] = cached;
    }

    return result;
  }

  async translateQueryToEnglish(query: string): Promise<string> {
    const trimmed = query.trim();
    if (!trimmed || !/[\u4e00-\u9fff]/.test(trimmed)) return trimmed;
    const map = await this.translateTexts([trimmed], 'en');
    return (map[trimmed] || trimmed).replace(/[.。!！?？]+$/, '').trim();
  }
}
