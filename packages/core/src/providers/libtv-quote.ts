/**
 * libtv-quote.ts — real-time credit quote & model catalog for LibTV.
 *
 * Official `libtv` CLI (1.2.x) exposes neither credit balances nor numeric
 * per-model pricing (`libtv model` returns parameter schemas only). The LibTV
 * web canvas computes exact credits before every run by posting the planned
 * generation payload to:
 *
 *   POST https://api.liblib.tv/api/task/generation/power/calculator
 *
 * Model metadata & parameter defaults come from:
 *   GET  https://api.liblib.tv/api/tool_spec/list                  (authoritative schemas)
 *   GET  https://api2.liblib.art/api/www/landing-activities/getById?id=182 (curated web catalog)
 *
 * Reuses the exact `~/.libtv/credentials.json` (or `LIBTV_TOKEN`) login already
 * used by `libtvProvider`. Read-only: never creates a generation task or spends
 * credits.
 */
import { randomUUID } from 'node:crypto';
import { fetchJson } from './base.js';

const LIBTV_API_HOST = 'https://api.liblib.tv';
const LIBLIB_API_HOST = 'https://api2.liblib.art';
const TOOL_SPEC_LIST_PATH = '/api/tool_spec/list';
const CALCULATE_POWER_PATH = '/api/task/generation/power/calculator';
const SUPPORT_MODELS_CATALOG_PATH = '/api/www/landing-activities/getById?id=182';

const CATALOG_TTL_MS = 10 * 60_000;
const COMPARE_CONCURRENCY = 8;
const MAX_PRICE_SORT_POOL = 60;
const MAX_PROMPT_CHARS = 20_000;
const SYNTHETIC_REF_VIDEO_URL = 'https://example.invalid/ref.mp4';
const SYNTHETIC_REF_IMAGE_URL = 'https://example.invalid/ref.jpg';
const SYNTHETIC_REF_AUDIO_URL = 'https://example.invalid/ref.mp3';

const VALID_TYPES = ['video', 'image', 'audio', 'text'] as const;
export type LibtvModality = (typeof VALID_TYPES)[number];

const DEFAULT_MODE_BY_TYPE: Record<LibtvModality, string> = {
  video: 'text2video',
  image: 'text2image',
  audio: 'text2audio',
  text: 'text2text',
};

const REF_VIDEO_MODES = ['mixed2video', 'video2video', 'videoEdit2video', 'videoExtend2video'];
const SOUND_PROP_KEYS = ['enableSound', 'audio', 'generate_audio', 'sound'];
const FORBIDDEN_EXTRA_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface LibtvCredentials {
  token: string;
  webid?: string;
}

interface Envelope<T> {
  code?: unknown;
  msg?: unknown;
  extra_msg?: unknown;
  data?: T;
}

interface RawToolSpec {
  type?: unknown;
  toolKey?: unknown;
  defaultFlag?: unknown;
  displayName?: unknown;
  metadata?: unknown;
}

interface RawCatalogEntry {
  modelKey?: unknown;
  modelName?: unknown;
  aliasName?: unknown;
  description?: unknown;
  pricingRule?: unknown;
  labels?: unknown;
  vip?: unknown;
  platform?: unknown;
  estimatedTime?: unknown;
}

interface RawPropertyDef {
  displayName?: unknown;
  default?: unknown;
  enum?: unknown;
  min?: unknown;
  max?: unknown;
  step?: unknown;
  originalField?: unknown;
  component?: unknown;
  items?: unknown;
}

export interface LibtvModelSchema {
  modelKey: string;
  modelName: string;
  modelVendor: string;
  properties: Record<string, unknown>;
  config: Record<string, unknown>;
}

export interface LibtvCatalogModel {
  modelKey: string;
  modelName: string;
  specModelName: string;
  aliasName: string | null;
  type: LibtvModality;
  modelVendor: string;
  pricingRule: string | null;
  labels: string[];
  vip: boolean;
  estimatedTime: string | null;
  webVisible: boolean;
  catalogOrder: number;
  schema: LibtvModelSchema;
}

export interface LibtvSupportedOptions {
  modes: string[];
  resolutions: string[] | null;
  qualityOptions: string[] | null;
  duration: {
    min?: number;
    max?: number;
    enum?: Array<number | string>;
    unit: 'seconds' | 'ms';
  } | null;
  ratios: string[] | null;
  enableSound: Array<string | boolean | number> | null;
}

export interface LibtvQuoteParamsInput {
  resolution?: string;
  duration?: number;
  modeType?: string;
  enableSound?: boolean;
  ratio?: string;
  count?: number;
  refVideoDurationSec?: number;
  refVideoUrls?: string[];
  refImageCount?: number;
  refAudioDurationSec?: number;
  promptChars?: number;
  extraParams?: Record<string, unknown>;
}

export interface LibtvQuoteResult {
  credits: number;
  originalCredits: number;
  discountRatio: number;
  discounted: boolean;
}

export interface LibtvEffectiveParams {
  modeType: string | null;
  resolution?: string;
  quality?: string;
  duration?: number | string;
  enableSound?: string | boolean | number;
  ratio?: string;
  count: number;
  refVideoDurationSec?: number;
  refVideoCount?: number;
  refImageCount?: number;
  refAudioDurationSec?: number;
  promptChars?: number;
}

export interface LibtvModelQuoteEntry {
  modelKey: string;
  modelName: string;
  type: LibtvModality;
  pricingRule: string | null;
  labels: string[];
  vip: boolean;
  quote: LibtvQuoteResult;
  effectiveParams: LibtvEffectiveParams;
  supportedOptions: LibtvSupportedOptions;
  warnings?: string[];
}

export interface LibtvBalanceSummary {
  source: 'live' | 'cached_db';
  asOf: string | null;
  plan: string | null;
  usableCredits: number | null;
  memberCreditsRemaining: number | null;
  memberCreditsTotal: number | null;
  memberResetAt: string | null;
  giftCreditsRemaining: number | null;
}

export interface LibtvAffordability {
  affordable: boolean;
  remainingAfterRun: number;
  maxRunsWithBalance: number | null;
}

export type LibtvQuoteErrorStatus =
  | 'not_configured'
  | 'auth_expired'
  | 'model_not_found'
  | 'ambiguous_model'
  | 'invalid_params'
  | 'error';

export type LibtvResult<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      status: LibtvQuoteErrorStatus;
      error: string;
      candidates?: Array<{ modelKey: string; modelName: string; type: LibtvModality }>;
    };

// ── Catalog cache ───────────────────────────────────────────────────────

interface CatalogCacheEntry {
  token: string;
  fetchedAt: number;
  models: LibtvCatalogModel[];
}

let catalogCache: CatalogCacheEntry | null = null;
let catalogInFlight: { token: string; promise: Promise<LibtvResult<LibtvCatalogModel[]>> } | null =
  null;

export function clearLibtvCatalogCache(): void {
  catalogCache = null;
  catalogInFlight = null;
}

// ── Helpers ─────────────────────────────────────────────────────────────

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isModality(v: unknown): v is LibtvModality {
  return typeof v === 'string' && (VALID_TYPES as readonly string[]).includes(v);
}

function finiteNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function nonEmptyString(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

function authHeaders(creds: LibtvCredentials, contentType?: string): Record<string, string> {
  const headers: Record<string, string> = {
    token: creds.token,
    'x-client-type': 'web',
    'x-language': 'zh',
  };
  if (creds.webid) headers.webid = creds.webid;
  if (contentType) headers['Content-Type'] = contentType;
  return headers;
}

function parseEnumEntries(rawEnum: unknown): Array<{ value: unknown; displayName: string | null }> {
  if (!Array.isArray(rawEnum)) return [];
  const out: Array<{ value: unknown; displayName: string | null }> = [];
  for (const item of rawEnum) {
    if (isRecord(item) && 'value' in item) {
      out.push({
        value: item.value,
        displayName: nonEmptyString(item.displayName),
      });
    } else if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') {
      out.push({ value: item, displayName: null });
    }
  }
  return out;
}

function extractStringEnum(prop: unknown): string[] | null {
  if (!isRecord(prop)) return null;
  const entries = parseEnumEntries(prop.enum);
  const strings = entries
    .map((e) => (typeof e.value === 'string' ? e.value : null))
    .filter((v): v is string => v !== null && v.length > 0);
  return strings.length > 0 ? strings : null;
}

function matchEnumCaseInsensitive(
  prop: unknown,
  wanted: string,
): { matched: true; value: string } | { matched: false; allowed: string[] } {
  if (!isRecord(prop)) return { matched: false, allowed: [] };
  const entries = parseEnumEntries(prop.enum);
  const needle = wanted.trim().toLowerCase();
  const allowed: string[] = [];
  for (const entry of entries) {
    if (typeof entry.value !== 'string') continue;
    allowed.push(entry.value);
    if (
      entry.value.trim().toLowerCase() === needle ||
      (entry.displayName && entry.displayName.trim().toLowerCase() === needle)
    ) {
      return { matched: true, value: entry.value };
    }
  }
  return { matched: false, allowed };
}

interface SoundPropInfo {
  propKey: string;
  origField: string;
  mode: 'on_off' | 'boolean' | 'binary';
  onValue: string | boolean | number;
  offValue: string | boolean | number;
  values: Array<string | boolean | number>;
}

/**
 * Shared sound-toggle detector used by both `extractSupportedOptions` and
 * `buildLibtvQuotePayload`. Only matches properties that actually behave as a
 * binary/on-off toggle — never clobbers a reference-audio upload field named `audio`.
 */
function findSoundProp(props: Record<string, unknown>): SoundPropInfo | null {
  for (const key of SOUND_PROP_KEYS) {
    const prop = props[key];
    if (!isRecord(prop)) continue;
    const origField = nonEmptyString(prop.originalField) ?? key;
    const entries = parseEnumEntries(prop.enum);
    const values = entries
      .map((e) => e.value)
      .filter((v): v is string | boolean | number =>
        typeof v === 'string' || typeof v === 'boolean' || typeof v === 'number',
      );

    const onEntry = values.find((v) => typeof v === 'string' && v.trim().toLowerCase() === 'on');
    const offEntry = values.find((v) => typeof v === 'string' && v.trim().toLowerCase() === 'off');
    if (onEntry !== undefined || offEntry !== undefined) {
      return {
        propKey: key,
        origField,
        mode: 'on_off',
        onValue: onEntry ?? 'on',
        offValue: offEntry ?? 'off',
        values,
      };
    }

    if (typeof prop.default === 'boolean' || values.some((v) => typeof v === 'boolean')) {
      return {
        propKey: key,
        origField,
        mode: 'boolean',
        onValue: true,
        offValue: false,
        values: values.length > 0 ? values : [true, false],
      };
    }

    if (
      prop.default === 0 ||
      prop.default === 1 ||
      (values.length > 0 && values.every((v) => v === 0 || v === 1))
    ) {
      return {
        propKey: key,
        origField,
        mode: 'binary',
        onValue: 1,
        offValue: 0,
        values: values.length > 0 ? values : [1, 0],
      };
    }
  }
  return null;
}

function pickResolutionProp(
  props: Record<string, unknown>,
): { propKey: 'resolution' | 'quality'; prop: RawPropertyDef; origField: string } | null {
  if (extractStringEnum(props.resolution)) {
    const prop = props.resolution as RawPropertyDef;
    return { propKey: 'resolution', prop, origField: nonEmptyString(prop.originalField) ?? 'resolution' };
  }
  if (extractStringEnum(props.quality)) {
    const prop = props.quality as RawPropertyDef;
    return { propKey: 'quality', prop, origField: nonEmptyString(prop.originalField) ?? 'quality' };
  }
  if (isRecord(props.resolution)) {
    const prop = props.resolution as RawPropertyDef;
    return { propKey: 'resolution', prop, origField: nonEmptyString(prop.originalField) ?? 'resolution' };
  }
  if (isRecord(props.quality)) {
    const prop = props.quality as RawPropertyDef;
    return { propKey: 'quality', prop, origField: nonEmptyString(prop.originalField) ?? 'quality' };
  }
  return null;
}

function pickRatioProp(
  props: Record<string, unknown>,
): { propKey: 'ratio' | 'frameRatio'; prop: RawPropertyDef; origField: string } | null {
  if (extractStringEnum(props.ratio)) {
    const prop = props.ratio as RawPropertyDef;
    return { propKey: 'ratio', prop, origField: nonEmptyString(prop.originalField) ?? 'ratio' };
  }
  if (extractStringEnum(props.frameRatio)) {
    const prop = props.frameRatio as RawPropertyDef;
    return { propKey: 'frameRatio', prop, origField: nonEmptyString(prop.originalField) ?? 'frameRatio' };
  }
  if (isRecord(props.ratio)) {
    const prop = props.ratio as RawPropertyDef;
    return { propKey: 'ratio', prop, origField: nonEmptyString(prop.originalField) ?? 'ratio' };
  }
  if (isRecord(props.frameRatio)) {
    const prop = props.frameRatio as RawPropertyDef;
    return { propKey: 'frameRatio', prop, origField: nonEmptyString(prop.originalField) ?? 'frameRatio' };
  }
  return null;
}

function getSupportedModes(schema: LibtvModelSchema, type?: LibtvModality): string[] {
  const modes: string[] = [];
  const seen = new Set<string>();
  const add = (m: string) => {
    if (!seen.has(m)) {
      seen.add(m);
      modes.push(m);
    }
  };

  const cfgSettings = schema.config.settings;
  const modeProp = schema.properties.modeType;
  const modeItems = isRecord(modeProp) && isRecord(modeProp.items) ? modeProp.items : null;

  if (isRecord(cfgSettings) && Object.keys(cfgSettings).length > 0) {
    for (const key of Object.keys(cfgSettings)) add(key);
    if (modeItems) {
      for (const key of Object.keys(modeItems)) add(key);
    }
    return modes;
  }

  // Flat-array or absent `config.settings`: models like Seedream 5.5 (`image2image: [0, 10]`)
  // and Seedance 2.0 VIP (`generateTypes.text: 47`) still support text-only generation even
  // though `modeType.items` only declares media-input modes.
  if (type) {
    const genTypes = isRecord(schema.config.generateTypes) ? schema.config.generateTypes : null;
    const hasTextGenType =
      genTypes !== null && typeof genTypes.text === 'number' && genTypes.text > 0;
    const allowsZeroMedia =
      modeItems !== null &&
      Object.values(modeItems).some((bounds) => Array.isArray(bounds) && bounds[0] === 0);
    if (hasTextGenType || allowsZeroMedia || !modeItems || Object.keys(modeItems).length === 0) {
      add(DEFAULT_MODE_BY_TYPE[type]);
    }
  }

  if (modeItems) {
    for (const key of Object.keys(modeItems)) add(key);
  }
  return modes;
}

