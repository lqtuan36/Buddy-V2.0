import { initializeApp, getApps, getApp, FirebaseApp, FirebaseOptions } from 'firebase/app';
import {
  initializeAppCheck,
  ReCaptchaEnterpriseProvider,
  getToken,
  AppCheck,
} from 'firebase/app-check';
import {
  getAI,
  getGenerativeModel,
  GoogleAIBackend,
  AgentPlatformBackend,
  ResponseModality,
  AI,
  Part,
} from 'firebase/ai';
import { StorySceneCue, VoiceContextType, VoiceStyleMode } from '../types/domain';
import { normalizeVietnameseForTts } from './voiceService';

export type OfficialBuddyVoiceName = 'Puck' | 'Leda' | 'Zephyr';

export type TtsErrorCategory =
  | 'none'
  | 'firebase_config_missing'
  | 'wrong_firebase_webapp'
  | 'app_check_error'
  | 'model_unavailable'
  | 'bad_request_400'
  | 'quota_429'
  | 'server_5xx'
  | 'network_offline'
  | 'timeout'
  | 'invalid_wav'
  | 'autoplay_blocked'
  | 'api_config';

export interface AppCheckConfigResolution {
  valid: boolean;
  siteKeyPresent: boolean;
  siteKey: string;
  providerInput: string;
  resolvedProvider: 'recaptcha-enterprise' | 'none';
  defaultedToEnterprise: boolean;
  errorCode: 'NONE' | 'APPCHECK_SITE_KEY_MISSING' | 'UNSUPPORTED_APPCHECK_PROVIDER';
  message: string;
}

export interface FirebaseAiRuntimeStatus {
  firebaseConfigPresent: boolean;
  firebaseProjectId: string;
  firebaseAppId: string;
  isOfficialWebApp: boolean;
  appCheckInitialized: boolean;
  appCheckSiteKeyPresent: boolean;
  appCheckProvider: 'recaptcha-enterprise' | 'none';
  appCheckStatusMessage: string;
  aiLogicReady: boolean;
  configSource: 'vite-env' | 'firebase-hosting-init' | 'window-override' | 'missing';
}

export interface SynthesizedTtsAudioResult {
  wavBlob: Blob;
  pcmBytes: Uint8Array;
  durationSec: number;
  sampleRate: number;
  voiceName: OfficialBuddyVoiceName;
  styleMode: VoiceStyleMode;
  modelUsed: string;
  engineUsed: 'firebase-ai-logic-tts' | 'dev-server-gemini-tts';
}

export interface SynthesizedPodcastEpisodeResult {
  wavBlob: Blob;
  audioObjectUrl: string;
  actualDurationSeconds: number;
  exactDurationSec: number;
  sceneTimeline: StorySceneCue[];
  timelineSyncMethod: 'exact-per-scene-pcm' | 'word-ratio-calibrated-pcm';
  voiceId: OfficialBuddyVoiceName;
  voiceGender: 'male' | 'female';
  voiceVersion: string;
  modelUsed: string;
  engineUsed: 'firebase-ai-logic-tts' | 'dev-server-gemini-tts';
}

// ============================================================================
// BUDDY v2.2.3 – VIETNAMESE VOICE QUALITY HIERARCHY & 3-MODE EXPRESSION ENGINE
// Priority 1 (40%): Phát âm tiếng Việt (6 dấu thanh, rõ âm đầu/chính/cuối)
// Priority 2 (30%): Ngữ điệu tự nhiên (nhịp nói vừa phải cho trẻ 6–8 tuổi)
// Priority 3 (20%): Độ rõ chữ
// Priority 4 (10%): Tone bạn đồng hành ấm áp (mình - bạn, Puck / Leda)
// ============================================================================

export const VOICE_STYLE_COMPANION =
  'Nói tiếng Việt tự nhiên, rõ chữ, thanh điệu chính xác. Giọng trẻ trung, nhẹ nhàng, ấm áp, thân thiện như một người bạn đang trò chuyện với trẻ 6–8 tuổi. Nhịp nói vừa phải, nhấn nhẹ hành động quan trọng, không ra lệnh, không nói quá nhanh hoặc quá cao.';

export const VOICE_STYLE_STORYTELLING =
  'Kể chuyện bằng tiếng Việt tự nhiên, giọng êm dịu, giàu cảm xúc nhưng không cường điệu. Ngắt nghỉ theo ý nghĩa câu và diễn biến truyện. Phát âm rõ ràng, giữ chất giọng nhất quán, không diễn kịch quá mức.';

export const VOICE_STYLE_CELEBRATION =
  'Giọng vui tươi tự nhiên, hào hứng vừa phải, ấm áp như hai người bạn vừa cùng hoàn thành một điều thú vị. Không hét lớn, không chói tai và không kéo dài quá mức.';

export const PRIMARY_GEMINI_TTS_MODEL = 'gemini-3.8-flash-tts';
export const FALLBACK_GEMINI_TTS_MODEL = 'gemini-3.8-flash-lite-tts';
export const DEFAULT_TTS_CHUNK_TIMEOUT_MS = 25_000;

export const OFFICIAL_FIREBASE_PROJECT_ID = 'ai-buddy-913c2';
export const OFFICIAL_FIREBASE_WEB_APP_ID = '1:489153844318:web:68efc8b78e0d5ea3aa90cf';
export const SECONDARY_FIREBASE_WEB_APP_ID = '1:489153844318:web:f909e0ff28575edfaa90cf';
export const OFFICIAL_FIREBASE_MESSAGING_SENDER_ID = '489153844318';
export const OFFICIAL_FIREBASE_HOSTING_DOMAIN = 'ai-buddy-fpt.web.app';
export const OFFICIAL_APPCHECK_PROVIDER = 'recaptcha-enterprise';

const SAMPLE_RATE = 24000;
const BYTES_PER_SECOND = SAMPLE_RATE * 2; // 16-bit mono = 48,000 bytes/sec

// Per-model 429 cooldown tracker in memory so Buddy never hammers a rate-limited model
const modelQuotaCooldownUntil = new Map<string, number>();

export function isTtsModelInQuotaCooldown(modelName: string): boolean {
  const until = modelQuotaCooldownUntil.get(modelName) || 0;
  if (Date.now() < until) return true;
  if (until > 0) modelQuotaCooldownUntil.delete(modelName);
  return false;
}

export function recordTtsModelQuotaCooldown(modelName: string, errMessage: string): void {
  if (/429|RESOURCE_EXHAUSTED|quota|rate.?limit/i.test(errMessage)) {
    modelQuotaCooldownUntil.set(modelName, Date.now() + 60_000);
  }
}

export function clearTtsModelQuotaCooldowns(): void {
  modelQuotaCooldownUntil.clear();
}

/**
 * Strictly resolves official Gemini TTS voice names:
 * - Male -> Puck
 * - Female -> Leda (default) or Zephyr ONLY if explicitly chosen by parent.
 * Never silently replaces Leda with Zephyr or Kore.
 */
export function resolveOfficialBuddyVoiceName(
  gender?: string,
  requestedVoiceName?: string,
  femaleVoiceId?: string
): OfficialBuddyVoiceName {
  const cleanRequested = String(requestedVoiceName || '').trim();
  if (cleanRequested === 'Puck' || cleanRequested === 'Leda' || cleanRequested === 'Zephyr') {
    return cleanRequested;
  }
  if (gender === 'male') {
    return 'Puck';
  }
  const cleanFemale = String(femaleVoiceId || '').trim();
  if (cleanFemale === 'Leda') {
    return 'Leda';
  }
  if (cleanFemale === 'Zephyr') {
    return 'Zephyr';
  }
  return 'Leda';
}

export function resolveStyleModeFromContext(
  context?: VoiceContextType | 'podcast' | string
): VoiceStyleMode {
  const clean = String(context || 'chat').toLowerCase();
  if (clean === 'story' || clean === 'podcast') {
    return 'storytelling';
  }
  if (clean === 'celebration') {
    return 'celebration';
  }
  return 'companion';
}

export function buildBuddyVoiceStyleInstruction(
  context: VoiceContextType | 'podcast' | string,
  voiceName: OfficialBuddyVoiceName
): {
  mode: VoiceStyleMode;
  styleInstruction: string;
} {
  const mode = resolveStyleModeFromContext(context);
  const baseModeInstruction =
    mode === 'storytelling'
      ? VOICE_STYLE_STORYTELLING
      : mode === 'celebration'
      ? VOICE_STYLE_CELEBRATION
      : VOICE_STYLE_COMPANION;

  const voicePersonaAnchor =
    voiceName === 'Puck'
      ? 'Giọng bạn nhỏ nam (Puck) vui vẻ, năng động, rõ chữ, ấm áp. Chỉ đọc nguyên văn lời thoại tiếng Việt được cung cấp, tuyệt đối không đọc phần hướng dẫn phong cách.'
      : voiceName === 'Leda'
      ? 'Giọng cô bạn nhỏ (Leda) thân thiện, vui tính, ấm áp, rõ chữ của trẻ 6–8 tuổi. Chỉ đọc nguyên văn lời thoại tiếng Việt được cung cấp, tuyệt đối không đọc phần hướng dẫn phong cách.'
      : 'Giọng cô bạn nhỏ (Zephyr) rõ ràng, ấm áp, thân thiện, tự nhiên. Chỉ đọc nguyên văn lời thoại tiếng Việt được cung cấp, tuyệt đối không đọc phần hướng dẫn phong cách.';

  return {
    mode,
    styleInstruction: `${baseModeInstruction} ${voicePersonaAnchor}`,
  };
}

