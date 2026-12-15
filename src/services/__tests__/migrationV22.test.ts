import assert from 'node:assert/strict';
import {
  BUDDY_APP_VERSION,
  BUDDY_DATA_SCHEMA_VERSION,
  createInitialSeedData,
  SEED_CONTENT_VERSION,
} from '../../data/seedData';
import {
  BACKUP_STORAGE_KEY,
  LocalDemoRepository,
  prepareGrowthTopicForParentSave,
  prepareStoryForParentSave,
  prepareTaskForParentSave,
  resolveMigrationConflictInMemory,
  runControlledDataMigration,
  STORAGE_KEY,
  syncBuiltinAndCustomTasks,
  syncGrowthTopics,
  syncStories,
} from '../repository';
import { BuddyAppData, Story, Task, GrowthQualityTopic } from '../../types/domain';
import {
  buildBuddyVoiceStyleInstruction,
  buildWavBytesFromPcm,
  classifyTtsError,
  clearTtsModelQuotaCooldowns,
  FALLBACK_GEMINI_TTS_MODEL,
  isProductionHostingDomain,
  isRiffWavBytes,
  OFFICIAL_APPCHECK_PROVIDER,
  OFFICIAL_FIREBASE_PROJECT_ID,
  OFFICIAL_FIREBASE_WEB_APP_ID,
  parseAudioBytesToNormalizedPcm24kMono,
  PRIMARY_GEMINI_TTS_MODEL,
  resolveAppCheckConfig,
  resolveOfficialBuddyVoiceName,
  SECONDARY_FIREBASE_WEB_APP_ID,
  shouldFallbackToSecondaryTtsModel,
  synthesizePodcastEpisodeViaFirebaseAi,
  synthesizeSpeechSegmentViaFirebaseAi,
  validateFirebaseWebAppConfig,
  verifyFirebaseAppCheckToken,
} from '../firebaseAiTtsService';
import { podcastPlaybackController } from '../podcastPlaybackController';

/**
 * Simple in-memory mock for `window.localStorage` to test full `LocalDemoRepository`
 * lifecycle (fresh install, upgrades, backups, mid-flight failures, multi-browser isolation).
 */
class MockLocalStorage {
  private store = new Map<string, string>();
  public throwOnSetKey: string | null = null;

  getItem(key: string): string | null {
    return this.store.has(key) ? this.store.get(key)! : null;
  }

  setItem(key: string, value: string): void {
    if (this.throwOnSetKey === key) {
      throw new Error('QuotaExceededError');
    }
    this.store.set(key, String(value));
  }

  removeItem(key: string): void {
    this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }
}

function installMockWindow(storage: MockLocalStorage) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (globalThis as any).window = {
    localStorage: storage,
  };
}