export function extractSupportedOptions(
  schema: LibtvModelSchema,
  type?: LibtvModality,
): LibtvSupportedOptions {
  const props = schema.properties;
  const modes = getSupportedModes(schema, type);
  const resolutions = extractStringEnum(props.resolution);
  const qualityOptions = extractStringEnum(props.quality);
  const ratios = extractStringEnum(props.ratio) ?? extractStringEnum(props.frameRatio);

  let duration: LibtvSupportedOptions['duration'] = null;
  if (isRecord(props.duration)) {
    const durProp = props.duration as RawPropertyDef;
    const origField = nonEmptyString(durProp.originalField) ?? 'duration';
    const unit = origField === 'music_length_ms' ? 'ms' : 'seconds';
    const min = finiteNumber(durProp.min) ?? undefined;
    const max = finiteNumber(durProp.max) ?? undefined;
    const enumVals = parseEnumEntries(durProp.enum)
      .map((e) => e.value)
      .filter((v): v is number | string => (typeof v === 'number' || typeof v === 'string') && v !== '');
    if (min !== undefined || max !== undefined || enumVals.length > 0) {
      duration = {
        ...(min !== undefined ? { min } : {}),
        ...(max !== undefined ? { max } : {}),
        ...(enumVals.length > 0 ? { enum: enumVals } : {}),
        unit,
      };
    }
  }

  const soundInfo = findSoundProp(props);
  return {
    modes,
    resolutions,
    qualityOptions,
    duration,
    ratios,
    enableSound: soundInfo ? soundInfo.values : null,
  };
}

// ── Catalog fetching & merging ──────────────────────────────────────────

export async function fetchLibtvCatalog(
  creds: LibtvCredentials,
  opts?: { bypassCache?: boolean },
): Promise<LibtvResult<LibtvCatalogModel[]>> {
  const now = Date.now();
  if (
    !opts?.bypassCache &&
    catalogCache &&
    catalogCache.token === creds.token &&
    now - catalogCache.fetchedAt < CATALOG_TTL_MS
  ) {
    return { ok: true, data: catalogCache.models };
  }

  if (!opts?.bypassCache && catalogInFlight && catalogInFlight.token === creds.token) {
    return catalogInFlight.promise;
  }

  const run = (async (): Promise<LibtvResult<LibtvCatalogModel[]>> => {
    const [specRes, catRes] = await Promise.all([
      fetchJson<Envelope<{ tools?: RawToolSpec[] }>>(`${LIBTV_API_HOST}${TOOL_SPEC_LIST_PATH}`, {
        headers: authHeaders(creds),
      }),
      fetchJson<Envelope<{ linkUrl?: unknown }>>(`${LIBLIB_API_HOST}${SUPPORT_MODELS_CATALOG_PATH}`, {
        headers: authHeaders(creds),
      }),
    ]);

    if (!specRes.ok) {
      return {
        ok: false,
        status: specRes.status === 401 || specRes.status === 403 ? 'auth_expired' : 'error',
        error: `GET ${TOOL_SPEC_LIST_PATH} failed: ${specRes.error}`,
      };
    }

    const specBody = specRes.data ?? {};
    if (specBody.code === 401) {
      return {
        ok: false,
        status: 'auth_expired',
        error: `LibTV rejected the login (${nonEmptyString(specBody.msg) ?? '未登录'}) — run \`libtv login web\``,
      };
    }
    if (specBody.code !== 0 || !Array.isArray(specBody.data?.tools)) {
      return {
        ok: false,
        status: 'error',
        error: `GET ${TOOL_SPEC_LIST_PATH} returned code=${String(specBody.code)}: ${nonEmptyString(specBody.msg) ?? 'no tools'}`,
      };
    }

    // Parse tool_spec/list entries indexed by `${type}:${modelKey}`
    const specMap = new Map<string, { type: LibtvModality; schema: LibtvModelSchema }>();
    for (const raw of specBody.data.tools) {
      if (!isModality(raw.type)) continue;
      let meta: unknown = raw.metadata;
      if (typeof meta === 'string') {
        try {
          meta = JSON.parse(meta);
        } catch {
          continue;
        }
      }
      if (!isRecord(meta)) continue;
      const modelKey = nonEmptyString(meta.modelKey) ?? nonEmptyString(raw.toolKey);
      if (!modelKey) continue;
      const modelName =
        nonEmptyString(meta.modelName) ?? nonEmptyString(raw.displayName) ?? modelKey;
      const modelVendor = nonEmptyString(meta.modelVendor) ?? '';
      const properties = isRecord(meta.properties) ? meta.properties : {};
      const config = isRecord(meta.config) ? meta.config : {};
      specMap.set(`${raw.type}:${modelKey}`, {
        type: raw.type,
        schema: { modelKey, modelName, modelVendor, properties, config },
      });
    }

    // Best-effort curated catalog from id=182
    let curatedLoaded = false;
    const curatedOrder = new Map<string, { order: number; entry: RawCatalogEntry }>();
    if (catRes.ok && catRes.data?.code === 0 && typeof catRes.data.data?.linkUrl === 'string') {
      try {
        const parsed = JSON.parse(catRes.data.data.linkUrl) as Record<string, unknown>;
        if (isRecord(parsed)) {
          for (const kind of VALID_TYPES) {
            const list = parsed[kind];
            if (!Array.isArray(list)) continue;
            curatedLoaded = true;
            list.forEach((entry, idx) => {
              if (!isRecord(entry)) return;
              const mk = nonEmptyString(entry.modelKey);
              if (!mk) return;
              curatedOrder.set(`${kind}:${mk}`, { order: idx, entry: entry as RawCatalogEntry });
            });
          }
        }
      } catch {
        // Fallback cleanly to tool_spec/list alone.
      }
    }

    const models: LibtvCatalogModel[] = [];
    for (const [key, { type, schema }] of specMap.entries()) {
      const curated = curatedOrder.get(key);
      if (curated) {
        const e = curated.entry;
        const platform = Array.isArray(e.platform)
          ? e.platform.filter((p): p is string => typeof p === 'string')
          : null;
        const labels = Array.isArray(e.labels)
          ? e.labels.filter((l): l is string => typeof l === 'string' && l.trim().length > 0)
          : [];
        models.push({
          modelKey: schema.modelKey,
          modelName: nonEmptyString(e.modelName) ?? schema.modelName,
          specModelName: schema.modelName,
          aliasName: nonEmptyString(e.aliasName),
          type,
          modelVendor: schema.modelVendor,
          pricingRule: nonEmptyString(e.pricingRule),
          labels,
          vip: Boolean(e.vip),
          estimatedTime: nonEmptyString(e.estimatedTime),
          webVisible: !platform || platform.includes('web'),
          catalogOrder: curated.order,
          schema,
        });
      } else {
        models.push({
          modelKey: schema.modelKey,
          modelName: schema.modelName,
          specModelName: schema.modelName,
          aliasName: null,
          type,
          modelVendor: schema.modelVendor,
          pricingRule: null,
          labels: [],
          vip: false,
          estimatedTime: null,
          // When id=182 wasn't available, keep all tool_spec entries visible.
          webVisible: !curatedLoaded,
          catalogOrder: Number.MAX_SAFE_INTEGER,
          schema,
        });
      }
    }

    // Sort by type order, then curated catalogOrder, then modelName.
    const typeRank: Record<LibtvModality, number> = { video: 0, image: 1, audio: 2, text: 3 };
    models.sort((a, b) => {
      if (a.type !== b.type) return typeRank[a.type] - typeRank[b.type];
      if (a.catalogOrder !== b.catalogOrder) return a.catalogOrder - b.catalogOrder;
      return a.modelName.localeCompare(b.modelName);
    });

    // Only cache full catalogs: if id=182 failed transiently, skip caching so
    // the next call self-heals instead of serving degraded metadata for 10 min.
    if (curatedLoaded) {
      catalogCache = { token: creds.token, fetchedAt: Date.now(), models };
    }
    return { ok: true, data: models };
  })();

  catalogInFlight = { token: creds.token, promise: run };
  try {
    return await run;
  } finally {
    if (catalogInFlight?.promise === run) catalogInFlight = null;
  }
}

