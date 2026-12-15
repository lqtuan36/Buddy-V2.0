import {
  VoiceGender,
  VoicePreference,
  FemaleVoiceId,
  VoiceContextType,
  VoiceStyleMode,
} from '../types/domain';
import {
  synthesizeSpeechSegmentViaFirebaseAi,
  resolveOfficialBuddyVoiceName,
  resolveStyleModeFromContext,
  classifyTtsError,
  isFirebaseAiLogicConfigured,
  getFirebaseAiRuntimeStatus,
  TtsErrorCategory,
} from './firebaseAiTtsService';

export type { VoiceStyleMode };

export type VoiceSpeakContext = VoiceContextType | 'podcast';

export interface VoicePlaybackState {
  status: 'idle' | 'loading' | 'playing' | 'speaking' | 'paused' | 'error';
  isPlaying: boolean;
  isLoading: boolean;
  isPaused: boolean;
  currentText: string;
  lastSpokenText: string;
  currentContext: VoiceSpeakContext;
  currentStyleMode: VoiceStyleMode;
  activeEngine:
    | 'firebase-ai-logic-tts'
    | 'gemini-server-tts'
    | 'browser-vi-tts'
    | 'none';
  activeVoiceLabel: string;
  activeAudioSourceLabel: string;
  isUsingFallback: boolean;
  activeVoiceId: string;
  requestedVoiceId: string;
  usingFallbackToast: string | null;
  statusMessage: string | null;
  autoplayBlocked: boolean;
  lastErrorCategory?: TtsErrorCategory;
  lastErrorMessage?: string | null;
}

export interface VoiceSpeakResult {
  ok: boolean;
  autoplayBlocked?: boolean;
  cancelled?: boolean;
  superseded?: boolean;
  error?: string;
  errorCategory?: TtsErrorCategory;
}

export interface VoiceRuntimeCapabilities {
  hasVietnameseMale: boolean;
  hasVietnameseFemale: boolean;
  hasAnyVietnamese: boolean;
  geminiTtsAvailable: boolean;
  firebaseAiConfigured: boolean;
  appCheckInitialized: boolean;
  totalVoicesFound: number;
  voiceAvailabilityNote: string;
}

export interface VoiceQualityCriterion {
  priority: number;
  weightPercent: number;
  title: string;
  description: string;
}

export interface VietnameseVoiceTestCase {
  id: string;
  groupLabel: string;
  mode: VoiceStyleMode;
  context: VoiceContextType;
  title: string;
  sampleText: string;
  focusWords: string[];
}

export const VOICE_QUALITY_EVALUATION_CRITERIA: VoiceQualityCriterion[] = [
  {
    priority: 1,
    weightPercent: 40,
    title: 'Phát âm tiếng Việt chính xác',
    description:
      'Phát âm rõ âm đầu, âm chính, âm cuối và giữ đúng 6 dấu thanh tiếng Việt cho trẻ 6–8 tuổi.',
  },
  {
    priority: 2,
    weightPercent: 30,
    title: 'Ngữ điệu & nhịp điệu tự nhiên',
    description:
      'Ngắt nghỉ hợp lý theo câu ngắn, nhấn nhẹ vào từ khóa hành động, không đọc đều đều như máy.',
  },
  {
    priority: 3,
    weightPercent: 20,
    title: 'Độ rõ chữ & dễ nghe',
    description:
      'Âm lượng ổn định, chữ rõ ràng ở tốc độ 0.9x–1.1x để trẻ dễ làm theo từng bước.',
  },
  {
    priority: 4,
    weightPercent: 10,
    title: 'Tính cách bạn đồng hành ấm áp',
    description:
      'Giọng tươi sáng, dịu dàng như người bạn nhỏ cùng tuổi (Leda / Puck), không ra lệnh.',
  },
];

