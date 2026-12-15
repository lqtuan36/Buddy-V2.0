import {
  Story,
  PodcastAudioStatus,
  StorySceneCue,
  VoicePreference,
} from '../types/domain';
import {
  synthesizePodcastEpisodeViaFirebaseAi,
  classifyTtsError,
  TtsErrorCategory,
} from './firebaseAiTtsService';
import { resolveFemaleVoiceId } from './voiceService';

export type PodcastPlayerState =
  | 'idle'
  | 'loading'
  | 'generating'
  | 'loading-audio'
  | 'ready'
  | 'playing'
  | 'paused'
  | 'seeking'
  | 'ended'
  | 'error';

export interface PodcastPlaybackSnapshot {
  status: PodcastPlayerState;
  state: PodcastPlayerState;
  storyId: string | null;
  episodeId: string | null;
  sessionId: string | null;
  audioStatus: PodcastAudioStatus;
  audioUrl: string | null;
  currentTimeSec: number;
  durationSec: number;
  bufferedPercent: number;
  playbackRate: number;
  sceneOffsetSec: number;
  volume: number;
  muted: boolean;
  activeSceneIndex: number;
  activeParagraphIndex: number;
  sceneTimeline: StorySceneCue[];
  voiceId: string;
  voiceGender: 'male' | 'female';
  engineMode: 'gemini-wav-stream' | 'none';
  geminiCallsForCurrentSession: number;
  geminiCallsDuringPlaybackControls: number;
  errorMessage: string | null;
  errorCategory: TtsErrorCategory | null;
  errorDetail: string | null;
}

export interface PodcastLoadOptions {
  initialTimeSec?: number;
  autoPlay?: boolean;
  forceRegenerate?: boolean;
  onEpisodeMetadataReady?: (res: {
    audioStatus: PodcastAudioStatus;
    actualDurationSeconds: number;
    sceneTimeline: StorySceneCue[];
    voiceId?: string;
    voiceGender?: 'male' | 'female';
    voiceVersion?: string;
  }) => void;
}

export function formatPodcastTime(seconds: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
}

type SnapshotListener = (snapshot: PodcastPlaybackSnapshot) => void;

/**
 * BUDDY v2.2.2 – SESSION-BASED CONTINUOUS PODCAST PLAYBACK CONTROLLER (FIREBASE AI LOGIC)
 *
 * Architectural Guarantees (Section 5):
 * 1. Generate-Once-Per-Session: Synthesizes the episode audio ONCE when a listening session opens
 *    using Firebase AI Logic Web SDK (`firebase/ai` -> `gemini-3.8-flash-tts`) with natural sentence/scene chunking
 *    and seamless PCM -> WAV concatenation in memory.
 * 2. Session-Scoped In-Memory ObjectURL: Stores the WAV Blob / ObjectURL in session memory ONLY
 *    (never in localStorage). Reuses the in-memory Blob if the user replays the same story+voice
 *    during the current session, and revokes it on cleanup.
 * 3. Zero Gemini TTS Calls During Playback Controls:
 *    - Pause -> audio.pause() (0 Gemini calls)
 *    - Resume -> audio.play() from exact currentTime (0 Gemini calls)
 *    - Seek / Skip +/-15s -> audio.currentTime = newTime (0 Gemini calls)
 *    - Speed (0.85x, 1.0x, 1.1x, 1.25x) -> audio.playbackRate = rate (0 Gemini calls)
 *    - Volume / Mute -> audio.volume / audio.muted (0 Gemini calls)
 * 4. Strictly NO fake browser speechSynthesis or Google Translate fallback.
 */
class PodcastPlaybackController {
  private audio: HTMLAudioElement | null = null;
  private listeners: Set<SnapshotListener> = new Set();
  private activeLoadToken = 0;
  private currentAbortController: AbortController | null = null;
  private activeSessionObjectUrl: string | null = null;

  private activeSessionContentSignature: string | null = null;
  private activeSessionInFlightPromise: Promise<void> | null = null;
  private activeSessionMemory: {
    contentSignature: string;
    wavBlob: Blob;
    durationSec: number;
    sceneTimeline: StorySceneCue[];
    voiceId: string;
    voiceGender: 'male' | 'female';
    voiceVersion: string;
  } | null = null;