// ── Model resolution ────────────────────────────────────────────────────

export function resolveLibtvModel(
  models: LibtvCatalogModel[],
  query: string,
  typeFilter?: LibtvModality,
): LibtvResult<LibtvCatalogModel> {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return { ok: false, status: 'invalid_params', error: 'model name/key must not be empty' };
  }
  const pool = typeFilter ? models.filter((m) => m.type === typeFilter) : models;

  const exactKey = pool.filter((m) => m.modelKey.toLowerCase() === needle);
  if (exactKey.length === 1) return { ok: true, data: exactKey[0]! };
  if (exactKey.length > 1) {
    return {
      ok: false,
      status: 'ambiguous_model',
      error: `Model key "${query}" matches multiple modalities — specify \`type\``,
      candidates: exactKey.map((m) => ({
        modelKey: m.modelKey,
        modelName: m.modelName,
        type: m.type,
      })),
    };
  }

  const exactName = pool.filter(
    (m) =>
      m.modelName.toLowerCase() === needle ||
      m.specModelName.toLowerCase() === needle ||
      (m.aliasName !== null && m.aliasName.toLowerCase() === needle),
  );
  if (exactName.length === 1) return { ok: true, data: exactName[0]! };
  if (exactName.length > 1) {
    const visible = exactName.filter((m) => m.webVisible);
    if (visible.length === 1) return { ok: true, data: visible[0]! };
    return {
      ok: false,
      status: 'ambiguous_model',
      error: `Model name "${query}" matches multiple models — specify an exact \`modelKey\``,
      candidates: exactName.slice(0, 10).map((m) => ({
        modelKey: m.modelKey,
        modelName: m.modelName,
        type: m.type,
      })),
    };
  }

  const contains = (m: LibtvCatalogModel) =>
    m.modelKey.toLowerCase().includes(needle) ||
    m.modelName.toLowerCase().includes(needle) ||
    m.specModelName.toLowerCase().includes(needle) ||
    (m.aliasName !== null && m.aliasName.toLowerCase().includes(needle));

  const fuzzyVisible = pool.filter((m) => m.webVisible && contains(m));
  const fuzzy = fuzzyVisible.length > 0 ? fuzzyVisible : pool.filter(contains);
  if (fuzzy.length === 1) return { ok: true, data: fuzzy[0]! };
  if (fuzzy.length > 1) {
    return {
      ok: false,
      status: 'ambiguous_model',
      error: `Model "${query}" matched ${fuzzy.length} models — pass an exact \`modelKey\` (or omit \`model\` and use \`query\` to compare them)`,
      candidates: fuzzy.slice(0, 12).map((m) => ({
        modelKey: m.modelKey,
        modelName: m.modelName,
        type: m.type,
      })),
    };
  }

  return {
    ok: false,
    status: 'model_not_found',
    error: `LibTV model "${query}" not found${typeFilter ? ` for type "${typeFilter}"` : ''}. Omit \`model\` (optionally with \`type\` / \`query\`) to list available models.`,
  };
}

// ── Request payload builder ─────────────────────────────────────────────

interface BuiltQuotePayload {
  payload: Record<string, unknown>;
  effectiveParams: LibtvEffectiveParams;
  supportedOptions: LibtvSupportedOptions;
  warnings: string[];
}

function resolveDefaultMode(
  type: LibtvModality,
  cfgSettings: unknown,
  supportedModes: string[],
): string {
  const preferredDefault = DEFAULT_MODE_BY_TYPE[type];
  if (isRecord(cfgSettings) && Object.keys(cfgSettings).length > 0) {
    return preferredDefault in cfgSettings ? preferredDefault : Object.keys(cfgSettings)[0]!;
  }
  if (supportedModes.length > 0) {
    return supportedModes.includes(preferredDefault) ? preferredDefault : supportedModes[0]!;
  }
  return preferredDefault;
}

