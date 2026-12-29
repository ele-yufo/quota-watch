import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  fetchLibtvCatalog,
  clearLibtvCatalogCache,
  resolveLibtvModel,
  buildLibtvQuotePayload,
  quoteLibtvSingleModel,
  compareLibtvModels,
  summarizeLibtvBalance,
  computeLibtvAffordability,
  type LibtvCredentials,
} from '../../src/providers/libtv-quote.js';

const CREDS: LibtvCredentials = { token: 'tok-libtv', webid: 'wid-libtv' };

const TOOL_SPEC_URL = 'https://api.liblib.tv/api/tool_spec/list';
const CATALOG_URL = 'https://api2.liblib.art/api/www/landing-activities/getById?id=182';
const CALC_URL = 'https://api.liblib.tv/api/task/generation/power/calculator';

function jsonRes(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const seedance26Spec = {
  type: 'video',
  toolKey: 'star-video2.6',
  metadata: JSON.stringify({
    modelKey: 'star-video2.6',
    modelName: 'Seedance 2.6',
    modelVendor: 'star-video2.6',
    properties: {
      ratio: { default: 'adaptive', enum: [{ value: 'adaptive', displayName: 'Auto' }, '16:9', '9:16'], originalField: 'ratio' },
      ratio_auto: { default: 'adaptive', enum: [{ value: 'adaptive', displayName: 'Auto' }], originalField: 'ratio' },
      resolution: { default: '720p', enum: [{ value: '720p', displayName: '720P' }, { value: '1080p', displayName: '1080P' }, { value: '4k', displayName: '4K' }], originalField: 'resolution' },
      duration: { default: 5, min: 4, max: 30, originalField: 'duration' },
      duration_auto: { default: 0, enum: [{ value: 0, displayName: 'Auto' }], originalField: 'duration' },
      enableSound: { default: 'on', enum: [{ value: 'on', displayName: '开启' }, { value: 'off', displayName: '关闭' }], originalField: 'enableSound' },
      searchEnabled: { default: 1, originalField: 'search_enabled' },
      modeType: {
        items: {
          singleImage2video: [1, 1],
          frames2video: [1, 2],
          mixed2video: [1, 50],
          videoEdit2video: [1, 1],
        },
      },
    },
    config: {
      settings: {
        text2video: ['ratio', 'resolution', 'duration', 'enableSound'],
        mixed2video: ['ratio', 'resolution', 'duration', 'enableSound'],
        videoEdit2video: ['ratio_auto', 'resolution', 'duration_auto', 'enableSound'],
      },
      advancedSettings: ['searchEnabled'],
    },
  }),
};

const happywanSpec = {
  type: 'video',
  toolKey: 'happywan',
  metadata: JSON.stringify({
    modelKey: 'happywan',
    modelName: 'happywan',
    modelVendor: 'Wan',
    properties: {
      ratio: { default: 'adaptive', enum: ['adaptive', '16:9'], originalField: 'ratio' },
      resolution: { default: '720P', enum: ['480P', '720P', '1080P'], originalField: 'resolution' },
      duration: { default: 5, min: 2, max: 15, originalField: 'duration' },
      enableSound: { default: 'on', enum: ['on', 'off'], originalField: 'enableSound' },
    },
    config: {
      settings: { text2video: ['ratio', 'resolution', 'duration', 'enableSound'] },
    },
  }),
};

const magi2Spec = {
  type: 'video',
  toolKey: 'magi-2',
  metadata: JSON.stringify({
    modelKey: 'magi-2',
    modelName: 'MAGI-2',
    modelVendor: 'SandAI',
    properties: {
      ratio: { default: '16:9', enum: ['16:9', '4:3'], originalField: 'ratio' },
      resolution: { default: '1080p', enum: ['1080p'], originalField: 'resolution' },
      duration: { default: 5, min: 4, max: 30, originalField: 'duration' },
    },
    config: {
      settings: { text2video: ['ratio', 'resolution', 'duration'] },
    },
  }),
};

const kling45Spec = {
  type: 'video',
  toolKey: 'kling-v4-5',
  metadata: JSON.stringify({
    modelKey: 'kling-v4-5',
    modelName: '可灵 4.5',
    modelVendor: 'Kling',
    properties: {
      resolution: { default: '1080p', enum: ['480p', '1080p'], originalField: 'resolution' },
      duration: { default: 10, min: 3, max: 40, originalField: 'duration' },
    },
    config: {
      settings: { text2video: ['resolution', 'duration'] },
    },
  }),
};

const hiddenUpscalerSpec = {
  type: 'video',
  toolKey: 'topaz-video-upscaler',
  metadata: JSON.stringify({
    modelKey: 'topaz-video-upscaler',
    modelName: 'Topazlabs',
    modelVendor: 'topazlabs',
    properties: {},
    config: {},
  }),
};

const seedreamSpec = {
  type: 'image',
  toolKey: 'doubao-seedream-5-5',
  metadata: JSON.stringify({
    modelKey: 'doubao-seedream-5-5',
    modelName: 'Seedream 5.5',
    modelVendor: 'Seedream',
    properties: {
      quality: { default: '2K', enum: ['1.5K', '2K', '3K'], originalField: 'quality' },
      ratio: { default: '16:9', enum: ['1:1', '16:9'], originalField: 'ratio' },
    },
    config: { settings: { text2image: ['quality', 'ratio'] } },
  }),
};

const vocalMusicSpec = {
  type: 'audio',
  toolKey: 'vocal-music',
  metadata: JSON.stringify({
    modelKey: 'vocal-music',
    modelName: 'ElevenMusic V3',
    modelVendor: 'vocal',
    properties: {
      duration: { default: 30000, enum: ['Auto', 30000, 60000, 120000], originalField: 'music_length_ms' },
    },
    config: {},
  }),
};

const TOOL_SPEC_RESPONSE = {
  code: 0,
  msg: '',
  data: {
    tools: [
      hiddenUpscalerSpec,
      magi2Spec,
      kling45Spec,
      seedance26Spec,
      happywanSpec,
      seedreamSpec,
      vocalMusicSpec,
    ],
  },
};

const CATALOG_182_RESPONSE = {
  code: 0,
  msg: null,
  data: {
    linkUrl: JSON.stringify({
      video: [
        {
          modelKey: 'star-video2.6',
          modelName: 'Seedance 2.6',
          aliasName: '2.6',
          platform: ['web', 'app'],
          pricingRule: '按秒计价，此模型上传的参考视频时长计入总时长',
          labels: ['上新'],
          vip: true,
        },
        {
          modelKey: 'kling-v4-5',
          modelName: 'Kling 4.5 Preview ',
          aliasName: '',
          platform: ['web'],
          labels: ['动漫SOTA'],
          vip: false,
        },
        {
          modelKey: 'happywan',
          modelName: 'HappyWan',
          aliasName: 'HW',
          platform: ['web'],
          labels: ['首发特惠'],
          vip: true,
        },
        {
          modelKey: 'magi-2',
          modelName: 'MAGI-2',
          platform: ['web'],
          pricingRule: '按秒计价，此模型上传的参考视频时长计入总时长',
          vip: false,
        },
      ],
      image: [
        { modelKey: 'doubao-seedream-5-5', modelName: 'Seedream 5.5', platform: ['web'] },
      ],
      audio: [
        { modelKey: 'vocal-music', modelName: 'ElevenMusic V3', platform: ['web'] },
      ],
    }),
  },
};

describe('libtv-quote', () => {
  beforeEach(() => {
    clearLibtvCatalogCache();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function mockEndpoints(calcHandler?: (body: Record<string, unknown>) => unknown) {
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === TOOL_SPEC_URL) return jsonRes(200, TOOL_SPEC_RESPONSE);
      if (url === CATALOG_URL) return jsonRes(200, CATALOG_182_RESPONSE);
      if (url === CALC_URL) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        if (calcHandler) return jsonRes(200, calcHandler(body));
        return jsonRes(200, {
          code: 0,
          msg: '',
          data: { power: 260, originalPrice: 260, discountRatio: 1, taskWeight: 260 },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('merges tool_spec/list with id=182 catalog order and caches subsequent calls', async () => {
    const fetchMock = mockEndpoints();

    const res1 = await fetchLibtvCatalog(CREDS);
    expect(res1.ok).toBe(true);
    if (!res1.ok) return;

    const webVideos = res1.data.filter((m) => m.type === 'video' && m.webVisible);
    expect(webVideos.map((m) => m.modelKey)).toEqual([
      'star-video2.6',
      'kling-v4-5',
      'happywan',
      'magi-2',
    ]);
    // Trims trailing whitespace from id=182 modelName and preserves specModelName
    const kling = webVideos.find((m) => m.modelKey === 'kling-v4-5')!;
    expect(kling.modelName).toBe('Kling 4.5 Preview');
    expect(kling.specModelName).toBe('可灵 4.5');

    // Non-catalog tools stay lookupable with webVisible=false
    const upscaler = res1.data.find((m) => m.modelKey === 'topaz-video-upscaler')!;
    expect(upscaler.webVisible).toBe(false);

    // Second call hits cache without extra fetches
    const callsBefore = fetchMock.mock.calls.length;
    const res2 = await fetchLibtvCatalog(CREDS);
    expect(res2.ok).toBe(true);
    expect(fetchMock.mock.calls.length).toBe(callsBefore);
  });

  it('falls back cleanly to tool_spec/list when id=182 remote config fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url === TOOL_SPEC_URL) return jsonRes(200, TOOL_SPEC_RESPONSE);
        if (url === CATALOG_URL) return jsonRes(500, { code: 500, msg: 'boom' });
        throw new Error(`Unexpected URL: ${url}`);
      }),
    );

    const res = await fetchLibtvCatalog(CREDS);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.every((m) => m.webVisible)).toBe(true);
    expect(res.data.some((m) => m.modelKey === 'star-video2.6')).toBe(true);
  });

  it('reports auth_expired when tool_spec/list returns envelope code 401', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        if (String(input) === TOOL_SPEC_URL) return jsonRes(200, { code: 401, msg: '未登录', data: null });
        return jsonRes(200, CATALOG_182_RESPONSE);
      }),
    );

    const res = await fetchLibtvCatalog(CREDS);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.status).toBe('auth_expired');
    expect(res.error).toContain('libtv login web');
  });

  it('resolves models by exact key, display name, spec Chinese name, alias, and flags ambiguity', async () => {
    mockEndpoints();
    const cat = await fetchLibtvCatalog(CREDS);
    expect(cat.ok).toBe(true);
    if (!cat.ok) return;

    expect(resolveLibtvModel(cat.data, 'star-video2.6')).toMatchObject({ ok: true, data: { modelKey: 'star-video2.6' } });
    expect(resolveLibtvModel(cat.data, 'kling 4.5 preview')).toMatchObject({ ok: true, data: { modelKey: 'kling-v4-5' } });
    expect(resolveLibtvModel(cat.data, '可灵 4.5')).toMatchObject({ ok: true, data: { modelKey: 'kling-v4-5' } });
    expect(resolveLibtvModel(cat.data, 'hw')).toMatchObject({ ok: true, data: { modelKey: 'happywan' } });
    expect(resolveLibtvModel(cat.data, 'nonexistent-xyz')).toMatchObject({ ok: false, status: 'model_not_found' });

    // Substring matching multiple models returns ambiguous_model with candidates
    const amb = resolveLibtvModel(cat.data, '2');
    expect(amb.ok).toBe(false);
    if (!amb.ok) {
      expect(amb.status).toBe('ambiguous_model');
      expect(amb.candidates!.length).toBeGreaterThan(1);
    }
  });

  it('preserves duration=5 over duration_auto=0 in text2video and handles case-insensitive resolution + quality fallback', async () => {
    mockEndpoints();
    const cat = await fetchLibtvCatalog(CREDS);
    if (!cat.ok) throw new Error('expected catalog');

    const sd26 = resolveLibtvModel(cat.data, 'star-video2.6');
    if (!sd26.ok) throw new Error('expected seedance');
    const builtSd = buildLibtvQuotePayload(sd26.data, { resolution: '4K', duration: 10, enableSound: false, count: 2 });
    expect(builtSd.ok).toBe(true);
    if (builtSd.ok) {
      const p = builtSd.data.payload.params as Record<string, unknown>;
      expect(p.modeType).toBe('text2video');
      expect(p.resolution).toBe('4k');
      expect(p.duration).toBe(10);
      expect(p.enableSound).toBe('off');
      expect(p.search_enabled).toBe(1);
      expect(p.count).toBe(2);
    }

    // HappyWan uses uppercase "1080P"
    const hw = resolveLibtvModel(cat.data, 'happywan');
    if (!hw.ok) throw new Error('expected happywan');
    const builtHw = buildLibtvQuotePayload(hw.data, { resolution: '1080p' });
    expect(builtHw.ok).toBe(true);
    if (builtHw.ok) {
      expect((builtHw.data.payload.params as Record<string, unknown>).resolution).toBe('1080P');
    }

    // Seedream maps resolution to quality enum ("3K")
    const sr = resolveLibtvModel(cat.data, 'doubao-seedream-5-5');
    if (!sr.ok) throw new Error('expected seedream');
    const builtSr = buildLibtvQuotePayload(sr.data, { resolution: '3k' });
    expect(builtSr.ok).toBe(true);
    if (builtSr.ok) {
      expect((builtSr.data.payload.params as Record<string, unknown>).quality).toBe('3K');
    }

    // MAGI-2 rejects unsupported 4k
    const m2 = resolveLibtvModel(cat.data, 'magi-2');
    if (!m2.ok) throw new Error('expected magi-2');
    const badRes = buildLibtvQuotePayload(m2.data, { resolution: '4k' });
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) {
      expect(badRes.status).toBe('invalid_params');
      expect(badRes.error).toContain('1080p');
    }
  });

  it('switches to mixed2video and attaches videoListV2 + mixedList for reference videos, URLs, images, and audio', async () => {
    mockEndpoints();
    const cat = await fetchLibtvCatalog(CREDS);
    if (!cat.ok) throw new Error('expected catalog');
    const sd26 = resolveLibtvModel(cat.data, 'star-video2.6');
    if (!sd26.ok) throw new Error('expected seedance');

    const built = buildLibtvQuotePayload(sd26.data, {
      duration: 5,
      refVideoDurationSec: 8,
      refImageCount: 2,
      refAudioDurationSec: 6,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const p = built.data.payload.params as Record<string, unknown>;
    expect(p.modeType).toBe('mixed2video');
    expect(p.videoListV2).toEqual([{ url: 'https://example.invalid/ref.mp4', duration: 8 }]);
    expect((p.extendInfo as Record<string, unknown>).videoListV2).toEqual([
      { url: 'https://example.invalid/ref.mp4', duration: 8 },
    ]);
    expect(p.imageList).toEqual([
      'https://example.invalid/ref.jpg',
      'https://example.invalid/ref-2.jpg',
    ]);
    expect(p.audioListV2).toEqual([{ url: 'https://example.invalid/ref.mp3', duration: 6 }]);
    expect(p.mixedList).toEqual([
      { type: 'image', url: 'https://example.invalid/ref.jpg' },
      { type: 'image', url: 'https://example.invalid/ref-2.jpg' },
      { type: 'video', url: 'https://example.invalid/ref.mp4', duration: 8 },
      { type: 'audio', url: 'https://example.invalid/ref.mp3', duration: 6 },
    ]);
    expect(built.data.effectiveParams.refVideoDurationSec).toBe(8);
    expect(built.data.effectiveParams.refVideoCount).toBe(1);
    expect(built.data.effectiveParams.refImageCount).toBe(2);
    expect(built.data.effectiveParams.refAudioDurationSec).toBe(6);

    // Real uploaded refVideoUrls spread duration cleanly and reject non-http URLs
    const realUrlBuilt = buildLibtvQuotePayload(sd26.data, {
      refVideoUrls: ['https://libtv-res.liblib.art/a.mp4', 'https://libtv-res.liblib.art/b.mp4'],
      refVideoDurationSec: 10,
    });
    expect(realUrlBuilt.ok).toBe(true);
    if (realUrlBuilt.ok) {
      const rp = realUrlBuilt.data.payload.params as Record<string, unknown>;
      expect(rp.videoListV2).toEqual([
        { url: 'https://libtv-res.liblib.art/a.mp4', duration: 5 },
        { url: 'https://libtv-res.liblib.art/b.mp4', duration: 5 },
      ]);
      expect(realUrlBuilt.data.effectiveParams.refVideoCount).toBe(2);
    }

    expect(
      buildLibtvQuotePayload(sd26.data, { refVideoUrls: ['file:///tmp/bad.mp4'] }),
    ).toMatchObject({ ok: false, status: 'invalid_params' });
    expect(
      buildLibtvQuotePayload(sd26.data, { refVideoUrls: [] }),
    ).toMatchObject({ ok: false, status: 'invalid_params' });
    expect(
      buildLibtvQuotePayload(sd26.data, { refVideoUrls: ['https://'] }),
    ).toMatchObject({ ok: false, status: 'invalid_params' });
    expect(
      buildLibtvQuotePayload(sd26.data, { refVideoUrls: ['http://bad url'] }),
    ).toMatchObject({ ok: false, status: 'invalid_params' });
    expect(
      buildLibtvQuotePayload(sd26.data, {
        refVideoUrls: Array.from({ length: 21 }, (_, i) => `https://example.com/${i}.mp4`),
      }),
    ).toMatchObject({ ok: false, status: 'invalid_params' });

    // refVideoUrls without refVideoDurationSec omits duration and emits a warning
    const urlOnly = buildLibtvQuotePayload(sd26.data, {
      refVideoUrls: ['https://libtv-res.liblib.art/a.mp4'],
    });
    expect(urlOnly.ok).toBe(true);
    if (urlOnly.ok) {
      expect((urlOnly.data.payload.params as Record<string, unknown>).videoListV2).toEqual([
        { url: 'https://libtv-res.liblib.art/a.mp4' },
      ]);
      expect(urlOnly.data.effectiveParams.refVideoDurationSec).toBeUndefined();
      expect(urlOnly.data.warnings.some((w) => w.includes('ref_video_duration_sec'))).toBe(true);
    }

    // Multi-URL duration split never overshoots input total (e.g. 7 / 6)
    const split7by6 = buildLibtvQuotePayload(sd26.data, {
      refVideoUrls: Array.from({ length: 6 }, (_, i) => `https://example.com/v${i}.mp4`),
      refVideoDurationSec: 7,
    });
    expect(split7by6.ok).toBe(true);
    if (split7by6.ok) {
      const v2 = (split7by6.data.payload.params as { videoListV2: Array<{ duration: number }> })
        .videoListV2;
      const sum = v2.reduce((a, x) => a + x.duration, 0);
      expect(sum).toBeLessThanOrEqual(7.0000000001);
      expect(split7by6.data.effectiveParams.refVideoDurationSec).toBe(7);
    }

    // Image-only ref auto-selects singleImage2video (1), frames2video (2), mixed2video (3+)
    const oneImg = buildLibtvQuotePayload(sd26.data, { refImageCount: 1 });
    expect(oneImg.ok && oneImg.data.effectiveParams.modeType).toBe('singleImage2video');
    const twoImgs = buildLibtvQuotePayload(sd26.data, { refImageCount: 2 });
    expect(twoImgs.ok && twoImgs.data.effectiveParams.modeType).toBe('frames2video');
    const threeImgs = buildLibtvQuotePayload(sd26.data, { refImageCount: 3 });
    expect(threeImgs.ok && threeImgs.data.effectiveParams.modeType).toBe('mixed2video');

    // refImageCount + refAudioDurationSec picks mixed2video over audio2video when both exist
    const sdWithAudio = {
      ...sd26.data,
      schema: {
        ...sd26.data.schema,
        config: {
          ...sd26.data.schema.config,
          settings: {
            ...(sd26.data.schema.config.settings as Record<string, unknown>),
            audio2video: ['ratio', 'resolution', 'duration'],
          },
        },
      },
    };
    const imgAndAudio = buildLibtvQuotePayload(sdWithAudio, {
      refImageCount: 2,
      refAudioDurationSec: 6,
    });
    expect(imgAndAudio.ok && imgAndAudio.data.effectiveParams.modeType).toBe('mixed2video');
    const soloAudio = buildLibtvQuotePayload(sdWithAudio, { refAudioDurationSec: 6 });
    expect(soloAudio.ok && soloAudio.data.effectiveParams.modeType).toBe('audio2video');

    // refImageCount / refAudioDurationSec bounds & fallback warnings on text2video-only model
    expect(buildLibtvQuotePayload(sd26.data, { refImageCount: 0 })).toMatchObject({
      ok: false,
      status: 'invalid_params',
    });
    expect(buildLibtvQuotePayload(sd26.data, { refImageCount: 51 })).toMatchObject({
      ok: false,
      status: 'invalid_params',
    });
    expect(buildLibtvQuotePayload(sd26.data, { refAudioDurationSec: 0 })).toMatchObject({
      ok: false,
      status: 'invalid_params',
    });

    const m2 = resolveLibtvModel(cat.data, 'magi-2');
    if (m2.ok) {
      const noImgMode = buildLibtvQuotePayload(m2.data, { refImageCount: 1 });
      expect(noImgMode.ok).toBe(true);
      if (noImgMode.ok) {
        expect(noImgMode.data.warnings[0]).toContain('reference-image mode');
      }
      const noAudioMode = buildLibtvQuotePayload(m2.data, { refAudioDurationSec: 5 });
      expect(noAudioMode.ok).toBe(true);
      if (noAudioMode.ok) {
        expect(noAudioMode.data.warnings[0]).toContain('reference-audio mode');
      }
    }

    // extraParams.extendInfo merges with existing videoListV2 instead of wiping it
    const mergedExtend = buildLibtvQuotePayload(sd26.data, {
      refVideoDurationSec: 5,
      extraParams: { extendInfo: { customKey: 'ok' } },
    });
    expect(mergedExtend.ok).toBe(true);
    if (mergedExtend.ok) {
      const ext = (mergedExtend.data.payload.params as { extendInfo: Record<string, unknown> })
        .extendInfo;
      expect(ext.customKey).toBe('ok');
      expect(ext.videoListV2).toEqual([{ url: 'https://example.invalid/ref.mp4', duration: 5 }]);
    }
  });

  it('converts seconds to milliseconds for music_length_ms audio models and sanitizes extraParams', async () => {
    mockEndpoints();
    const cat = await fetchLibtvCatalog(CREDS);
    if (!cat.ok) throw new Error('expected catalog');
    const vm = resolveLibtvModel(cat.data, 'vocal-music');
    if (!vm.ok) throw new Error('expected vocal-music');

    const built = buildLibtvQuotePayload(vm.data, {
      duration: 60,
      promptChars: 120,
      extraParams: { customFlag: true, __proto__: { polluted: true } } as Record<string, unknown>,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const p = built.data.payload.params as Record<string, unknown>;
    expect(p.music_length_ms).toBe(60000);
    expect((p.prompt as string).length).toBe(120);
    expect(p.customFlag).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(built.data.effectiveParams.duration).toBe(60);
  });

  it('quotes single model with discount metadata and warns when enableSound is unsupported', async () => {
    mockEndpoints((body) => {
      if (body.model === 'magi-2') {
        return { code: 0, msg: '', data: { power: 60, originalPrice: 75, discountRatio: 0.8 } };
      }
      return { code: 0, msg: '', data: { power: 260, originalPrice: 260, discountRatio: 1 } };
    });

    const res = await quoteLibtvSingleModel(CREDS, 'MAGI-2', { duration: 5, enableSound: false });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.quote).toEqual({
      credits: 60,
      originalCredits: 75,
      discountRatio: 0.8,
      discounted: true,
    });
    expect(res.data.warnings?.[0]).toContain('enableSound');
  });

  it('compares models sorted by price and skips models that do not support requested resolution', async () => {
    const prices: Record<string, { power: number; originalPrice: number; discountRatio: number }> = {
      'star-video2.6': { power: 650, originalPrice: 650, discountRatio: 1 },
      'kling-v4-5': { power: 400, originalPrice: 400, discountRatio: 1 },
      happywan: { power: 120, originalPrice: 150, discountRatio: 0.8 },
      'magi-2': { power: 60, originalPrice: 60, discountRatio: 1 },
    };
    mockEndpoints((body) => ({
      code: 0,
      msg: '',
      data: prices[String(body.model)] ?? { power: 100, originalPrice: 100, discountRatio: 1 },
    }));

    // Request 4k: only Seedance 2.6 supports 4k in our fixture; others are skipped cleanly
    const cmp4k = await compareLibtvModels(CREDS, {
      type: 'video',
      params: { resolution: '4k' },
    });
    expect(cmp4k.ok).toBe(true);
    if (!cmp4k.ok) return;
    expect(cmp4k.data.quoted.map((m) => m.modelKey)).toEqual(['star-video2.6']);
    expect(cmp4k.data.skipped.length).toBe(3);

    // Price sort across all 1080p-capable models
    const cmp1080 = await compareLibtvModels(CREDS, {
      type: 'video',
      params: { resolution: '1080p' },
      sortBy: 'price',
    });
    expect(cmp1080.ok).toBe(true);
    if (!cmp1080.ok) return;
    expect(cmp1080.data.quoted.map((m) => m.modelKey)).toEqual([
      'magi-2',
      'happywan',
      'kling-v4-5',
      'star-video2.6',
    ]);
  });

  it('summarizes balance (including multi-package memberships) and computes affordability accurately', () => {
    const bal = summarizeLibtvBalance(
      [
        { name: 'member credits (1mo)', used: 91991, total: 92000, remaining: 9, resetAt: '2027-01-16T16:00:00.000Z' },
        { name: 'member credits (1mo) #2', used: 600, total: 1000, remaining: 400, resetAt: '2027-01-10T16:00:00.000Z' },
        { name: 'gift credits', used: 67300, total: 67320, remaining: 20, resetAt: null },
        { name: 'balance (credits)', used: 0, total: 429, remaining: 429, resetAt: null },
      ],
      '至尊版VIP',
      'live',
      '2026-12-29T08:00:00.000Z',
    );
    expect(bal).toEqual({
      source: 'live',
      asOf: '2026-12-29T08:00:00.000Z',
      plan: '至尊版VIP',
      usableCredits: 429,
      memberCreditsRemaining: 409,
      memberCreditsTotal: 93000,
      memberResetAt: '2027-01-10T16:00:00.000Z',
      giftCreditsRemaining: 20,
    });

    expect(computeLibtvAffordability(260, 29)).toEqual({
      affordable: false,
      remainingAfterRun: -231,
      maxRunsWithBalance: 0,
    });
    expect(computeLibtvAffordability(10, 29)).toEqual({
      affordable: true,
      remainingAfterRun: 19,
      maxRunsWithBalance: 2,
    });
    expect(computeLibtvAffordability(0, 29)).toEqual({
      affordable: true,
      remainingAfterRun: 29,
      maxRunsWithBalance: null,
    });
    expect(computeLibtvAffordability(260, null)).toBeNull();
  });

  it('coalesces concurrent catalog fetches, invalidates on token change, and does not cache degraded id=182 fallback', async () => {
    let specCalls = 0;
    let id182Ok = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url === TOOL_SPEC_URL) {
          specCalls += 1;
          return jsonRes(200, TOOL_SPEC_RESPONSE);
        }
        if (url === CATALOG_URL) {
          return id182Ok ? jsonRes(200, CATALOG_182_RESPONSE) : jsonRes(500, { code: 500, msg: 'tmp' });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }),
    );

    // Degraded fallback succeeds once, but is NOT cached
    const degraded = await fetchLibtvCatalog(CREDS);
    expect(degraded.ok).toBe(true);
    expect(specCalls).toBe(1);

    // Next call self-heals when id=182 recovers; concurrent calls coalesce to 1 fetch
    id182Ok = true;
    const [a, b] = await Promise.all([fetchLibtvCatalog(CREDS), fetchLibtvCatalog(CREDS)]);
    expect(a.ok && b.ok).toBe(true);
    expect(specCalls).toBe(2);

    // Switching token bypasses previous token's cache
    const switched = await fetchLibtvCatalog({ token: 'tok-other' });
    expect(switched.ok).toBe(true);
    expect(specCalls).toBe(3);
  });

  it('handles frameRatio without originalField, custom originalField in effectiveParams, and videoEdit2video duration_auto', async () => {
    mockEndpoints();
    const cat = await fetchLibtvCatalog(CREDS);
    if (!cat.ok) throw new Error('expected catalog');

    // videoEdit2video uses duration_auto: 0 from config.settings.videoEdit2video
    const sd26 = resolveLibtvModel(cat.data, 'star-video2.6');
    if (!sd26.ok) throw new Error('expected seedance');
    const editBuilt = buildLibtvQuotePayload(sd26.data, { modeType: 'videoEdit2video' });
    expect(editBuilt.ok).toBe(true);
    if (editBuilt.ok) {
      expect((editBuilt.data.payload.params as Record<string, unknown>).duration).toBe(0);
      expect(editBuilt.data.effectiveParams.modeType).toBe('videoEdit2video');
    }

    // Empty or invalid modeType rejected
    expect(buildLibtvQuotePayload(sd26.data, { modeType: '   ' })).toMatchObject({
      ok: false,
      status: 'invalid_params',
    });
    expect(buildLibtvQuotePayload(sd26.data, { modeType: 'bogusMode' })).toMatchObject({
      ok: false,
      status: 'invalid_params',
    });

    // Synthetic model with frameRatio (no originalField), custom res wire field, non-toggle `audio`, and string-typed duration enum
    const customModel = {
      modelKey: 'custom-v1',
      modelName: 'Custom V1',
      specModelName: 'Custom V1',
      aliasName: null,
      type: 'video' as const,
      modelVendor: 'custom',
      pricingRule: null,
      labels: [],
      vip: false,
      estimatedTime: null,
      webVisible: true,
      catalogOrder: 0,
      schema: {
        modelKey: 'custom-v1',
        modelName: 'Custom V1',
        modelVendor: 'custom',
        properties: {
          frameRatio: { default: '16:9', enum: ['16:9', '9:16'] },
          resolution: { default: '720p', enum: ['720p', '1080p'], originalField: 'video_res' },
          duration: { default: '5', enum: ['5', '10'], originalField: 'dur_str' },
          audio: { displayName: 'Reference Audio Upload', maxCount: 1 },
          generate_audio: { default: true, originalField: 'gen_audio' },
        },
        config: { settings: ['frameRatio', 'resolution', 'duration'] },
      },
    };

    const built = buildLibtvQuotePayload(customModel, {
      ratio: '9:16',
      resolution: '1080P',
      duration: 10,
      enableSound: false,
      promptChars: 50_000,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const p = built.data.payload.params as Record<string, unknown>;
    expect(p.frameRatio).toBe('9:16');
    expect(p.ratio).toBeUndefined();
    expect(p.video_res).toBe('1080p');
    expect(p.dur_str).toBe('10'); // preserves string wire type
    expect(p.audio).toBeUndefined(); // non-toggle audio field untouched
    expect(p.gen_audio).toBe(false);
    expect(built.data.effectiveParams.ratio).toBe('9:16');
    expect(built.data.effectiveParams.resolution).toBe('1080p');
    expect(built.data.effectiveParams.duration).toBe('10');
    expect(built.data.effectiveParams.enableSound).toBe(false);
    expect(built.data.effectiveParams.promptChars).toBe(20_000); // reflects clamped length
  });

  it('rejects non-numeric-only duration enum, always treats music_length_ms input as seconds, and warns when refVideoDurationSec hits non-ref model', () => {
    const autoOnlyModel = {
      modelKey: 'auto-dur',
      modelName: 'AutoDur',
      specModelName: 'AutoDur',
      aliasName: null,
      type: 'video' as const,
      modelVendor: 'test',
      pricingRule: null,
      labels: [],
      vip: false,
      estimatedTime: null,
      webVisible: true,
      catalogOrder: 0,
      schema: {
        modelKey: 'auto-dur',
        modelName: 'AutoDur',
        modelVendor: 'test',
        properties: {
          duration: { default: 'Auto', enum: ['Auto'] },
          modeType: { items: { singleImage2video: [1, 1] } },
        },
        config: { settings: { singleImage2video: ['duration'] } },
      },
    };
    expect(buildLibtvQuotePayload(autoOnlyModel, { duration: 5 })).toMatchObject({
      ok: false,
      status: 'invalid_params',
    });

    const refWarn = buildLibtvQuotePayload(autoOnlyModel, { refVideoDurationSec: 5 });
    expect(refWarn.ok).toBe(true);
    if (refWarn.ok) {
      expect(refWarn.data.effectiveParams.modeType).toBe('singleImage2video');
      expect(refWarn.data.warnings[0]).toContain('does not declare a reference-video mode');
    }

    const msBoundsModel = {
      ...autoOnlyModel,
      type: 'audio' as const,
      schema: {
        ...autoOnlyModel.schema,
        properties: {
          duration: { default: 30000, min: 10000, max: 300000, originalField: 'music_length_ms' },
        },
        config: {},
      },
    };
    const tooShort = buildLibtvQuotePayload(msBoundsModel, { duration: 5 });
    expect(tooShort.ok).toBe(false);
    if (!tooShort.ok) expect(tooShort.error).toContain('minimum 10s');

    const wayOver = buildLibtvQuotePayload(msBoundsModel, { duration: 601 });
    expect(wayOver.ok).toBe(false);
    if (!wayOver.ok) expect(wayOver.error).toContain('maximum 300s');
  });

  it('defaults flat-array image models with [0, N] image2image to text2image', () => {
    const flatSeedream = {
      modelKey: 'doubao-seedream-5-5',
      modelName: 'Seedream 5.5',
      specModelName: 'Seedream 5.5',
      aliasName: null,
      type: 'image' as const,
      modelVendor: 'Seedream',
      pricingRule: null,
      labels: [],
      vip: false,
      estimatedTime: null,
      webVisible: true,
      catalogOrder: 0,
      schema: {
        modelKey: 'doubao-seedream-5-5',
        modelName: 'Seedream 5.5',
        modelVendor: 'Seedream',
        properties: {
          quality: { default: '2K', enum: ['1.5K', '2K', '3K'], originalField: 'quality' },
          modeType: { items: { image2image: [0, 10] } },
        },
        config: { settings: ['quality'], generateTypes: { text: 65, image: 65 } },
      },
    };
    const built = buildLibtvQuotePayload(flatSeedream, { resolution: '3k' });
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.data.effectiveParams.modeType).toBe('text2image');
      expect(built.data.supportedOptions.modes).toEqual(['text2image', 'image2image']);
    }
  });

  it('compareLibtvModels quotes full pool before limit on sortBy=price, reports totalMatched, fails on partial 401, and preserves type on empty result', async () => {
    const prices: Record<string, number> = {
      'star-video2.6': 650,
      'kling-v4-5': 400,
      happywan: 120,
      'magi-2': 60,
    };
    mockEndpoints((body) => ({
      code: 0,
      msg: '',
      data: { power: prices[String(body.model)] ?? 999, originalPrice: prices[String(body.model)] ?? 999, discountRatio: 1 },
    }));

    // limit=2 with sortBy=price MUST still find magi-2 (4th in catalog) and happywan (3rd)
    const cheapest2 = await compareLibtvModels(CREDS, {
      type: 'video',
      sortBy: 'price',
      limit: 2,
    });
    expect(cheapest2.ok).toBe(true);
    if (cheapest2.ok) {
      expect(cheapest2.data.totalMatched).toBe(4);
      expect(cheapest2.data.quoted.map((m) => m.modelKey)).toEqual(['magi-2', 'happywan']);
    }

    // Empty query preserves type='video' instead of 'mixed'
    const emptyRes = await compareLibtvModels(CREDS, { query: 'no-such-model' });
    expect(emptyRes.ok).toBe(true);
    if (emptyRes.ok) {
      expect(emptyRes.data.type).toBe('video');
      expect(emptyRes.data.quoted).toEqual([]);
      expect(emptyRes.data.totalMatched).toBe(0);
    }

    // Partial 401 fails the whole comparison instead of silently dropping models
    mockEndpoints((body) => {
      if (body.model === 'happywan') return { code: 401, msg: '未登录', data: null };
      return { code: 0, msg: '', data: { power: 100, originalPrice: 100, discountRatio: 1 } };
    });
    const partial401 = await compareLibtvModels(CREDS, { models: ['star-video2.6', 'happywan'] });
    expect(partial401).toMatchObject({ ok: false, status: 'auth_expired' });
  });

  it('handles calculator HTTP and envelope error cases cleanly (including extra_msg)', async () => {
    // Envelope code != 0 surfaces extra_msg, deduplicates identical msg, and handles empty msg
    mockEndpoints(() => ({
      code: 10003,
      msg: '请求参数无效',
      extra_msg: 'magi-2.5: videoListV2 与 mixedList 的素材数量不一致',
      data: null,
    }));
    const badCode = await quoteLibtvSingleModel(CREDS, 'star-video2.6');
    expect(badCode).toMatchObject({ ok: false, status: 'error' });
    if (!badCode.ok) {
      expect(badCode.error).toContain('请求参数无效');
      expect(badCode.error).toContain('mixedList');
    }

    mockEndpoints(() => ({ code: 10003, msg: '', extra_msg: 'only extra', data: null }));
    const extraOnly = await quoteLibtvSingleModel(CREDS, 'star-video2.6');
    expect(extraOnly.ok).toBe(false);
    if (!extraOnly.ok) {
      expect(extraOnly.error).toBe('LibTV calculator error 10003: only extra');
    }

    mockEndpoints(() => ({ code: 10003, msg: 'same', extra_msg: 'same', data: null }));
    const dedupMsg = await quoteLibtvSingleModel(CREDS, 'star-video2.6');
    expect(dedupMsg.ok).toBe(false);
    if (!dedupMsg.ok) {
      expect(dedupMsg.error).toBe('LibTV calculator error 10003: same');
    }

    // Negative power
    mockEndpoints(() => ({ code: 0, msg: '', data: { power: -5 } }));
    const negPower = await quoteLibtvSingleModel(CREDS, 'star-video2.6');
    expect(negPower).toMatchObject({ ok: false, status: 'error' });

    // HTTP 401
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url === TOOL_SPEC_URL) return jsonRes(200, TOOL_SPEC_RESPONSE);
        if (url === CATALOG_URL) return jsonRes(200, CATALOG_182_RESPONSE);
        if (url === CALC_URL) return jsonRes(401, { msg: 'unauthorized' });
        throw new Error(`Unexpected URL: ${url}`);
      }),
    );
    const http401 = await quoteLibtvSingleModel(CREDS, 'star-video2.6');
    expect(http401).toMatchObject({ ok: false, status: 'auth_expired' });
  });
});