// ============================================================================
// FIREBASE APP, APP CHECK & FIREBASE AI LOGIC INITIALIZATION
// Project: ai-buddy-913c2 | Target: buddyfpt | URL: https://ai-buddy-fpt.web.app
// ============================================================================

let cachedFirebaseApp: FirebaseApp | null = null;
let cachedAppCheck: AppCheck | null = null;
let cachedFirebaseAi: AI | null = null;
let firebaseInitInFlightPromise: Promise<{
  app: FirebaseApp | null;
  ai: AI | null;
  appCheck: AppCheck | null;
  status: FirebaseAiRuntimeStatus;
  validationError?: string;
}> | null = null;
let cachedHostingInitConfig: FirebaseOptions | null | undefined = undefined;
let hostingInitFetchPromise: Promise<FirebaseOptions | null> | null = null;
let runtimeConfigSource: FirebaseAiRuntimeStatus['configSource'] = 'missing';
let runtimeAppCheckProvider: FirebaseAiRuntimeStatus['appCheckProvider'] = 'none';
let hasLoggedAppCheckNotice = false;

declare global {
  interface Window {
    __BUDDY_FIREBASE_CONFIG__?: FirebaseOptions;
    __BUDDY_APPCHECK_SITE_KEY__?: string;
    __BUDDY_APPCHECK_PROVIDER__?: string;
    __BUDDY_APPCHECK_DEBUG_TOKEN__?: string | boolean;
    __BUDDY_APPCHECK_TOKEN_MOCK__?: () => Promise<{ token: string }>;
    __BUDDY_FIREBASE_AI_TEST_MOCK__?: (params: {
      text: string;
      voiceName: OfficialBuddyVoiceName;
      styleMode: VoiceStyleMode;
      styleInstruction: string;
      modelName: string;
    }) => Promise<{ data: string; mimeType: string }>;
    FIREBASE_APPCHECK_DEBUG_TOKEN?: string | boolean;
  }
}

function getEnvVar(key: string): string {
  try {
    const metaEnv = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
    if (metaEnv && typeof metaEnv[key] === 'string') {
      return metaEnv[key]!.trim();
    }
  } catch {
    // Ignore import.meta access errors in non-Vite test runners
  }
  try {
    if (typeof process !== 'undefined' && process.env && typeof process.env[key] === 'string') {
      return process.env[key]!.trim();
    }
  } catch {
    // Ignore process access errors
  }
  return '';
}

/**
 * Checks whether the current browser hostname is the official production Firebase Hosting domain
 * (`ai-buddy-fpt.web.app` or `ai-buddy-913c2.web.app` / `ai-buddy-913c2.firebaseapp.com`).
 * On production, App Check debug tokens must NEVER be enabled.
 */
export function isProductionHostingDomain(hostnameInput?: string): boolean {
  const host = (
    hostnameInput !== undefined
      ? hostnameInput
      : typeof window !== 'undefined' && window.location
      ? window.location.hostname
      : ''
  )
    .trim()
    .toLowerCase();

  return (
    host === OFFICIAL_FIREBASE_HOSTING_DOMAIN ||
    host === `${OFFICIAL_FIREBASE_PROJECT_ID}.web.app` ||
    host === `${OFFICIAL_FIREBASE_PROJECT_ID}.firebaseapp.com`
  );
}

/**
 * Validates and resolves `VITE_FIREBASE_APPCHECK_PROVIDER` and `VITE_FIREBASE_APPCHECK_SITE_KEY`.
 *
 * Requirements (BUDDY v2.2.3 – FIX FIREBASE APP CHECK PROVIDER):
 * - Accepts `VITE_FIREBASE_APPCHECK_PROVIDER=recaptcha-enterprise` (and `enterprise` / `recaptcha_enterprise`).
 * - Uses `ReCaptchaEnterpriseProvider` exclusively (never `ReCaptchaV3Provider`).
 * - Does not require any key other than the registered `VITE_FIREBASE_APPCHECK_SITE_KEY`.
 * - If `VITE_FIREBASE_APPCHECK_PROVIDER` is omitted/empty when a valid Site Key is present,
 *   defaults to `recaptcha-enterprise` and logs a warning notice.
 * - If `VITE_FIREBASE_APPCHECK_SITE_KEY` is missing, reports `APPCHECK_SITE_KEY_MISSING` clearly
 *   and never pretends App Check is active.
 */
export function resolveAppCheckConfig(
  rawProviderOverride?: string,
  rawSiteKeyOverride?: string
): AppCheckConfigResolution {
  const rawSiteKey =
    rawSiteKeyOverride !== undefined
      ? rawSiteKeyOverride.trim()
      : (
          (typeof window !== 'undefined' && window.__BUDDY_APPCHECK_SITE_KEY__) ||
          getEnvVar('VITE_FIREBASE_APPCHECK_SITE_KEY')
        ).trim();

  const rawProvider =
    rawProviderOverride !== undefined
      ? rawProviderOverride.trim()
      : (
          (typeof window !== 'undefined' && window.__BUDDY_APPCHECK_PROVIDER__) ||
          getEnvVar('VITE_FIREBASE_APPCHECK_PROVIDER')
        ).trim();

  const normalizedProvider = rawProvider.toLowerCase().replace(/_/g, '-');
  const hasValidSiteKey = Boolean(
    rawSiteKey &&
      rawSiteKey !== 'MY_APPCHECK_SITE_KEY' &&
      rawSiteKey !== '<site key đã tạo>' &&
      rawSiteKey.length >= 10
  );

  // Reject unsupported providers (e.g. recaptcha-v3 / v3) so there is zero confusion with ReCaptchaV3Provider
  if (
    normalizedProvider !== '' &&
    normalizedProvider !== OFFICIAL_APPCHECK_PROVIDER &&
    normalizedProvider !== 'enterprise'
  ) {
    return {
      valid: false,
      siteKeyPresent: hasValidSiteKey,
      siteKey: '',
      providerInput: rawProvider,
      resolvedProvider: 'none',
      defaultedToEnterprise: false,
      errorCode: 'UNSUPPORTED_APPCHECK_PROVIDER',
      message: `UNSUPPORTED_APPCHECK_PROVIDER: Giá trị VITE_FIREBASE_APPCHECK_PROVIDER="${rawProvider}" không được hỗ trợ. Dự án ${OFFICIAL_FIREBASE_PROJECT_ID} (Web App AI Buddy) bắt buộc dùng "recaptcha-enterprise" (ReCaptchaEnterpriseProvider).`,
    };
  }

  if (!hasValidSiteKey) {
    return {
      valid: false,
      siteKeyPresent: false,
      siteKey: '',
      providerInput: rawProvider || OFFICIAL_APPCHECK_PROVIDER,
      resolvedProvider: 'none',
      defaultedToEnterprise: false,
      errorCode: 'APPCHECK_SITE_KEY_MISSING',
      message:
        'APPCHECK_SITE_KEY_MISSING: Thiếu cấu hình VITE_FIREBASE_APPCHECK_SITE_KEY cho Firebase App Check (reCAPTCHA Enterprise). App Check chưa hoạt động.',
    };
  }

  const defaultedToEnterprise = normalizedProvider === '';
  return {
    valid: true,
    siteKeyPresent: true,
    siteKey: rawSiteKey,
    providerInput: rawProvider || OFFICIAL_APPCHECK_PROVIDER,
    resolvedProvider: 'recaptcha-enterprise',
    defaultedToEnterprise,
    errorCode: 'NONE',
    message: defaultedToEnterprise
      ? 'VITE_FIREBASE_APPCHECK_PROVIDER không được khai báo; tự động mặc định sử dụng reCAPTCHA Enterprise (ReCaptchaEnterpriseProvider) với Site Key đã đăng ký.'
      : 'Đã kích hoạt Firebase App Check với ReCaptchaEnterpriseProvider (recaptcha-enterprise).',
  };
}