export function buildLibtvQuotePayload(
  model: LibtvCatalogModel,
  input: LibtvQuoteParamsInput = {},
): LibtvResult<BuiltQuotePayload> {
  const { schema, type } = model;
  const props = schema.properties;
  const cfgSettings = schema.config.settings;
  const supportedOptions = extractSupportedOptions(schema, type);
  const warnings: string[] = [];

  const hasRefVideo =
    (input.refVideoDurationSec !== undefined && input.refVideoDurationSec > 0) ||
    (input.refVideoUrls !== undefined && input.refVideoUrls.length > 0);
  const hasRefAudio =
    input.refAudioDurationSec !== undefined && input.refAudioDurationSec > 0;
  const hasRefImage = input.refImageCount !== undefined && input.refImageCount > 0;

  // 1. Resolve modeType
  let modeType: string | null = null;
  if (input.modeType !== undefined) {
    const wanted = input.modeType.trim();
    if (!wanted) {
      return { ok: false, status: 'invalid_params', error: '`mode_type` must not be empty' };
    }
    if (supportedOptions.modes.length > 0) {
      const hit = supportedOptions.modes.find((m) => m.toLowerCase() === wanted.toLowerCase());
      if (!hit) {
        return {
          ok: false,
          status: 'invalid_params',
          error: `Model "${model.modelName}" (${model.modelKey}) does not support mode_type="${input.modeType}". Supported: ${supportedOptions.modes.join(', ')}`,
        };
      }
      modeType = hit;
    } else {
      modeType = wanted;
    }
  } else if (hasRefVideo) {
    const refMode = REF_VIDEO_MODES.find((m) => supportedOptions.modes.includes(m));
    if (refMode) {
      modeType = refMode;
    } else {
      modeType = resolveDefaultMode(type, cfgSettings, supportedOptions.modes);
      warnings.push(
        `Model "${model.modelName}" does not declare a reference-video mode; quoting with mode "${modeType}"`,
      );
    }
  } else if (hasRefAudio) {
    const audioPref = hasRefImage
      ? ['mixed2video', 'audio2video', 'audio2audio']
      : type === 'audio'
        ? ['audio2audio', 'mixed2video', 'audio2video']
        : ['audio2video', 'mixed2video', 'audio2audio'];
    const audioMode = audioPref.find((m) => supportedOptions.modes.includes(m));
    if (audioMode) {
      modeType = audioMode;
    } else {
      modeType = resolveDefaultMode(type, cfgSettings, supportedOptions.modes);
      warnings.push(
        `Model "${model.modelName}" does not declare a reference-audio mode; quoting with mode "${modeType}"`,
      );
    }
  } else if (hasRefImage) {
    const imgPref =
      type === 'image'
        ? ['image2image']
        : input.refImageCount === 1
          ? ['singleImage2video', 'image2video', 'mixed2video', 'frames2video']
          : input.refImageCount === 2
            ? ['frames2video', 'image2video', 'mixed2video', 'singleImage2video']
            : ['image2video', 'mixed2video', 'frames2video', 'singleImage2video'];
    const imgMode = imgPref.find((m) => supportedOptions.modes.includes(m));
    if (imgMode) {
      modeType = imgMode;
    } else {
      modeType = resolveDefaultMode(type, cfgSettings, supportedOptions.modes);
      warnings.push(
        `Model "${model.modelName}" does not declare a reference-image mode; quoting with mode "${modeType}"`,
      );
    }
  } else {
    modeType = resolveDefaultMode(type, cfgSettings, supportedOptions.modes);
  }

  // 2. Count & prompt
  const count = input.count ?? 1;
  if (!Number.isInteger(count) || count < 1) {
    return { ok: false, status: 'invalid_params', error: '`count` must be a positive integer' };
  }
  const promptChars = input.promptChars;
  if (promptChars !== undefined && (!Number.isFinite(promptChars) || promptChars < 1)) {
    return { ok: false, status: 'invalid_params', error: '`prompt_chars` must be a positive number' };
  }
  const prompt =
    promptChars !== undefined
      ? 'a'.repeat(Math.min(Math.floor(promptChars), MAX_PROMPT_CHARS))
      : 'test';

  const params: Record<string, unknown> = {
    prompt,
    count,
    textList: [],
    imageList: [],
    videoList: [],
    audioList: [],
  };
  if (modeType) params.modeType = modeType;

  // 3. Populate defaults in strict schema priority:
  //    config.settings[modeType] → config.advancedSettings → other properties
  //    (skipping *_auto variants unless explicitly listed in the mode's settings,
  //    so `duration_auto: 0` never clobbers `duration: 5`).
  const applyDefault = (propKey: string): void => {
    const pdef = props[propKey];
    if (!isRecord(pdef) || pdef.default === undefined) return;
    const origField = nonEmptyString(pdef.originalField) ?? propKey;
    if (!(origField in params)) {
      params[origField] = pdef.default;
    }
  };

  if (modeType && isRecord(cfgSettings) && Array.isArray(cfgSettings[modeType])) {
    for (const key of cfgSettings[modeType] as unknown[]) {
      if (typeof key === 'string') applyDefault(key);
    }
  } else if (Array.isArray(cfgSettings)) {
    for (const key of cfgSettings) {
      if (typeof key === 'string') applyDefault(key);
    }
  }

  const adv = schema.config.advancedSettings;
  if (Array.isArray(adv)) {
    for (const entry of adv) {
      if (typeof entry === 'string') {
        applyDefault(entry);
      } else if (isRecord(entry) && Array.isArray(entry.fields)) {
        for (const f of entry.fields) {
          if (typeof f === 'string') applyDefault(f);
        }
      }
    }
  }

  const SKIP_FALLBACK_PROPS = new Set([
    'prompt',
    'count',
    'modeType',
    'mediaConstraints',
    'strikethroughPrice',
  ]);
  for (const key of Object.keys(props)) {
    if (SKIP_FALLBACK_PROPS.has(key) || key.endsWith('_auto')) continue;
    applyDefault(key);
  }

  // 4. Apply caller overrides with validation
  const resPropInfo = pickResolutionProp(props);
  if (input.resolution !== undefined) {
    if (!resPropInfo) {
      return {
        ok: false,
        status: 'invalid_params',
        error: `Model "${model.modelName}" (${model.modelKey}) has no configurable resolution/quality parameter`,
      };
    }
    const match = matchEnumCaseInsensitive(resPropInfo.prop, input.resolution);
    if (!match.matched) {
      return {
        ok: false,
        status: 'invalid_params',
        error: `Unsupported resolution "${input.resolution}" for "${model.modelName}" (${model.modelKey}). Supported: ${match.allowed.join(', ')}`,
      };
    }
    params[resPropInfo.origField] = match.value;
  }

  const durProp = isRecord(props.duration) ? (props.duration as RawPropertyDef) : null;
  const durField = durProp ? (nonEmptyString(durProp.originalField) ?? 'duration') : 'duration';
  if (input.duration !== undefined) {
    if (!Number.isFinite(input.duration) || input.duration <= 0) {
      return { ok: false, status: 'invalid_params', error: '`duration` must be a positive number' };
    }
    if (!durProp) {
      return {
        ok: false,
        status: 'invalid_params',
        error: `Model "${model.modelName}" (${model.modelKey}) has no configurable duration parameter`,
      };
    }
    const isMs = durField === 'music_length_ms';
    const wireNum = isMs ? Math.round(input.duration * 1000) : input.duration;

    const min = finiteNumber(durProp.min);
    const max = finiteNumber(durProp.max);
    if (min !== null && wireNum < min) {
      const minLabel = isMs ? `${min / 1000}s` : `${min}s`;
      return {
        ok: false,
        status: 'invalid_params',
        error: `Duration ${input.duration}s is below minimum ${minLabel} for "${model.modelName}" (${model.modelKey})`,
      };
    }
    if (max !== null && wireNum > max) {
      const maxLabel = isMs ? `${max / 1000}s` : `${max}s`;
      return {
        ok: false,
        status: 'invalid_params',
        error: `Duration ${input.duration}s exceeds maximum ${maxLabel} for "${model.modelName}" (${model.modelKey})`,
      };
    }

    let wireVal: number | string = wireNum;
    const enumEntries = parseEnumEntries(durProp.enum);
    if (enumEntries.length > 0) {
      const matched = enumEntries.find((e) => {
        if (typeof e.value === 'number') return e.value === wireNum;
        if (typeof e.value === 'string' && e.value.trim() !== '') {
          const n = Number(e.value.trim());
          return Number.isFinite(n) && n === wireNum;
        }
        return false;
      });
      if (!matched) {
        const display = enumEntries
          .map((e) => {
            if (typeof e.value === 'number') return isMs ? `${e.value / 1000}s` : `${e.value}s`;
            return String(e.value);
          })
          .filter((s) => s.length > 0)
          .join(', ');
        return {
          ok: false,
          status: 'invalid_params',
          error: `Unsupported duration ${input.duration}s for "${model.modelName}" (${model.modelKey}). Supported: ${display}`,
        };
      }
      // Preserve schema enum's original wire type (number vs numeric string).
      wireVal = matched.value as number | string;
    }
    params[durField] = wireVal;
  }

  const soundInfo = findSoundProp(props);
  if (input.enableSound !== undefined) {
    if (soundInfo) {
      params[soundInfo.origField] = input.enableSound ? soundInfo.onValue : soundInfo.offValue;
    } else {
      warnings.push(
        `Model "${model.modelName}" does not expose an enableSound toggle; parameter ignored`,
      );
    }
  }

  const ratioPropInfo = pickRatioProp(props);
  if (input.ratio !== undefined) {
    if (!ratioPropInfo) {
      return {
        ok: false,
        status: 'invalid_params',
        error: `Model "${model.modelName}" (${model.modelKey}) has no configurable ratio parameter`,
      };
    }
    const match = matchEnumCaseInsensitive(ratioPropInfo.prop, input.ratio);
    if (!match.matched) {
      return {
        ok: false,
        status: 'invalid_params',
        error: `Unsupported ratio "${input.ratio}" for "${model.modelName}" (${model.modelKey}). Supported: ${match.allowed.join(', ')}`,
      };
    }
    params[ratioPropInfo.origField] = match.value;
  }

  const mixedList: Array<Record<string, unknown>> = [];

  if (input.refImageCount !== undefined) {
    if (!Number.isInteger(input.refImageCount) || input.refImageCount < 1 || input.refImageCount > 50) {
      return {
        ok: false,
        status: 'invalid_params',
        error: '`ref_image_count` must be an integer between 1 and 50',
      };
    }
    const imgUrls = Array.from({ length: input.refImageCount }, (_, i) =>
      i === 0 ? SYNTHETIC_REF_IMAGE_URL : `https://example.invalid/ref-${i + 1}.jpg`,
    );
    const imgV2 = imgUrls.map((url) => ({ url }));
    params.imageList = imgUrls;
    params.imageListV2 = imgV2;
    const prevExtend = isRecord(params.extendInfo) ? params.extendInfo : {};
    params.extendInfo = { ...prevExtend, imageListV2: imgV2 };
    for (const url of imgUrls) mixedList.push({ type: 'image', url });
  }

  if (input.refVideoDurationSec !== undefined) {
    if (!Number.isFinite(input.refVideoDurationSec) || input.refVideoDurationSec <= 0) {
      return {
        ok: false,
        status: 'invalid_params',
        error: '`ref_video_duration_sec` must be a positive number',
      };
    }
  }

  if (input.refVideoUrls !== undefined) {
    if (input.refVideoUrls.length === 0) {
      return {
        ok: false,
        status: 'invalid_params',
        error: '`ref_video_urls` must not be empty',
      };
    }
    if (input.refVideoUrls.length > 20) {
      return {
        ok: false,
        status: 'invalid_params',
        error: '`ref_video_urls` supports at most 20 URLs',
      };
    }
    for (const rawUrl of input.refVideoUrls) {
      const trimmed = rawUrl.trim();
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        return {
          ok: false,
          status: 'invalid_params',
          error: `Invalid reference video URL "${rawUrl}" — must be a valid http(s) URL`,
        };
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return {
          ok: false,
          status: 'invalid_params',
          error: `Invalid reference video URL "${rawUrl}" — must use http:// or https://`,
        };
      }
    }
  }

  const normalizedRefVideoUrls = (input.refVideoUrls ?? []).map((u) => u.trim());
  if (normalizedRefVideoUrls.length > 0 || input.refVideoDurationSec !== undefined) {
    const urls =
      normalizedRefVideoUrls.length > 0 ? normalizedRefVideoUrls : [SYNTHETIC_REF_VIDEO_URL];
    if (normalizedRefVideoUrls.length > 0 && input.refVideoDurationSec === undefined) {
      warnings.push(
        'ref_video_duration_sec not provided; models that bill declared video duration (e.g. Seedance / Wan / HappyWan / Kling) may omit reference-video seconds unless ref_video_duration_sec is also set',
      );
    }
    // Distribute total duration across URLs without IEEE-754 sum overshoot
    // (e.g. 7 / 6 summed 6 times > 7, which could add +1s under ceil billing).
    const durations: Array<number | undefined> = urls.map(() => undefined);
    if (input.refVideoDurationSec !== undefined) {
      if (urls.length === 1) {
        durations[0] = input.refVideoDurationSec;
      } else {
        const each = Math.floor((input.refVideoDurationSec / urls.length) * 1000) / 1000;
        let allocated = 0;
        for (let i = 0; i < urls.length - 1; i++) {
          durations[i] = each;
          allocated += each;
        }
        durations[urls.length - 1] = Math.round((input.refVideoDurationSec - allocated) * 1000) / 1000;
      }
    }
    const refList = urls.map((url, idx) =>
      durations[idx] !== undefined ? { url, duration: durations[idx] } : { url },
    );
    params.videoList = urls;
    params.videoListV2 = refList;
    const prevExtend = isRecord(params.extendInfo) ? params.extendInfo : {};
    params.extendInfo = { ...prevExtend, videoListV2: refList };
    for (const item of refList) mixedList.push({ type: 'video', ...item });
  }

  if (input.refAudioDurationSec !== undefined) {
    if (!Number.isFinite(input.refAudioDurationSec) || input.refAudioDurationSec <= 0) {
      return {
        ok: false,
        status: 'invalid_params',
        error: '`ref_audio_duration_sec` must be a positive number',
      };
    }
    const refAudio = [{ url: SYNTHETIC_REF_AUDIO_URL, duration: input.refAudioDurationSec }];
    params.audioList = [SYNTHETIC_REF_AUDIO_URL];
    params.audioListV2 = refAudio;
    const prevExtend = isRecord(params.extendInfo) ? params.extendInfo : {};
    params.extendInfo = { ...prevExtend, audioListV2: refAudio };
    mixedList.push({ type: 'audio', url: SYNTHETIC_REF_AUDIO_URL, duration: input.refAudioDurationSec });
  }

  // Models like MAGI-2 / MAGI-2.5 validate that `mixedList` matches
  // `videoListV2` / `imageList` / `audioList` counts in mixed2video mode.
  if (mixedList.length > 0) {
    params.mixedList = mixedList;
  }

  if (input.extraParams) {
    for (const [k, v] of Object.entries(input.extraParams)) {
      if (FORBIDDEN_EXTRA_KEYS.has(k)) continue;
      if (k === 'extendInfo' && isRecord(v) && isRecord(params.extendInfo)) {
        const merged: Record<string, unknown> = { ...params.extendInfo };
        for (const [ek, ev] of Object.entries(v)) {
          if (!FORBIDDEN_EXTRA_KEYS.has(ek)) merged[ek] = ev;
        }
        params.extendInfo = merged;
      } else {
        params[k] = v;
      }
    }
  }

  // 5. Build compact effectiveParams summary reflecting the actual wire payload
  const resolutionField = isRecord(props.resolution)
    ? (nonEmptyString((props.resolution as RawPropertyDef).originalField) ?? 'resolution')
    : 'resolution';
  const qualityField = isRecord(props.quality)
    ? (nonEmptyString((props.quality as RawPropertyDef).originalField) ?? 'quality')
    : 'quality';
  const ratioField = ratioPropInfo?.origField ?? 'ratio';

  const effectiveMode = typeof params.modeType === 'string' ? params.modeType : modeType;
  const effectiveCount =
    typeof params.count === 'number' && Number.isFinite(params.count) ? params.count : count;
  const rawDur = params[durField];
  const effectiveDur =
    typeof rawDur === 'number'
      ? durField === 'music_length_ms'
        ? rawDur / 1000
        : rawDur
      : typeof rawDur === 'string' && rawDur !== ''
        ? rawDur
        : undefined;

  const wireVideoV2 = Array.isArray(params.videoListV2) ? params.videoListV2 : [];
  const wireVideoList = Array.isArray(params.videoList) ? params.videoList : [];
  const effectiveRefVideoCount = Math.max(wireVideoV2.length, wireVideoList.length);
  const wireVideoDurs = wireVideoV2
    .map((item) => (isRecord(item) ? finiteNumber(item.duration) : null))
    .filter((d): d is number => d !== null && d > 0);
  const effectiveRefVideoDur =
    wireVideoDurs.length > 0
      ? Math.round(wireVideoDurs.reduce((a, b) => a + b, 0) * 1000) / 1000
      : undefined;

  const wireImageList = Array.isArray(params.imageList) ? params.imageList : [];
  const wireImageV2 = Array.isArray(params.imageListV2) ? params.imageListV2 : [];
  const effectiveRefImageCount = Math.max(wireImageList.length, wireImageV2.length);

  const wireAudioV2 = Array.isArray(params.audioListV2) ? params.audioListV2 : [];
  const wireAudioDurs = wireAudioV2
    .map((item) => (isRecord(item) ? finiteNumber(item.duration) : null))
    .filter((d): d is number => d !== null && d > 0);
  const effectiveRefAudioDur =
    wireAudioDurs.length > 0
      ? Math.round(wireAudioDurs.reduce((a, b) => a + b, 0) * 1000) / 1000
      : undefined;

  const effectiveParams: LibtvEffectiveParams = {
    modeType: effectiveMode,
    count: effectiveCount,
    ...(typeof params[resolutionField] === 'string'
      ? { resolution: params[resolutionField] as string }
      : {}),
    ...(typeof params[qualityField] === 'string'
      ? { quality: params[qualityField] as string }
      : {}),
    ...(effectiveDur !== undefined ? { duration: effectiveDur } : {}),
    ...(soundInfo && soundInfo.origField in params
      ? { enableSound: params[soundInfo.origField] as string | boolean | number }
      : {}),
    ...(typeof params[ratioField] === 'string' ? { ratio: params[ratioField] as string } : {}),
    ...(effectiveRefVideoDur !== undefined ? { refVideoDurationSec: effectiveRefVideoDur } : {}),
    ...(effectiveRefVideoCount > 0 ? { refVideoCount: effectiveRefVideoCount } : {}),
    ...(effectiveRefImageCount > 0 ? { refImageCount: effectiveRefImageCount } : {}),
    ...(effectiveRefAudioDur !== undefined ? { refAudioDurationSec: effectiveRefAudioDur } : {}),
    ...(promptChars !== undefined ? { promptChars: prompt.length } : {}),
  };

  const payload = {
    params,
    metadata: { node_id: '', project_id: '' },
    provider: model.modelVendor,
    model: model.modelKey,
    taskType: type,
    requestId: randomUUID(),
  };

  return { ok: true, data: { payload, effectiveParams, supportedOptions, warnings } };
}