async function runAllTests() {
  const results: Array<{ id: string; name: string; passed: boolean }> = [];

  async function test(id: string, name: string, fn: () => void | Promise<void>) {
    try {
      await fn();
      results.push({ id, name, passed: true });
      console.log(`✅ [PASS] ${id}: ${name}`);
    } catch (err) {
      results.push({ id, name, passed: false });
      console.error(`❌ [FAIL] ${id}: ${name}`, err);
      throw err;
    }
  }

  // =========================================================================
  // CASE 1: Người dùng hoàn toàn mới (Fresh Install)
  // =========================================================================
  await test('TC-01', 'Người dùng hoàn toàn mới nhận đầy đủ seed v2.2 và metadata', async () => {
    const storage = new MockLocalStorage();
    installMockWindow(storage);
    const repo = new LocalDemoRepository();

    const loaded = await repo.loadAppData();
    assert.equal(loaded.appVersion, BUDDY_APP_VERSION);
    assert.equal(loaded.contentVersion, SEED_CONTENT_VERSION);
    assert.equal(loaded.schemaVersion, BUDDY_DATA_SCHEMA_VERSION);
    assert.equal(loaded.migrationMetadata?.lastMigrationStatus, 'fresh_install');
    assert.equal(loaded.tasks.length, createInitialSeedData().tasks.length);
    assert.ok(storage.getItem(STORAGE_KEY), 'State must be persisted in STORAGE_KEY');
  });

  // =========================================================================
  // CASE 2: Người dùng đã có Local Storage từ phiên bản cũ
  // =========================================================================
  await test('TC-02', 'Người dùng có Local Storage từ phiên bản cũ được nâng cấp nội dung chuẩn', async () => {
    const storage = new MockLocalStorage();
    installMockWindow(storage);
    const oldSeed = createInitialSeedData();
    oldSeed.seedContentVersion = 2026111401;
    oldSeed.contentVersion = undefined;
    oldSeed.schemaVersion = 1;
    // Simulate older wording on Step 1 of task-backpack
    oldSeed.tasks[0].steps[0].actionTitle = 'Bước 1: Bé xem thời khóa biểu ngày mai';
    oldSeed.tasks[0].steps[0].buddySpeech = 'Con hãy xem thời khóa biểu ngày mai nhé.';
    oldSeed.tasks[0].customizedByParent = false;
    oldSeed.tasks[0].steps[0].customizedByParent = false;

    storage.setItem(STORAGE_KEY, JSON.stringify(oldSeed));

    const repo = new LocalDemoRepository();
    const migrated = await repo.loadAppData();
    const canonical = createInitialSeedData();

    assert.equal(migrated.contentVersion, SEED_CONTENT_VERSION);
    assert.equal(migrated.schemaVersion, BUDDY_DATA_SCHEMA_VERSION);
    assert.equal(
      migrated.tasks[0].steps[0].actionTitle,
      canonical.tasks[0].steps[0].actionTitle
    );
    assert.equal(
      migrated.tasks[0].steps[0].buddySpeech,
      canonical.tasks[0].steps[0].buddySpeech
    );
    assert.ok(storage.getItem(BACKUP_STORAGE_KEY), 'Backup must be created before version upgrade');
  });

  // =========================================================================
  // CASE 3: Phụ huynh chỉ đổi tên trẻ
  // =========================================================================
  await test('TC-03', 'Phụ huynh chỉ đổi tên trẻ -> giữ nguyên tên trẻ và vẫn nhận nội dung hệ thống mới', () => {
    const stored = createInitialSeedData();
    stored.seedContentVersion = 2026111401;
    stored.profile.displayName = 'Bảo Nam';
    stored.profile.nickname = 'Bảo Nam';
    stored.profile.ageYears = 7;
    stored.profile.characterVariant = 'boy';
    stored.tasks[0].steps[0].buddySpeech = 'Câu nói cũ từ phiên bản trước';

    const { migrated } = runControlledDataMigration(stored, createInitialSeedData());
    assert.equal(migrated.profile.displayName, 'Bảo Nam');
    assert.equal(migrated.profile.characterVariant, 'boy');
    assert.equal(
      migrated.tasks[0].steps[0].buddySpeech,
      createInitialSeedData().tasks[0].steps[0].buddySpeech
    );
    assert.equal(migrated.tasks[0].customizedByParent, false);
  });

  // =========================================================================
  // CASE 4: Phụ huynh đổi giọng Buddy
  // =========================================================================
  await test('TC-04', 'Phụ huynh đổi giọng Buddy -> giữ nguyên cấu hình giọng và không ảnh hưởng nguồn gốc nội dung', () => {
    const stored = createInitialSeedData();
    stored.seedContentVersion = 2026111401;
    stored.voicePreference = {
      ...stored.voicePreference,
      gender: 'male',
      femaleVoiceId: 'Zephyr',
      speechRate: 1.05,
    };
    stored.tasks[1].steps[0].instruction = 'Hướng dẫn cũ của hệ thống';

    const { migrated } = runControlledDataMigration(stored, createInitialSeedData());
    assert.equal(migrated.voicePreference.gender, 'male');
    assert.equal(migrated.voicePreference.femaleVoiceId, 'Zephyr');
    assert.equal(migrated.voicePreference.speechRate, 1.05);
    assert.equal(
      migrated.tasks[1].steps[0].instruction,
      createInitialSeedData().tasks[1].steps[0].instruction
    );
  });

  // =========================================================================
  // CASE 5: Phụ huynh chỉ phê duyệt nhiệm vụ (Regression: Approval != Customization)
  // =========================================================================
  await test('TC-05', 'Phụ huynh chỉ phê duyệt nhiệm vụ -> KHÔNG đánh dấu customizedByParent và vẫn nhận nội dung mới', () => {
    const stored = createInitialSeedData();
    stored.seedContentVersion = 2026111401;
    stored.tasks[0].steps[0].buddySpeech = 'Lời thoại hệ thống cũ trước khi nâng cấp';
    stored.parentApprovals.unshift({
      id: 'approval-parent-only-1',
      targetType: 'task',
      targetId: 'task-backpack',
      status: 'approved',
      actionType: 'approval',
      reviewedBy: 'Phụ huynh',
      reviewedAt: new Date().toISOString(),
      notes: 'Phê duyệt nhiệm vụ Chuẩn bị cặp sách',
    });

    const { migrated } = runControlledDataMigration(stored, createInitialSeedData());
    const bp = migrated.tasks.find((t) => t.id === 'task-backpack')!;
    assert.equal(bp.customizedByParent, false);
    assert.equal(bp.originStatus, 'builtin_approved_only');
    assert.equal(
      bp.steps[0].buddySpeech,
      createInitialSeedData().tasks[0].steps[0].buddySpeech
    );
  });

  // =========================================================================
  // CASE 6: Phụ huynh chỉ phê duyệt chủ đề phẩm chất (hoặc curriculum-batch)
  // =========================================================================
  await test('TC-06', 'Phụ huynh chỉ phê duyệt chủ đề phẩm chất / curriculum-batch -> vẫn nhận cập nhật mới', () => {
    const stored = createInitialSeedData();
    stored.seedContentVersion = 2026111401;
    stored.growthTopics[0].experiences[0].buddySpeech = 'Lời dẫn cũ của chặng Lòng biết ơn';
    stored.parentApprovals.unshift({
      id: 'approval-curriculum-batch-test',
      targetType: 'journey',
      targetId: 'curriculum-batch',
      status: 'approved',
      reviewedBy: 'Phụ huynh',
      reviewedAt: new Date().toISOString(),
      notes: 'Phê duyệt lộ trình phẩm chất',
    });

    const { migrated } = runControlledDataMigration(stored, createInitialSeedData());
    const topic = migrated.growthTopics.find((t) => t.id === 'journey-gratitude')!;
    assert.equal(topic.customizedByParent, false);
    assert.equal(topic.originStatus, 'builtin_approved_only');
    assert.equal(
      topic.experiences[0].buddySpeech,
      createInitialSeedData().growthTopics[0].experiences[0].buddySpeech
    );
  });

  // =========================================================================
  // CASE 7: Phụ huynh chỉnh sửa một trường của nhiệm vụ
  // =========================================================================
  await test('TC-07', 'Phụ huynh chỉnh sửa 1 trường (subtitle) của nhiệm vụ -> giữ trường đã sửa, cập nhật các trường khác', () => {
    const stored = createInitialSeedData();
    stored.seedContentVersion = 2026111401;
    stored.tasks[0].subtitle = 'Ghi chú riêng của mẹ cho cặp sách Minh Anh';
    stored.tasks[0].customizedByParent = true;
    stored.tasks[0].customizedFields = ['subtitle'];

    const nextSeed = createInitialSeedData();
    nextSeed.tasks[0].title = 'Chuẩn bị cặp sách thông minh (Bản mới)';
    nextSeed.tasks[0].steps[0].buddySpeech = 'Lời thoại mới của nhà phát triển cho Bước 1';

    const { migrated } = runControlledDataMigration(stored, nextSeed);
    const bp = migrated.tasks.find((t) => t.id === 'task-backpack')!;
    assert.equal(bp.subtitle, 'Ghi chú riêng của mẹ cho cặp sách Minh Anh');
    assert.equal(bp.title, 'Chuẩn bị cặp sách thông minh (Bản mới)');
    assert.equal(bp.steps[0].buddySpeech, 'Lời thoại mới của nhà phát triển cho Bước 1');
    assert.equal(bp.customizedByParent, true);
  });

  // =========================================================================
  // CASE 8: Phụ huynh chỉnh sửa một bước trong năm bước
  // =========================================================================
  await test('TC-08', 'Phụ huynh sửa Bước 2 trong 5 bước -> Bước 2 giữ nội dung phụ huynh, Bước 1,3,4,5 nhận nội dung mới', () => {
    const stored = createInitialSeedData();
    stored.seedContentVersion = 2026111401;
    stored.tasks[0].customizedByParent = true;
    stored.tasks[0].steps[1].actionTitle = 'Soạn riêng sách Tiếng Anh và vở Toán theo dặn dò của mẹ';
    stored.tasks[0].steps[1].instruction = 'Mẹ dặn lấy thêm quyển sổ tay màu hồng ở ngăn kéo.';
    stored.tasks[0].steps[1].customizedByParent = true;
    stored.tasks[0].steps[1].customizedFields = ['actionTitle', 'instruction'];

    const nextSeed = createInitialSeedData();
    nextSeed.tasks[0].steps[0].buddySpeech = 'Speech mới Bước 1';
    nextSeed.tasks[0].steps[1].buddyPraise = 'Lời khen mới cho Bước 2';
    nextSeed.tasks[0].steps[2].buddySpeech = 'Speech mới Bước 3';
    nextSeed.tasks[0].steps[3].buddySpeech = 'Speech mới Bước 4';
    nextSeed.tasks[0].steps[4].buddySpeech = 'Speech mới Bước 5';

    const { migrated } = runControlledDataMigration(stored, nextSeed);
    const bp = migrated.tasks.find((t) => t.id === 'task-backpack')!;

    assert.equal(bp.steps[0].buddySpeech, 'Speech mới Bước 1');
    assert.equal(
      bp.steps[1].actionTitle,
      'Soạn riêng sách Tiếng Anh và vở Toán theo dặn dò của mẹ'
    );
    assert.equal(
      bp.steps[1].instruction,
      'Mẹ dặn lấy thêm quyển sổ tay màu hồng ở ngăn kéo.'
    );
    // Unedited field on Step 2 still gets updated!
    assert.equal(bp.steps[1].buddyPraise, 'Lời khen mới cho Bước 2');
    assert.equal(bp.steps[2].buddySpeech, 'Speech mới Bước 3');
    assert.equal(bp.steps[3].buddySpeech, 'Speech mới Bước 4');
    assert.equal(bp.steps[4].buddySpeech, 'Speech mới Bước 5');
  });

  // =========================================================================
  // CASE 9: Phụ huynh tự tạo nhiệm vụ
  // =========================================================================
  await test('TC-09', 'Phụ huynh tự tạo nhiệm vụ riêng -> được bảo toàn 100%', () => {
    const stored = createInitialSeedData();
    const customTask: Task = {
      id: 'task-custom-piano',
      slug: 'tap-dan-piano',
      title: 'Tập đàn Piano 15 phút',
      subtitle: 'Luyện bản nhạc nhỏ mỗi tối cùng mẹ',
      category: 'study',
      iconName: 'Sparkles',
      themeColor: 'lavender',
      coverIllustration: 'schedule-check',
      estimatedMinutes: 15,
      starReward: 3,
      approvalStatus: 'approved',
      lastApprovedAt: new Date().toISOString(),
      sourceType: 'custom',
      customizedByParent: true,
      steps: [
        {
          id: 'step-piano-1',
          stepNumber: 1,
          actionTitle: 'Mở nắp đàn và chỉnh ghế ngồi',
          instruction: 'Ngồi thẳng lưng thoải mái trước phím đàn.',
          simpleExplanation: 'Ngồi đúng tư thế giúp tay lướt phím nhẹ nhàng.',
          buddyPraise: 'Tuyệt lắm nghệ sĩ nhỏ ơi!',
          illustrationKey: 'schedule-check',
        },
      ],
    };
    stored.tasks.push(customTask);

    const { migrated } = runControlledDataMigration(stored, createInitialSeedData());
    const found = migrated.tasks.find((t) => t.id === 'task-custom-piano');
    assert.ok(found, 'Custom parent task must be preserved');
    assert.equal(found.title, 'Tập đàn Piano 15 phút');
    assert.equal(found.originStatus, 'parent_created');
  });

  // =========================================================================
  // CASE 10: Phụ huynh tải lên truyện
  // =========================================================================
  await test('TC-10', 'Phụ huynh tải lên truyện -> được bảo toàn nguyên vẹn qua các bản cập nhật', () => {
    const stored = createInitialSeedData();
    const parentStory: Story = {
      id: 'story-parent-uploaded-1',
      title: 'Chú Mèo Mun thích đọc sách',
      category: 'Truyện Ba Mẹ tải lên',
      summary: 'Truyện mẹ viết riêng cho bé.',
      durationMinutes: 3,
      ageRecommendation: '6–8 tuổi',
      coverTheme: 'mint',
      illustrationType: 'bau-troi-dem',
      paragraphs: ['Đoạn 1 của truyện mẹ tải lên.', 'Đoạn 2 của truyện mẹ tải lên.'],
      moralLesson: 'Đọc sách mỗi ngày mở ra thế giới kỳ diệu.',
      reflectionQuestion: 'Bạn thích nhân vật nào nhất?',
      reflectionSuggestions: ['Chú Mèo Mun', 'Quyển sách phép thuật'],
      approvedByParent: true,
      isParentUploaded: true,
      sourceType: 'docx',
    };
    stored.stories.unshift(parentStory);

    const { migrated } = runControlledDataMigration(stored, createInitialSeedData());
    const found = migrated.stories.find((s) => s.id === 'story-parent-uploaded-1');
    assert.ok(found, 'Parent uploaded story must be preserved');
    assert.equal(found.title, 'Chú Mèo Mun thích đọc sách');
    assert.equal(found.originStatus, 'parent_created');
  });

  // =========================================================================
  // CASE 11: Nhà phát triển thay đổi buddySpeech
  // =========================================================================
  await test('TC-11', 'Nhà phát triển thay đổi buddySpeech -> cập nhật toàn bộ bước chưa tùy chỉnh (không nhầm khác seed mới là tùy chỉnh)', () => {
    const stored = createInitialSeedData();
    stored.seedContentVersion = 2026111402;

    const newSeed = createInitialSeedData();
    newSeed.tasks[1].steps[0].buddySpeech =
      'Lời thoại Buddy hoàn toàn mới do nhà phát triển vừa cập nhật trong v2.2!';

    const { migrated } = runControlledDataMigration(stored, newSeed);
    assert.equal(
      migrated.tasks[1].steps[0].buddySpeech,
      'Lời thoại Buddy hoàn toàn mới do nhà phát triển vừa cập nhật trong v2.2!'
    );
  });

  // =========================================================================
  // CASE 12: Nhà phát triển thay đổi instruction
  // =========================================================================
  await test('TC-12', 'Nhà phát triển thay đổi instruction -> cập nhật đúng mà không bị khóa bởi bộ so sánh cũ', () => {
    const stored = createInitialSeedData();
    stored.seedContentVersion = 2026111402;
    // Even if there was an approval log on this task, instruction must still update!
    stored.parentApprovals.push({
      id: 'approval-study-desk',
      targetType: 'task',
      targetId: 'task-study-desk',
      status: 'approved',
      reviewedBy: 'Phụ huynh',
      reviewedAt: new Date().toISOString(),
    });

    const newSeed = createInitialSeedData();
    newSeed.tasks[1].steps[0].instruction =
      'Hướng dẫn hoàn toàn mới: Gom bút chì, bút màu và thước kẻ cắm ngay ngắn vào ống đựng bút.';

    const { migrated } = runControlledDataMigration(stored, newSeed);
    assert.equal(
      migrated.tasks[1].steps[0].instruction,
      'Hướng dẫn hoàn toàn mới: Gom bút chì, bút màu và thước kẻ cắm ngay ngắn vào ống đựng bút.'
    );
  });

  // =========================================================================
  // CASE 13: Nhà phát triển thêm nhiệm vụ mới
  // =========================================================================
  await test('TC-13', 'Nhà phát triển thêm nhiệm vụ hệ thống mới -> tự động bổ sung vào thư viện không trùng lặp', () => {
    const stored = createInitialSeedData();
    const newSeed = createInitialSeedData();
    newSeed.tasks.push({
      ...newSeed.tasks[0],
      id: 'task-water-plants',
      slug: 'tuoi-cay-ban-cong',
      title: 'Tưới cây nhỏ ngoài ban công',
      sourceType: 'builtin',
    });

    const { migrated } = runControlledDataMigration(stored, newSeed);
    assert.ok(
      migrated.tasks.some((t) => t.id === 'task-water-plants'),
      'Newly added built-in task must be appended'
    );
  });

  // =========================================================================
  // CASE 14: Nhà phát triển thêm truyện mới
  // =========================================================================
  await test('TC-14', 'Nhà phát triển thêm truyện mẫu mới -> mảng stories cũ không ngăn việc bổ sung truyện mới', () => {
    const stored = createInitialSeedData();
    const newSeed = createInitialSeedData();
    newSeed.stories.push({
      ...newSeed.stories[0],
      id: 'story-new-sample-v22',
      title: 'Chú Sóc Nâu biết chia sẻ hạt dẻ',
      sourceType: 'builtin',
    });

    const { migrated } = runControlledDataMigration(stored, newSeed);
    assert.ok(
      migrated.stories.some((s) => s.id === 'story-new-sample-v22'),
      'Newly added seed story must be appended to existing stories array'
    );
  });

  // =========================================================================
  // CASE 15: Nhà phát triển thêm chủ đề phẩm chất mới
  // =========================================================================
  await test('TC-15', 'Nhà phát triển thêm chủ đề phẩm chất mới -> tự động bổ sung vào growthTopics', () => {
    const stored = createInitialSeedData();
    // Simulate older stored state with only 3 topics
    stored.growthTopics = stored.growthTopics.slice(0, 3);

    const newSeed = createInitialSeedData();
    const { migrated } = runControlledDataMigration(stored, newSeed);
    assert.equal(
      migrated.growthTopics.length,
      newSeed.growthTopics.length,
      'Missing built-in growth topics must be appended'
    );
  });

  // =========================================================================
  // CASE 16: Một nhiệm vụ thay đổi từ 3 bước sang 5 bước (task-backpack regression test)
  // =========================================================================
  await test('TC-16', 'Regression task-backpack: Nhiệm vụ 3 bước nâng lên 5 bước bảo toàn Bước 2 phụ huynh đã sửa và bổ sung Bước 4, 5', () => {
    const canonicalSeed = createInitialSeedData();
    const legacyState = createInitialSeedData();
    legacyState.seedContentVersion = 2026110101;

    // Construct a legacy 3-step `task-backpack` where Step 2 was customized by parent
    const legacyBackpack = legacyState.tasks.find((t) => t.id === 'task-backpack')!;
    legacyBackpack.customizedByParent = true;
    legacyBackpack.steps = [
      {
        ...legacyBackpack.steps[0],
        actionTitle: 'Bước 1: Xem thời khóa biểu',
        customizedByParent: false,
      },
      {
        ...legacyBackpack.steps[1],
        actionTitle: 'Lấy vở Toán và hộp phấn màu theo dặn dò riêng của ba',
        instruction: 'Ba dặn thứ Tư nhớ mang thêm bộ thẻ học Toán.',
        customizedByParent: true,
        customizedFields: ['actionTitle', 'instruction'],
      },
      {
        ...legacyBackpack.steps[2],
        actionTitle: 'Bước 3: Cho sách vở vào balo',
        customizedByParent: false,
      },
    ];

    const { migrated } = runControlledDataMigration(legacyState, canonicalSeed);
    const syncedBp = migrated.tasks.find((t) => t.id === 'task-backpack')!;

    assert.equal(syncedBp.steps.length, 5, 'Must upgrade from 3 steps to 5 steps');
    // Step 1 updated to canonical seed
    assert.equal(
      syncedBp.steps[0].actionTitle,
      canonicalSeed.tasks[0].steps[0].actionTitle
    );
    // Step 2 preserved parent customization!
    assert.equal(
      syncedBp.steps[1].actionTitle,
      'Lấy vở Toán và hộp phấn màu theo dặn dò riêng của ba'
    );
    assert.equal(
      syncedBp.steps[1].instruction,
      'Ba dặn thứ Tư nhớ mang thêm bộ thẻ học Toán.'
    );
    assert.equal(syncedBp.steps[1].customizedByParent, true);
    // Step 3 updated to canonical seed
    assert.equal(
      syncedBp.steps[2].actionTitle,
      canonicalSeed.tasks[0].steps[2].actionTitle
    );
    // Steps 4 & 5 appended from canonical seed
    assert.equal(syncedBp.steps[3].id, 'step-bp-4');
    assert.equal(syncedBp.steps[4].id, 'step-bp-5');
  });

  // =========================================================================
  // CASE 17: Trẻ đã có sao và tiến độ
  // =========================================================================
  await test('TC-17', 'Trẻ đã có sao, lịch sử hoàn thành nhiệm vụ, tiến độ Hành trình -> bảo toàn 100%', () => {
    const stored = createInitialSeedData();
    stored.starLedger.unshift({
      id: 'star-earned-custom-99',
      childId: 'child-minh-anh',
      dateKey: '2026-11-15',
      monthKey: '2026-11',
      amount: 5,
      sourceType: 'parent_encouragement',
      sourceId: 'praise-99',
      idempotencyKey: 'praise-99',
      title: 'Tự giác giúp mẹ gấp quần áo',
      note: 'Rất ngoan',
      createdAt: new Date().toISOString(),
    });
    stored.growthTopics[1].experiences[0].status = 'experienced';
    stored.growthTopics[1].experiences[0].childResponse = 'Mình sẽ nói thật ngay với mẹ ạ!';

    const { migrated } = runControlledDataMigration(stored, createInitialSeedData());
    assert.ok(
      migrated.starLedger.some((tx) => tx.id === 'star-earned-custom-99'),
      'Earned star transaction must be preserved'
    );
    const honestyTopic = migrated.growthTopics.find((t) => t.id === 'journey-honesty')!;
    assert.equal(honestyTopic.experiences[0].status, 'experienced');
    assert.equal(
      honestyTopic.experiences[0].childResponse,
      'Mình sẽ nói thật ngay với mẹ ạ!'
    );
  });

  // =========================================================================
  // CASE 18: Migration được chạy nhiều lần (Idempotency)
  // =========================================================================
  await test('TC-18', 'Migration chạy lặp lại nhiều lần (Idempotent) không làm nhân đôi hoặc mất dữ liệu', () => {
    const initial = createInitialSeedData();
    initial.seedContentVersion = 2026111401;

    const run1 = runControlledDataMigration(initial, createInitialSeedData()).migrated;
    const run2 = runControlledDataMigration(run1, createInitialSeedData()).migrated;
    const run3 = runControlledDataMigration(run2, createInitialSeedData()).migrated;

    assert.equal(run1.tasks.length, run3.tasks.length);
    assert.equal(run1.stories.length, run3.stories.length);
    assert.equal(run1.growthTopics.length, run3.growthTopics.length);
    assert.equal(run1.starLedger.length, run3.starLedger.length);
    assert.equal(run1.taskRuns.length, run3.taskRuns.length);
    assert.equal(run3.migrationMetadata?.lastMigrationStatus, 'no_op_up_to_date');
  });

  // =========================================================================
  // CASE 19: Migration thất bại giữa chừng (Fault Tolerance & Backup Recovery)
  // =========================================================================
  await test('TC-19', 'Khi dữ liệu hỏng hoặc migration lỗi giữa chừng -> khôi phục an toàn bản sao lưu trước đó', async () => {
    const storage = new MockLocalStorage();
    installMockWindow(storage);
    const validPrevious = createInitialSeedData();
    validPrevious.profile.displayName = 'Bé An Nhiên';
    validPrevious.seedContentVersion = 2026111401;

    // Save a valid backup envelope and simulate a corrupted main state during interrupted write
    storage.setItem(
      BACKUP_STORAGE_KEY,
      JSON.stringify({
        savedAt: new Date().toISOString(),
        schemaVersion: 1,
        contentVersion: 2026111401,
        rawState: JSON.stringify(validPrevious),
      })
    );
    storage.setItem(STORAGE_KEY, '{ corrupted json payload ...');

    const repo = new LocalDemoRepository();
    const recovered = await repo.loadAppData();
    assert.equal(recovered.profile.displayName, 'Bé An Nhiên');
    assert.equal(
      recovered.migrationMetadata?.lastMigrationStatus,
      'failed_kept_previous'
    );
    assert.equal(recovered.migrationMetadata?.backupAvailable, true);
  });

  // =========================================================================
  // CASE 20: Trường hợp nguồn gốc nội dung cũ không thể xác định (Legacy Unresolved + Conflict Resolution)
  // =========================================================================
  await test('TC-20', 'Nội dung cũ không có version/flag và khác hoàn toàn baseline -> giữ nguyên trạng thái legacy_unresolved và tạo conflict để phụ huynh chọn', () => {
    const unversionedLegacy = createInitialSeedData();
    // Strip all version metadata and customized flags to simulate unknown historical origin
    delete unversionedLegacy.seedContentVersion;
    delete unversionedLegacy.contentVersion;
    delete unversionedLegacy.schemaVersion;
    delete unversionedLegacy.tasks[0].contentVersion;
    delete unversionedLegacy.tasks[0].baseContentVersion;
    delete unversionedLegacy.tasks[0].customizedByParent;
    delete unversionedLegacy.tasks[0].steps[0].contentVersion;
    delete unversionedLegacy.tasks[0].steps[0].baseContentVersion;
    delete unversionedLegacy.tasks[0].steps[0].customizedByParent;

    unversionedLegacy.tasks[0].steps[0].instruction =
      'Nội dung đặc biệt không rõ nguồn gốc từ bản thử nghiệm rất cũ.';

    const { migrated, conflicts } = runControlledDataMigration(
      unversionedLegacy,
      createInitialSeedData()
    );

    const step0 = migrated.tasks[0].steps[0];
    assert.equal(
      step0.instruction,
      'Nội dung đặc biệt không rõ nguồn gốc từ bản thử nghiệm rất cũ.',
      'Must NOT blindly overwrite unknown origin text'
    );
    assert.equal(step0.customizedByParent, false, 'Must NOT falsely claim parent customized it');
    assert.equal(step0.originStatus, 'legacy_unresolved');
    assert.ok(
      conflicts.some((c) => c.entityId === 'step-bp-1' && c.field === 'instruction'),
      'Must report conflict in migrationMetadata.conflicts'
    );

    // Verify parent can resolve conflict by applying new Buddy seed
    const conflictId = conflicts.find(
      (c) => c.entityId === 'step-bp-1' && c.field === 'instruction'
    )!.id;
    const resolved = resolveMigrationConflictInMemory(
      migrated,
      conflictId,
      'applied_seed',
      createInitialSeedData()
    );
    assert.equal(
      resolved.tasks[0].steps[0].instruction,
      createInitialSeedData().tasks[0].steps[0].instruction
    );
    assert.equal(resolved.migrationMetadata?.conflicts.length, 0);
  });

  // =========================================================================
  // CASE 21: Hai trình duyệt có dữ liệu cục bộ khác nhau
  // =========================================================================
  await test('TC-21', 'Hai trình duyệt có Local Storage khác nhau đồng bộ độc lập và chính xác', async () => {
    const browserAStorage = new MockLocalStorage();
    const browserBStorage = new MockLocalStorage();

    // Browser A: Parent customized task-study-desk title
    const stateA = createInitialSeedData();
    stateA.seedContentVersion = 2026111401;
    stateA.tasks[1].title = 'Góc học tập siêu gọn của Bin';
    stateA.tasks[1].customizedByParent = true;
    stateA.tasks[1].customizedFields = ['title'];
    browserAStorage.setItem(STORAGE_KEY, JSON.stringify(stateA));

    // Browser B: Unmodified old seed
    const stateB = createInitialSeedData();
    stateB.seedContentVersion = 2026111401;
    stateB.tasks[1].title = 'Dọn góc học tập';
    stateB.tasks[1].customizedByParent = false;
    browserBStorage.setItem(STORAGE_KEY, JSON.stringify(stateB));

    installMockWindow(browserAStorage);
    const repoA = new LocalDemoRepository();
    const loadedA = await repoA.loadAppData();

    installMockWindow(browserBStorage);
    const repoB = new LocalDemoRepository();
    const loadedB = await repoB.loadAppData();

    assert.equal(loadedA.tasks[1].title, 'Góc học tập siêu gọn của Bin');
    assert.equal(loadedB.tasks[1].title, createInitialSeedData().tasks[1].title);
  });

  // =========================================================================
  // CASE 22: Build mới đã deploy vs Kiểm tra trạng thái phiên bản (VersionDiagnostics)
  // =========================================================================
  await test('TC-22', 'VersionDiagnostics phân biệt rõ Bundled Version và Stored Version, hỗ trợ nút Kiểm tra cập nhật nội dung', async () => {
    const storage = new MockLocalStorage();
    installMockWindow(storage);
    const staleStored = createInitialSeedData();
    staleStored.contentVersion = 2026111401;
    staleStored.seedContentVersion = 2026111401;
    staleStored.schemaVersion = 1;
    storage.setItem(STORAGE_KEY, JSON.stringify(staleStored));

    const repo = new LocalDemoRepository();
    const diagBefore = repo.getVersionDiagnostics(staleStored);
    assert.equal(diagBefore.isContentUpToDate, false);
    assert.equal(diagBefore.isSchemaUpToDate, false);
    assert.equal(diagBefore.bundledContentVersion, SEED_CONTENT_VERSION);
    assert.equal(diagBefore.storedContentVersion, 2026111401);

    const syncRes = await repo.checkAndSyncContentUpdates();
    const diagAfter = repo.getVersionDiagnostics(syncRes.data);
    assert.equal(diagAfter.isContentUpToDate, true);
    assert.equal(diagAfter.isSchemaUpToDate, true);
    assert.equal(diagAfter.storedContentVersion, SEED_CONTENT_VERSION);
  });

  // =========================================================================
  // CASE 23 (Hardening #1): Phụ huynh chỉ phê duyệt nội dung cũ
  // =========================================================================
  await test('TC-23', 'Phụ huynh chỉ bấm phê duyệt nội dung cũ (khác seedData mới nhất) -> KHÔNG tạo customization metadata', () => {
    const existingData = createInitialSeedData();
    // Simulate older stored task, topic, and story that differ from the newest `seedData.ts`
    const oldTask: Task = {
      ...existingData.tasks[0],
      subtitle: 'Mô tả hệ thống từ phiên bản trước',
      customizedByParent: false,
      customizedFields: [],
      steps: existingData.tasks[0].steps.map((s, idx) =>
        idx === 0
          ? {
              ...s,
              actionTitle: 'Bước 1: Xem thời khóa biểu',
              buddySpeech: 'Lời thoại hệ thống cũ của Bước 1',
              customizedByParent: false,
              customizedFields: [],
            }
          : s
      ),
    };

    const taskSave = prepareTaskForParentSave(oldTask, { ...oldTask }, 'approved');
    assert.equal(taskSave.actionType, 'approval');
    assert.deepEqual(taskSave.sessionEditedFields, []);
    assert.equal(taskSave.stampedTask.customizedByParent, false);
    assert.deepEqual(taskSave.stampedTask.customizedFields, []);
    assert.equal(taskSave.stampedTask.steps[0].customizedByParent, false);
    assert.deepEqual(taskSave.stampedTask.steps[0].customizedFields, []);
    assert.equal(taskSave.stampedTask.originStatus, 'builtin_approved_only');

    const oldTopic: GrowthQualityTopic = {
      ...existingData.growthTopics[0],
      subtitle: 'Mô tả cũ của chặng Lòng biết ơn',
      customizedByParent: false,
      customizedFields: [],
    };
    const topicSave = prepareGrowthTopicForParentSave(oldTopic, {
      ...oldTopic,
      approvalStatus: 'approved',
    });
    assert.equal(topicSave.actionType, 'approval');
    assert.deepEqual(topicSave.sessionEditedFields, []);
    assert.equal(topicSave.stampedTopic.customizedByParent, false);
    assert.deepEqual(topicSave.stampedTopic.customizedFields, []);

    const oldStory: Story = {
      ...existingData.stories[0],
      summary: 'Tóm tắt cũ từ bản trước',
      customizedByParent: false,
      customizedFields: [],
    };
    const storySave = prepareStoryForParentSave(oldStory, {
      ...oldStory,
      approvedByParent: true,
    });
    assert.equal(storySave.actionType, 'approval');
    assert.deepEqual(storySave.sessionEditedFields, []);
    assert.equal(storySave.stampedStory.customizedByParent, false);
    assert.deepEqual(storySave.stampedStory.customizedFields, []);
  });

  // =========================================================================
  // CASE 24 (Hardening #2): Phụ huynh mở và lưu biểu mẫu mà không chỉnh sửa
  // =========================================================================
  await test('TC-24', 'Phụ huynh mở biểu mẫu và bấm Lưu mà không sửa trường nào -> giữ nguyên trạng thái gốc, không phát sinh customization', () => {
    const existingTask = createInitialSeedData().tasks[1];
    existingTask.steps[0].instruction = 'Hướng dẫn hệ thống từ bản trước khi mở form';
    existingTask.customizedByParent = false;
    existingTask.customizedFields = [];
    existingTask.steps[0].customizedByParent = false;
    existingTask.steps[0].customizedFields = [];

    // Form clone submitted without any edits
    const formClone: Task = JSON.parse(JSON.stringify(existingTask));
    const res = prepareTaskForParentSave(existingTask, formClone, 'approved');

    assert.equal(res.actionType, 'approval');
    assert.deepEqual(res.sessionEditedFields, []);
    assert.equal(res.stampedTask.customizedByParent, false);
    assert.equal(res.stampedTask.steps[0].customizedByParent, false);
    assert.deepEqual(res.stampedTask.steps[0].customizedFields, []);
  });

  // =========================================================================
  // CASE 25 (Hardening #3): Phụ huynh chỉnh sửa 1 trường duy nhất trong biểu mẫu có nội dung cũ
  // =========================================================================
  await test('TC-25', 'Phụ huynh chỉ sửa 1 trường trong biểu mẫu chứa nội dung cũ -> chỉ đánh dấu đúng 1 trường đó là tùy chỉnh', () => {
    const existingTask = createInitialSeedData().tasks[0];
    // Suppose both actionTitle and buddySpeech had older text before opening the form
    existingTask.steps[0].actionTitle = 'Bước 1: Xem thời khóa biểu ngày mai';
    existingTask.steps[0].buddySpeech = 'Lời thoại hệ thống cũ trước khi mở form';
    existingTask.steps[0].customizedByParent = false;
    existingTask.steps[0].customizedFields = [];

    // Parent opens form and ONLY edits `instruction` on Step 1
    const formEdited: Task = JSON.parse(JSON.stringify(existingTask));
    formEdited.steps[0].instruction =
      'Mẹ dặn Minh Anh nhìn thời khóa biểu dán ở góc phải bàn học nhé!';

    const saveRes = prepareTaskForParentSave(existingTask, formEdited, 'approved');
    assert.equal(saveRes.actionType, 'customization');
    assert.deepEqual(saveRes.sessionEditedFields, ['step-bp-1.instruction']);
    assert.equal(saveRes.stampedTask.steps[0].customizedByParent, true);
    assert.deepEqual(
      saveRes.stampedTask.steps[0].customizedFields,
      ['instruction'],
      'Only the edited field (instruction) may be marked customized; actionTitle and buddySpeech must NOT be marked!'
    );

    // And when migration runs next, `actionTitle` and `buddySpeech` receive the new seed while `instruction` is preserved!
    const storedAfterSave = createInitialSeedData();
    storedAfterSave.tasks[0] = saveRes.stampedTask;
    const { migrated } = runControlledDataMigration(storedAfterSave, createInitialSeedData());
    assert.equal(
      migrated.tasks[0].steps[0].instruction,
      'Mẹ dặn Minh Anh nhìn thời khóa biểu dán ở góc phải bàn học nhé!'
    );
    assert.equal(
      migrated.tasks[0].steps[0].actionTitle,
      createInitialSeedData().tasks[0].steps[0].actionTitle
    );
    assert.equal(
      migrated.tasks[0].steps[0].buddySpeech,
      createInitialSeedData().tasks[0].steps[0].buddySpeech
    );
  });

  // =========================================================================
  // CASE 26 (Hardening #4): Migration thành công trong bộ nhớ nhưng localStorage.setItem thất bại
  // =========================================================================
  await test('TC-26', 'Migration hợp lệ trong bộ nhớ nhưng localStorage.setItem thất bại -> KHÔNG báo Đã đồng bộ, giữ dữ liệu gốc và cho phép thử lại', async () => {
    const storage = new MockLocalStorage();
    installMockWindow(storage);

    const oldState = createInitialSeedData();
    oldState.contentVersion = 2026111401;
    oldState.seedContentVersion = 2026111401;
    oldState.schemaVersion = 1;
    const rawOldJson = JSON.stringify(oldState);
    storage.setItem(STORAGE_KEY, rawOldJson);

    // Simulate QuotaExceededError when writing migrated state to STORAGE_KEY
    storage.throwOnSetKey = STORAGE_KEY;

    const repo = new LocalDemoRepository();
    const loaded = await repo.loadAppData();
    const diagFailed = repo.getVersionDiagnostics(loaded);

    assert.equal(loaded.migrationMetadata?.lastMigrationStatus, 'storage_write_failed');
    assert.equal(loaded.migrationMetadata?.persistedToStorage, false);
    assert.equal(
      diagFailed.isContentUpToDate,
      false,
      'Must NOT report isContentUpToDate = true when localStorage write failed'
    );
    assert.equal(diagFailed.persistedToStorage, false);
    assert.equal(
      storage.getItem(STORAGE_KEY),
      rawOldJson,
      'Original stored state in STORAGE_KEY must remain intact'
    );

    // Clear write failure and retry via checkAndSyncContentUpdates
    storage.throwOnSetKey = null;
    const retryRes = await repo.checkAndSyncContentUpdates(loaded);
    const diagAfterRetry = repo.getVersionDiagnostics(retryRes.data);

    assert.equal(retryRes.status, 'no_op_up_to_date');
    assert.equal(diagAfterRetry.persistedToStorage, true);
    assert.equal(diagAfterRetry.isContentUpToDate, true);
  });

  // =========================================================================
  // CASE 27 (Hardening #5): Dữ liệu JSON hỏng nhưng không có backup
  // =========================================================================
  await test('TC-27', 'Dữ liệu JSON hỏng nhưng KHÔNG có backup -> KHÔNG ghi đè khóa gốc bằng seed mặc định và chặn saveAppData ghi đè', async () => {
    const storage = new MockLocalStorage();
    installMockWindow(storage);

    const rawCorrupted = '{"profile":{"displayName":"Bé Gia Huy"}, CORRUPTED_JSON_WITHOUT_BACKUP';
    storage.setItem(STORAGE_KEY, rawCorrupted);

    const repo = new LocalDemoRepository();
    const loaded = await repo.loadAppData();
    const diag = repo.getVersionDiagnostics(loaded);

    assert.equal(loaded.migrationMetadata?.lastMigrationStatus, 'corrupted_unrecoverable');
    assert.equal(loaded.migrationMetadata?.storageReadOnlyRecoveryMode, true);
    assert.equal(diag.storageReadOnlyRecoveryMode, true);
    assert.equal(diag.isContentUpToDate, false);
    assert.equal(
      storage.getItem(STORAGE_KEY),
      rawCorrupted,
      'loadAppData must NOT overwrite corrupted STORAGE_KEY with seed'
    );

    // Even if application calls saveAppData while in corrupted read-only mode, STORAGE_KEY must NOT be overwritten
    await repo.saveAppData(loaded);
    assert.equal(
      storage.getItem(STORAGE_KEY),
      rawCorrupted,
      'saveAppData must NOT overwrite corrupted STORAGE_KEY while in protection mode'
    );
  });

  // =========================================================================
  // CASE 28 (Hardening #6): Nội dung cũ đã được đánh dấu sai là customized vẫn nhận được nội dung mới
  // =========================================================================
  await test('TC-28', 'Nội dung cũ bị đánh dấu sai customizedByParent: true (do lỗi phê duyệt cũ) tự phục hồi và nhận nội dung mới', () => {
    const legacyFalseCustom = createInitialSeedData();
    legacyFalseCustom.seedContentVersion = 2026111401;
    // Simulate legacy false-positive `customizedByParent: true` (without customizedFields) from old approval flow
    legacyFalseCustom.tasks[0].customizedByParent = true;
    delete legacyFalseCustom.tasks[0].customizedFields;
    legacyFalseCustom.tasks[0].steps[0].actionTitle = 'Bước 1: Xem thời khóa biểu ngày mai';
    legacyFalseCustom.tasks[0].steps[0].buddySpeech = 'Lời thoại hệ thống cũ của Bước 1';
    legacyFalseCustom.tasks[0].steps[0].customizedByParent = true;
    delete legacyFalseCustom.tasks[0].steps[0].customizedFields;
    legacyFalseCustom.parentApprovals.unshift({
      id: 'approval-legacy-false-positive',
      targetType: 'task',
      targetId: 'task-backpack',
      status: 'approved',
      reviewedBy: 'Phụ huynh',
      reviewedAt: new Date().toISOString(),
      notes: 'Phê duyệt nhiệm vụ Chuẩn bị cặp sách',
    });

    const canonical = createInitialSeedData();
    const { migrated } = runControlledDataMigration(legacyFalseCustom, canonical);
    const bp = migrated.tasks.find((t) => t.id === 'task-backpack')!;

    assert.equal(bp.customizedByParent, false, 'False positive customizedByParent must be healed');
    assert.equal(bp.steps[0].customizedByParent, false);
    assert.equal(bp.steps[0].actionTitle, canonical.tasks[0].steps[0].actionTitle);
    assert.equal(bp.steps[0].buddySpeech, canonical.tasks[0].steps[0].buddySpeech);
  });

  // =========================================================================
  // CASE 29 (Hardening #7): Khôi phục backup bảo toàn sao và tiến độ
  // =========================================================================
  await test('TC-29', 'Khôi phục từ bản sao lưu (restoreFromBackup) bảo toàn 100% sao, lịch sử nhiệm vụ và tiến độ của trẻ', async () => {
    const storage = new MockLocalStorage();
    installMockWindow(storage);

    const preUpgradeState = createInitialSeedData();
    preUpgradeState.contentVersion = 2026111401;
    preUpgradeState.seedContentVersion = 2026111401;
    preUpgradeState.schemaVersion = 1;
    preUpgradeState.profile.displayName = 'Khánh Ngân';
    preUpgradeState.starLedger.unshift({
      id: 'star-backup-preserve-1',
      childId: 'child-minh-anh',
      dateKey: '2026-11-15',
      monthKey: '2026-11',
      amount: 7,
      sourceType: 'task_completion',
      sourceId: 'task-backpack',
      idempotencyKey: 'backup-star-1',
      title: 'Hoàn thành xuất sắc',
      note: 'Bảo toàn qua backup',
      createdAt: new Date().toISOString(),
    });
    preUpgradeState.growthTopics[0].experiences[0].status = 'experienced';
    preUpgradeState.growthTopics[0].experiences[0].childResponse = 'Con cảm ơn mẹ đã nấu cơm ngon!';

    storage.setItem(STORAGE_KEY, JSON.stringify(preUpgradeState));

    const repo = new LocalDemoRepository();
    // 1. Trigger version upgrade which automatically writes bounded backup
    await repo.loadAppData();
    assert.ok(storage.getItem(BACKUP_STORAGE_KEY), 'Pre-migration backup must exist');

    // 2. Restore from backup and verify 100% of stars and progress
    const restored = await repo.restoreFromBackup();
    assert.ok(restored, 'restoreFromBackup must return restored state');
    assert.equal(restored.profile.displayName, 'Khánh Ngân');
    assert.ok(restored.starLedger.some((tx) => tx.id === 'star-backup-preserve-1' && tx.amount === 7));
    assert.equal(restored.growthTopics[0].experiences[0].status, 'experienced');
    assert.equal(
      restored.growthTopics[0].experiences[0].childResponse,
      'Con cảm ơn mẹ đã nấu cơm ngon!'
    );
  });

  // =========================================================================
  // CASE 30 (v2.2.2 #1): Giọng đọc chính thức Puck (Nam) & Leda (Nữ) + 3 chế độ biểu cảm
  // =========================================================================
  await test('TC-30', 'Firebase AI Logic giữ đúng giọng Puck cho nam và Leda cho nữ (không tự đổi sang Zephyr/Kore) cùng 3 chế độ biểu cảm', () => {
    assert.equal(resolveOfficialBuddyVoiceName('male'), 'Puck');
    assert.equal(resolveOfficialBuddyVoiceName('female'), 'Leda');
    assert.equal(resolveOfficialBuddyVoiceName('female', undefined, 'Leda'), 'Leda');
    assert.equal(resolveOfficialBuddyVoiceName('female', 'Leda', 'Leda'), 'Leda');
    // Unknown or legacy voice names must resolve to Leda for female, never Kore
    assert.equal(resolveOfficialBuddyVoiceName('female', 'Kore', 'Leda'), 'Leda');

    const companionStyle = buildBuddyVoiceStyleInstruction('guide', 'Leda');
    assert.equal(companionStyle.mode, 'companion');
    assert.ok(companionStyle.styleInstruction.includes('Leda'));
    assert.ok(companionStyle.styleInstruction.includes('Nói tiếng Việt tự nhiên, rõ chữ, thanh điệu chính xác'));

    const storyStyle = buildBuddyVoiceStyleInstruction('story', 'Leda');
    assert.equal(storyStyle.mode, 'storytelling');
    assert.ok(storyStyle.styleInstruction.includes('Kể chuyện bằng tiếng Việt tự nhiên'));

    const celebrationStyle = buildBuddyVoiceStyleInstruction('celebration', 'Puck');
    assert.equal(celebrationStyle.mode, 'celebration');
    assert.ok(celebrationStyle.styleInstruction.includes('Puck'));
    assert.ok(celebrationStyle.styleInstruction.includes('Giọng vui tươi tự nhiên, hào hứng vừa phải'));
  });

  // =========================================================================
  // CASE 31 (v2.2.2 #2): Chuyển đổi raw PCM (audio/pcm;rate=24000) sang WAV có RIFF header hợp lệ
  // =========================================================================
  await test('TC-31', 'Xử lý đúng cả dữ liệu WAV hoàn chỉnh và raw PCM 24kHz 16-bit mono -> đóng gói RIFF/WAVE header 44-byte hợp lệ', () => {
    // 0.5 seconds of 24kHz 16-bit mono PCM = 12,000 samples = 24,000 bytes
    const rawPcm = new Uint8Array(24000);
    for (let i = 0; i < 12000; i++) {
      rawPcm[i * 2] = i & 0xff;
      rawPcm[i * 2 + 1] = (i >> 8) & 0x7f;
    }
    assert.equal(isRiffWavBytes(rawPcm), false);

    const parsedRaw = parseAudioBytesToNormalizedPcm24kMono(rawPcm, 'audio/pcm;rate=24000');
    assert.equal(parsedRaw.wasRiffWav, false);
    assert.equal(parsedRaw.pcmBytes.byteLength, 24000);

    const wavBytes = buildWavBytesFromPcm(parsedRaw.pcmBytes, 24000, 1, 16);
    assert.equal(isRiffWavBytes(wavBytes), true);
    assert.equal(wavBytes.byteLength, 24044);

    // Re-parsing the wrapped WAV extracts the exact 24,000 PCM bytes
    const parsedWav = parseAudioBytesToNormalizedPcm24kMono(wavBytes, 'audio/wav');
    assert.equal(parsedWav.wasRiffWav, true);
    assert.equal(parsedWav.pcmBytes.byteLength, 24000);
  });

  // =========================================================================
  // CASE 32 (v2.2.3 #1–5): Tổng hợp giọng Puck chào, Leda chào, Leda & Puck Thẻ hành động, Leda Hành trình phẩm chất, Leda kể chuyện
  // =========================================================================
  await test('TC-32', 'Firebase AI Logic tổng hợp giọng Puck chào, Leda chào, Leda & Puck Thẻ hành động theo bước, Leda Hành trình phẩm chất và Leda kể chuyện', async () => {
    const storage = new MockLocalStorage();
    installMockWindow(storage);

    const recordedCalls: Array<{
      text: string;
      voiceName: string;
      styleMode: string;
      modelName: string;
    }> = [];

    // Mock 0.25s of 24kHz 16-bit mono PCM (12,000 bytes)
    const dummyPcm = Buffer.alloc(12000, 16);
    const dummyBase64 = dummyPcm.toString('base64');

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).window.__BUDDY_FIREBASE_AI_TEST_MOCK__ = async (params: {
      text: string;
      voiceName: string;
      styleMode: string;
      modelName: string;
    }) => {
      recordedCalls.push(params);
      return {
        data: dummyBase64,
        mimeType: 'audio/pcm;rate=24000',
      };
    };

    // 1. Puck greeting (XII.1)
    const puckRes = await synthesizeSpeechSegmentViaFirebaseAi({
      text: 'Chào Minh Anh! Hôm nay mình cùng khám phá điều thú vị nhé!',
      gender: 'male',
      context: 'chat',
    });
    assert.equal(puckRes.voiceName, 'Puck');
    assert.equal(puckRes.styleMode, 'companion');
    assert.equal(puckRes.modelUsed, PRIMARY_GEMINI_TTS_MODEL);
    assert.equal(puckRes.engineUsed, 'firebase-ai-logic-tts');

    // 2. Leda greeting (XII.2)
    const ledaGreeting = await synthesizeSpeechSegmentViaFirebaseAi({
      text: 'Chào bạn nhỏ! Mình là Leda đây, tụi mình bắt đầu thôi nào!',
      gender: 'female',
      femaleVoiceId: 'Leda',
      context: 'chat',
    });
    assert.equal(ledaGreeting.voiceName, 'Leda');
    assert.equal(ledaGreeting.styleMode, 'companion');

    // 3. Leda task step guide (XII.3)
    const ledaGuide = await synthesizeSpeechSegmentViaFirebaseAi({
      text: 'Mình mở thời khóa biểu ra xem ngày mai có những môn học nào nhé!',
      gender: 'female',
      femaleVoiceId: 'Leda',
      context: 'guide',
    });
    assert.equal(ledaGuide.voiceName, 'Leda');
    assert.equal(ledaGuide.styleMode, 'companion');

    // 4. Puck task step guide (XII.4)
    const puckGuide = await synthesizeSpeechSegmentViaFirebaseAi({
      text: 'Bây giờ mình cùng xếp sách giáo khoa và vở bài tập vào ngăn lớn của cặp nhé!',
      gender: 'male',
      context: 'guide',
    });
    assert.equal(puckGuide.voiceName, 'Puck');
    assert.equal(puckGuide.styleMode, 'companion');

    // 5. Leda Growth Journey (XII.5)
    const ledaJourney = await synthesizeSpeechSegmentViaFirebaseAi({
      text: 'Chặng 1: Lòng biết ơn. Khi nhận được món quà nhỏ từ ba mẹ, bạn cảm thấy ấm áp thế nào?',
      gender: 'female',
      femaleVoiceId: 'Leda',
      context: 'guide',
    });
    assert.equal(ledaJourney.voiceName, 'Leda');
    assert.equal(ledaJourney.styleMode, 'companion');

    // 6. Leda storytelling
    const ledaStory = await synthesizeSpeechSegmentViaFirebaseAi({
      text: 'Ngày xửa ngày xưa, trong khu rừng nhỏ ấm áp có một chú sóc nâu rất chăm chỉ.',
      gender: 'female',
      femaleVoiceId: 'Leda',
      context: 'story',
    });
    assert.equal(ledaStory.voiceName, 'Leda');
    assert.equal(ledaStory.styleMode, 'storytelling');
    assert.equal(recordedCalls.length, 6);
  });

  // =========================================================================
  // CASE 33 (v2.2.3 #6, #7, #13): Podcast truyện ngắn & truyện dài nhiều đoạn, ghép nối PCM và đồng bộ sceneTimeline
  // =========================================================================
  await test('TC-33', 'Podcast truyện ngắn và truyện dài nhiều đoạn tách chunk an toàn (300–650 ký tự), ghép PCM chuẩn và đồng bộ sceneTimeline theo thời gian', async () => {
    const storage = new MockLocalStorage();
    installMockWindow(storage);

    let chunkCallCount = 0;
    // 1 second of 24kHz 16-bit mono PCM per chunk = 48,000 bytes
    const oneSecPcmBase64 = Buffer.alloc(48000, 8).toString('base64');

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).window.__BUDDY_FIREBASE_AI_TEST_MOCK__ = async () => {
      chunkCallCount++;
      return {
        data: oneSecPcmBase64,
        mimeType: 'audio/pcm;rate=24000',
      };
    };

    // Short story (2 paragraphs)
    const shortEpResult = await synthesizePodcastEpisodeViaFirebaseAi({
      storyId: 'story-short-v223',
      sessionId: 'session-short-1',
      title: 'Chú Sóc Nhỏ Biết Ơn',
      paragraphs: [
        'Buổi sáng mùa thu trong trẻo, Sóc Nhỏ thức dậy sớm trong tổ cây sồi ấm áp.',
        'Sóc Nhỏ mang hạt dẻ thơm ngon tặng bà ngoại và nói lời cảm ơn thật dịu dàng.',
      ],
      moralLesson: 'Biết ơn những điều bình dị quanh mình giúp trái tim luôn ấm áp.',
      gender: 'female',
      femaleVoiceId: 'Leda',
    });

    assert.equal(chunkCallCount, 2);
    assert.equal(shortEpResult.voiceId, 'Leda');
    assert.equal(shortEpResult.engineUsed, 'firebase-ai-logic-tts');
    assert.equal(shortEpResult.timelineSyncMethod, 'exact-per-scene-pcm');
    assert.equal(shortEpResult.sceneTimeline.length, 2);
    assert.ok(shortEpResult.exactDurationSec >= 2.0);
    assert.equal(shortEpResult.sceneTimeline[0].startTimeSec, 0);
    assert.equal(
      shortEpResult.sceneTimeline[1].startTimeSec,
      shortEpResult.sceneTimeline[0].endTimeSec
    );

    // Long story with a >700 character paragraph that gets automatically split at sentence boundaries
    chunkCallCount = 0;
    const longParagraph =
      'Trong khu rừng thông xanh mát, bạn Thỏ Trắng và bạn Gấu Nâu cùng nhau chuẩn bị lễ hội mùa thu cho các bạn nhỏ trong xóm. ' +
      'Mỗi buổi sáng, Thỏ Trắng cẩn thận nhặt từng chiếc lá phong vàng óng để trang trí cổng chào thật đẹp mắt. ' +
      'Trong khi đó, Gấu Nâu nướng những chiếc bánh mật ong thơm lừng để mời tất cả mọi người cùng thưởng thức. ' +
      'Khi cơn gió chiều thổi nhẹ qua ngọn đồi, tiếng cười nói rộn ràng vang lên khắp khu rừng làm ai nấy đều cảm thấy hạnh phúc. ' +
      'Các bạn nhỏ quây quần bên ánh đèn lồng ấm áp và lắng nghe câu chuyện cổ tích dịu dàng trước giờ đi ngủ. ' +
      'Nhờ biết đoàn kết và yêu thương nhau, lễ hội mùa thu của khu rừng đã trở thành kỷ niệm đẹp nhất trong lòng mỗi bạn nhỏ.';

    assert.ok(longParagraph.length > 650, 'Long paragraph must exceed 650 chars to trigger sub-chunking');

    const longEpResult = await synthesizePodcastEpisodeViaFirebaseAi({
      storyId: 'story-long-v223',
      sessionId: 'session-long-1',
      title: 'Lễ Hội Mùa Thu Rừng Thông',
      paragraphs: [
        longParagraph,
        'Đêm xuống thật êm đềm, trăng sáng dịu dàng ôm lấy khu rừng nhỏ.',
      ],
      moralLesson: 'Biết sẻ chia công việc cùng bạn bè giúp niềm vui nhân đôi.',
      gender: 'female',
      femaleVoiceId: 'Leda',
    });

    assert.ok(chunkCallCount >= 3, 'Long paragraph must be split into natural sentence chunks');
    assert.equal(longEpResult.sceneTimeline.length, 2);
    assert.ok(
      longEpResult.sceneTimeline[0].endTimeSec > longEpResult.sceneTimeline[1].endTimeSec - longEpResult.sceneTimeline[1].startTimeSec,
      'Scene 0 (multi-chunk long paragraph) must have longer exact duration than Scene 1'
    );
  });

  // =========================================================================
  // CASE 34 (v2.2.3 #8, #9, #10, #11): Pause, Resume, Seek, Speed và Volume trên Podcast không gọi lại Gemini TTS
  // =========================================================================
  await test('TC-34', 'Podcast Pause, Resume, Seek, Speed và Volume thực hiện 0 lượt gọi lại Gemini TTS và cập nhật đúng cảnh minh họa theo thời gian', () => {
    podcastPlaybackController.pause();
    podcastPlaybackController.play();
    podcastPlaybackController.seek(15);
    podcastPlaybackController.setPlaybackRate(1.1);
    podcastPlaybackController.setVolume(0.8, false);

    const snap = podcastPlaybackController.getSnapshot();
    assert.equal(
      snap.geminiCallsDuringPlaybackControls,
      0,
      'Pause/Resume/Seek/Speed/Volume must NEVER trigger extra Gemini TTS calls'
    );
    assert.equal(snap.playbackRate, 1.1);
    assert.equal(snap.volume, 0.8);
    podcastPlaybackController.stopAndCleanup();
  });

  // =========================================================================
  // CASE 35 (v2.2.3 #15, #17, #18): Phân loại đủ 10 nhóm lỗi TTS + xác thực Web App 1 vs Web App 2
  // =========================================================================
  await test('TC-35', 'Phân loại chính xác đủ 10 nhóm lỗi TTS (Section VIII.2) và kiểm tra đúng Web App 1 (AI Buddy) vs Web App 2 (buddy-ai)', () => {
    // 1. Validate official constants
    assert.equal(OFFICIAL_FIREBASE_PROJECT_ID, 'ai-buddy-913c2');
    assert.equal(OFFICIAL_FIREBASE_WEB_APP_ID, '1:489153844318:web:68efc8b78e0d5ea3aa90cf');
    assert.equal(SECONDARY_FIREBASE_WEB_APP_ID, '1:489153844318:web:f909e0ff28575edfaa90cf');

    // Web App 1 valid config
    const validCheck = validateFirebaseWebAppConfig({
      apiKey: 'AIzaSyTestOfficialWebApp1Key',
      projectId: 'ai-buddy-913c2',
      appId: '1:489153844318:web:68efc8b78e0d5ea3aa90cf',
    });
    assert.equal(validCheck.valid, true);
    assert.equal(validCheck.errorCode, 'NONE');

    // Web App 2 mistakenly configured -> WRONG_FIREBASE_WEB_APP
    const wrongWebApp2Check = validateFirebaseWebAppConfig({
      apiKey: 'AIzaSyTestWebApp2Key',
      projectId: 'ai-buddy-913c2',
      appId: '1:489153844318:web:f909e0ff28575edfaa90cf',
    });
    assert.equal(wrongWebApp2Check.valid, false);
    assert.equal(wrongWebApp2Check.errorCode, 'WRONG_FIREBASE_WEB_APP');

    // Missing config -> FIREBASE_CONFIG_MISSING
    const missingCheck = validateFirebaseWebAppConfig({
      apiKey: '',
      projectId: 'ai-buddy-913c2',
      appId: '',
    });
    assert.equal(missingCheck.valid, false);
    assert.equal(missingCheck.errorCode, 'FIREBASE_CONFIG_MISSING');

    // Verify all 10 error categories in classifyTtsError:
    // (1) firebase_config_missing
    assert.equal(
      classifyTtsError(new Error('FIREBASE_CONFIG_MISSING: NO_API_KEY')).category,
      'firebase_config_missing'
    );
    // (2) wrong_firebase_webapp
    assert.equal(
      classifyTtsError(new Error('WRONG_FIREBASE_WEB_APP: configured secondary buddy-ai')).category,
      'wrong_firebase_webapp'
    );
    // (3) app_check_error
    assert.equal(
      classifyTtsError(new Error('Firebase AppCheck token verification failed')).category,
      'app_check_error'
    );
    // (4) model_unavailable
    assert.equal(
      classifyTtsError(new Error('404 NOT_FOUND: Model gemini-3.8-flash-tts is not supported')).category,
      'model_unavailable'
    );
    // (5) bad_request_400
    assert.equal(
      classifyTtsError(
        new Error('400 INVALID_ARGUMENT: Developer instruction is not enabled for models/gemini-3.8-flash-tts')
      ).category,
      'bad_request_400'
    );
    // (6) quota_429
    assert.equal(
      classifyTtsError(new Error('429 RESOURCE_EXHAUSTED: Quota exceeded for gemini-3.8-flash-tts')).category,
      'quota_429'
    );
    // (7) server_5xx
    assert.equal(
      classifyTtsError(new Error('503 UNAVAILABLE: Service temporarily overloaded')).category,
      'server_5xx'
    );
    // (8) network_offline
    assert.equal(
      classifyTtsError(new Error('TypeError: Failed to fetch')).category,
      'network_offline'
    );
    // (9) invalid_wav
    assert.equal(
      classifyTtsError(new Error('EMPTY_PCM_AFTER_WAV_PARSE')).category,
      'invalid_wav'
    );
    // (10) autoplay_blocked
    const autoplayErr = classifyTtsError(
      new Error("NotAllowedError: play() failed because the user didn't interact with the document first.")
    );
    assert.equal(autoplayErr.category, 'autoplay_blocked');
    assert.ok(autoplayErr.userFriendlyMessage.includes('Nghe Buddy nói'));
  });

  // =========================================================================
  // CASE 36 (v2.2.3 #16): Model chính gemini-3.8-flash-tts & fallback hợp lệ sang gemini-3.8-flash-lite-tts + chống spam 429
  // =========================================================================
  await test('TC-36', 'Model dự phòng là gemini-3.8-flash-lite-tts, tự động fallback khi 429/503 và đặt cooldown chống spam request khi cả 2 model 429', async () => {
    assert.equal(PRIMARY_GEMINI_TTS_MODEL, 'gemini-3.8-flash-tts');
    assert.equal(FALLBACK_GEMINI_TTS_MODEL, 'gemini-3.8-flash-lite-tts');
    clearTtsModelQuotaCooldowns();

    const storage = new MockLocalStorage();
    installMockWindow(storage);
    const dummyBase64 = Buffer.alloc(12000, 8).toString('base64');
    const attemptedModels: string[] = [];

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).window.__BUDDY_FIREBASE_AI_TEST_MOCK__ = async (params: {
      modelName: string;
    }) => {
      attemptedModels.push(params.modelName);
      if (params.modelName === 'gemini-3.8-flash-tts') {
        throw new Error('429 RESOURCE_EXHAUSTED: Rate limit on primary flash-tts');
      }
      return {
        data: dummyBase64,
        mimeType: 'audio/pcm;rate=24000',
      };
    };

    const res = await synthesizeSpeechSegmentViaFirebaseAi({
      text: 'Mình mở thời khóa biểu ra xem nhé!',
      gender: 'female',
      femaleVoiceId: 'Leda',
      context: 'guide',
    });

    assert.deepEqual(attemptedModels, ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts']);
    assert.equal(res.modelUsed, 'gemini-3.8-flash-lite-tts');
    assert.equal(res.voiceName, 'Leda');
    clearTtsModelQuotaCooldowns();
  });

  // =========================================================================
  // CASE 37 (v2.2.3 #18): KHÔNG fallback và KHÔNG retry khi gặp lỗi 400, 401/403 hoặc App Check
  // =========================================================================
  await test('TC-37', 'KHÔNG fallback sang model phụ để che giấu lỗi cấu hình 400 Bad Request, 401/403 hoặc App Check', async () => {
    clearTtsModelQuotaCooldowns();
    assert.equal(shouldFallbackToSecondaryTtsModel(new Error('400 INVALID_ARGUMENT')), false);
    assert.equal(shouldFallbackToSecondaryTtsModel(new Error('403 PERMISSION_DENIED')), false);
    assert.equal(shouldFallbackToSecondaryTtsModel(new Error('401 UNAUTHENTICATED')), false);
    assert.equal(shouldFallbackToSecondaryTtsModel(new Error('Firebase AppCheck token invalid')), false);
    assert.equal(shouldFallbackToSecondaryTtsModel(new Error('429 RESOURCE_EXHAUSTED')), true);
    assert.equal(shouldFallbackToSecondaryTtsModel(new Error('503 UNAVAILABLE')), true);

    const storage = new MockLocalStorage();
    installMockWindow(storage);
    const attemptedModelsOn400: string[] = [];

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).window.__BUDDY_FIREBASE_AI_TEST_MOCK__ = async (params: {
      modelName: string;
    }) => {
      attemptedModelsOn400.push(params.modelName);
      throw new Error('400 INVALID_ARGUMENT: Bad request configuration');
    };

    await assert.rejects(
      async () => {
        await synthesizeSpeechSegmentViaFirebaseAi({
          text: 'Thử nghiệm lỗi 400',
          gender: 'male',
          context: 'guide',
        });
      },
      /400 INVALID_ARGUMENT/
    );

    assert.deepEqual(
      attemptedModelsOn400,
      ['gemini-3.8-flash-tts'],
      'Must NOT retry 400 or fall back to secondary model on 400 error'
    );
  });

  // =========================================================================
  // CASE 38 (v2.2.3 #12, #19): Chuyển sang truyện khác hoặc đóng trình phát sẽ hủy truyện cũ và thu hồi ObjectURL
  // =========================================================================
  await test('TC-38', 'Đóng Podcast hoặc chuyển sang truyện khác sẽ hủy ngay các chunk còn lại và thu hồi URL.revokeObjectURL', async () => {
    clearTtsModelQuotaCooldowns();
    const storage = new MockLocalStorage();
    installMockWindow(storage);

    const abortController = new AbortController();
    const oneSecPcmBase64 = Buffer.alloc(24000, 4).toString('base64');
    let chunksSynthesized = 0;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).window.__BUDDY_FIREBASE_AI_TEST_MOCK__ = async () => {
      chunksSynthesized += 1;
      if (chunksSynthesized === 1) {
        // User closes podcast player or switches story right as chunk 1 finishes
        abortController.abort();
      }
      return {
        data: oneSecPcmBase64,
        mimeType: 'audio/pcm;rate=24000',
      };
    };

    await assert.rejects(
      async () => {
        await synthesizePodcastEpisodeViaFirebaseAi({
          storyId: 'story-abort-test',
          sessionId: 'session-abort-1',
          title: 'Truyện Kiểm Thử Hủy Giữa Chừng',
          paragraphs: [
            'Đoạn 1 của câu chuyện đang được tổng hợp.',
            'Đoạn 2 của câu chuyện sẽ không được phép gọi khi người dùng đã đóng trình phát.',
            'Đoạn 3 của câu chuyện cũng bị hủy.',
          ],
          gender: 'female',
          femaleVoiceId: 'Leda',
          signal: abortController.signal,
        });
      },
      /Abort/i
    );

    assert.equal(
      chunksSynthesized,
      1,
      'Remaining paragraph chunks must not be synthesized after AbortController aborts'
    );
  });

  // =========================================================================
  // CASE 39 (v2.2.3 #20): Render lại component React không tạo request Gemini TTS trùng lặp
  // =========================================================================
  await test('TC-39', 'Render lại component React (StrictMode / double invoke cùng câu nói) được gộp (deduplicate) thành 1 request Gemini TTS duy nhất', async () => {
    clearTtsModelQuotaCooldowns();
    const storage = new MockLocalStorage();
    installMockWindow(storage);

    let sdkCallCount = 0;
    const dummyBase64 = Buffer.alloc(12000, 8).toString('base64');

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).window.__BUDDY_FIREBASE_AI_TEST_MOCK__ = async () => {
      sdkCallCount += 1;
      await new Promise((r) => setTimeout(r, 25));
      return {
        data: dummyBase64,
        mimeType: 'audio/pcm;rate=24000',
      };
    };

    // Simulate two concurrent identical TTS requests triggered by React re-render
    const [r1, r2] = await Promise.all([
      synthesizeSpeechSegmentViaFirebaseAi({
        text: 'Mình mở thời khóa biểu ra xem ngày mai có môn học nào nhé!',
        gender: 'female',
        femaleVoiceId: 'Leda',
        context: 'guide',
      }),
      synthesizeSpeechSegmentViaFirebaseAi({
        text: 'Mình mở thời khóa biểu ra xem ngày mai có môn học nào nhé!',
        gender: 'female',
        femaleVoiceId: 'Leda',
        context: 'guide',
      }),
    ]);

    assert.equal(sdkCallCount, 1, 'Concurrent identical TTS requests must make only 1 Gemini SDK call');
    assert.equal(r1.voiceName, 'Leda');
    assert.equal(r2.voiceName, 'Leda');
  });

  // =========================================================================
  // CASE 40 (v2.2.3 #14): Sau truyện có đủ câu hỏi tương tác bằng ngôn ngữ bạn đồng hành (không dùng từ Bé/Con)
  // =========================================================================
  await test('TC-40', 'Mọi truyện trong seedData đều hỗ trợ câu hỏi tương tác sau truyện bằng ngôn ngữ bạn đồng hành (mình - bạn)', () => {
    const seed = createInitialSeedData();
    assert.ok(seed.stories.length > 0, 'Must have built-in stories');
    for (const story of seed.stories) {
      assert.ok(story.reflectionQuestion && story.reflectionQuestion.length > 5);
      assert.ok(
        !/\b(Bé|Con)\b/.test(story.reflectionQuestion),
        `Story "${story.title}" reflectionQuestion must use companion language instead of Bé/Con`
      );
      assert.ok(Array.isArray(story.reflectionSuggestions) && story.reflectionSuggestions.length >= 2);
      for (const suggestion of story.reflectionSuggestions) {
        assert.ok(
          !/\b(Bé|Con)\b/.test(suggestion),
          `Story "${story.title}" reflectionSuggestion must use companion language`
        );
      }
    }
  });

  // =========================================================================
  // CASE 41 (v2.2.3 App Check Fix): ReCaptchaEnterpriseProvider, VITE_FIREBASE_APPCHECK_PROVIDER=recaptcha-enterprise & Token Verification
  // =========================================================================
  await test('TC-41', 'Firebase App Check chấp nhận chính xác recaptcha-enterprise (ReCaptchaEnterpriseProvider), mặc định an toàn khi chỉ có Site Key, báo rõ khi thiếu Site Key hoặc sai provider và lấy được App Check token hợp lệ', async () => {
    assert.equal(OFFICIAL_APPCHECK_PROVIDER, 'recaptcha-enterprise');

    // 1. Explicit recaptcha-enterprise + valid Site Key
    const explicitEnterprise = resolveAppCheckConfig(
      'recaptcha-enterprise',
      '6LcEnterpriseSiteKeyExample1234567890'
    );
    assert.equal(explicitEnterprise.valid, true);
    assert.equal(explicitEnterprise.resolvedProvider, 'recaptcha-enterprise');
    assert.equal(explicitEnterprise.defaultedToEnterprise, false);
    assert.equal(explicitEnterprise.errorCode, 'NONE');

    // 2. Omitted provider + valid Site Key -> defaults to recaptcha-enterprise with notice
    const omittedProvider = resolveAppCheckConfig(
      '',
      '6LcEnterpriseSiteKeyExample1234567890'
    );
    assert.equal(omittedProvider.valid, true);
    assert.equal(omittedProvider.resolvedProvider, 'recaptcha-enterprise');
    assert.equal(omittedProvider.defaultedToEnterprise, true);
    assert.equal(omittedProvider.errorCode, 'NONE');

    // 3. Missing Site Key -> APPCHECK_SITE_KEY_MISSING, never pretends App Check is active
    const missingKey = resolveAppCheckConfig('recaptcha-enterprise', '');
    assert.equal(missingKey.valid, false);
    assert.equal(missingKey.siteKeyPresent, false);
    assert.equal(missingKey.resolvedProvider, 'none');
    assert.equal(missingKey.errorCode, 'APPCHECK_SITE_KEY_MISSING');
    assert.equal(
      classifyTtsError(new Error(missingKey.message)).category,
      'app_check_error'
    );

    // 4. Unsupported provider (e.g., recaptcha-v3) -> rejected immediately (no confusion with ReCaptchaV3Provider)
    const wrongV3Provider = resolveAppCheckConfig(
      'recaptcha-v3',
      '6LcEnterpriseSiteKeyExample1234567890'
    );
    assert.equal(wrongV3Provider.valid, false);
    assert.equal(wrongV3Provider.resolvedProvider, 'none');
    assert.equal(wrongV3Provider.errorCode, 'UNSUPPORTED_APPCHECK_PROVIDER');
    assert.equal(
      classifyTtsError(new Error(wrongV3Provider.message)).category,
      'app_check_error'
    );

    // 5. Production domain detection (never enable debug token on ai-buddy-fpt.web.app)
    assert.equal(isProductionHostingDomain('ai-buddy-fpt.web.app'), true);
    assert.equal(isProductionHostingDomain('ai-buddy-913c2.web.app'), true);
    assert.equal(isProductionHostingDomain('ais-dev-preview.run.app'), false);
    assert.equal(isProductionHostingDomain('localhost'), false);

    // 6. Verify App Check token retrieval with ReCaptchaEnterpriseProvider
    const storage = new MockLocalStorage();
    installMockWindow(storage);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).window.__BUDDY_APPCHECK_PROVIDER__ = 'recaptcha-enterprise';
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).window.__BUDDY_APPCHECK_SITE_KEY__ = '6LcEnterpriseSiteKeyExample1234567890';
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).window.__BUDDY_APPCHECK_TOKEN_MOCK__ = async () => ({
      token: 'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.valid_enterprise_appcheck_token',
    });

    const tokenVerification = await verifyFirebaseAppCheckToken();
    assert.equal(tokenVerification.ok, true);
    assert.equal(tokenVerification.tokenPresent, true);
    assert.equal(tokenVerification.provider, 'recaptcha-enterprise');
  });

  console.log(`\n🎉 ALL ${results.length}/41 MANDATORY MIGRATION, HARDENING & FIREBASE AI LOGIC v2.2.3 TESTS PASSED!`);
}

runAllTests().catch((err) => {
  console.error('Migration test suite failed:', err);
  process.exit(1);
});