  private snapshot: PodcastPlaybackSnapshot = {
    status: 'idle',
    state: 'idle',
    storyId: null,
    episodeId: null,
    sessionId: null,
    audioStatus: 'none',
    audioUrl: null,
    currentTimeSec: 0,
    durationSec: 180,
    bufferedPercent: 0,
    playbackRate: 1.0,
    sceneOffsetSec: 0,
    volume: 0.9,
    muted: false,
    activeSceneIndex: 0,
    activeParagraphIndex: 0,
    sceneTimeline: [],
    voiceId: 'Leda',
    voiceGender: 'female',
    engineMode: 'none',
    geminiCallsForCurrentSession: 0,
    geminiCallsDuringPlaybackControls: 0,
    errorMessage: null,
    errorCategory: null,
    errorDetail: null,
  };

  public getSnapshot(): PodcastPlaybackSnapshot {
    return { ...this.snapshot };
  }

  public subscribe(listener: SnapshotListener): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(partial: Partial<PodcastPlaybackSnapshot>): void {
    const nextState = partial.status ?? partial.state ?? this.snapshot.status;
    const nextStoryId =
      partial.storyId !== undefined
        ? partial.storyId
        : partial.episodeId !== undefined
        ? partial.episodeId
        : this.snapshot.storyId;

    this.snapshot = {
      ...this.snapshot,
      ...partial,
      status: nextState,
      state: nextState,
      storyId: nextStoryId,
      episodeId: nextStoryId,
    };
    const copy = this.getSnapshot();
    this.listeners.forEach((fn) => fn(copy));
  }

  private computeSceneAndParagraphIndex(
    timeSec: number,
    timeline: StorySceneCue[],
    paragraphCount: number
  ): { sceneIdx: number; paraIdx: number } {
    const adjustedTime = Math.max(0, timeSec + (this.snapshot.sceneOffsetSec || 0));
    if (timeline && timeline.length > 0) {
      for (let i = 0; i < timeline.length; i++) {
        const cue = timeline[i];
        if (adjustedTime >= cue.startTimeSec && adjustedTime <= cue.endTimeSec) {
          return {
            sceneIdx: cue.sceneIndex ?? i,
            paraIdx: cue.paragraphIndex ?? i,
          };
        }
      }
      if (adjustedTime > timeline[timeline.length - 1].endTimeSec) {
        const last = timeline[timeline.length - 1];
        return {
          sceneIdx: last.sceneIndex ?? timeline.length - 1,
          paraIdx: last.paragraphIndex ?? timeline.length - 1,
        };
      }
    }

    const totalDur = Math.max(10, this.snapshot.durationSec || 180);
    const ratio = Math.max(0, Math.min(0.999, adjustedTime / totalDur));
    const idx = Math.floor(ratio * Math.max(1, paragraphCount));
    return { sceneIdx: idx, paraIdx: idx };
  }

  private buildFallbackSceneTimeline(
    story: Story,
    defaultCues?: Array<{ imageUrl?: string; sceneCaption?: string; caption?: string }>
  ): StorySceneCue[] {
    if (story.sceneTimeline && story.sceneTimeline.length > 0) {
      return story.sceneTimeline;
    }
    const paras = story.paragraphs || [];
    let cursor = 0;
    return paras.map((p: string, idx: number) => {
      const words = Math.max(6, p.trim().split(/\s+/).length);
      const dur = Math.max(8, Math.round(words / 2.15));
      const customImg =
        story.paragraphSceneImages?.[idx]?.imageUrl || defaultCues?.[idx]?.imageUrl || '';
      const customCap =
        story.paragraphSceneImages?.[idx]?.caption ||
        defaultCues?.[idx]?.caption ||
        defaultCues?.[idx]?.sceneCaption ||
        `Cảnh ${idx + 1}: ${p.slice(0, 88)}${p.length > 88 ? '...' : ''}`;
      const item: StorySceneCue = {
        sceneIndex: idx,
        paragraphIndex: idx,
        startTimeSec: cursor,
        endTimeSec: cursor + dur,
        imageUrl: customImg,
        caption: customCap,
        mood: idx === paras.length - 1 ? 'bedtime-calm' : 'warm',
      };
      cursor += dur;
      return item;
    });
  }