// ── Live calculator API call ────────────────────────────────────────────

interface RawCalculatorData {
  power?: unknown;
  originalPrice?: unknown;
  discountRatio?: unknown;
  taskWeight?: unknown;
}

export async function callLibtvPowerCalculator(
  creds: LibtvCredentials,
  payload: Record<string, unknown>,
): Promise<LibtvResult<LibtvQuoteResult>> {
  const res = await fetchJson<Envelope<RawCalculatorData>>(
    `${LIBTV_API_HOST}${CALCULATE_POWER_PATH}`,
    {
      method: 'POST',
      headers: authHeaders(creds, 'application/json'),
      body: JSON.stringify(payload),
    },
  );
  if (!res.ok) {
    return {
      ok: false,
      status: res.status === 401 || res.status === 403 ? 'auth_expired' : 'error',
      error: `POST ${CALCULATE_POWER_PATH} failed: ${res.error}`,
    };
  }
  const body = res.data ?? {};
  if (body.code === 401) {
    return {
      ok: false,
      status: 'auth_expired',
      error: `LibTV rejected the login (${nonEmptyString(body.msg) ?? '未登录'}) — run \`libtv login web\``,
    };
  }
  if (body.code !== 0) {
    const rawMsg = nonEmptyString(body.msg);
    const extraMsg = nonEmptyString(body.extra_msg);
    const detail =
      rawMsg && extraMsg && extraMsg !== rawMsg
        ? `${rawMsg} (${extraMsg})`
        : (rawMsg ?? extraMsg ?? 'unknown error');
    return {
      ok: false,
      status: 'error',
      error: `LibTV calculator error ${String(body.code)}: ${detail}`,
    };
  }
  const power = finiteNumber(body.data?.power);
  if (power === null || power < 0) {
    return {
      ok: false,
      status: 'error',
      error: 'LibTV calculator returned no valid credit figure',
    };
  }
  const originalCredits = finiteNumber(body.data?.originalPrice) ?? power;
  const discountRatio =
    finiteNumber(body.data?.discountRatio) ?? (originalCredits > 0 ? power / originalCredits : 1);
  return {
    ok: true,
    data: {
      credits: power,
      originalCredits,
      discountRatio: Math.round(discountRatio * 1000) / 1000,
      discounted: power < originalCredits,
    },
  };
}

