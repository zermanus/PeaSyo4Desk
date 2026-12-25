import fs from "node:fs";
import type { DictionaryEntry, TranslationMatch } from "./types";

const QUOTE_MAP: Record<string, string> = {
  "’": "'",
  "‘": "'",
  "“": '"',
  "”": '"',
  "–": "-",
  "—": "-",
  "―": "-",
  "…": "...",
  "\u00a0": " ",
  "\u3000": " ",
};

const QUOTE_RE = /[’‘“”–—―…\u00a0\u3000]/g;
const RUBY_RE = /#\{([^、}]+)、[^}]+\}#/g;
const BRACE_RE = /#\{([^}]+)\}#/g;
const HTML_TAG_RE = /<[^<>]{1,200}>/g;
const WS_RE = /\s+/g;
const CJK_SPACE_RE = /(?<=[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff])\s+(?=[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff])/g;
const LOOSE_STRIP_RE = /[^a-z0-9\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]+/g;
const LATIN_WORD_RE = /[a-z0-9']{3,}/g;
const CJK_RUN_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]+/g;

export function normalizeText(raw: string): string {
  if (!raw) return "";
  let s = raw.normalize("NFKC");
  s = s.replace(QUOTE_RE, (ch) => QUOTE_MAP[ch] ?? ch);
  s = s.replace(RUBY_RE, "$1");
  s = s.replace(BRACE_RE, "$1");
  s = s.replace(HTML_TAG_RE, " ");
  s = s.replace(/\|/g, " ");
  s = s.toLowerCase();
  s = s.replace(WS_RE, " ").trim();
  s = s.replace(CJK_SPACE_RE, "");
  return s;
}

export function looseKey(norm: string): string {
  if (!norm) return "";
  return norm.replace(LOOSE_STRIP_RE, "");
}

function buildCharBigrams(s: string): Set<string> {
  const out = new Set<string>();
  if (s.length <= 2) {
    if (s.length > 0) out.add(s);
    return out;
  }
  for (let i = 0; i < s.length - 1; i++) {
    out.add(s.slice(i, i + 2));
  }
  return out;
}

function extractIndexTokens(norm: string, loose: string): string[] {
  const tokens = new Set<string>();
  const words = norm.match(LATIN_WORD_RE);
  if (words) {
    for (const w of words) {
      tokens.add(`w:${w}`);
      if (w.length >= 4) {
        for (let i = 0; i <= w.length - 3; i++) {
          tokens.add(`3:${w.slice(i, i + 3)}`);
        }
      }
    }
  }
  const cjkRuns = loose.match(CJK_RUN_RE);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      if (run.length === 1) {
        tokens.add(`c:${run}`);
      } else {
        for (let i = 0; i < run.length - 1; i++) {
          tokens.add(`b:${run.slice(i, i + 2)}`);
        }
      }
    }
  }
  if (tokens.size === 0 && loose.length >= 2) {
    for (let i = 0; i < loose.length - 1; i++) {
      tokens.add(`g:${loose.slice(i, i + 2)}`);
    }
  }
  return Array.from(tokens);
}

function diceSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let small = a;
  let large = b;
  if (a.size > b.size) {
    small = b;
    large = a;
  }
  let inter = 0;
  for (const item of small) {
    if (large.has(item)) inter += 1;
  }
  return (2 * inter) / (a.size + b.size);
}

function normalizedLevenshtein(a: string, b: string): number {
  const la = a.length;
  const lb = b.length;
  if (la === 0 && lb === 0) return 1;
  if (la === 0 || lb === 0) return 0;
  if (a === b) return 1;

  // Use two rolling rows for low memory overhead.
  const prev = new Int32Array(lb + 1);
  const curr = new Int32Array(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;

  for (let i = 1; i <= la; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      let val = prev[j] + 1;
      const ins = curr[j - 1] + 1;
      const sub = prev[j - 1] + cost;
      if (ins < val) val = ins;
      if (sub < val) val = sub;
      curr[j] = val;
    }
    prev.set(curr);
  }
  return 1 - prev[lb] / Math.max(la, lb);
}

/**
 * RFC-4180 CSV parser supporting quoted fields, escaped quotes, embedded newlines, and UTF-8 BOM.
 */