export const VIETNAMESE_VOICE_TEST_SUITE: VietnameseVoiceTestCase[] = [
  {
    id: 'test-greeting-companion',
    groupLabel: 'Chế độ 1 · Trò chuyện',
    mode: 'companion',
    context: 'greeting',
    title: 'Lời chào buổi sáng & gọi tên trẻ',
    sampleText:
      'Chào bạn nhỏ! Hôm nay trời nắng ấm lắm, chúng mình cùng chuẩn bị một ngày thật vui nhé!',
    focusWords: ['Chào bạn nhỏ', 'nắng ấm', 'thật vui nhé'],
  },
  {
    id: 'test-task-guide',
    groupLabel: 'Chế độ 1 · Hướng dẫn bước',
    mode: 'companion',
    context: 'guide',
    title: 'Hướng dẫn Bước 1 chuẩn bị cặp sách',
    sampleText:
      'Mình mở thời khóa biểu ra xem ngày mai có những môn học nào nhé! Tìm thấy rồi thì tụi mình lấy sách vở bỏ vào cặp thôi!',
    focusWords: ['thời khóa biểu', 'môn học nào', 'bỏ vào cặp'],
  },
  {
    id: 'test-storytelling-bedtime',
    groupLabel: 'Chế độ 2 · Kể chuyện Podcast',
    mode: 'storytelling',
    context: 'story',
    title: 'Kể chuyện cổ tích ấm áp giờ đi ngủ',
    sampleText:
      'Ngày xửa ngày xưa, trong khu rừng nhỏ rợp bóng cây sồi, có một chú sóc nâu luôn biết nói lời cảm ơn dịu dàng với mọi người.',
    focusWords: ['Ngày xửa ngày xưa', 'rợp bóng', 'dịu dàng'],
  },
  {
    id: 'test-celebration-star',
    groupLabel: 'Chế độ 3 · Khen ngợi & ăn mừng',
    mode: 'celebration',
    context: 'celebration',
    title: 'Chúc mừng hoàn thành nhiệm vụ',
    sampleText:
      'Tuyệt vời quá! Chiếc cặp sách của bạn đã gọn gàng sẵn sàng cho ngày mai rồi, mình tặng bạn ngôi sao lấp lánh nhé!',
    focusWords: ['Tuyệt vời quá', 'gọn gàng', 'ngôi sao lấp lánh'],
  },
];

type VoiceStateListener = (
  state: VoicePlaybackState,
  capabilities: VoiceRuntimeCapabilities
) => void;

/**
 * Strips icons/emojis and normalizes numbers/punctuation so Vietnamese Gemini TTS reads cleanly
 * with natural phrasing and breathing pauses for 6–8-year-old children.
 */
export function normalizeVietnameseForTts(rawText: string): string {
  if (!rawText) return '';
  return rawText
    .replace(
      /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F600}-\u{1F64F}\u{1F680}-\u{1F6FF}]/gu,
      ''
    )
    .replace(/•|●|▪|▸|►|★|☆|✦|✧/g, ', ')
    .replace(/\[([^\]]+)\]/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\b(\d+)\s*\/\s*(\d+)\b/g, '$1 trên $2')
    .replace(/\b(\d+)\s*-\s*(\d+)\s*tuổi\b/gi, '$1 đến $2 tuổi')
    .replace(/\b(\d+)h(\d+)\b/gi, '$1 giờ $2 phút')
    .replace(/\b(\d+)h\b/gi, '$1 giờ')
    .replace(/\b(\d+)\s*p\b/gi, '$1 phút')
    .replace(/\bAI\b/g, 'ây ai')
    .replace(/\bBuddy\b/gi, 'Bắt-đi')
    .replace(/\s*\n+\s*/g, '. ')
    .replace(/\.\s*\./g, '.')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function resolveFemaleVoiceId(pref?: Partial<VoicePreference>): FemaleVoiceId {
  if (pref?.femaleVoiceId === 'Leda' || pref?.femaleVoiceId === 'Zephyr') {
    return pref.femaleVoiceId;
  }
  return 'Leda';
}