// ── High-level quote & compare operations ───────────────────────────────

export async function quoteLibtvSingleModel(
  creds: LibtvCredentials,
  modelQuery: string,
  params: LibtvQuoteParamsInput = {},
  typeFilter?: LibtvModality,
): Promise<LibtvResult<LibtvModelQuoteEntry>> {
  const catalog = await fetchLibtvCatalog(creds);
  if (!catalog.ok) return catalog;

  const resolved = resolveLibtvModel(catalog.data, modelQuery, typeFilter);
  if (!resolved.ok) return resolved;

  const built = buildLibtvQuotePayload(resolved.data, params);
  if (!built.ok) return built;

  const calc = await callLibtvPowerCalculator(creds, built.data.payload);
  if (!calc.ok) return calc;

  const model = resolved.data;
  return {
    ok: true,
    data: {
      modelKey: model.modelKey,
      modelName: model.modelName,
      type: model.type,
      pricingRule: model.pricingRule,
      labels: model.labels,
      vip: model.vip,
      quote: calc.data,
      effectiveParams: built.data.effectiveParams,
      supportedOptions: built.data.supportedOptions,
      ...(built.data.warnings.length > 0 ? { warnings: built.data.warnings } : {}),
    },
  };
}

export interface LibtvCompareOptions {
  type?: LibtvModality;
  query?: string;
  models?: string[];
  params?: LibtvQuoteParamsInput;
  sortBy?: 'catalog' | 'price';
  limit?: number;
}