function getSynchronousFirebaseOptions(): {
  options: FirebaseOptions | null;
  source: FirebaseAiRuntimeStatus['configSource'];
} {
  if (typeof window !== 'undefined' && window.__BUDDY_FIREBASE_CONFIG__?.apiKey) {
    return {
      options: {
        projectId: OFFICIAL_FIREBASE_PROJECT_ID,
        authDomain: `${OFFICIAL_FIREBASE_PROJECT_ID}.firebaseapp.com`,
        storageBucket: `${OFFICIAL_FIREBASE_PROJECT_ID}.firebasestorage.app`,
        messagingSenderId: OFFICIAL_FIREBASE_MESSAGING_SENDER_ID,
        appId: OFFICIAL_FIREBASE_WEB_APP_ID,
        ...window.__BUDDY_FIREBASE_CONFIG__,
      },
      source: 'window-override',
    };
  }

  const apiKey = getEnvVar('VITE_FIREBASE_API_KEY');
  const appId = getEnvVar('VITE_FIREBASE_APP_ID') || OFFICIAL_FIREBASE_WEB_APP_ID;
  const projectId = getEnvVar('VITE_FIREBASE_PROJECT_ID') || OFFICIAL_FIREBASE_PROJECT_ID;
  const authDomain =
    getEnvVar('VITE_FIREBASE_AUTH_DOMAIN') || `${projectId}.firebaseapp.com`;
  const storageBucket =
    getEnvVar('VITE_FIREBASE_STORAGE_BUCKET') || `${projectId}.firebasestorage.app`;
  const messagingSenderId =
    getEnvVar('VITE_FIREBASE_MESSAGING_SENDER_ID') || OFFICIAL_FIREBASE_MESSAGING_SENDER_ID;

  if (apiKey && appId && apiKey !== 'MY_FIREBASE_API_KEY') {
    return {
      options: {
        apiKey,
        authDomain,
        projectId,
        storageBucket,
        messagingSenderId,
        appId,
      },
      source: 'vite-env',
    };
  }

  if (cachedHostingInitConfig?.apiKey && cachedHostingInitConfig?.appId) {
    return {
      options: cachedHostingInitConfig,
      source: 'firebase-hosting-init',
    };
  }

  return { options: null, source: 'missing' };
}

/**
 * Validates that the resolved FirebaseOptions belong to the official
 * Firebase Project (`ai-buddy-913c2`) and Web App 1 (`AI Buddy`: `1:489153844318:web:68efc8b78e0d5ea3aa90cf`),
 * and NOT Web App 2 (`buddy-ai`: `1:489153844318:web:f909e0ff28575edfaa90cf`) or another project.
 */
export function validateFirebaseWebAppConfig(options: FirebaseOptions | null): {
  valid: boolean;
  errorCode: 'NONE' | 'FIREBASE_CONFIG_MISSING' | 'WRONG_FIREBASE_WEB_APP';
  message: string;
} {
  if (!options || !options.apiKey || options.apiKey === 'MY_FIREBASE_API_KEY' || !options.appId) {
    return {
      valid: false,
      errorCode: 'FIREBASE_CONFIG_MISSING',
      message:
        'FIREBASE_CONFIG_MISSING: Thiếu cấu hình VITE_FIREBASE_API_KEY hoặc VITE_FIREBASE_APP_ID cho Web App AI Buddy (1:489153844318:web:68efc8b78e0d5ea3aa90cf).',
    };
  }

  if (options.projectId && options.projectId !== OFFICIAL_FIREBASE_PROJECT_ID) {
    return {
      valid: false,
      errorCode: 'WRONG_FIREBASE_WEB_APP',
      message: `WRONG_FIREBASE_WEB_APP: Sai Firebase Project ID (${options.projectId}). Phải sử dụng dự án chính thức ${OFFICIAL_FIREBASE_PROJECT_ID}.`,
    };
  }

  if (options.appId === SECONDARY_FIREBASE_WEB_APP_ID) {
    return {
      valid: false,
      errorCode: 'WRONG_FIREBASE_WEB_APP',
      message: `WRONG_FIREBASE_WEB_APP: Đang cấu hình nhầm sang Web App 2 (buddy-ai: ${SECONDARY_FIREBASE_WEB_APP_ID}). Vui lòng dùng Web App 1 chính thức AI Buddy (${OFFICIAL_FIREBASE_WEB_APP_ID}).`,
    };
  }

  if (options.appId !== OFFICIAL_FIREBASE_WEB_APP_ID) {
    return {
      valid: false,
      errorCode: 'WRONG_FIREBASE_WEB_APP',
      message: `WRONG_FIREBASE_WEB_APP: Firebase App ID (${options.appId}) không khớp với Web App 1 chính thức AI Buddy (${OFFICIAL_FIREBASE_WEB_APP_ID}).`,
    };
  }

  return { valid: true, errorCode: 'NONE', message: '' };
}

/**
 * On Firebase Hosting (`https://ai-buddy-fpt.web.app`), `/__/firebase/init.json` is automatically
 * served by Firebase Hosting with the linked Web App's public Firebase configuration.
 * This helper discovers it once per session if VITE_FIREBASE_* env vars were omitted at build time.
 */
async function resolveFirebaseOptionsAsync(): Promise<{
  options: FirebaseOptions | null;
  source: FirebaseAiRuntimeStatus['configSource'];
}> {
  const sync = getSynchronousFirebaseOptions();
  if (sync.options) {
    return sync;
  }

  if (cachedHostingInitConfig !== undefined) {
    return {
      options: cachedHostingInitConfig,
      source: cachedHostingInitConfig ? 'firebase-hosting-init' : 'missing',
    };
  }

  if (typeof window === 'undefined' || typeof fetch === 'undefined') {
    cachedHostingInitConfig = null;
    return { options: null, source: 'missing' };
  }

  if (!hostingInitFetchPromise) {
    hostingInitFetchPromise = (async () => {
      try {
        const res = await fetch('/__/firebase/init.json', { cache: 'no-store' });
        if (!res.ok) {
          cachedHostingInitConfig = null;
          return null;
        }
        const ct = res.headers.get('content-type') || '';
        if (!ct.includes('application/json')) {
          cachedHostingInitConfig = null;
          return null;
        }
        const json = (await res.json()) as FirebaseOptions;
        if (json && typeof json.apiKey === 'string' && typeof json.appId === 'string') {
          cachedHostingInitConfig = {
            projectId: 'ai-buddy-913c2',
            ...json,
          };
          return cachedHostingInitConfig;
        }
      } catch {
        // Not running on Firebase Hosting or init.json not present
      }
      cachedHostingInitConfig = null;
      return null;
    })();
  }

  const discovered = await hostingInitFetchPromise;
  return {
    options: discovered,
    source: discovered ? 'firebase-hosting-init' : 'missing',
  };
}

export function isFirebaseAiLogicConfigured(): boolean {
  if (typeof window !== 'undefined' && typeof window.__BUDDY_FIREBASE_AI_TEST_MOCK__ === 'function') {
    return true;
  }
  return Boolean(getSynchronousFirebaseOptions().options);
}

export function resetFirebaseAiRuntimeForTesting(): void {
  cachedFirebaseApp = null;
  cachedAppCheck = null;
  cachedFirebaseAi = null;
  firebaseInitInFlightPromise = null;
  cachedHostingInitConfig = undefined;
  hostingInitFetchPromise = null;
  runtimeConfigSource = 'missing';
  runtimeAppCheckProvider = 'none';
  hasLoggedAppCheckNotice = false;
}

/**
 * Ensures Firebase App, Firebase App Check (`ReCaptchaEnterpriseProvider` with `isTokenAutoRefreshEnabled: true`),
 * and Firebase AI Logic (`firebase/ai`) are initialized strictly ONCE and in the exact required order:
 * 1. Firebase App (`initializeApp`)
 * 2. Firebase App Check (`initializeAppCheck` with `ReCaptchaEnterpriseProvider`)
 * 3. Firebase AI Logic (`getAI`)
 */