  /**
   * Loads and synthesizes a Podcast episode for the current listening session via Firebase AI Logic TTS,
   * then binds the in-memory WAV ObjectURL to a single HTMLAudioElement.
   */
  public async loadEpisode(
    story: Story,
    voicePref: VoicePreference,
    defaultCuesOrAutoPlay?:
      | Array<{ imageUrl: string; sceneCaption?: string; caption?: string }>
      | boolean,
    optionsOrPersist?: PodcastLoadOptions | ((patch: Partial<Story>) => void)
  ): Promise<void> {
    const defaultCues = Array.isArray(defaultCuesOrAutoPlay) ? defaultCuesOrAutoPlay : undefined;
    const loadOpts: PodcastLoadOptions =
      typeof optionsOrPersist === 'object' && optionsOrPersist !== null
        ? optionsOrPersist
        : {
            autoPlay: typeof defaultCuesOrAutoPlay === 'boolean' ? defaultCuesOrAutoPlay : true,
          };
    const legacyPersistCallback =
      typeof optionsOrPersist === 'function' ? optionsOrPersist : undefined;

    const resolvedFemaleId = resolveFemaleVoiceId(voicePref);
    const targetVoiceId = voicePref.gender === 'male' ? 'Puck' : resolvedFemaleId;
    const contentSignature = `${story.id}|${targetVoiceId}|${story.contentVersion || 1}|${(
      story.paragraphs || []
    ).join('||')}`;

    // Guard against duplicate loadEpisode calls caused by React re-renders within the same open session
    if (!loadOpts.forceRegenerate && this.activeSessionContentSignature === contentSignature) {
      if (this.activeSessionInFlightPromise && this.snapshot.status === 'generating') {
        return this.activeSessionInFlightPromise;
      }
      if (
        this.activeSessionMemory?.contentSignature === contentSignature &&
        this.audio &&
        this.snapshot.engineMode === 'gemini-wav-stream'
      ) {
        if (loadOpts.autoPlay && this.snapshot.status === 'paused' && !voicePref.muted) {
          this.play();
        }
        return;
      }
    }

    this.stopAndCleanup();
    const myToken = ++this.activeLoadToken;
    const sessionId = `session-${story.id}-${Date.now()}`;
    this.activeSessionContentSignature = contentSignature;

    const abortController = new AbortController();
    this.currentAbortController = abortController;

    const autoPlay = loadOpts.autoPlay ?? false;
    const initialTimeSec = Math.max(0, loadOpts.initialTimeSec || 0);

    const fallbackTimeline = this.buildFallbackSceneTimeline(story, defaultCues);
    const estDuration =
      story.actualDurationSeconds ||
      fallbackTimeline[fallbackTimeline.length - 1]?.endTimeSec ||
      Math.max(120, (story.durationMinutes || 3) * 60);

    this.emit({
      status: 'generating',
      storyId: story.id,
      sessionId,
      audioStatus: 'generating',
      audioUrl: null,
      currentTimeSec: initialTimeSec,
      durationSec: estDuration,
      bufferedPercent: 15,
      playbackRate: Math.max(0.85, Math.min(1.25, voicePref.speechRate || 1.0)),
      sceneOffsetSec: 0,
      volume: Math.max(0.1, Math.min(1.0, voicePref.volume ?? 0.9)),
      muted: Boolean(voicePref.muted),
      activeSceneIndex: 0,
      activeParagraphIndex: 0,
      sceneTimeline: fallbackTimeline,
      voiceId: targetVoiceId,
      voiceGender: voicePref.gender,
      engineMode: 'none',
      geminiCallsForCurrentSession: 0,
      geminiCallsDuringPlaybackControls: 0,
      errorMessage: null,
      errorCategory: null,
      errorDetail: null,
    });

    const executeSessionLoad = async (): Promise<void> => {
      try {
        const sceneImagesInput = story.paragraphs.map((_, idx) => ({
          imageUrl:
            story.paragraphSceneImages?.[idx]?.imageUrl || defaultCues?.[idx]?.imageUrl || '',
          caption:
            story.paragraphSceneImages?.[idx]?.caption ||
            defaultCues?.[idx]?.caption ||
            defaultCues?.[idx]?.sceneCaption ||
            story.title,
        }));

        const synthesized = await synthesizePodcastEpisodeViaFirebaseAi({
          storyId: story.id,
          sessionId,
          title: story.title,
          paragraphs: story.paragraphs,
          moralLesson: story.moralLesson,
          gender: voicePref.gender,
          femaleVoiceId: resolvedFemaleId,
          voiceName: targetVoiceId,
          contentVersion: story.contentVersion || 1,
          sceneImages: sceneImagesInput,
          signal: abortController.signal,
        });

        if (myToken !== this.activeLoadToken) {
          try {
            URL.revokeObjectURL(synthesized.audioObjectUrl);
          } catch {
            // Ignore revoke error
          }
          return;
        }

        const timeline: StorySceneCue[] =
          Array.isArray(synthesized.sceneTimeline) && synthesized.sceneTimeline.length > 0
            ? synthesized.sceneTimeline
            : fallbackTimeline;
        const actualDur = Number(synthesized.actualDurationSeconds) || estDuration;

        this.activeSessionMemory = {
          contentSignature,
          wavBlob: synthesized.wavBlob,
          durationSec: actualDur,
          sceneTimeline: timeline,
          voiceId: synthesized.voiceId,
          voiceGender: synthesized.voiceGender,
          voiceVersion: synthesized.voiceVersion,
        };

        this.activeSessionObjectUrl = synthesized.audioObjectUrl;

        if (loadOpts.onEpisodeMetadataReady) {
          loadOpts.onEpisodeMetadataReady({
            audioStatus: 'ready',
            actualDurationSeconds: actualDur,
            sceneTimeline: timeline,
            voiceId: synthesized.voiceId,
            voiceGender: synthesized.voiceGender,
            voiceVersion: synthesized.voiceVersion,
          });
        }

        if (legacyPersistCallback) {
          legacyPersistCallback({
            audioStatus: 'ready',
            actualDurationSeconds: actualDur,
            sceneTimeline: timeline,
            voiceId: synthesized.voiceId,
            voiceGender: synthesized.voiceGender,
            voiceVersion: synthesized.voiceVersion,
            baseSpeed: 1.0,
          });
        }

        await this.attachHtmlAudioStream(
          synthesized.audioObjectUrl,
          story,
          voicePref,
          timeline,
          actualDur,
          initialTimeSec,
          autoPlay,
          myToken,
          sessionId,
          1
        );
      } catch (err) {
        if (myToken !== this.activeLoadToken) return;
        const errName = err instanceof Error ? err.name : '';
        if (errName === 'AbortError') return;

        const classified = classifyTtsError(err);

        this.emit({
          status: 'error',
          audioStatus: 'failed',
          engineMode: 'none',
          errorCategory: classified.category,
          errorMessage: classified.userFriendlyMessage,
          errorDetail: classified.technicalDetail,
        });
      } finally {
        if (myToken === this.activeLoadToken) {
          this.activeSessionInFlightPromise = null;
        }
      }
    };

    const p = executeSessionLoad();
    this.activeSessionInFlightPromise = p;
    return p;
  }