export function resolveActiveGeminiVoiceId(
  pref?: Partial<VoicePreference>
): 'Puck' | 'Leda' | 'Zephyr' {
  const gender: VoiceGender = pref?.gender || 'female';
  if (gender === 'male') return 'Puck';
  return resolveFemaleVoiceId(pref);
}

/**
 * Splits a multi-paragraph story into natural paragraph segments for sequential storytelling.
 */
export function splitStoryIntoParagraphSegments(rawText: string): string[] {
  const paragraphs = rawText
    .split(/\n{2,}|\r\n{2,}/)
    .map((p) => normalizeVietnameseForTts(p))
    .filter((p) => p.length > 0);

  if (paragraphs.length > 1) {
    return paragraphs;
  }

  const normalized = normalizeVietnameseForTts(rawText);
  if (normalized.length <= 260) {
    return normalized ? [normalized] : [];
  }

  const sentences = normalized
    .split(/(?<=[.!?…])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const chunks: string[] = [];
  let current = '';
  for (const s of sentences) {
    if ((current + ' ' + s).trim().length <= 260) {
      current = (current + ' ' + s).trim();
    } else {
      if (current) chunks.push(current);
      current = s;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

class BuddyVoiceService {
  private currentAudio: HTMLAudioElement | null = null;
  private currentObjectUrl: string | null = null;
  private currentAbortController: AbortController | null = null;
  private geminiTtsAvailable = true;
  private listeners: Set<VoiceStateListener> = new Set();

  private sessionWavBlobCache: Map<
    string,
    { blob: Blob; engineUsed: 'firebase-ai-logic-tts' | 'dev-server-gemini-tts' }
  > = new Map();

  private requestToken = 0;

  private lastRequest: {
    text: string;
    preference: VoicePreference;
    context: VoiceSpeakContext;
  } | null = null;

  private livePreference: VoicePreference = {
    gender: 'female',
    femaleVoiceId: 'Leda',
    speechRate: 1.0,
    volume: 0.9,
    muted: false,
    preferServerTts: true,
    updatedAt: new Date().toISOString(),
  };

  private state: VoicePlaybackState = {
    status: 'idle',
    isPlaying: false,
    isLoading: false,
    isPaused: false,
    currentText: '',
    lastSpokenText: '',
    currentContext: 'chat',
    currentStyleMode: 'companion',
    activeEngine: 'none',
    activeVoiceLabel: 'Giọng Nữ: Cô bạn Leda (Gemini TTS)',
    activeAudioSourceLabel: 'Firebase AI Logic · Gemini 3.8 Flash TTS (Leda)',
    isUsingFallback: false,
    activeVoiceId: 'Leda',
    requestedVoiceId: 'Leda',
    usingFallbackToast: null,
    statusMessage: null,
    autoplayBlocked: false,
    lastErrorCategory: 'none',
    lastErrorMessage: null,
  };

  constructor() {
    if (typeof window !== 'undefined') {
      try {
        this.currentAudio = new Audio();
        this.currentAudio.preload = 'auto';
      } catch {
        // Ignore in headless test environments
      }
    }
  }

  public setGeminiTtsAvailable(available: boolean): void {
    const firebaseReady = isFirebaseAiLogicConfigured();
    this.geminiTtsAvailable = Boolean(available || firebaseReady);
    this.notify();
  }

  public getCapabilities(): VoiceRuntimeCapabilities {
    const fbStatus = getFirebaseAiRuntimeStatus();
    const isAvailable = Boolean(this.geminiTtsAvailable || fbStatus.firebaseConfigPresent);
    const appCheckSuffix = fbStatus.appCheckInitialized
      ? ' · Đã bật Firebase App Check (reCAPTCHA Enterprise)'
      : ' · Chưa có VITE_FIREBASE_APPCHECK_SITE_KEY (reCAPTCHA Enterprise chưa kích hoạt)';
    const note = fbStatus.firebaseConfigPresent
      ? `Firebase AI Logic (gemini-3.8-flash-tts) cho dự án ${fbStatus.firebaseProjectId}${appCheckSuffix}.`
      : isAvailable
      ? 'Đang sử dụng Gemini 3.8 Flash TTS (Giọng Nữ Leda / Giọng Nam Puck).'
      : 'Chưa kết nối được dịch vụ giọng đọc Gemini TTS. Ba mẹ vui lòng kiểm tra cấu hình Firebase AI Logic.';

    return {
      hasVietnameseMale: isAvailable,
      hasVietnameseFemale: isAvailable,
      hasAnyVietnamese: isAvailable,
      geminiTtsAvailable: isAvailable,
      firebaseAiConfigured: fbStatus.firebaseConfigPresent,
      appCheckInitialized: fbStatus.appCheckInitialized,
      totalVoicesFound: isAvailable ? 2 : 0,
      voiceAvailabilityNote: note,
    };
  }

  public getState(): VoicePlaybackState {
    return { ...this.state };
  }

  public subscribe(listener: VoiceStateListener): () => void {
    this.listeners.add(listener);
    listener(this.getState(), this.getCapabilities());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    const st = this.getState();
    const caps = this.getCapabilities();
    this.listeners.forEach((fn) => fn(st, caps));
  }

  private updateState(partial: Partial<VoicePlaybackState>): void {
    this.state = { ...this.state, ...partial };
    this.notify();
  }

  public getSelectedVoiceStatus(preference: VoicePreference): {
    label: string;
    isExactGenderMatch: boolean;
    engineBadge: string;
    activeVoiceId: string;
  } {
    const activeVoiceId = resolveActiveGeminiVoiceId(preference);
    const fbStatus = getFirebaseAiRuntimeStatus();
    const isFirebaseAi =
      this.state.activeEngine === 'firebase-ai-logic-tts' || fbStatus.firebaseConfigPresent;

    if (preference.gender === 'male') {
      return {
        label: 'Giọng Nam: Bạn nhỏ Puck (Gemini TTS - Vui vẻ, Ấm áp)',
        isExactGenderMatch: true,
        engineBadge: isFirebaseAi ? 'Firebase AI Logic • Puck' : 'Gemini 3.8 TTS • Puck',
        activeVoiceId: 'Puck',
      };
    }

    const femaleId = resolveFemaleVoiceId(preference);
    if (femaleId === 'Zephyr') {
      return {
        label: 'Giọng Nữ: Cô bạn Zephyr (Gemini TTS - Rõ chữ, Thân thiện)',
        isExactGenderMatch: true,
        engineBadge: isFirebaseAi ? 'Firebase AI Logic • Zephyr' : 'Gemini 3.8 TTS • Zephyr',
        activeVoiceId: 'Zephyr',
      };
    }

    return {
      label: 'Giọng Nữ: Cô bạn Leda (Gemini TTS - Thân thiện, Vui tính)',
      isExactGenderMatch: true,
      engineBadge: isFirebaseAi ? 'Firebase AI Logic • Leda' : 'Gemini 3.8 TTS • Leda',
      activeVoiceId: 'Leda',
    };
  }

  /**
   * Synchronizes live voice parameters (speechRate, volume, mute, gender, femaleVoiceId) immediately.
   */
  public syncLivePreference(nextPref: VoicePreference): void {
    const prevGender = this.livePreference.gender;
    const prevFemaleId = resolveFemaleVoiceId(this.livePreference);
    const nextFemaleId = resolveFemaleVoiceId(nextPref);
    this.livePreference = { ...nextPref, femaleVoiceId: nextFemaleId };

    if (this.lastRequest) {
      this.lastRequest = {
        ...this.lastRequest,
        preference: { ...nextPref, femaleVoiceId: nextFemaleId },
      };
    }

    if (nextPref.muted) {
      this.stop();
      return;
    }

    if (this.currentAudio) {
      this.currentAudio.volume = Math.max(0.1, Math.min(1.0, nextPref.volume ?? 0.9));
      this.currentAudio.playbackRate = Math.max(
        0.8,
        Math.min(1.25, nextPref.speechRate || 1.0)
      );
    }

    const voiceChanged = prevGender !== nextPref.gender || prevFemaleId !== nextFemaleId;
    if (
      voiceChanged &&
      (this.state.isPlaying || this.state.isLoading) &&
      this.lastRequest?.text
    ) {
      void this.speak(
        this.lastRequest.text,
        { ...nextPref, femaleVoiceId: nextFemaleId },
        this.lastRequest.context
      );
    }
  }

  private getSharedAudioElement(): HTMLAudioElement {
    if (!this.currentAudio) {
      this.currentAudio = new Audio();
      this.currentAudio.preload = 'auto';
    }
    return this.currentAudio;
  }

  /**
   * Unlocks the shared HTMLAudioElement synchronously inside a user click/touch handler
   * so that subsequent async Firebase AI Logic TTS playback is permitted by browser autoplay policies.
   */
  public unlockAudioFromUserGesture(): void {
    if (typeof window === 'undefined') return;
    try {
      const audio = this.getSharedAudioElement();
      if (!this.state.isPlaying && audio.paused) {
        audio.muted = true;
        audio.src =
          'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';
        const p = audio.play();
        if (p !== undefined) {
          p.then(() => {
            audio.pause();
            audio.currentTime = 0;
            audio.muted = false;
          }).catch(() => {
            audio.muted = false;
          });
        } else {
          audio.muted = false;
        }
      }
      if (this.state.autoplayBlocked) {
        this.updateState({ autoplayBlocked: false, usingFallbackToast: null });
      }
    } catch {
      // Ignore unlock errors
    }
  }

  private cleanupAudioResources(): void {
    if (this.currentAbortController) {
      try {
        this.currentAbortController.abort();
      } catch {
        // Ignore abort errors
      }
      this.currentAbortController = null;
    }

    if (this.currentAudio) {
      try {
        this.currentAudio.onended = null;
        this.currentAudio.onerror = null;
        this.currentAudio.pause();
        this.currentAudio.removeAttribute('src');
        this.currentAudio.load();
      } catch {
        // Ignore cleanup errors
      }
    }

    if (this.currentObjectUrl) {
      try {
        URL.revokeObjectURL(this.currentObjectUrl);
      } catch {
        // Ignore revoke errors
      }
      this.currentObjectUrl = null;
    }
  }

  public stop(): void {
    this.requestToken++;
    this.cleanupAudioResources();

    this.updateState({
      status: 'idle',
      isPlaying: false,
      isLoading: false,
      isPaused: false,
      currentText: '',
      usingFallbackToast: null,
    });
  }

  public cancel(): void {
    this.stop();
  }

  public clearAutoplayBlocked(): void {
    if (this.state.autoplayBlocked) {
      this.updateState({
        autoplayBlocked: false,
        lastErrorCategory: 'none',
        lastErrorMessage: null,
        usingFallbackToast: null,
      });
    }
  }

  public pause(): void {
    if (this.currentAudio && !this.currentAudio.paused) {
      this.currentAudio.pause();
      this.updateState({ status: 'paused', isPlaying: false, isPaused: true });
    }
  }

  public resume(): void {
    if (this.currentAudio && this.state.isPaused) {
      void this.currentAudio
        .play()
        .then(() => {
          this.updateState({
            status: 'playing',
            isPlaying: true,
            isPaused: false,
            autoplayBlocked: false,
            lastErrorCategory: 'none',
            lastErrorMessage: null,
          });
        })
        .catch((err) => {
          const errName = err instanceof Error ? err.name : '';
          if (errName === 'NotAllowedError') {
            this.updateState({
              status: 'paused',
              isPlaying: false,
              isPaused: true,
              autoplayBlocked: true,
              lastErrorCategory: 'autoplay_blocked',
              lastErrorMessage: 'Bạn chạm nút “Nghe Buddy nói” để mình đọc tiếp nhé!',
              usingFallbackToast: 'Bạn chạm nút “Nghe Buddy nói” để mình đọc tiếp nhé!',
            });
          }
        });
    }
  }

  public replayLast(): void {
    this.unlockAudioFromUserGesture();
    if (this.lastRequest) {
      void this.speak(
        this.lastRequest.text,
        { ...this.livePreference, muted: false },
        this.lastRequest.context
      );
    }
  }

  /**
   * Speaks a Vietnamese utterance using official Gemini TTS voices (Puck for male, Leda for female)
   * via Firebase AI Logic Web SDK (`firebase/ai`).
   * Strictly NEVER uses Google Translate or browser speechSynthesis to fake Gemini voices.
   */
  public async speak(
    text: string,
    preference: VoicePreference,
    context: VoiceSpeakContext = 'chat'
  ): Promise<VoiceSpeakResult> {
    const rawTrimmed = String(text || '').trim();
    const cleanText = normalizeVietnameseForTts(rawTrimmed);
    if (!cleanText) {
      return { ok: false, error: 'EMPTY_TEXT' };
    }

    const resolvedFemaleId = resolveFemaleVoiceId(preference);
    const normalizedPref: VoicePreference = {
      ...preference,
      femaleVoiceId: resolvedFemaleId,
    };

    this.livePreference = normalizedPref;
    this.lastRequest = { text: rawTrimmed, preference: normalizedPref, context };

    if (normalizedPref.muted) {
      this.stop();
      return { ok: false, error: 'MUTED' };
    }

    this.requestToken++;
    const myToken = this.requestToken;
    this.cleanupAudioResources();

    const requestedVoiceId = resolveOfficialBuddyVoiceName(
      normalizedPref.gender,
      undefined,
      resolvedFemaleId
    );
    const styleMode = resolveStyleModeFromContext(context);

    this.updateState({
      status: 'loading',
      isLoading: true,
      isPlaying: false,
      isPaused: false,
      currentText: cleanText,
      lastSpokenText: rawTrimmed,
      currentContext: context,
      currentStyleMode: styleMode,
      activeVoiceId: requestedVoiceId,
      requestedVoiceId,
      isUsingFallback: false,
      autoplayBlocked: false,
      lastErrorCategory: 'none',
      lastErrorMessage: null,
      usingFallbackToast: null,
    });

    if (context === 'story' || context === 'podcast') {
      const segments = splitStoryIntoParagraphSegments(rawTrimmed);
      if (segments.length > 1) {
        return await this.speakSequentialSegments(segments, normalizedPref, context, myToken);
      }
    }

    return await this.playSingleSegmentViaGeminiTts(cleanText, normalizedPref, context, myToken);
  }

  private async speakSequentialSegments(
    segments: string[],
    preference: VoicePreference,
    context: VoiceSpeakContext,
    token: number
  ): Promise<VoiceSpeakResult> {
    for (let i = 0; i < segments.length; i++) {
      if (this.requestToken !== token || this.livePreference.muted) {
        return { ok: false, cancelled: true };
      }
      const seg = segments[i];
      const res = await this.playSingleSegmentViaGeminiTts(seg, preference, context, token);
      if (!res.ok) {
        return res;
      }
      if (i < segments.length - 1 && this.requestToken === token) {
        await new Promise((r) => setTimeout(r, 260));
      }
    }
    return { ok: true };
  }

  private async playSingleSegmentViaGeminiTts(
    cleanText: string,
    preference: VoicePreference,
    context: VoiceSpeakContext,
    token: number
  ): Promise<VoiceSpeakResult> {
    if (this.requestToken !== token) {
      return { ok: false, cancelled: true, superseded: true };
    }

    const requestedVoiceId = resolveOfficialBuddyVoiceName(
      preference.gender,
      undefined,
      resolveFemaleVoiceId(preference)
    );
    const styleMode = resolveStyleModeFromContext(context);
    const cacheKey = `${requestedVoiceId}|${styleMode}|${cleanText}`;

    const abortController = new AbortController();
    this.currentAbortController = abortController;

    try {
      let wavBlob: Blob;
      let engineUsed: 'firebase-ai-logic-tts' | 'dev-server-gemini-tts' = 'firebase-ai-logic-tts';

      const cached = this.sessionWavBlobCache.get(cacheKey);
      if (cached) {
        wavBlob = cached.blob;
        engineUsed = cached.engineUsed;
      } else {
        const synthesized = await synthesizeSpeechSegmentViaFirebaseAi({
          text: cleanText,
          gender: preference.gender,
          femaleVoiceId: resolveFemaleVoiceId(preference),
          voiceName: requestedVoiceId,
          context,
          signal: abortController.signal,
        });
        wavBlob = synthesized.wavBlob;
        engineUsed = synthesized.engineUsed;

        if (this.sessionWavBlobCache.size > 40) {
          const oldestKey = this.sessionWavBlobCache.keys().next().value;
          if (oldestKey) this.sessionWavBlobCache.delete(oldestKey);
        }
        this.sessionWavBlobCache.set(cacheKey, { blob: wavBlob, engineUsed });
      }

      if (this.requestToken !== token) {
        return { ok: false, cancelled: true, superseded: true };
      }

      const objectUrl = URL.createObjectURL(wavBlob);
      this.currentObjectUrl = objectUrl;

      const audio = this.getSharedAudioElement();
      audio.muted = false;
      audio.src = objectUrl;
      audio.volume = Math.max(0.1, Math.min(1.0, this.livePreference.volume ?? 0.9));
      audio.playbackRate = Math.max(
        0.8,
        Math.min(1.25, this.livePreference.speechRate || 1.0)
      );

      const voiceLabel =
        requestedVoiceId === 'Puck'
          ? 'Giọng Nam: Bạn nhỏ Puck (Gemini TTS)'
          : requestedVoiceId === 'Zephyr'
          ? 'Giọng Nữ: Cô bạn Zephyr (Gemini TTS)'
          : 'Giọng Nữ: Cô bạn Leda (Gemini TTS)';

      const sourceLabel =
        engineUsed === 'firebase-ai-logic-tts'
          ? `Firebase AI Logic · Gemini 3.8 Flash TTS (${requestedVoiceId})`
          : `Gemini 3.8 Flash TTS (${requestedVoiceId})`;

      return await new Promise<VoiceSpeakResult>((resolve) => {
        audio.onended = () => {
          if (this.requestToken === token) {
            this.cleanupAudioResources();
            this.updateState({
              status: 'idle',
              isPlaying: false,
              isLoading: false,
              isPaused: false,
              autoplayBlocked: false,
            });
          }
          resolve({ ok: true });
        };

        audio.onerror = () => {
          if (this.requestToken === token) {
            this.cleanupAudioResources();
            this.updateState({
              status: 'error',
              isPlaying: false,
              isLoading: false,
              isPaused: false,
              lastErrorCategory: 'invalid_wav',
              lastErrorMessage: 'Không phát được dữ liệu âm thanh WAV.',
            });
          }
          resolve({
            ok: false,
            error: 'AUDIO_ELEMENT_ERROR',
            errorCategory: 'invalid_wav',
          });
        };

        const playPromise = audio.play();
        if (playPromise !== undefined) {
          playPromise
            .then(() => {
              if (this.requestToken !== token) {
                audio.pause();
                resolve({ ok: false, cancelled: true });
                return;
              }
              this.updateState({
                status: 'playing',
                isLoading: false,
                isPlaying: true,
                isPaused: false,
                autoplayBlocked: false,
                isUsingFallback: false,
                lastErrorCategory: 'none',
                lastErrorMessage: null,
                activeEngine:
                  engineUsed === 'firebase-ai-logic-tts'
                    ? 'firebase-ai-logic-tts'
                    : 'gemini-server-tts',
                activeVoiceId: requestedVoiceId,
                requestedVoiceId,
                activeVoiceLabel: voiceLabel,
                activeAudioSourceLabel: sourceLabel,
                usingFallbackToast: null,
              });
            })
            .catch((err) => {
              const errName = err instanceof Error ? err.name : '';
              const errMsg = err instanceof Error ? err.message : String(err);

              if (errName === 'AbortError' || this.requestToken !== token) {
                resolve({ ok: false, cancelled: true });
                return;
              }

              if (
                errName === 'NotAllowedError' ||
                /NotAllowedError|user didn't interact/i.test(errMsg)
              ) {
                this.updateState({
                  status: 'idle',
                  isLoading: false,
                  isPlaying: false,
                  isPaused: false,
                  autoplayBlocked: true,
                  isUsingFallback: false,
                  lastErrorCategory: 'autoplay_blocked',
                  lastErrorMessage:
                    'Bạn chạm nút “Nghe Buddy nói” để mình đọc cho bạn nghe nhé!',
                  activeEngine:
                    engineUsed === 'firebase-ai-logic-tts'
                      ? 'firebase-ai-logic-tts'
                      : 'gemini-server-tts',
                  activeVoiceId: requestedVoiceId,
                  requestedVoiceId,
                  activeVoiceLabel: voiceLabel,
                  activeAudioSourceLabel: sourceLabel,
                  usingFallbackToast:
                    'Bạn chạm nút “Nghe Buddy nói” để mình đọc cho bạn nghe nhé!',
                });
                resolve({
                  ok: false,
                  autoplayBlocked: true,
                  error: 'NotAllowedError',
                  errorCategory: 'autoplay_blocked',
                });
                return;
              }

              this.cleanupAudioResources();
              this.updateState({
                status: 'error',
                isLoading: false,
                isPlaying: false,
                isPaused: false,
                lastErrorCategory: 'server_5xx',
                lastErrorMessage: errMsg,
              });
              resolve({
                ok: false,
                error: errMsg,
                errorCategory: 'server_5xx',
              });
            });
        } else {
          this.updateState({
            status: 'playing',
            isLoading: false,
            isPlaying: true,
            isPaused: false,
            autoplayBlocked: false,
            isUsingFallback: false,
            activeEngine:
              engineUsed === 'firebase-ai-logic-tts'
                ? 'firebase-ai-logic-tts'
                : 'gemini-server-tts',
            activeVoiceId: requestedVoiceId,
            requestedVoiceId,
            activeVoiceLabel: voiceLabel,
            activeAudioSourceLabel: sourceLabel,
          });
        }
      });
    } catch (err) {
      const errName = err instanceof Error ? err.name : '';
      if (errName === 'AbortError' || this.requestToken !== token) {
        return { ok: false, cancelled: true, superseded: true };
      }

      const classified = classifyTtsError(err);
      this.cleanupAudioResources();
      this.updateState({
        status: 'error',
        isLoading: false,
        isPlaying: false,
        isPaused: false,
        autoplayBlocked: classified.category === 'autoplay_blocked',
        lastErrorCategory: classified.category,
        lastErrorMessage: classified.userFriendlyMessage,
        statusMessage: classified.userFriendlyMessage,
        usingFallbackToast: classified.userFriendlyMessage,
      });

      return {
        ok: false,
        autoplayBlocked: classified.category === 'autoplay_blocked',
        error: classified.technicalDetail,
        errorCategory: classified.category,
      };
    }
  }
}

export const voiceService = new BuddyVoiceService();