export async function ensureFirebaseAiLogicInitialized(): Promise<{
  app: FirebaseApp | null;
  ai: AI | null;
  appCheck: AppCheck | null;
  status: FirebaseAiRuntimeStatus;
  validationError?: string;
}> {
  if (cachedFirebaseApp && cachedFirebaseAi) {
    return {
      app: cachedFirebaseApp,
      ai: cachedFirebaseAi,
      appCheck: cachedAppCheck,
      status: getFirebaseAiRuntimeStatus(),
    };
  }

  if (firebaseInitInFlightPromise) {
    return firebaseInitInFlightPromise;
  }

  const runInit = async (): Promise<{
    app: FirebaseApp | null;
    ai: AI | null;
    appCheck: AppCheck | null;
    status: FirebaseAiRuntimeStatus;
    validationError?: string;
  }> => {
    const { options, source } = await resolveFirebaseOptionsAsync();
    runtimeConfigSource = source;

    const validation = validateFirebaseWebAppConfig(options);
    if (!validation.valid || !options) {
      return {
        app: null,
        ai: null,
        appCheck: null,
        status: getFirebaseAiRuntimeStatus(),
        validationError: validation.message,
      };
    }

    const appCheckConfig = resolveAppCheckConfig();
    if (appCheckConfig.errorCode === 'UNSUPPORTED_APPCHECK_PROVIDER') {
      return {
        app: null,
        ai: null,
        appCheck: null,
        status: getFirebaseAiRuntimeStatus(),
        validationError: appCheckConfig.message,
      };
    }

    if (!cachedFirebaseApp) {
      cachedFirebaseApp = getApps().length > 0 ? getApp() : initializeApp(options);
    }

    // Step 2: Initialize Firebase App Check strictly ONCE with ReCaptchaEnterpriseProvider BEFORE getAI()
    if (!cachedAppCheck && typeof window !== 'undefined') {
      if (appCheckConfig.valid && appCheckConfig.siteKeyPresent) {
        if (appCheckConfig.defaultedToEnterprise && !hasLoggedAppCheckNotice) {
          hasLoggedAppCheckNotice = true;
          console.warn(`[Buddy Firebase App Check] ${appCheckConfig.message}`);
        }

        // Only allow developer-supplied debug token in non-production Preview/localhost environments, NEVER on ai-buddy-fpt.web.app
        if (!isProductionHostingDomain() && window.__BUDDY_APPCHECK_DEBUG_TOKEN__) {
          window.FIREBASE_APPCHECK_DEBUG_TOKEN = window.__BUDDY_APPCHECK_DEBUG_TOKEN__;
        }

        try {
          const provider = new ReCaptchaEnterpriseProvider(appCheckConfig.siteKey);
          cachedAppCheck = initializeAppCheck(cachedFirebaseApp, {
            provider,
            isTokenAutoRefreshEnabled: true,
          });
          runtimeAppCheckProvider = 'recaptcha-enterprise';
        } catch (err) {
          console.warn('[Buddy Firebase App Check] Initialization notice:', err);
        }
      } else if (!hasLoggedAppCheckNotice) {
        hasLoggedAppCheckNotice = true;
        console.warn(`[Buddy Firebase App Check] ${appCheckConfig.message}`);
      }
    }

    // Step 3: Initialize Firebase AI Logic after App Check
    if (!cachedFirebaseAi) {
      const backendPref = getEnvVar('VITE_FIREBASE_AI_BACKEND').toLowerCase();
      const backend =
        backendPref === 'vertex' || backendPref === 'agent_platform'
          ? new AgentPlatformBackend(getEnvVar('VITE_FIREBASE_AI_LOCATION') || 'global')
          : new GoogleAIBackend();
      cachedFirebaseAi = getAI(cachedFirebaseApp, { backend });
    }

    return {
      app: cachedFirebaseApp,
      ai: cachedFirebaseAi,
      appCheck: cachedAppCheck,
      status: getFirebaseAiRuntimeStatus(),
      validationError:
        appCheckConfig.errorCode === 'APPCHECK_SITE_KEY_MISSING'
          ? appCheckConfig.message
          : undefined,
    };
  };

  firebaseInitInFlightPromise = runInit().finally(() => {
    firebaseInitInFlightPromise = null;
  });

  return firebaseInitInFlightPromise;
}

/**
 * Verifies that Firebase App Check is initialized with `ReCaptchaEnterpriseProvider`
 * and can obtain a valid App Check token for Firebase AI Logic requests.
 */
export async function verifyFirebaseAppCheckToken(forceRefresh = false): Promise<{
  ok: boolean;
  tokenPresent: boolean;
  provider: 'recaptcha-enterprise' | 'none';
  message: string;
}> {
  const appCheckConfig = resolveAppCheckConfig();
  if (!appCheckConfig.valid) {
    return {
      ok: false,
      tokenPresent: false,
      provider: 'none',
      message: appCheckConfig.message,
    };
  }

  if (typeof window !== 'undefined' && typeof window.__BUDDY_APPCHECK_TOKEN_MOCK__ === 'function') {
    try {
      const mocked = await window.__BUDDY_APPCHECK_TOKEN_MOCK__();
      const hasToken = Boolean(mocked?.token && mocked.token.trim().length > 0);
      return {
        ok: hasToken,
        tokenPresent: hasToken,
        provider: 'recaptcha-enterprise',
        message: hasToken
          ? 'Firebase App Check (ReCaptchaEnterpriseProvider) đã cấp App Check token hợp lệ cho Firebase AI Logic.'
          : 'APPCHECK_TOKEN_EMPTY: Không nhận được token từ ReCaptchaEnterpriseProvider.',
      };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        tokenPresent: false,
        provider: 'recaptcha-enterprise',
        message: `APPCHECK_TOKEN_ERROR: ${detail}`,
      };
    }
  }

  const init = await ensureFirebaseAiLogicInitialized();
  if (!init.appCheck) {
    return {
      ok: false,
      tokenPresent: false,
      provider: runtimeAppCheckProvider,
      message:
        init.validationError ||
        'APPCHECK_NOT_INITIALIZED: Firebase App Check chưa được khởi tạo (kiểm tra VITE_FIREBASE_APPCHECK_SITE_KEY).',
    };
  }

  try {
    const tokenResult = await getToken(init.appCheck, forceRefresh);
    const hasToken = Boolean(tokenResult?.token && tokenResult.token.trim().length > 0);
    return {
      ok: hasToken,
      tokenPresent: hasToken,
      provider: 'recaptcha-enterprise',
      message: hasToken
        ? 'Firebase App Check (ReCaptchaEnterpriseProvider) đã cấp App Check token hợp lệ cho Firebase AI Logic.'
        : 'APPCHECK_TOKEN_EMPTY: Không nhận được token từ ReCaptchaEnterpriseProvider.',
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      tokenPresent: false,
      provider: 'recaptcha-enterprise',
      message: `APPCHECK_TOKEN_ERROR: ${detail}`,
    };
  }
}

export function getFirebaseAiRuntimeStatus(): FirebaseAiRuntimeStatus {
  const sync = getSynchronousFirebaseOptions();
  const validation = validateFirebaseWebAppConfig(sync.options);
  const appCheckConfig = resolveAppCheckConfig();
  const hasConfig = Boolean(sync.options?.apiKey && sync.options?.appId);
  const appId = String(sync.options?.appId || OFFICIAL_FIREBASE_WEB_APP_ID);
  const isAppCheckInit = Boolean(cachedAppCheck) && runtimeAppCheckProvider === 'recaptcha-enterprise';

  return {
    firebaseConfigPresent: hasConfig && validation.valid,
    firebaseProjectId: String(sync.options?.projectId || OFFICIAL_FIREBASE_PROJECT_ID),
    firebaseAppId: appId,
    isOfficialWebApp: appId === OFFICIAL_FIREBASE_WEB_APP_ID,
    appCheckInitialized: isAppCheckInit,
    appCheckSiteKeyPresent: appCheckConfig.siteKeyPresent,
    appCheckProvider: isAppCheckInit ? 'recaptcha-enterprise' : 'none',
    appCheckStatusMessage: isAppCheckInit
      ? 'Firebase App Check (ReCaptchaEnterpriseProvider) đã hoạt động.'
      : appCheckConfig.message,
    aiLogicReady: (Boolean(cachedFirebaseAi) || hasConfig) && validation.valid && appCheckConfig.errorCode !== 'UNSUPPORTED_APPCHECK_PROVIDER',
    configSource: sync.options ? sync.source : runtimeConfigSource,
  };
}

// ============================================================================
// WAV & PCM 24kHz 16-BIT MONO PROCESSING (BROWSER-NATIVE UINT8ARRAY / DATAVIEW)
// Handles both complete RIFF/WAVE responses and raw PCM (audio/pcm;rate=24000, audio/L16)
// ============================================================================

export function decodeBase64ToBytes(base64: string): Uint8Array {
  const clean = base64.replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
  if (typeof atob === 'function') {
    const binary = atob(clean);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }
  const buf = Buffer.from(clean, 'base64');
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  let out = '';
  const end = Math.min(bytes.length, offset + length);
  for (let i = offset; i < end; i++) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

function writeAscii(view: DataView, offset: number, str: string): void {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i));
  }
}

/**
 * Checks whether an audio byte buffer already starts with a valid RIFF/WAVE header.
 */
export function isRiffWavBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 44) return false;
  return readAscii(bytes, 0, 4) === 'RIFF' && readAscii(bytes, 8, 4) === 'WAVE';
}

/**
 * Wraps raw 16-bit signed little-endian PCM bytes into a complete 44-byte RIFF/WAVE byte array.
 */
export function buildWavBytesFromPcm(
  pcmBytes: Uint8Array,
  sampleRate = SAMPLE_RATE,
  numChannels = 1,
  bitsPerSample = 16
): Uint8Array {
  const evenByteLength = pcmBytes.byteLength - (pcmBytes.byteLength % 2);
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;

  const wavBuffer = new ArrayBuffer(44 + evenByteLength);
  const view = new DataView(wavBuffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + evenByteLength, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true); // Subchunk1Size (16 for PCM)
  view.setUint16(20, 1, true); // AudioFormat (1 = Linear PCM)
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(view, 36, 'data');
  view.setUint32(40, evenByteLength, true);

  const wavBytes = new Uint8Array(wavBuffer);
  wavBytes.set(pcmBytes.subarray(0, evenByteLength), 44);
  return wavBytes;
}