  private async attachHtmlAudioStream(
    audioUrl: string,
    story: Story,
    voicePref: VoicePreference,
    timeline: StorySceneCue[],
    initialDurationSec: number,
    initialTimeSec: number,
    autoPlay: boolean,
    token: number,
    sessionId: string,
    geminiCallsCount: number
  ): Promise<void> {
    if (token !== this.activeLoadToken) return;

    const audio = new Audio();
    audio.preload = 'auto';
    audio.src = audioUrl;
    audio.playbackRate = Math.max(0.85, Math.min(1.25, voicePref.speechRate || 1.0));
    audio.volume = Math.max(0.1, Math.min(1.0, voicePref.volume ?? 0.9));
    audio.muted = Boolean(voicePref.muted);
    this.audio = audio;

    const paragraphCount = Math.max(1, story.paragraphs?.length || 1);

    audio.onloadedmetadata = () => {
      if (token !== this.activeLoadToken) return;
      const realDuration =
        Number.isFinite(audio.duration) && audio.duration > 1
          ? Math.round(audio.duration)
          : initialDurationSec;

      if (initialTimeSec > 0 && initialTimeSec < realDuration - 1) {
        audio.currentTime = initialTimeSec;
      }

      let calibratedTimeline = timeline;
      if (
        Number.isFinite(audio.duration) &&
        audio.duration > 1 &&
        timeline.length > 0 &&
        Math.abs((timeline[timeline.length - 1]?.endTimeSec || 0) - audio.duration) > 1.5
      ) {
        const oldTotal = Math.max(1, timeline[timeline.length - 1]?.endTimeSec || initialDurationSec);
        const scale = audio.duration / oldTotal;
        calibratedTimeline = timeline.map((cue, idx) => ({
          ...cue,
          startTimeSec: Number((cue.startTimeSec * scale).toFixed(2)),
          endTimeSec:
            idx === timeline.length - 1
              ? Number(audio.duration.toFixed(2))
              : Number((cue.endTimeSec * scale).toFixed(2)),
        }));
      }

      this.emit({
        durationSec: realDuration,
        sceneTimeline: calibratedTimeline,
        bufferedPercent: 100,
        audioStatus: 'ready',
        engineMode: 'gemini-wav-stream',
        sessionId,
        geminiCallsForCurrentSession: geminiCallsCount,
        geminiCallsDuringPlaybackControls: 0,
      });
    };

    audio.ontimeupdate = () => {
      if (token !== this.activeLoadToken) return;
      const cur = audio.currentTime || 0;
      const activeTimeline = this.snapshot.sceneTimeline;
      const { sceneIdx, paraIdx } = this.computeSceneAndParagraphIndex(
        cur,
        activeTimeline,
        paragraphCount
      );
      this.emit({
        currentTimeSec: cur,
        activeSceneIndex: sceneIdx,
        activeParagraphIndex: paraIdx,
      });
    };

    audio.onplay = () => {
      if (token !== this.activeLoadToken) return;
      this.emit({ status: 'playing', audioStatus: 'ready', errorMessage: null, errorCategory: null });
    };

    audio.onpause = () => {
      if (token !== this.activeLoadToken) return;
      if (!audio.ended && this.snapshot.status !== 'seeking') {
        this.emit({ status: 'paused' });
      }
    };

    audio.onseeking = () => {
      if (token !== this.activeLoadToken) return;
      this.emit({ status: 'seeking' });
    };

    audio.onseeked = () => {
      if (token !== this.activeLoadToken) return;
      this.emit({
        status: audio.paused ? 'paused' : 'playing',
        currentTimeSec: audio.currentTime || 0,
      });
    };

    audio.onended = () => {
      if (token !== this.activeLoadToken) return;
      this.emit({
        status: 'ended',
        currentTimeSec: this.snapshot.durationSec,
      });
    };

    audio.onerror = () => {
      if (token !== this.activeLoadToken) return;
      this.emit({
        status: 'error',
        audioStatus: 'failed',
        engineMode: 'none',
        errorCategory: 'invalid_wav',
        errorMessage: 'Ôi, mình chưa kể được truyện lúc này. Bạn thử lại cùng mình nhé!',
        errorDetail: 'HTMLAudioElement encountered a media decode error on the session WAV Blob.',
      });
    };

    this.emit({
      status: 'ready',
      audioStatus: 'ready',
      audioUrl,
      sceneTimeline: timeline,
      durationSec: initialDurationSec,
      engineMode: 'gemini-wav-stream',
      sessionId,
      geminiCallsForCurrentSession: geminiCallsCount,
      geminiCallsDuringPlaybackControls: 0,
    });

    if (autoPlay && !voicePref.muted) {
      try {
        await audio.play();
      } catch {
        this.emit({ status: 'paused' });
      }
    }
  }