export interface LibtvCompareResult {
  type: LibtvModality | 'mixed';
  quoted: LibtvModelQuoteEntry[];
  skipped: Array<{ modelKey: string; modelName: string; reason: string }>;
  totalMatched: number;
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const worker = async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await fn(items[idx]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

export async function compareLibtvModels(
  creds: LibtvCredentials,
  opts: LibtvCompareOptions = {},
): Promise<LibtvResult<LibtvCompareResult>> {
  const catalog = await fetchLibtvCatalog(creds);
  if (!catalog.ok) return catalog;

  const limit = Math.max(1, Math.min(opts.limit ?? 15, 50));
  const skipped: Array<{ modelKey: string; modelName: string; reason: string }> = [];
  let targets: LibtvCatalogModel[] = [];
  let totalMatched = 0;
  let catalogType: LibtvModality | null = null;

  if (opts.models && opts.models.length > 0) {
    const seen = new Set<string>();
    const resolvedAll: LibtvCatalogModel[] = [];
    for (const rawQuery of opts.models) {
      const resolved = resolveLibtvModel(catalog.data, rawQuery, opts.type);
      if (!resolved.ok) {
        skipped.push({ modelKey: rawQuery, modelName: rawQuery, reason: resolved.error });
        continue;
      }
      const key = `${resolved.data.type}:${resolved.data.modelKey}`;
      if (!seen.has(key)) {
        seen.add(key);
        resolvedAll.push(resolved.data);
      }
    }
    totalMatched = resolvedAll.length;
    targets =
      opts.sortBy === 'price'
        ? resolvedAll.slice(0, MAX_PRICE_SORT_POOL)
        : resolvedAll.slice(0, limit);
  } else {
    catalogType = opts.type ?? 'video';
    let pool = catalog.data.filter((m) => m.type === catalogType && m.webVisible);
    if (opts.query?.trim()) {
      const q = opts.query.trim().toLowerCase();
      pool = pool.filter(
        (m) =>
          m.modelKey.toLowerCase().includes(q) ||
          m.modelName.toLowerCase().includes(q) ||
          m.specModelName.toLowerCase().includes(q) ||
          (m.aliasName !== null && m.aliasName.toLowerCase().includes(q)),
      );
    }
    totalMatched = pool.length;
    // When sorting by price, quote the full matching pool (up to MAX_PRICE_SORT_POOL)
    // before slicing to `limit`, so cheaper models deeper in the catalog are found.
    targets =
      opts.sortBy === 'price' ? pool.slice(0, MAX_PRICE_SORT_POOL) : pool.slice(0, limit);
  }

  const orderByModelKey = new Map<string, number>();
  targets.forEach((m, idx) => orderByModelKey.set(`${m.type}:${m.modelKey}`, idx));

  const quoted: LibtvModelQuoteEntry[] = [];
  let authFailure: LibtvResult<never> | null = null;

  const outcomes = await mapWithConcurrency(targets, COMPARE_CONCURRENCY, async (model) => {
    const built = buildLibtvQuotePayload(model, opts.params ?? {});
    if (!built.ok) {
      return { kind: 'skipped' as const, model, reason: built.error };
    }
    const calc = await callLibtvPowerCalculator(creds, built.data.payload);
    if (!calc.ok) {
      return { kind: 'error' as const, model, status: calc.status, reason: calc.error };
    }
    return {
      kind: 'ok' as const,
      entry: {
        modelKey: model.modelKey,
        modelName: model.modelName,
        type: model.type,
        pricingRule: model.pricingRule,
        labels: model.labels,
        vip: model.vip,
        quote: calc.data,
        effectiveParams: built.data.effectiveParams,
        supportedOptions: built.data.supportedOptions,
        ...(built.data.warnings.length > 0 ? { warnings: built.data.warnings } : {}),
      },
    };
  });

  for (const outcome of outcomes) {
    if (outcome.kind === 'ok') {
      quoted.push(outcome.entry);
    } else if (outcome.kind === 'error' && outcome.status === 'auth_expired') {
      authFailure ??= { ok: false, status: 'auth_expired', error: outcome.reason };
    } else {
      skipped.push({
        modelKey: outcome.model.modelKey,
        modelName: outcome.model.modelName,
        reason: outcome.reason,
      });
    }
  }

  // Same all-or-nothing auth discipline as libtv.ts: never silently drop models
  // that failed with 401 when the token died mid-comparison.
  if (authFailure) return authFailure;

  let finalQuoted = quoted;
  if (opts.sortBy === 'price') {
    finalQuoted = [...quoted]
      .sort((a, b) => {
        if (a.quote.credits !== b.quote.credits) return a.quote.credits - b.quote.credits;
        return (
          (orderByModelKey.get(`${a.type}:${a.modelKey}`) ?? 0) -
          (orderByModelKey.get(`${b.type}:${b.modelKey}`) ?? 0)
        );
      })
      .slice(0, limit);
  }

  const uniqueTypes = new Set(finalQuoted.map((q) => q.type));
  const resultType: LibtvModality | 'mixed' =
    opts.type ?? catalogType ?? (uniqueTypes.size === 1 ? [...uniqueTypes][0]! : 'mixed');

  return {
    ok: true,
    data: {
      type: resultType,
      quoted: finalQuoted,
      skipped,
      totalMatched,
    },
  };
}

// ── Balance + affordability helpers ─────────────────────────────────────

interface WindowLike {
  windowName?: string;
  name?: string;
  windowKind?: string;
  kind?: string;
  used: number;
  total: number;
  remaining?: number;
  resetAt: string | null;
}

export function summarizeLibtvBalance(
  windows: WindowLike[],
  plan: string | null,
  source: 'live' | 'cached_db',
  asOf: string | null,
): LibtvBalanceSummary {
  const nameOf = (w: WindowLike) => w.windowName ?? w.name ?? '';
  const remOf = (w: WindowLike) =>
    typeof w.remaining === 'number' && Number.isFinite(w.remaining)
      ? w.remaining
      : Math.max(0, w.total - w.used);

  const balanceWin = windows.find((w) => nameOf(w) === 'balance (credits)');
  const memberWins = windows.filter((w) => nameOf(w).startsWith('member credits'));
  const giftWin = windows.find((w) => nameOf(w) === 'gift credits');

  const memberResetDates = memberWins
    .map((w) => w.resetAt)
    .filter((r): r is string => typeof r === 'string' && r.length > 0)
    .sort();

  return {
    source,
    asOf,
    plan,
    usableCredits: balanceWin ? remOf(balanceWin) : null,
    memberCreditsRemaining:
      memberWins.length > 0 ? memberWins.reduce((sum, w) => sum + remOf(w), 0) : null,
    memberCreditsTotal:
      memberWins.length > 0 ? memberWins.reduce((sum, w) => sum + w.total, 0) : null,
    memberResetAt: memberResetDates[0] ?? null,
    giftCreditsRemaining: giftWin ? remOf(giftWin) : null,
  };
}

export function computeLibtvAffordability(
  credits: number,
  usableCredits: number | null,
): LibtvAffordability | null {
  if (usableCredits === null || !Number.isFinite(usableCredits)) return null;
  return {
    affordable: usableCredits >= credits,
    remainingAfterRun: usableCredits - credits,
    maxRunsWithBalance: credits > 0 ? Math.floor(usableCredits / credits) : null,
  };
}