export function buildWavBlobFromPcm(
  pcmBytes: Uint8Array,
  sampleRate = SAMPLE_RATE,
  numChannels = 1,
  bitsPerSample = 16
): Blob {
  const wavBytes = buildWavBytesFromPcm(pcmBytes, sampleRate, numChannels, bitsPerSample);
  return new Blob([wavBytes.buffer as ArrayBuffer], { type: 'audio/wav' });
}

/**
 * Parses either a complete RIFF/WAVE buffer or raw PCM (audio/pcm;rate=24000, audio/L16)
 * into normalized 24,000 Hz, 16-bit signed LE, mono PCM bytes.
 */
export function parseAudioBytesToNormalizedPcm24kMono(
  rawBytes: Uint8Array,
  mimeType = 'audio/pcm;rate=24000'
): {
  pcmBytes: Uint8Array;
  sourceSampleRate: number;
  sourceChannels: number;
  wasRiffWav: boolean;
} {
  let audioFormat = 1; // 1 = PCM, 3 = IEEE Float
  let numChannels = 1;
  let sampleRate = SAMPLE_RATE;
  let bitsPerSample = 16;
  let dataSlice = rawBytes;
  let wasRiffWav = false;

  const rateMatch = String(mimeType).match(/rate=(\d+)/i);
  if (rateMatch) {
    const parsedRate = parseInt(rateMatch[1], 10);
    if (parsedRate >= 8000 && parsedRate <= 96000) {
      sampleRate = parsedRate;
    }
  }

  if (isRiffWavBytes(rawBytes)) {
    wasRiffWav = true;
    const view = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
    let offset = 12;
    let foundData = false;

    while (offset + 8 <= rawBytes.byteLength) {
      const chunkId = readAscii(rawBytes, offset, 4);
      const chunkSize = view.getUint32(offset + 4, true);
      const chunkDataStart = offset + 8;

      if (chunkId === 'fmt ' && chunkSize >= 16 && chunkDataStart + 16 <= rawBytes.byteLength) {
        audioFormat = view.getUint16(chunkDataStart, true);
        numChannels = Math.max(1, view.getUint16(chunkDataStart + 2, true));
        sampleRate = view.getUint32(chunkDataStart + 4, true) || SAMPLE_RATE;
        bitsPerSample = view.getUint16(chunkDataStart + 14, true) || 16;
      } else if (chunkId === 'data') {
        const safeEnd = Math.min(rawBytes.byteLength, chunkDataStart + chunkSize);
        dataSlice = rawBytes.subarray(chunkDataStart, safeEnd);
        foundData = true;
        break;
      }
      offset = chunkDataStart + chunkSize + (chunkSize % 2);
    }

    if (!foundData) {
      dataSlice = rawBytes.subarray(44);
    }
  }

  const isBigEndianL16 =
    !wasRiffWav && /audio\/L16/i.test(mimeType) && !/endianness=little/i.test(mimeType);

  if (
    audioFormat === 1 &&
    numChannels === 1 &&
    sampleRate === SAMPLE_RATE &&
    bitsPerSample === 16 &&
    !isBigEndianL16
  ) {
    const evenLen = dataSlice.byteLength - (dataSlice.byteLength % 2);
    const out = new Uint8Array(evenLen);
    out.set(dataSlice.subarray(0, evenLen));
    return {
      pcmBytes: out,
      sourceSampleRate: sampleRate,
      sourceChannels: numChannels,
      wasRiffWav,
    };
  }

  const bytesPerSample = Math.max(1, Math.floor(bitsPerSample / 8));
  const frameSize = bytesPerSample * numChannels;
  const totalFrames = Math.floor(dataSlice.byteLength / frameSize);
  const monoFloat = new Float32Array(totalFrames);
  const sliceView = new DataView(dataSlice.buffer, dataSlice.byteOffset, dataSlice.byteLength);

  for (let f = 0; f < totalFrames; f++) {
    let sum = 0;
    for (let ch = 0; ch < numChannels; ch++) {
      const pos = f * frameSize + ch * bytesPerSample;
      let sampleVal = 0;
      if (audioFormat === 3 && bitsPerSample === 32 && pos + 4 <= dataSlice.byteLength) {
        sampleVal = sliceView.getFloat32(pos, true);
      } else if (bitsPerSample === 8) {
        sampleVal = (sliceView.getUint8(pos) - 128) / 128;
      } else if (bitsPerSample === 16 && pos + 2 <= dataSlice.byteLength) {
        sampleVal = sliceView.getInt16(pos, !isBigEndianL16) / 32768;
      } else if (bitsPerSample === 32 && pos + 4 <= dataSlice.byteLength) {
        sampleVal = sliceView.getInt32(pos, true) / 2147483648;
      }
      sum += sampleVal;
    }
    monoFloat[f] = Math.max(-1, Math.min(1, sum / numChannels));
  }

  let resampledFloat = monoFloat;
  if (sampleRate !== SAMPLE_RATE && monoFloat.length > 1) {
    const outLength = Math.max(1, Math.round((monoFloat.length * SAMPLE_RATE) / sampleRate));
    resampledFloat = new Float32Array(outLength);
    const ratio = sampleRate / SAMPLE_RATE;
    for (let i = 0; i < outLength; i++) {
      const srcPos = i * ratio;
      const idx0 = Math.floor(srcPos);
      const idx1 = Math.min(monoFloat.length - 1, idx0 + 1);
      const frac = srcPos - idx0;
      resampledFloat[i] = monoFloat[idx0] * (1 - frac) + monoFloat[idx1] * frac;
    }
  }

  const outBuffer = new ArrayBuffer(resampledFloat.length * 2);
  const outView = new DataView(outBuffer);
  for (let i = 0; i < resampledFloat.length; i++) {
    const clamped = Math.max(-1, Math.min(1, resampledFloat[i]));
    const int16 = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    outView.setInt16(i * 2, int16, true);
  }

  return {
    pcmBytes: new Uint8Array(outBuffer),
    sourceSampleRate: sampleRate,
    sourceChannels: numChannels,
    wasRiffWav,
  };
}

export function concatenateUint8Arrays(arrays: Uint8Array[]): Uint8Array {
  const totalLength = arrays.reduce((sum, arr) => sum + arr.byteLength, 0);
  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const arr of arrays) {
    result.set(arr, offset);
    offset += arr.byteLength;
  }
  return result;
}

// ============================================================================
// ERROR CLASSIFICATION & SELECTIVE MODEL FALLBACK POLICY
// ============================================================================

/**
 * Determines whether a failure on `PRIMARY_GEMINI_TTS_MODEL` (`gemini-3.8-flash-tts`)
 * should fall back to `FALLBACK_GEMINI_TTS_MODEL` (`gemini-3.8-flash-lite-tts`).
 *
 * Strict rule (Requirement 2 & 3):
 * - NEVER fall back to mask 400 (INVALID_ARGUMENT / bad request structure),
 *   401/403 (auth / API not enabled / permission denied), App Check errors,
 *   missing Firebase config, or explicit user AbortError.
 * - ONLY fall back on transient model/quota/capacity errors: 429 (rate limit/quota),
 *   5xx (500, 502, 503, 504, INTERNAL, UNAVAILABLE), timeout, or 404 model unavailability.
 */
export function shouldFallbackToSecondaryTtsModel(err: unknown): boolean {
  const detail = err instanceof Error ? err.message : String(err || '');
  if (!detail) return false;

  if (/AbortError|aborted/i.test(detail)) {
    return false;
  }
  if (/400|INVALID_ARGUMENT|bad.?request|systemInstruction|speechMetadata|temperature|topP|topK|candidateCount/i.test(detail)) {
    return false;
  }
  if (/app.?check|recaptcha|appCheck/i.test(detail)) {
    return false;
  }
  if (/NO_API_KEY|NO_APP_ID|NO_PROJECT_ID|FIREBASE_CONFIG_MISSING|WRONG_FIREBASE_WEB_APP/i.test(detail)) {
    return false;
  }
  if (/401|403|PERMISSION_DENIED|UNAUTHENTICATED|API_NOT_ENABLED|api-not-enabled|API_KEY_INVALID/i.test(detail)) {
    return false;
  }

  return /429|RESOURCE_EXHAUSTED|quota|rate.?limit|500|502|503|504|INTERNAL|UNAVAILABLE|DEADLINE_EXCEEDED|timeout|CHUNK_TIMEOUT|404|NOT_FOUND|model.?not.?found|not.?supported/i.test(
    detail
  );
}