  public togglePlayPause(): void {
    if (this.snapshot.status === 'playing') {
      this.pause();
    } else {
      this.play();
    }
  }

  /**
   * Resumes playback from the exact current timestamp (`audio.currentTime`).
   * Makes ZERO Gemini TTS API calls (`geminiCallsDuringPlaybackControls === 0`).
   */
  public play(): void {
    if (this.audio && this.snapshot.engineMode === 'gemini-wav-stream') {
      if (this.snapshot.status === 'ended') {
        this.audio.currentTime = 0;
      }
      void this.audio.play().catch(() => {
        this.emit({ status: 'paused' });
      });
    }
  }

  /**
   * Pauses playback immediately at the current timestamp.
   * Makes ZERO Gemini TTS API calls (`geminiCallsDuringPlaybackControls === 0`).
   */
  public pause(): void {
    if (this.audio && this.snapshot.engineMode === 'gemini-wav-stream') {
      this.audio.pause();
      this.emit({ status: 'paused' });
    }
  }

  /**
   * Seeks directly to `targetTimeSec` on the in-memory WAV stream without re-synthesizing.
   */
  public seek(targetTimeSec: number): void {
    const clamped = Math.max(0, Math.min(this.snapshot.durationSec, targetTimeSec));
    const paraCount = Math.max(1, this.snapshot.sceneTimeline.length || 1);
    const { sceneIdx, paraIdx } = this.computeSceneAndParagraphIndex(
      clamped,
      this.snapshot.sceneTimeline,
      paraCount
    );

    if (this.audio && this.snapshot.engineMode === 'gemini-wav-stream') {
      this.audio.currentTime = clamped;
      this.emit({
        currentTimeSec: clamped,
        activeSceneIndex: sceneIdx,
        activeParagraphIndex: paraIdx,
      });
    } else {
      this.emit({
        currentTimeSec: clamped,
        activeSceneIndex: sceneIdx,
        activeParagraphIndex: paraIdx,
      });
    }
  }