export function parseCsv(content: string): string[][] {
  const text = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < text.length && text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (ch === "\r") {
      if (i + 1 < text.length && text[i + 1] === "\n") {
        i += 1;
      }
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows;
}

interface RecentContextItem {
  section: string;
  group: string;
  record: number;
  timestamp: number;
}

const CONTEXT_TTL_MS = 60_000;
const MAX_CONTEXT_HISTORY = 3;
const MAX_CANDIDATES = 48;
const MAX_TOKEN_DF = 600;

export class DictionaryEngine {
  private entries: DictionaryEntry[] = [];
  private exactMap = new Map<string, number[]>();
  private looseMap = new Map<string, number[]>();
  private invertedIndex = new Map<string, number[]>();
  private recentContext: RecentContextItem[] = [];
  private loadTimeMs = 0;

  public get size(): number {
    return this.entries.length;
  }

  public get lastLoadTimeMs(): number {
    return this.loadTimeMs;
  }

  public clear(): void {
    this.entries = [];
    this.exactMap.clear();
    this.looseMap.clear();
    this.invertedIndex.clear();
    this.recentContext = [];
    this.loadTimeMs = 0;
  }

  public resetContext(): void {
    this.recentContext = [];
  }

  public loadCsvFiles(filePaths: string[]): { entryCount: number; loadTimeMs: number } {
    const started = performance.now();
    this.clear();

    for (const filePath of filePaths) {
      if (!fs.existsSync(filePath)) continue;
      const raw = fs.readFileSync(filePath, "utf8");
      this.ingestCsvText(raw, filePath);
    }

    this.loadTimeMs = Math.round(performance.now() - started);
    return { entryCount: this.entries.length, loadTimeMs: this.loadTimeMs };
  }

  public ingestCsvText(csvText: string, sourceTag = "csv"): number {
    const rows = parseCsv(csvText);
    if (rows.length === 0) return 0;

    let startRow = 0;
    let idCol = -1;
    let sectionCol = -1;
    let groupCol = -1;
    let recordCol = -1;
    let srcCol = -1;
    let zhCol = -1;

    const header = rows[0].map((c) => c.trim().toLowerCase());
    const findCol = (names: string[]) => header.findIndex((h) => names.includes(h));

    const foundSrc = findCol(["src", "source", "en", "english", "ja", "jp", "japanese", "original"]);
    const foundZh = findCol(["zh", "zh_cn", "zh-cn", "chs", "cn", "target", "translation", "chinese"]);

    if (foundSrc >= 0 && foundZh >= 0) {
      startRow = 1;
      srcCol = foundSrc;
      zhCol = foundZh;
      idCol = findCol(["id", "key"]);
      sectionCol = findCol(["section", "category", "type", "container"]);
      groupCol = findCol(["group", "grp", "scene"]);
      recordCol = findCol(["record", "rec", "index", "idx", "seq"]);
    } else if (rows[0].length >= 2) {
      // Headerless 2-column CSV: src,zh
      startRow = 0;
      srcCol = 0;
      zhCol = 1;
    } else {
      return 0;
    }

    let added = 0;
    for (let r = startRow; r < rows.length; r++) {
      const row = rows[r];
      if (!row || row.length <= Math.max(srcCol, zhCol)) continue;

      const src = (row[srcCol] || "").trim();
      const zh = (row[zhCol] || "").trim();
      if (!src || !zh) continue;

      const norm = normalizeText(src);
      const loose = looseKey(norm);
      if (!norm || loose.length < 1) continue;

      const id = idCol >= 0 && row[idCol] ? row[idCol].trim() : `${sourceTag}:${r}`;
      const section = sectionCol >= 0 && row[sectionCol] ? row[sectionCol].trim() : "";
      const group = groupCol >= 0 && row[groupCol] ? row[groupCol].trim() : "";
      const recordNum =
        recordCol >= 0 && row[recordCol] !== undefined ? Number.parseInt(row[recordCol], 10) : -1;
      const record = Number.isFinite(recordNum) ? recordNum : -1;

      const idx = this.entries.length;
      const entry: DictionaryEntry = {
        id,
        section,
        group,
        record,
        src,
        zh,
        norm,
        loose,
        bigrams: buildCharBigrams(loose),
      };
      this.entries.push(entry);

      let exactList = this.exactMap.get(norm);
      if (!exactList) {
        exactList = [];
        this.exactMap.set(norm, exactList);
      }
      exactList.push(idx);

      if (loose) {
        let looseList = this.looseMap.get(loose);
        if (!looseList) {
          looseList = [];
          this.looseMap.set(loose, looseList);
        }
        looseList.push(idx);
      }

      const tokens = extractIndexTokens(norm, loose);
      for (const token of tokens) {
        let posting = this.invertedIndex.get(token);
        if (!posting) {
          posting = [];
          this.invertedIndex.set(token, posting);
        }
        posting.push(idx);
      }

      added += 1;
    }

    return added;
  }

  private getContextBonus(entry: DictionaryEntry, now: number): number {
    if (!entry.section || !entry.group || entry.record < 0) return 0;
    let best = 0;
    for (const ctx of this.recentContext) {
      if (now - ctx.timestamp > CONTEXT_TTL_MS) continue;
      if (ctx.section !== entry.section || ctx.group !== entry.group) continue;
      if (entry.record > ctx.record && entry.record <= ctx.record + 8) {
        if (0.06 > best) best = 0.06;
      } else if (Math.abs(entry.record - ctx.record) <= 15) {
        if (0.03 > best) best = 0.03;
      }
    }
    return best;
  }

  private pushContext(entry: DictionaryEntry, now: number): void {
    if (!entry.section || !entry.group || entry.record < 0) return;
    this.recentContext = this.recentContext.filter((c) => now - c.timestamp <= CONTEXT_TTL_MS);
    this.recentContext.unshift({
      section: entry.section,
      group: entry.group,
      record: entry.record,
      timestamp: now,
    });
    if (this.recentContext.length > MAX_CONTEXT_HISTORY) {
      this.recentContext.length = MAX_CONTEXT_HISTORY;
    }
  }

  private pickBestDuplicate(indices: number[], now: number): number {
    if (indices.length === 1) return indices[0];
    let bestIdx = indices[0];
    let bestBonus = -1;
    for (const idx of indices) {
      const bonus = this.getContextBonus(this.entries[idx], now);
      if (bonus > bestBonus) {
        bestBonus = bonus;
        bestIdx = idx;
      }
    }
    return bestIdx;
  }

  private miss(latencyMs: number): TranslationMatch {
    return {
      matched: false,
      zh: "",
      src: "",
      entryId: "",
      section: "",
      group: "",
      record: -1,
      score: 0,
      matchType: "none",
      latencyMs,
    };
  }

  public lookup(
    rawText: string,
    options?: { threshold?: number; updateContext?: boolean }
  ): TranslationMatch {
    const started = performance.now();
    const threshold = Math.max(0.5, Math.min(0.99, Number(options?.threshold ?? 0.78)));
    const updateContext = options?.updateContext !== false;

    if (this.entries.length === 0) {
      return this.miss(performance.now() - started);
    }

    const norm = normalizeText(rawText);
    const loose = looseKey(norm);
    // Ignore empty or single-character / pure numeric OCR artifacts.
    if (!norm || loose.length < 2 || /^\d+$/.test(loose)) {
      return this.miss(performance.now() - started);
    }

    const now = Date.now();

    // L1: exact normalized match
    const exactHits = this.exactMap.get(norm);
    if (exactHits && exactHits.length > 0) {
      const idx = this.pickBestDuplicate(exactHits, now);
      const entry = this.entries[idx];
      if (updateContext) this.pushContext(entry, now);
      return {
        matched: true,
        zh: entry.zh,
        src: entry.src,
        entryId: entry.id,
        section: entry.section,
        group: entry.group,
        record: entry.record,
        score: 1.0,
        matchType: "exact",
        latencyMs: performance.now() - started,
      };
    }

    // L2: loose match (punctuation & whitespace insensitive)
    const looseHits = this.looseMap.get(loose);
    if (looseHits && looseHits.length > 0) {
      const idx = this.pickBestDuplicate(looseHits, now);
      const entry = this.entries[idx];
      if (updateContext) this.pushContext(entry, now);
      return {
        matched: true,
        zh: entry.zh,
        src: entry.src,
        entryId: entry.id,
        section: entry.section,
        group: entry.group,
        record: entry.record,
        score: 0.99,
        matchType: "exact_loose",
        latencyMs: performance.now() - started,
      };
    }

    // L3: inverted-index candidate retrieval + fuzzy scoring + L4 sequential context boost
    const tokens = extractIndexTokens(norm, loose);
    if (tokens.length === 0) {
      return this.miss(performance.now() - started);
    }

    const counts = new Map<number, number>();
    for (const token of tokens) {
      const posting = this.invertedIndex.get(token);
      if (!posting || posting.length > MAX_TOKEN_DF) continue;
      for (const idx of posting) {
        counts.set(idx, (counts.get(idx) ?? 0) + 1);
      }
    }

    if (counts.size === 0) {
      return this.miss(performance.now() - started);
    }

    const candidates = Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_CANDIDATES);

    const qBigrams = buildCharBigrams(loose);
    const qLen = loose.length;

    let bestIdx = -1;
    let bestScore = 0;

    for (const [idx] of candidates) {
      const entry = this.entries[idx];
      const eLen = entry.loose.length;
      if (eLen === 0) continue;
      const ratio = Math.min(qLen, eLen) / Math.max(qLen, eLen);
      if (ratio < 0.55) continue;

      const dice = diceSimilarity(qBigrams, entry.bigrams);
      // Skip expensive Levenshtein if Dice alone makes reaching threshold impossible.
      if (dice * 0.5 + 0.5 + 0.06 < threshold) continue;

      const lev = normalizedLevenshtein(loose, entry.loose);
      const bonus = this.getContextBonus(entry, now);
      const score = 0.5 * dice + 0.5 * lev + bonus;

      if (score > bestScore) {
        bestScore = score;
        bestIdx = idx;
      }
    }

    if (bestIdx < 0 || bestScore < threshold) {
      return this.miss(performance.now() - started);
    }

    const winner = this.entries[bestIdx];
    if (updateContext) this.pushContext(winner, now);
    return {
      matched: true,
      zh: winner.zh,
      src: winner.src,
      entryId: winner.id,
      section: winner.section,
      group: winner.group,
      record: winner.record,
      score: Math.min(1, Number(bestScore.toFixed(4))),
      matchType: "fuzzy",
      latencyMs: performance.now() - started,
    };
  }
}