/**
 * Classifies errors into the 10 mandatory Buddy v2.2.3 error categories (Section XI & Section V):
 * 1. firebase_config_missing (Thiếu Firebase Config)
 * 2. wrong_firebase_webapp (Sai Firebase Web App)
 * 3. app_check_error (App Check bị từ chối)
 * 4. model_unavailable (Gemini model không khả dụng)
 * 5. bad_request_400 (Gemini trả 400)
 * 6. quota_429 (Gemini trả 429)
 * 7. server_5xx (Gemini trả 5xx)
 * 8. network_offline (Không có mạng / mất kết nối)
 * 9. invalid_wav (Audio không hợp lệ / thiết bị không phát được âm thanh)
 * 10. autoplay_blocked (Trình duyệt chặn autoplay)
 */
export function classifyTtsError(err: unknown): {
  category: TtsErrorCategory;
  userFriendlyMessage: string;
  technicalDetail: string;
} {
  const detail = err instanceof Error ? err.message : String(err || '');

  // 10. Trình duyệt chặn autoplay
  if (/NotAllowedError|play\(\) failed because the user didn't interact/i.test(detail)) {
    return {
      category: 'autoplay_blocked',
      userFriendlyMessage: 'Bạn chạm nút “Nghe Buddy nói” để mình đọc cho bạn nghe nhé!',
      technicalDetail: detail,
    };
  }

  // 1. Thiếu Firebase Config
  if (/NO_API_KEY|NO_APP_ID|NO_PROJECT_ID|FIREBASE_CONFIG_MISSING/i.test(detail)) {
    return {
      category: 'firebase_config_missing',
      userFriendlyMessage:
        'Chưa cấu hình đầy đủ Firebase AI Logic (VITE_FIREBASE_API_KEY / VITE_FIREBASE_APP_ID) cho Web App AI Buddy.',
      technicalDetail: detail,
    };
  }

  // 2. Sai Firebase Web App
  if (/WRONG_FIREBASE_WEB_APP|f909e0ff28575edfaa90cf/i.test(detail)) {
    return {
      category: 'wrong_firebase_webapp',
      userFriendlyMessage:
        'Cấu hình Firebase Web App chưa đúng (cần dùng Web App 1 AI Buddy: 1:489153844318:web:68efc8b78e0d5ea3aa90cf).',
      technicalDetail: detail,
    };
  }

  // 3. App Check bị từ chối hoặc thiếu Site Key / sai Provider
  if (/APPCHECK_SITE_KEY_MISSING/i.test(detail)) {
    return {
      category: 'app_check_error',
      userFriendlyMessage:
        'Chưa cấu hình VITE_FIREBASE_APPCHECK_SITE_KEY cho Firebase App Check (reCAPTCHA Enterprise). Ba mẹ vui lòng bổ sung Site Key đã đăng ký nhé!',
      technicalDetail: detail,
    };
  }

  if (/UNSUPPORTED_APPCHECK_PROVIDER/i.test(detail)) {
    return {
      category: 'app_check_error',
      userFriendlyMessage:
        'Cấu hình VITE_FIREBASE_APPCHECK_PROVIDER không hợp lệ. Vui lòng đặt giá trị là "recaptcha-enterprise" (ReCaptchaEnterpriseProvider).',
      technicalDetail: detail,
    };
  }

  if (/app.?check|recaptcha|appCheck|APPCHECK_TOKEN/i.test(detail)) {
    const isProd = isProductionHostingDomain();
    return {
      category: 'app_check_error',
      userFriendlyMessage: isProd
        ? 'Xác thực Firebase App Check (reCAPTCHA Enterprise) bị từ chối trên ai-buddy-fpt.web.app. Ba mẹ vui lòng kiểm tra Site Key của Web App AI Buddy nhé!'
        : 'Xác thực Firebase App Check (reCAPTCHA Enterprise) bị từ chối trên môi trường Preview. Vui lòng thêm domain Preview vào reCAPTCHA Enterprise hoặc bật App Check Debug Token trên trình duyệt.',
      technicalDetail: detail,
    };
  }

  // 5. Gemini trả 400
  if (/400|INVALID_ARGUMENT|bad.?request/i.test(detail)) {
    return {
      category: 'bad_request_400',
      userFriendlyMessage:
        'Yêu cầu tạo giọng đọc Gemini TTS không hợp lệ (400 Bad Request). Vui lòng kiểm tra cấu hình speechConfig.',
      technicalDetail: detail,
    };
  }

  // 4. Gemini model không khả dụng
  if (/404|NOT_FOUND|model.?not.?found|not.?supported|MODEL_UNAVAILABLE/i.test(detail)) {
    return {
      category: 'model_unavailable',
      userFriendlyMessage:
        'Model giọng đọc Gemini TTS hiện chưa khả dụng trên dự án. Bạn thử lại sau nhé!',
      technicalDetail: detail,
    };
  }

  // 6. Gemini trả 429
  if (/429|RESOURCE_EXHAUSTED|quota|rate.?limit/i.test(detail)) {
    return {
      category: 'quota_429',
      userFriendlyMessage:
        'Giọng đọc của Buddy đang nghỉ giải lao một chút do hết lượt gọi tạm thời (429). Bạn thử lại sau ít phút nhé!',
      technicalDetail: detail,
    };
  }

  // 401/403 API / Auth config
  if (/API_NOT_ENABLED|api-not-enabled|PERMISSION_DENIED|UNAUTHENTICATED|API_KEY_INVALID|401|403/i.test(detail)) {
    return {
      category: 'api_config',
      userFriendlyMessage:
        'Dịch vụ Firebase AI Logic hoặc quyền truy cập Gemini API (401/403) chưa được bật trên Firebase Console.',
      technicalDetail: detail,
    };
  }

  // 8. Không có mạng / Mất kết nối
  if (
    /Failed to fetch|NetworkError|ERR_INTERNET_DISCONNECTED|OFFLINE|network.?error|ECONNREFUSED|ENOTFOUND/i.test(
      detail
    ) ||
    (typeof navigator !== 'undefined' && navigator.onLine === false)
  ) {
    return {
      category: 'network_offline',
      userFriendlyMessage:
        'Không có kết nối mạng. Bạn kiểm tra Wi-Fi/Internet rồi bấm thử lại cùng mình nhé!',
      technicalDetail: detail,
    };
  }

  if (/timeout|CHUNK_TIMEOUT|DEADLINE_EXCEEDED|AbortError|ETIMEDOUT/i.test(detail)) {
    return {
      category: 'timeout',
      userFriendlyMessage: 'Kết nối giọng đọc hơi chậm một chút. Bạn bấm thử lại cùng mình nhé!',
      technicalDetail: detail,
    };
  }

  // 9. Audio không hợp lệ / Thiết bị không phát được âm thanh
  if (/EMPTY_PCM|WAV|RIFF|invalid_wav|NO_AUDIO_INLINE_DATA|AUDIO_ELEMENT_ERROR|MEDIA_ERR/i.test(detail)) {
    return {
      category: 'invalid_wav',
      userFriendlyMessage:
        'Không nhận được dữ liệu âm thanh WAV hợp lệ hoặc thiết bị không phát được âm thanh. Bạn thử lại nhé!',
      technicalDetail: detail,
    };
  }

  // 7. Gemini trả 5xx
  return {
    category: 'server_5xx',
    userFriendlyMessage: 'Ôi, dịch vụ giọng đọc Gemini đang bận một chút (5xx). Bạn thử bấm nghe lại nhé!',
    technicalDetail: detail,
  };
}

async function withChunkTimeout<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs = DEFAULT_TTS_CHUNK_TIMEOUT_MS,
  parentSignal?: AbortSignal
): Promise<T> {
  if (parentSignal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  parentSignal?.addEventListener('abort', onParentAbort, { once: true });

  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`CHUNK_TIMEOUT: Quá thời gian chờ tạo giọng đọc (${timeoutMs}ms).`));
    }, timeoutMs);
  });

  try {
    return await Promise.race([work(controller.signal), timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
    parentSignal?.removeEventListener('abort', onParentAbort);
  }
}

// ============================================================================
// CORE FIREBASE AI LOGIC TTS SEGMENT SYNTHESIZER
// ============================================================================

function extractFirstInlineAudioFromResponse(
  response: {
    inlineDataParts?: () => Array<{ inlineData: { data: string; mimeType: string } }> | undefined;
    candidates?: Array<{ content?: { parts?: Part[] } }>;
  }
): { data: string; mimeType: string } | null {
  const inlineParts = response.inlineDataParts?.();
  if (inlineParts && inlineParts.length > 0 && inlineParts[0]?.inlineData?.data) {
    return {
      data: inlineParts[0].inlineData.data,
      mimeType: inlineParts[0].inlineData.mimeType || 'audio/pcm;rate=24000',
    };
  }

  const candidateParts = response.candidates?.[0]?.content?.parts || [];
  for (const part of candidateParts) {
    const maybeInline = (part as { inlineData?: { data?: string; mimeType?: string } }).inlineData;
    if (maybeInline?.data) {
      return {
        data: maybeInline.data,
        mimeType: maybeInline.mimeType || 'audio/pcm;rate=24000',
      };
    }
  }
  return null;
}

/**
 * Calls Firebase AI Logic (`firebase/ai`) for Gemini 3.8 TTS using the official request schema:
 * - `responseModalities: [ResponseModality.AUDIO]`
 * - `speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName` ('Puck' | 'Leda' | 'Zephyr')
 * - `TextPart.text` = exact transcript to read
 * - `TextPart.speechMetadata.style` = style guidance
 *
 * Strictly NEVER sets `systemInstruction`, `temperature`, `topP`, `topK`, or `candidateCount`
 * on Gemini 3.8 TTS models and NEVER retries a 400 error with another invalid configuration (Section 3.3).
 */
export async function callFirebaseAiLogicModelForTts(
  ai: AI,
  modelName: string,
  cleanText: string,
  voiceName: OfficialBuddyVoiceName,
  styleInstruction: string,
  signal?: AbortSignal
): Promise<{ data: string; mimeType: string }> {
  const model = getGenerativeModel(ai, {
    model: modelName,
    generationConfig: {
      responseModalities: [ResponseModality.AUDIO],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName,
          },
        },
      },
    },
  });

  const structuredPart: Part = {
    type: 'text',
    text: cleanText,
    speechMetadata: {
      style: styleInstruction,
    },
  };

  const result = await model.generateContent([structuredPart], signal ? { signal } : undefined);
  const extracted = extractFirstInlineAudioFromResponse(result.response);
  if (extracted) {
    return extracted;
  }

  throw new Error('NO_AUDIO_INLINE_DATA_FROM_FIREBASE_AI');
}