  public seekTo(targetTimeSec: number): void {
    this.seek(targetTimeSec);
  }

  public skipRelative(deltaSec: number): void {
    this.seek(this.snapshot.currentTimeSec + deltaSec);
  }

  public skipBy(deltaSec: number): void {
    this.skipRelative(deltaSec);
  }

  public setSceneOffsetSec(offsetSec: number): void {
    const clamped = Math.max(-15, Math.min(15, Number(offsetSec.toFixed(1))));
    this.emit({ sceneOffsetSec: clamped });
  }

  /**
   * Adjusts `audio.playbackRate` in real time without calling Gemini TTS.
   */
  public setPlaybackRate(rate: number): void {
    const clamped = Math.max(0.85, Math.min(1.25, Number(rate.toFixed(2))));
    if (this.audio) {
      this.audio.playbackRate = clamped;
    }
    this.emit({ playbackRate: clamped });
  }

  /**
   * Adjusts `audio.volume` and `audio.muted` in real time without calling Gemini TTS.
   */
  public setVolume(volume: number, muted = false): void {
    const clamped = Math.max(0.05, Math.min(1.0, Number(volume.toFixed(2))));
    if (this.audio) {
      this.audio.volume = clamped;
      this.audio.muted = muted;
    }
    this.emit({ volume: clamped, muted });
  }

  public stopAndCleanup(): void {
    this.activeLoadToken++;
    if (this.currentAbortController) {
      try {
        this.currentAbortController.abort();
      } catch {
        // Ignore abort errors
      }
      this.currentAbortController = null;
    }

    if (this.audio) {
      try {
        this.audio.onloadedmetadata = null;
        this.audio.ontimeupdate = null;
        this.audio.onplay = null;
        this.audio.onpause = null;
        this.audio.onseeking = null;
        this.audio.onseeked = null;
        this.audio.onended = null;
        this.audio.onerror = null;
        this.audio.pause();
        this.audio.removeAttribute('src');
        this.audio.load();
      } catch {
        // Ignore cleanup errors
      }
      this.audio = null;
    }

    if (this.activeSessionObjectUrl) {
      try {
        URL.revokeObjectURL(this.activeSessionObjectUrl);
      } catch {
        // Ignore revoke errors
      }
      this.activeSessionObjectUrl = null;
    }

    this.activeSessionContentSignature = null;
    this.activeSessionInFlightPromise = null;
    this.activeSessionMemory = null;

    this.emit({
      status: 'idle',
      storyId: null,
      sessionId: null,
      audioStatus: 'none',
      audioUrl: null,
      currentTimeSec: 0,
      activeSceneIndex: 0,
      activeParagraphIndex: 0,
      errorMessage: null,
      errorCategory: null,
      errorDetail: null,
    });
  }
}

export const podcastPlaybackController = new PodcastPlaybackController();