// In-flight deduplication map so React StrictMode double-mounts or simultaneous re-renders
// never trigger duplicate Gemini TTS calls for the exact same utterance.
const inFlightSegmentSyntheses = new Map<string, Promise<SynthesizedTtsAudioResult>>();

/**
 * Synthesizes a single Vietnamese speech segment exclusively via Official Firebase AI Logic Web SDK
 * (`firebase/ai` -> `gemini-3.8-flash-tts`, selective fallback `gemini-3.8-flash-lite-tts`).
 *
 * Section VII.1 & XI Guarantees:
 * - Does NOT require or call any Express backend (`/api/tts` is never called).
 * - Does NOT add a second WAV header if the response is already a complete RIFF/WAVE file.
 * - Deduplicates concurrent identical requests caused by React re-renders.
 * - Strictly rejects any non-Gemini fallback (never uses Google Translate or browser speechSynthesis).
 */
export async function synthesizeSpeechSegmentViaFirebaseAi(params: {
  text: string;
  gender?: 'male' | 'female';
  femaleVoiceId?: string;
  voiceName?: string;
  context?: VoiceContextType | 'podcast' | string;
  signal?: AbortSignal;
}): Promise<SynthesizedTtsAudioResult> {
  const cleanText = normalizeVietnameseForTts(params.text).slice(0, 950);
  if (!cleanText) {
    throw new Error('EMPTY_TTS_TEXT');
  }

  const voiceName = resolveOfficialBuddyVoiceName(
    params.gender,
    params.voiceName,
    params.femaleVoiceId
  );
  const { mode: styleMode, styleInstruction } = buildBuddyVoiceStyleInstruction(
    params.context || 'chat',
    voiceName
  );

  const dedupeKey = `${voiceName}|${styleMode}|${cleanText}`;
  const existingInFlight = inFlightSegmentSyntheses.get(dedupeKey);
  if (existingInFlight && !params.signal?.aborted) {
    return await existingInFlight;
  }

  const runSynthesis = async (): Promise<SynthesizedTtsAudioResult> => {
    if (typeof window !== 'undefined' && typeof window.__BUDDY_FIREBASE_AI_TEST_MOCK__ === 'function') {
      const modelsToTry = [PRIMARY_GEMINI_TTS_MODEL, FALLBACK_GEMINI_TTS_MODEL];
      let lastMockErr: unknown = null;
      for (let idx = 0; idx < modelsToTry.length; idx++) {
        const modelName = modelsToTry[idx];
        if (isTtsModelInQuotaCooldown(modelName)) continue;
        try {
          const mocked = await withChunkTimeout(
            () =>
              window.__BUDDY_FIREBASE_AI_TEST_MOCK__!({
                text: cleanText,
                voiceName,
                styleMode,
                styleInstruction,
                modelName,
              }),
            DEFAULT_TTS_CHUNK_TIMEOUT_MS,
            params.signal
          );
          const rawBytes = decodeBase64ToBytes(mocked.data);
          const parsed = parseAudioBytesToNormalizedPcm24kMono(rawBytes, mocked.mimeType);
          if (!parsed.pcmBytes || parsed.pcmBytes.byteLength === 0) {
            throw new Error('EMPTY_PCM_AFTER_WAV_PARSE');
          }
          // Section 3.3: Do NOT add another WAV header if data is already a complete RIFF/WAVE file
          const wavBlob = parsed.wasRiffWav
            ? new Blob([rawBytes.buffer as ArrayBuffer], { type: 'audio/wav' })
            : buildWavBlobFromPcm(parsed.pcmBytes, SAMPLE_RATE, 1, 16);
          const durationSec = Number((parsed.pcmBytes.byteLength / BYTES_PER_SECOND).toFixed(2));
          return {
            wavBlob,
            pcmBytes: parsed.pcmBytes,
            durationSec,
            sampleRate: SAMPLE_RATE,
            voiceName,
            styleMode,
            modelUsed: modelName,
            engineUsed: 'firebase-ai-logic-tts',
          };
        } catch (err) {
          lastMockErr = err;
          const msg = err instanceof Error ? err.message : String(err);
          recordTtsModelQuotaCooldown(modelName, msg);
          if (idx === 0 && shouldFallbackToSecondaryTtsModel(err)) {
            continue;
          }
          throw err;
        }
      }
      throw lastMockErr || new Error('MOCK_TTS_FAILED');
    }

    const { ai, validationError } = await ensureFirebaseAiLogicInitialized();
    if (!ai) {
      throw new Error(
        validationError ||
          'FIREBASE_CONFIG_MISSING: Chưa cấu hình Firebase AI Logic (VITE_FIREBASE_API_KEY / VITE_FIREBASE_APP_ID) cho Web App AI Buddy (1:489153844318:web:68efc8b78e0d5ea3aa90cf).'
      );
    }

    let lastFirebaseError: unknown = null;
    const modelsToTry = [PRIMARY_GEMINI_TTS_MODEL, FALLBACK_GEMINI_TTS_MODEL];

    for (let idx = 0; idx < modelsToTry.length; idx++) {
      const modelName = modelsToTry[idx];
      if (isTtsModelInQuotaCooldown(modelName)) {
        continue;
      }
      try {
        const inlineAudio = await withChunkTimeout(
          (chunkSignal) =>
            callFirebaseAiLogicModelForTts(
              ai,
              modelName,
              cleanText,
              voiceName,
              styleInstruction,
              chunkSignal
            ),
          DEFAULT_TTS_CHUNK_TIMEOUT_MS,
          params.signal
        );
        const rawBytes = decodeBase64ToBytes(inlineAudio.data);
        const parsed = parseAudioBytesToNormalizedPcm24kMono(rawBytes, inlineAudio.mimeType);
        if (!parsed.pcmBytes || parsed.pcmBytes.byteLength === 0) {
          throw new Error('EMPTY_PCM_AFTER_WAV_PARSE');
        }
        // Section 3.3: Do NOT wrap an extra WAV header if the response is already RIFF/WAVE
        const wavBlob = parsed.wasRiffWav
          ? new Blob([rawBytes.buffer as ArrayBuffer], { type: 'audio/wav' })
          : buildWavBlobFromPcm(parsed.pcmBytes, SAMPLE_RATE, 1, 16);
        const durationSec = Math.max(
          0.2,
          Number((parsed.pcmBytes.byteLength / BYTES_PER_SECOND).toFixed(2))
        );

        return {
          wavBlob,
          pcmBytes: parsed.pcmBytes,
          durationSec,
          sampleRate: SAMPLE_RATE,
          voiceName,
          styleMode,
          modelUsed: modelName,
          engineUsed: 'firebase-ai-logic-tts',
        };
      } catch (err) {
        lastFirebaseError = err;
        const msg = err instanceof Error ? err.message : String(err);
        if (params.signal?.aborted || /AbortError/i.test(msg)) {
          throw err;
        }
        recordTtsModelQuotaCooldown(modelName, msg);
        if (idx === 0 && shouldFallbackToSecondaryTtsModel(err)) {
          continue;
        }
        break;
      }
    }

    throw (
      lastFirebaseError ||
      new Error('MODEL_UNAVAILABLE: Các model Gemini TTS hiện đang trong thời gian chờ hạn mức (429).')
    );
  };

  const promise = runSynthesis().finally(() => {
    inFlightSegmentSyntheses.delete(dedupeKey);
  });
  inFlightSegmentSyntheses.set(dedupeKey, promise);
  return await promise;
}

// ============================================================================
// SESSION-BASED PODCAST EPISODE SYNTHESIZER VIA FIREBASE AI LOGIC (SECTION VII)
// Generates the story audio for the current listening session in memory only,
// splitting long stories at natural sentence boundaries without cutting words,
// keeping consistent voiceName + storytelling style, and computing sceneTimeline.
// Never calls /api/podcast/synthesize-episode or /api/podcast/audio-status.
// ============================================================================

export function splitParagraphIntoNaturalSentenceChunksClient(
  normalizedParagraph: string,
  maxChars = 360
): string[] {
  const trimmed = normalizedParagraph.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChars) return [trimmed];

  const sentences = trimmed
    .split(/(?<=[.!?…])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const pieces =
    sentences.length > 1
      ? sentences
      : trimmed
          .split(/(?<=[;:,])\s+/)
          .map((c) => c.trim())
          .filter(Boolean);

  const chunks: string[] = [];
  let current = '';
  for (const piece of pieces) {
    if ((current + ' ' + piece).trim().length <= maxChars) {
      current = (current + ' ' + piece).trim();
    } else {
      if (current) chunks.push(current);
      if (piece.length <= maxChars) {
        current = piece;
      } else {
        // Split by word boundaries if a single clause exceeds maxChars (never cut mid-word)
        const words = piece.split(/\s+/);
        current = '';
        for (const word of words) {
          if ((current + ' ' + word).trim().length <= maxChars) {
            current = (current + ' ' + word).trim();
          } else {
            if (current) chunks.push(current);
            current = word;
          }
        }
      }
    }
  }
  if (current) chunks.push(current);
  return chunks.length > 0 ? chunks : [trimmed];
}

function detectClientParagraphMood(para: string, index: number, total: number): string {
  const lower = para.toLowerCase();
  if (/vui|cười|hạnh phúc|tuyệt vời|reo lên|hào hứng/.test(lower)) return 'joyful';
  if (/bỗng nhiên|kỳ diệu|ngạc nhiên|hồi hộp|lấp lánh/.test(lower)) return 'curious';
  if (/vượt qua|cố gắng|kiên trì|dũng cảm|tự hào/.test(lower)) return 'hopeful';
  if (index === total - 1 || /ngủ ngon|êm dịu|bình yên|ấm áp/.test(lower)) return 'bedtime-calm';
  return 'warm';
}

export async function synthesizePodcastEpisodeViaFirebaseAi(params: {
  storyId: string;
  sessionId: string;
  title: string;
  paragraphs: string[];
  moralLesson?: string;
  gender: 'male' | 'female';
  femaleVoiceId?: string;
  voiceName?: string;
  contentVersion?: number;
  sceneImages?: Array<{ imageUrl?: string; caption?: string; sceneCaption?: string }>;
  signal?: AbortSignal;
}): Promise<SynthesizedPodcastEpisodeResult> {
  const cleanParagraphs = (params.paragraphs || [])
    .map((p) => String(p || '').trim())
    .filter(Boolean);

  if (cleanParagraphs.length === 0) {
    throw new Error('EMPTY_PCM_STORY_PARAGRAPHS');
  }

  const voiceName = resolveOfficialBuddyVoiceName(
    params.gender,
    params.voiceName,
    params.femaleVoiceId
  );
  const voiceGender: 'male' | 'female' = voiceName === 'Puck' ? 'male' : 'female';
  const voiceVersion = `firebase-ai-tts-vi-v2.2.3-session-${voiceName.toLowerCase()}`;
  const customScenes = Array.isArray(params.sceneImages) ? params.sceneImages : [];

  const { ai, validationError } = await ensureFirebaseAiLogicInitialized();
  const hasTestMock =
    typeof window !== 'undefined' && typeof window.__BUDDY_FIREBASE_AI_TEST_MOCK__ === 'function';

  if (!ai && !hasTestMock) {
    throw new Error(
      validationError ||
        'FIREBASE_CONFIG_MISSING: Chưa cấu hình Firebase AI Logic (VITE_FIREBASE_API_KEY / VITE_FIREBASE_APP_ID) cho Web App AI Buddy (1:489153844318:web:68efc8b78e0d5ea3aa90cf).'
    );
  }

  const paragraphUnits = cleanParagraphs.map((rawPara, i) => {
    const isFirst = i === 0;
    const isLast = i === cleanParagraphs.length - 1;
    let spokenSegment = rawPara;
    if (isFirst && params.title) {
      spokenSegment = `${params.title}. ${rawPara}`;
    }
    if (isLast && params.moralLesson) {
      spokenSegment = `${rawPara} Bài học nhỏ ấm áp của câu chuyện là: ${params.moralLesson}`;
    }
    const normalizedSegment = normalizeVietnameseForTts(spokenSegment).slice(0, 1600);
    const subChunks = splitParagraphIntoNaturalSentenceChunksClient(normalizedSegment, 380);
    const mood = detectClientParagraphMood(rawPara, i, cleanParagraphs.length);
    return {
      index: i,
      rawPara,
      normalizedSegment,
      subChunks,
      mood,
    };
  });

  const scenePcmArrays: Uint8Array[] = [];
  const sceneDurationsSec: number[] = [];
  const interSceneSilence = new Uint8Array(Math.floor(SAMPLE_RATE * 0.3) * 2);
  const intraParaSilence = new Uint8Array(Math.floor(SAMPLE_RATE * 0.16) * 2);
  let modelUsed = PRIMARY_GEMINI_TTS_MODEL;

  for (let i = 0; i < paragraphUnits.length; i++) {
    if (params.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    const unit = paragraphUnits[i];
    const unitBuffers: Uint8Array[] = [];

    for (let cIdx = 0; cIdx < unit.subChunks.length; cIdx++) {
      if (params.signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      const subText = unit.subChunks[cIdx];
      const segRes = await synthesizeSpeechSegmentViaFirebaseAi({
        text: subText,
        gender: voiceGender,
        femaleVoiceId: voiceName === 'Puck' ? undefined : voiceName,
        voiceName,
        context: 'story',
        signal: params.signal,
      });
      modelUsed = segRes.modelUsed;
      unitBuffers.push(segRes.pcmBytes);
      if (cIdx < unit.subChunks.length - 1) {
        unitBuffers.push(intraParaSilence);
      }
    }

    const paragraphPcm =
      unitBuffers.length === 1 ? unitBuffers[0] : concatenateUint8Arrays(unitBuffers);
    const isLast = i === paragraphUnits.length - 1;
    const combinedScenePcm = isLast
      ? paragraphPcm
      : concatenateUint8Arrays([paragraphPcm, interSceneSilence]);

    scenePcmArrays.push(combinedScenePcm);
    sceneDurationsSec.push(Number((combinedScenePcm.byteLength / BYTES_PER_SECOND).toFixed(2)));
  }

  const fullPcmBytes = concatenateUint8Arrays(scenePcmArrays);
  if (fullPcmBytes.byteLength === 0) {
    throw new Error('EMPTY_PCM_AFTER_WAV_PARSE');
  }

  const exactDurationSec = Math.max(
    1,
    Number((fullPcmBytes.byteLength / BYTES_PER_SECOND).toFixed(2))
  );
  const actualDurationSeconds = Math.max(1, Math.round(exactDurationSec));

  let cursorSec = 0;
  const sceneTimeline: StorySceneCue[] = paragraphUnits.map((u, i) => {
    const isLast = i === paragraphUnits.length - 1;
    const startTimeSec = Number(cursorSec.toFixed(2));
    const shareSec = sceneDurationsSec[i] ?? exactDurationSec / paragraphUnits.length;
    const endTimeSec = isLast
      ? Number(exactDurationSec.toFixed(2))
      : Number(Math.min(exactDurationSec, cursorSec + shareSec).toFixed(2));
    cursorSec = endTimeSec;

    const customScene = customScenes[i];
    return {
      sceneIndex: i,
      paragraphIndex: i,
      startTimeSec,
      endTimeSec,
      imageUrl: customScene?.imageUrl || '',
      caption:
        customScene?.caption ||
        customScene?.sceneCaption ||
        `Cảnh ${i + 1}: ${u.rawPara.slice(0, 88)}${u.rawPara.length > 88 ? '...' : ''}`,
      mood: u.mood,
    };
  });

  const wavBlob = buildWavBlobFromPcm(fullPcmBytes, SAMPLE_RATE, 1, 16);
  const audioObjectUrl =
    typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
      ? URL.createObjectURL(wavBlob)
      : `blob:buddy-session-${params.sessionId}`;

  return {
    wavBlob,
    audioObjectUrl,
    actualDurationSeconds,
    exactDurationSec,
    sceneTimeline,
    timelineSyncMethod: 'exact-per-scene-pcm',
    voiceId: voiceName,
    voiceGender,
    voiceVersion,
    modelUsed,
    engineUsed: 'firebase-ai-logic-tts',
  };
}
