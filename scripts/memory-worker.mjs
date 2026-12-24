/**
 * Flowship Global Memory System — Dedicated SQLite Worker
 *
 * 运行于 Node worker_threads，串行管理 `dataRoot()/memory/memory.sqlite`。
 * 严禁导入 Next.js、runner 或前端模块。
 */

import { createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parentPort, workerData } from "node:worker_threads";

const CURRENT_SCHEMA_VERSION = 1;
const NORMALIZATION_VERSION = 1;
const MAX_SAVED_BODY_CODEPOINTS = 500;
const FORGET_TOKEN_TTL_MS = 5 * 60_000;
const CANDIDATE_EXPIRE_MS = 30 * 24 * 3600_000;

/** @type {import("node:sqlite").DatabaseSync | null} */
let db = null;
/** @type {Buffer | null} */
let hmacKey = null;
/** @type {string | null} */
let lockPath = null;
/** @type {string | null} */
let lockInstanceId = null;
/** @type {string | null} */
let dbPath = null;
let health = "unavailable";
let healthMessage = "";
let sqliteSupported = false;
let fts5Supported = false;
let secureDeleteSupported = false;
let profileId = "";
let publishCountSinceMerge = 0;

function chmodSafe(targetPath, mode) {
  if (process.platform === "win32") return;
  try {
    fs.chmodSync(targetPath, mode);
  } catch {
    // ignore permission errors on unsupported filesystems
  }
}

function unicodeLength(str) {
  let n = 0;
  for (const _ of str) n++;
  return n;
}

function keyedDigest(purpose, payload) {
  if (!hmacKey) throw new Error("memory_key_uninitialized");
  return createHmac("sha256", hmacKey)
    .update(`v${NORMALIZATION_VERSION}:${purpose}:${String(payload).normalize("NFKC")}`)
    .digest("hex");
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function acquireSingleWriterLock(memDir) {
  const lp = path.join(memDir, "memory.lock");
  const myInstanceId = randomUUID();
  const payload = JSON.stringify({
    pid: process.pid,
    startedAt: Date.now(),
    instanceId: myInstanceId,
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lp, "wx", 0o600);
      fs.writeSync(fd, payload);
      fs.closeSync(fd);
      chmodSafe(lp, 0o600);
      lockPath = lp;
      lockInstanceId = myInstanceId;
      return true;
    } catch (err) {
      if (err?.code !== "EEXIST") {
        throw err;
      }
      // Check if existing lock owner is still alive
      try {
        const raw = fs.readFileSync(lp, "utf-8");
        const info = JSON.parse(raw);
        if (info?.pid && info.pid !== process.pid && isPidAlive(info.pid)) {
          return false;
        }
        // Stale lock from dead process or same-process HMR reload
        fs.unlinkSync(lp);
      } catch {
        try {
          fs.unlinkSync(lp);
        } catch {
          return false;
        }
      }
    }
  }
  return false;
}

function releaseLock() {
  if (!lockPath) return;
  try {
    const raw = fs.readFileSync(lockPath, "utf-8");
    const info = JSON.parse(raw);
    if (info?.pid === process.pid && (!lockInstanceId || info?.instanceId === lockInstanceId)) {
      fs.unlinkSync(lockPath);
    }
  } catch {
    // ignore
  }
  lockPath = null;
  lockInstanceId = null;
}

function loadOrCreateHmacKey(memDir) {
  const keyPath = path.join(memDir, "memory.key");
  try {
    const existing = fs.readFileSync(keyPath);
    if (existing.length >= 32) {
      chmodSafe(keyPath, 0o600);
      return existing.subarray(0, 32);
    }
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  const key = randomBytes(32);
  fs.writeFileSync(keyPath, key, { mode: 0o600 });
  chmodSafe(keyPath, 0o600);
  return key;
}

async function probeSqliteCapabilities() {
  let DatabaseSync;
  try {
    const mod = await import("node:sqlite");
    DatabaseSync = mod.DatabaseSync;
  } catch (err) {
    return {
      DatabaseSync: null,
      sqliteSupported: false,
      fts5Supported: false,
      secureDeleteSupported: false,
      error: `node:sqlite 不可用: ${err?.message || String(err)}`,
    };
  }

  let mem = null;
  try {
    mem = new DatabaseSync(":memory:");
    mem.exec("PRAGMA secure_delete = ON;");
    mem.exec("CREATE VIRTUAL TABLE _probe_fts USING fts5(terms, tokenize='unicode61');");
    let ftsSecureDelete = false;
    try {
      mem.exec("INSERT INTO _probe_fts(_probe_fts, rank) VALUES ('secure-delete', 1);");
      ftsSecureDelete = true;
    } catch {
      ftsSecureDelete = false;
    }
    mem.exec("INSERT INTO _probe_fts(rowid, terms) VALUES (1, 'hello world');");
    const rows = mem.prepare("SELECT rowid FROM _probe_fts WHERE _probe_fts MATCH '\"hello\"'").all();
    mem.exec("DELETE FROM _probe_fts WHERE rowid = 1;");
    mem.close();
    if (!rows || rows.length !== 1) {
      return {
        DatabaseSync,
        sqliteSupported: true,
        fts5Supported: false,
        secureDeleteSupported: ftsSecureDelete,
        error: "FTS5 查询探针未返回预期结果",
      };
    }
    return {
      DatabaseSync,
      sqliteSupported: true,
      fts5Supported: true,
      secureDeleteSupported: ftsSecureDelete,
      error: "",
    };
  } catch (err) {
    try {
      mem?.close();
    } catch {
      // ignore
    }
    return {
      DatabaseSync,
      sqliteSupported: Boolean(DatabaseSync),
      fts5Supported: false,
      secureDeleteSupported: false,
      error: `SQLite/FTS5 探针失败: ${err?.message || String(err)}`,
    };
  }
}

function runMigrations(database) {
  const versionRow = database.prepare("PRAGMA user_version").get();
  const currentVersion = Number(versionRow?.user_version ?? 0);

  if (currentVersion > CURRENT_SCHEMA_VERSION) {
    throw Object.assign(
      new Error(`数据库版本(${currentVersion})高于当前客户端支持版本(${CURRENT_SCHEMA_VERSION})`),
      { code: "schema_incompatible" },
    );
  }

  if (currentVersion < 1) {
    database.exec("BEGIN IMMEDIATE;");
    try {
      database.exec(`
        CREATE TABLE IF NOT EXISTS scope (
          id TEXT PRIMARY KEY NOT NULL,
          profile_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('personal','project')),
          locator TEXT NOT NULL,
          display_name TEXT NOT NULL DEFAULT '',
          UNIQUE(profile_id, kind, locator)
        );

        CREATE TABLE IF NOT EXISTS saved (
          id TEXT PRIMARY KEY NOT NULL,
          scope_id TEXT NOT NULL REFERENCES scope(id),
          slot TEXT,
          kind TEXT NOT NULL CHECK (kind IN ('preference','fact','decision','convention')),
          body TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('pending','active','superseded','dismissed')),
          origin TEXT NOT NULL CHECK (origin IN ('manual','explicit','suggested')),
          revision INTEGER NOT NULL CHECK (revision > 0),
          effective_at INTEGER NOT NULL,
          valid_until INTEGER,
          supersedes TEXT REFERENCES saved(id) ON DELETE SET NULL,
          updated_at INTEGER NOT NULL,
          CHECK (valid_until IS NULL OR valid_until >= effective_at)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS saved_active_slot ON saved(scope_id, slot)
          WHERE state='active' AND slot IS NOT NULL;
        CREATE INDEX IF NOT EXISTS saved_lookup ON saved(scope_id, state, kind);

        CREATE TABLE IF NOT EXISTS evidence (
          rid INTEGER PRIMARY KEY,
          scope_id TEXT NOT NULL REFERENCES scope(id),
          task_id TEXT NOT NULL,
          event_id TEXT NOT NULL,
          part INTEGER NOT NULL,
          role TEXT NOT NULL CHECK (role IN ('user','assistant')),
          ts INTEGER NOT NULL,
          byte_start INTEGER NOT NULL,
          byte_end INTEGER NOT NULL,
          source_digest TEXT NOT NULL,
          generation INTEGER NOT NULL,
          is_legacy INTEGER NOT NULL DEFAULT 0,
          UNIQUE(task_id, event_id, part, generation)
        );
        CREATE INDEX IF NOT EXISTS evidence_scope_time ON evidence(scope_id, ts DESC);
        CREATE INDEX IF NOT EXISTS evidence_task_gen ON evidence(task_id, generation);
        CREATE INDEX IF NOT EXISTS evidence_event ON evidence(task_id, event_id);

        CREATE VIRTUAL TABLE IF NOT EXISTS evidence_fts USING fts5(terms, tokenize='unicode61');
      `);

      if (secureDeleteSupported) {
        try {
          database.exec("INSERT INTO evidence_fts(evidence_fts, rank) VALUES ('secure-delete', 1);");
        } catch {
          // ignore if already configured
        }
      }
      try {
        database.exec("INSERT INTO evidence_fts(evidence_fts, rank) VALUES ('automerge', 4);");
      } catch {
        // ignore if unsupported
      }

      database.exec(`
        CREATE TABLE IF NOT EXISTS evidence_vec (
          rid INTEGER PRIMARY KEY REFERENCES evidence(rid) ON DELETE CASCADE,
          scope_id TEXT NOT NULL,
          model_id TEXT NOT NULL,
          model_revision TEXT NOT NULL,
          dimension INTEGER NOT NULL,
          vec BLOB NOT NULL,
          source_digest TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS evidence_vec_scope_model ON evidence_vec(scope_id, model_id, model_revision);

        CREATE TRIGGER IF NOT EXISTS evidence_ad AFTER DELETE ON evidence BEGIN
          DELETE FROM evidence_fts WHERE rowid=old.rid;
          DELETE FROM evidence_vec WHERE rid=old.rid;
        END;

        CREATE TABLE IF NOT EXISTS saved_source (
          saved_id TEXT NOT NULL REFERENCES saved(id) ON DELETE CASCADE,
          task_id TEXT NOT NULL,
          event_id TEXT NOT NULL,
          source_digest TEXT NOT NULL,
          PRIMARY KEY(saved_id, task_id, event_id)
        );
        CREATE INDEX IF NOT EXISTS saved_source_reverse ON saved_source(task_id, event_id);

        CREATE TABLE IF NOT EXISTS suppression (
          profile_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('task','event','slot','text')),
          key_digest TEXT NOT NULL,
          through_ts INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY(profile_id, kind, key_digest)
        );

        CREATE TABLE IF NOT EXISTS profile_policy (
          profile_id TEXT PRIMARY KEY NOT NULL,
          enabled INTEGER NOT NULL DEFAULT 0,
          use_saved INTEGER NOT NULL DEFAULT 1,
          use_history INTEGER NOT NULL DEFAULT 1,
          include_legacy INTEGER NOT NULL DEFAULT 1,
          auto_extract INTEGER NOT NULL DEFAULT 0,
          semantic_enabled INTEGER NOT NULL DEFAULT 1,
          semantic_provider TEXT NOT NULL DEFAULT 'local-ngram',
          semantic_model_id TEXT NOT NULL DEFAULT 'local-ngram-v1',
          semantic_base_url TEXT NOT NULL DEFAULT '',
          semantic_api_key TEXT NOT NULL DEFAULT '',
          allowed_recipients_json TEXT NOT NULL DEFAULT '[]',
          excluded_ranges_json TEXT NOT NULL DEFAULT '[]',
          enabled_since INTEGER,
          clear_boundary_ts INTEGER,
          policy_epoch INTEGER NOT NULL DEFAULT 1,
          privacy_version INTEGER NOT NULL DEFAULT 1,
          daily_extract_limit INTEGER NOT NULL DEFAULT 20,
          daily_extract_used INTEGER NOT NULL DEFAULT 0,
          daily_extract_reset_at INTEGER NOT NULL DEFAULT 0,
          remote_budget_usd REAL NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS task_policy (
          task_id TEXT PRIMARY KEY NOT NULL,
          scope_id TEXT,
          history_included INTEGER NOT NULL DEFAULT 1,
          is_private INTEGER NOT NULL DEFAULT 0,
          is_temporary INTEGER NOT NULL DEFAULT 0,
          is_excluded INTEGER NOT NULL DEFAULT 0,
          exclude_reason TEXT,
          excluded_ranges_json TEXT NOT NULL DEFAULT '[]',
          source_epoch INTEGER NOT NULL DEFAULT 1,
          first_private_delivery_ts INTEGER,
          scope_confirmed INTEGER NOT NULL DEFAULT 1,
          exclude_next INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS scan_state (
          task_id TEXT PRIMARY KEY NOT NULL,
          file_identity TEXT NOT NULL DEFAULT '',
          byte_offset INTEGER NOT NULL DEFAULT 0,
          head_digest TEXT NOT NULL DEFAULT '',
          tail_digest TEXT NOT NULL DEFAULT '',
          tokenizer_version INTEGER NOT NULL DEFAULT 1,
          published_generation INTEGER NOT NULL DEFAULT 0,
          pending_generation INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'idle',
          error_code TEXT,
          retry_at INTEGER,
          pause_assistant_pairing INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS session_exposure (
          task_id TEXT NOT NULL,
          instance_key TEXT NOT NULL,
          recipient_key TEXT NOT NULL,
          audience TEXT NOT NULL DEFAULT 'private',
          policy_epoch INTEGER NOT NULL,
          agent_anchor_digest TEXT,
          state TEXT NOT NULL CHECK (state IN ('reserved','delivered','needs_rebuild')),
          updated_at INTEGER NOT NULL,
          PRIMARY KEY(task_id, instance_key)
        );
        CREATE INDEX IF NOT EXISTS session_exposure_task ON session_exposure(task_id, state);

        CREATE TABLE IF NOT EXISTS delivery_ref (
          turn_id TEXT NOT NULL,
          ref_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          source_key TEXT NOT NULL,
          source_type TEXT NOT NULL CHECK (source_type IN ('saved','evidence')),
          source_task_id TEXT,
          source_event_id TEXT,
          saved_id TEXT,
          role TEXT NOT NULL,
          scope_label TEXT NOT NULL,
          at_ts INTEGER NOT NULL,
          revision TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('delivered','invalidated')),
          delivered_at INTEGER NOT NULL,
          PRIMARY KEY(turn_id, ref_id)
        );
        CREATE INDEX IF NOT EXISTS delivery_ref_task ON delivery_ref(task_id, delivered_at DESC);
        CREATE INDEX IF NOT EXISTS delivery_ref_source_task ON delivery_ref(source_task_id, source_event_id);
        CREATE INDEX IF NOT EXISTS delivery_ref_saved ON delivery_ref(saved_id);

        CREATE TABLE IF NOT EXISTS operations (
          profile_id TEXT NOT NULL,
          request_id TEXT NOT NULL,
          op_type TEXT NOT NULL,
          payload_digest TEXT NOT NULL,
          result_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY(profile_id, request_id)
        );
        CREATE INDEX IF NOT EXISTS operations_created ON operations(created_at);

        CREATE TABLE IF NOT EXISTS cleanup_job (
          job_id TEXT PRIMARY KEY NOT NULL,
          job_type TEXT NOT NULL,
          cursor_json TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending','done','failed')),
          attempts INTEGER NOT NULL DEFAULT 0,
          last_error TEXT,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS topic_summary (
          id TEXT PRIMARY KEY NOT NULL,
          scope_id TEXT NOT NULL REFERENCES scope(id),
          task_id TEXT NOT NULL,
          topic TEXT NOT NULL,
          summary_json TEXT NOT NULL,
          source_refs_json TEXT NOT NULL,
          last_verified_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS topic_summary_scope ON topic_summary(scope_id, last_verified_at DESC);

        CREATE TABLE IF NOT EXISTS forget_token (
          token TEXT PRIMARY KEY NOT NULL,
          profile_id TEXT NOT NULL,
          target_json TEXT NOT NULL,
          policy_epoch INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        );

        PRAGMA user_version = ${CURRENT_SCHEMA_VERSION};
      `);
      database.exec("COMMIT;");
    } catch (err) {
      database.exec("ROLLBACK;");
      throw err;
    }
  }

  // 兼容已存在的 v1 数据库：平滑补齐增量列与 V2 弱信号表
  const alterStmts = [
    "ALTER TABLE scan_state ADD COLUMN pause_assistant_pairing INTEGER NOT NULL DEFAULT 0;",
    "ALTER TABLE profile_policy ADD COLUMN semantic_provider TEXT NOT NULL DEFAULT 'local-ngram';",
    "ALTER TABLE profile_policy ADD COLUMN semantic_base_url TEXT NOT NULL DEFAULT '';",
    "ALTER TABLE profile_policy ADD COLUMN semantic_api_key TEXT NOT NULL DEFAULT '';",
    "ALTER TABLE task_policy ADD COLUMN excluded_ranges_json TEXT NOT NULL DEFAULT '[]';",
    "ALTER TABLE profile_policy ADD COLUMN policy_version INTEGER NOT NULL DEFAULT 1;",
    "ALTER TABLE profile_policy ADD COLUMN config_mode TEXT NOT NULL DEFAULT 'custom';",
    "ALTER TABLE profile_policy ADD COLUMN user_overrides_json TEXT NOT NULL DEFAULT '{}';",
    "ALTER TABLE profile_policy ADD COLUMN migration_notice TEXT;",
    "ALTER TABLE task_policy ADD COLUMN exclude_next INTEGER NOT NULL DEFAULT 0;",
  ];
  for (const stmt of alterStmts) {
    try {
      database.exec(stmt);
    } catch {
      // 列已存在时忽略
    }
  }
  database.exec(`
    CREATE TABLE IF NOT EXISTS weak_signal (
      id TEXT PRIMARY KEY NOT NULL,
      scope_id TEXT NOT NULL REFERENCES scope(id) ON DELETE CASCADE,
      slot TEXT NOT NULL,
      value_key TEXT NOT NULL,
      body TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('preference','fact','decision','convention')),
      task_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      source_digest TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      UNIQUE(scope_id, slot, value_key, task_id)
    );
    CREATE INDEX IF NOT EXISTS weak_signal_lookup ON weak_signal(scope_id, slot, expires_at);
  `);
}

function defaultV2BuiltinRecipients(now) {
  return [
    { recipientKey: "cursor@default", providerId: "cursor", label: "Cursor", allowedAt: now },
    { recipientKey: "antigravity@default", providerId: "antigravity", label: "Antigravity", allowedAt: now },
    { recipientKey: "pi@default", providerId: "pi", label: "pi", allowedAt: now },
  ];
}

function ensureProfilePolicy(database, dataRoot, bootMeta = {}) {
  const now = Date.now();
  const existing = database.prepare("SELECT * FROM profile_policy LIMIT 1").get();
  if (existing) {
    profileId = existing.profile_id;
    // 幂等 V1 -> V2 升级迁移
    if (Number(existing.policy_version ?? 1) < 2) {
      database.exec("BEGIN IMMEDIATE;");
      try {
        const row = database.prepare("SELECT * FROM profile_policy WHERE profile_id = ?").get(profileId);
        if (Number(row.policy_version ?? 1) < 2) {
          let excludedRanges = [];
          try {
            const parsed = JSON.parse(row.excluded_ranges_json || "[]");
            if (Array.isArray(parsed)) excludedRanges = parsed;
          } catch {
            excludedRanges = [];
          }
          // 闭合旧版未结束的暂停区间，避免旧版暂停状态阻塞升级后的新对话
          const closedExcludedRanges = excludedRanges.map((r) =>
            r && typeof r.from === "number" && r.to === null ? { from: r.from, to: now } : r,
          );

          // V1 -> V2 统一重置为 V2 自动默认配置（一视同仁，不受 v1.12.0 旧开关/授权/远程配置影响），
          // 同时保留既有 active 记忆、task_policy、suppression 与 clear_boundary_ts 隐私底线。
          database
            .prepare(
              `UPDATE profile_policy SET
                enabled = 1,
                use_saved = 1,
                use_history = 1,
                include_legacy = 1,
                auto_extract = 1,
                semantic_enabled = 1,
                semantic_provider = 'local-ngram',
                semantic_model_id = 'local-ngram-v1',
                semantic_base_url = '',
                semantic_api_key = '',
                remote_budget_usd = 0,
                allowed_recipients_json = ?,
                excluded_ranges_json = ?,
                enabled_since = ?,
                policy_epoch = policy_epoch + 1,
                policy_version = 2,
                config_mode = 'auto',
                user_overrides_json = '{}',
                migration_notice = NULL
               WHERE profile_id = ?`,
            )
            .run(
              JSON.stringify(defaultV2BuiltinRecipients(now)),
              JSON.stringify(closedExcludedRanges),
              now,
              profileId,
            );

          // 若旧版关闭过历史/旧对话回填或使用过其他向量模型，重置扫描游标以便按 V2 统一回填
          if (
            !row.enabled ||
            !row.use_history ||
            !row.include_legacy ||
            (row.semantic_provider && row.semantic_provider !== "local-ngram") ||
            (row.semantic_model_id && row.semantic_model_id !== "local-ngram-v1")
          ) {
            database.exec(
              "UPDATE scan_state SET file_identity = '', byte_offset = 0, pending_generation = 0, status = 'idle';",
            );
          }

          // V2 不再保留待确认队列：迁移时清理旧版遗留 pending 候选
          database.prepare("DELETE FROM saved WHERE state = 'pending'").run();
        }
        database.exec("COMMIT;");
      } catch (err) {
        try { database.exec("ROLLBACK;"); } catch { /* ignore */ }
        throw err;
      }
    }
    return database.prepare("SELECT * FROM profile_policy WHERE profile_id = ?").get(profileId);
  }

  // 全新初始化（区分：真正新安装 vs 导入数据重置 vs 丢库重置）
  profileId = `prof_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const memDir = path.join(dataRoot, "memory");
  const importResetMarker = path.join(memDir, ".import-reset.json");
  const dataManifest = path.join(dataRoot, "flowship-data.json");
  const isImported = fs.existsSync(importResetMarker) || (!bootMeta.dbExisted && fs.existsSync(dataManifest));
  const isLostDb = !bootMeta.dbExisted && Boolean(bootMeta.keyExisted) && !isImported;

  if (isImported || isLostDb) {
    const overrides = isImported
      ? { importedReset: true, legacyRestricted: true }
      : { legacyRestricted: true };
    const notice = isImported
      ? "导入数据后已暂停记忆并清空旧授权，确认后可在管理中开启自动设置。"
      : "检测到记忆库缺失或已重置，已暂停自动发送，可在管理中恢复自动设置。";
    const pausedExcludedRanges = JSON.stringify([{ from: now, to: null }]);
    database
      .prepare(
        `INSERT INTO profile_policy (
          profile_id, enabled, use_saved, use_history, include_legacy, auto_extract,
          semantic_enabled, semantic_model_id, allowed_recipients_json, excluded_ranges_json,
          policy_epoch, privacy_version, daily_extract_limit, daily_extract_used, daily_extract_reset_at, remote_budget_usd,
          policy_version, config_mode, user_overrides_json, migration_notice
        ) VALUES (?, 0, 1, 1, 1, 0, 1, 'local-ngram-v1', '[]', ?, 1, 1, 20, 0, ?, 0, 2, 'custom', ?, ?)`,
      )
      .run(profileId, pausedExcludedRanges, now, JSON.stringify(overrides), notice);
    try { fs.rmSync(importResetMarker, { force: true }); } catch { /* ignore */ }
  } else {
    // 真正的新安装：V2 自动模式默认开启
    database
      .prepare(
        `INSERT INTO profile_policy (
          profile_id, enabled, use_saved, use_history, include_legacy, auto_extract,
          semantic_enabled, semantic_model_id, allowed_recipients_json, excluded_ranges_json,
          enabled_since, policy_epoch, privacy_version, daily_extract_limit, daily_extract_used, daily_extract_reset_at, remote_budget_usd,
          policy_version, config_mode, user_overrides_json, migration_notice
        ) VALUES (?, 1, 1, 1, 1, 1, 1, 'local-ngram-v1', ?, '[]', ?, 1, 1, 20, 0, ?, 0, 2, 'auto', '{}', NULL)`,
      )
      .run(profileId, JSON.stringify(defaultV2BuiltinRecipients(now)), now, now);
  }

  // Ensure default personal scope exists
  const personalScopeId = `scope_personal_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  database
    .prepare(
      "INSERT OR IGNORE INTO scope (id, profile_id, kind, locator, display_name) VALUES (?, ?, 'personal', 'personal', '个人')",
    )
    .run(personalScopeId, profileId);

  return database.prepare("SELECT * FROM profile_policy WHERE profile_id = ?").get(profileId);
}

function inferSemanticProvider(provider, modelId) {
  if (provider === "onnx-local" || provider === "openai-compat" || provider === "local-ngram") {
    return provider;
  }
  if (typeof modelId === "string" && modelId.startsWith("onnx:")) return "onnx-local";
  if (typeof modelId === "string" && modelId.startsWith("openai-compat:")) return "openai-compat";
  return "local-ngram";
}

function rowToPolicy(row) {
  let allowedRecipients = [];
  let excludedTimeRanges = [];
  let userOverrides = {};
  try {
    allowedRecipients = JSON.parse(row.allowed_recipients_json || "[]");
  } catch {
    allowedRecipients = [];
  }
  try {
    excludedTimeRanges = JSON.parse(row.excluded_ranges_json || "[]");
  } catch {
    excludedTimeRanges = [];
  }
  try {
    userOverrides = JSON.parse(row.user_overrides_json || "{}") || {};
  } catch {
    userOverrides = {};
  }
  const semanticModelId = row.semantic_model_id || "local-ngram-v1";
  return {
    profileId: row.profile_id,
    policyVersion: Number(row.policy_version ?? 1),
    configMode: row.config_mode === "auto" ? "auto" : "custom",
    userOverrides,
    migrationNotice: typeof row.migration_notice === "string" && row.migration_notice ? row.migration_notice : null,
    enabled: Boolean(row.enabled),
    useSaved: Boolean(row.use_saved),
    useHistory: Boolean(row.use_history),
    includeLegacyBeforeEnable: Boolean(row.include_legacy),
    autoExtract: Boolean(row.auto_extract),
    semanticEnabled: Boolean(row.semantic_enabled),
    semanticProvider: inferSemanticProvider(row.semantic_provider, semanticModelId),
    semanticModelId,
    semanticBaseUrl: typeof row.semantic_base_url === "string" ? row.semantic_base_url : "",
    semanticApiKey: typeof row.semantic_api_key === "string" ? row.semantic_api_key : "",
    allowedRecipients,
    excludedTimeRanges,
    enabledSince: row.enabled_since ?? null,
    clearBoundaryTs: row.clear_boundary_ts ?? null,
    policyEpoch: Number(row.policy_epoch),
    privacyVersion: Number(row.privacy_version),
    dailyExtractLimit: Number(row.daily_extract_limit ?? 20),
    dailyExtractUsed: Number(row.daily_extract_used ?? 0),
    dailyExtractResetAt: Number(row.daily_extract_reset_at ?? 0),
    remoteBudgetUsd: Number(row.remote_budget_usd ?? 0),
  };
}

function rowToTaskPolicy(row) {
  if (!row) return null;
  let excludedRanges = [];
  try {
    const parsed = JSON.parse(row.excluded_ranges_json || "[]");
    if (Array.isArray(parsed)) {
      excludedRanges = parsed.filter(
        (r) => r && typeof r.from === "number" && (r.to === null || typeof r.to === "number"),
      );
    }
  } catch {
    excludedRanges = [];
  }
  return {
    taskId: row.task_id,
    scopeId: row.scope_id ?? null,
    historyIncluded: Boolean(row.history_included),
    isPrivate: Boolean(row.is_private),
    isTemporary: Boolean(row.is_temporary),
    isExcluded: Boolean(row.is_excluded),
    excludeReason: row.exclude_reason ?? undefined,
    excludedRanges,
    sourceEpoch: Number(row.source_epoch),
    firstPrivateDeliveryTs: row.first_private_delivery_ts ?? null,
    scopeConfirmed: Boolean(row.scope_confirmed),
    excludeNext: Boolean(row.exclude_next),
  };
}

function rowToSaved(row, sources) {
  const now = Date.now();
  const stale =
    row.kind === "fact" &&
    row.state === "active" &&
    now - Number(row.updated_at) > 90 * 24 * 3600_000;
  return {
    id: row.id,
    scopeId: row.scope_id,
    scopeKind: row.scope_kind ?? undefined,
    scopeName: row.scope_name ?? undefined,
    slot: row.slot ?? null,
    kind: row.kind,
    body: row.body,
    state: row.state,
    origin: row.origin,
    revision: Number(row.revision),
    effectiveAt: Number(row.effective_at),
    validUntil: row.valid_until ?? null,
    supersedes: row.supersedes ?? null,
    updatedAt: Number(row.updated_at),
    stale,
    ...(sources ? { sources } : {}),
  };
}

function secureDbFiles() {
  if (!dbPath) return;
  chmodSafe(dbPath, 0o600);
  chmodSafe(`${dbPath}-wal`, 0o600);
  chmodSafe(`${dbPath}-shm`, 0o600);
}

async function initialize(dataRoot) {
  const probe = await probeSqliteCapabilities();
  sqliteSupported = probe.sqliteSupported;
  fts5Supported = probe.fts5Supported;
  secureDeleteSupported = probe.secureDeleteSupported;

  if (!probe.sqliteSupported || !probe.fts5Supported || !probe.DatabaseSync) {
    health = "unavailable";
    healthMessage = probe.error || "当前运行时不支持 SQLite FTS5";
    return;
  }

  const memDir = path.join(dataRoot, "memory");
  try {
    fs.mkdirSync(memDir, { recursive: true, mode: 0o700 });
    chmodSafe(memDir, 0o700);
  } catch (err) {
    health = "unavailable";
    healthMessage = `无法创建记忆目录: ${err?.message || String(err)}`;
    return;
  }

  try {
    const locked = acquireSingleWriterLock(memDir);
    if (!locked) {
      health = "lock_conflict";
      healthMessage = "另一个 Flowship 实例正在使用此数据目录的记忆库，已停用本实例的记忆读写";
      return;
    }
  } catch (err) {
    health = "unavailable";
    healthMessage = `无法获取记忆库写锁: ${err?.message || String(err)}`;
    return;
  }

  try {
    const keyExisted = fs.existsSync(path.join(memDir, "memory.key"));
    dbPath = path.join(memDir, "memory.sqlite");
    const dbExisted = fs.existsSync(dbPath);
    hmacKey = loadOrCreateHmacKey(memDir);
    db = new probe.DatabaseSync(dbPath);
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("PRAGMA secure_delete = ON;");
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");
    db.exec("PRAGMA cache_size = -32000;");
    db.exec("PRAGMA temp_store = MEMORY;");
    db.exec("PRAGMA busy_timeout = 5000;");

    const integrity = db.prepare("PRAGMA quick_check").get();
    const checkVal = integrity ? Object.values(integrity)[0] : "ok";
    if (checkVal !== "ok") {
      health = "corrupted";
      healthMessage = "记忆数据库完整性校验未通过，已暂停检索并保留原数据供恢复";
      db.close();
      db = null;
      return;
    }

    runMigrations(db);
    ensureProfilePolicy(db, dataRoot, { dbExisted, keyExisted });
    secureDbFiles();

    // Clean up expired pending candidates & weak signals (> 30 days)
    const nowTs = Date.now();
    const expireCutoff = nowTs - CANDIDATE_EXPIRE_MS;
    db.prepare("DELETE FROM saved WHERE state = 'pending' AND updated_at < ?").run(expireCutoff);
    db.prepare("DELETE FROM weak_signal WHERE expires_at < ?").run(nowTs);
    // Clean up expired forget tokens
    db.prepare("DELETE FROM forget_token WHERE expires_at < ?").run(Date.now());
    // Prune old idempotency operation records (> 7 days)
    db.prepare("DELETE FROM operations WHERE created_at < ?").run(Date.now() - 7 * 24 * 3600_000);

    health = "ok";
    healthMessage = "";
  } catch (err) {
    if (err?.code === "schema_incompatible") {
      health = "schema_incompatible";
      healthMessage = err.message;
    } else {
      health = "corrupted";
      healthMessage = `记忆库初始化失败: ${err?.message || String(err)}`;
    }
    try {
      db?.close();
    } catch {
      // ignore
    }
    db = null;
  }
}

function requireDb() {
  if (!db || health !== "ok") {
    const err = new Error(healthMessage || "记忆库当前不可用");
    err.code = health === "ok" ? "unavailable" : health;
    throw err;
  }
  return db;
}

function checkIdempotency(database, requestId, payloadObj) {
  if (!requestId) return null;
  const row = database
    .prepare("SELECT payload_digest, result_json FROM operations WHERE profile_id = ? AND request_id = ?")
    .get(profileId, requestId);
  if (!row) return null;
  if (payloadObj !== undefined) {
    const digest = keyedDigest("source", JSON.stringify(payloadObj ?? {}));
    if (row.payload_digest && row.payload_digest !== digest) {
      const err = new Error("同一 requestId 被用于不同请求内容");
      err.code = "idempotency_mismatch";
      err.status = 409;
      throw err;
    }
  }
  try {
    return JSON.parse(row.result_json);
  } catch {
    return null;
  }
}

function recordIdempotency(database, requestId, opType, payloadObj, resultObj) {
  if (!requestId) return;
  const digest = keyedDigest("source", JSON.stringify(payloadObj ?? {}));
  database
    .prepare(
      "INSERT OR REPLACE INTO operations (profile_id, request_id, op_type, payload_digest, result_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(profileId, requestId, opType, digest, JSON.stringify(resultObj), Date.now());
}

/** Float32Array <-> Buffer */
function floatArrayToBuffer(arr) {
  const f32 = arr instanceof Float32Array ? arr : new Float32Array(arr);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

function dotProductBuffer(buf, queryVec) {
  const count = Math.min(Math.floor(buf.byteLength / 4), queryVec.length);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let sum = 0;
  for (let i = 0; i < count; i++) {
    sum += view.getFloat32(i * 4, true) * queryVec[i];
  }
  return sum;
}

// ===========================================
// RPC Handlers
// ===========================================

const handlers = {
  health() {
    return {
      health,
      healthMessage,
      sqliteSupported,
      fts5Supported,
      secureDeleteSupported,
      profileId,
      schemaVersion: CURRENT_SCHEMA_VERSION,
    };
  },

  computeDigest({ purpose, payload }) {
    requireDb();
    return { digest: keyedDigest(purpose, payload) };
  },

  getPolicy() {
    const database = requireDb();
    const row = database.prepare("SELECT * FROM profile_policy WHERE profile_id = ?").get(profileId);
    return rowToPolicy(row);
  },

  updatePolicy({ expectedEpoch, patch, nowMs }) {
    const database = requireDb();
    const now = nowMs ?? Date.now();
    database.exec("BEGIN IMMEDIATE;");
    try {
      const row = database
        .prepare("SELECT * FROM profile_policy WHERE profile_id = ?")
        .get(profileId);
      const current = rowToPolicy(row);
      if (expectedEpoch !== undefined && expectedEpoch !== current.policyEpoch) {
        database.exec("ROLLBACK;");
        const err = new Error("策略版本已变化，请刷新后重试");
        err.code = "conflict";
        err.status = 409;
        throw err;
      }

      const isResetToAuto = patch.resetToAuto === true;
      const nextEnabled = isResetToAuto
        ? true
        : patch.enabled !== undefined
          ? Boolean(patch.enabled)
          : current.enabled;
      const nextUseSaved = isResetToAuto
        ? true
        : patch.useSaved !== undefined
          ? Boolean(patch.useSaved)
          : current.useSaved;
      const nextUseHistory = isResetToAuto
        ? true
        : patch.useHistory !== undefined
          ? Boolean(patch.useHistory)
          : current.useHistory;
      const nextIncludeLegacy = isResetToAuto
        ? true
        : patch.includeLegacyBeforeEnable !== undefined
          ? Boolean(patch.includeLegacyBeforeEnable)
          : current.includeLegacyBeforeEnable;
      const nextAutoExtract = isResetToAuto
        ? true
        : patch.autoExtract !== undefined
          ? Boolean(patch.autoExtract)
          : current.autoExtract;
      const nextSemantic =
        patch.semanticEnabled !== undefined
          ? Boolean(patch.semanticEnabled)
          : current.semanticEnabled;
      const nextSemanticModelId =
        typeof patch.semanticModelId === "string" && patch.semanticModelId.trim()
          ? patch.semanticModelId.trim()
          : current.semanticModelId;
      const nextSemanticProvider =
        patch.semanticProvider !== undefined
          ? inferSemanticProvider(patch.semanticProvider, nextSemanticModelId)
          : patch.semanticModelId !== undefined
            ? inferSemanticProvider(undefined, nextSemanticModelId)
            : current.semanticProvider;
      const normalizeBaseUrl = (u) => String(u || "").trim().replace(/\/+$/, "");
      const nextSemanticBaseUrl =
        typeof patch.semanticBaseUrl === "string"
          ? patch.semanticBaseUrl.trim()
          : current.semanticBaseUrl;
      const endpointOrProviderChanged =
        nextSemanticProvider !== current.semanticProvider ||
        normalizeBaseUrl(nextSemanticBaseUrl) !== normalizeBaseUrl(current.semanticBaseUrl);
      const nextSemanticApiKey =
        typeof patch.semanticApiKey === "string"
          ? patch.semanticApiKey.trim()
          : endpointOrProviderChanged
            ? ""
            : current.semanticApiKey;

      let nextAllowedRecipients = current.allowedRecipients;
      if (isResetToAuto) {
        const existingMap = new Map(current.allowedRecipients.map((r) => [r.recipientKey, r]));
        for (const b of defaultV2BuiltinRecipients(now)) {
          if (!existingMap.has(b.recipientKey)) existingMap.set(b.recipientKey, b);
        }
        nextAllowedRecipients = [...existingMap.values()];
      } else if (patch.allowedRecipients !== undefined) {
        nextAllowedRecipients = patch.allowedRecipients;
      }

      let nextConfigMode = current.configMode;
      const nextUserOverrides = { ...(current.userOverrides || {}) };
      let nextMigrationNotice = current.migrationNotice;

      if (isResetToAuto) {
        nextConfigMode = "auto";
        delete nextUserOverrides.explicitDisabled;
        delete nextUserOverrides.explicitUseHistoryOff;
        delete nextUserOverrides.explicitIncludeLegacyOff;
        delete nextUserOverrides.explicitAutoExtractOff;
        delete nextUserOverrides.revokedRecipients;
        delete nextUserOverrides.importedReset;
        delete nextUserOverrides.legacyRestricted;
        nextMigrationNotice = null;
      } else {
        if (patch.enabled === false) {
          nextUserOverrides.explicitDisabled = true;
        } else if (patch.enabled === true) {
          delete nextUserOverrides.explicitDisabled;
        }
        if (patch.allowedRecipients !== undefined) {
          nextConfigMode = "custom";
          const nextKeySet = new Set(nextAllowedRecipients.map((r) => r.recipientKey));
          const revoked = ["cursor@default", "antigravity@default", "pi@default"].filter((k) => !nextKeySet.has(k));
          if (revoked.length > 0) {
            nextUserOverrides.revokedRecipients = revoked;
          } else {
            delete nextUserOverrides.revokedRecipients;
          }
        }
        if (patch.useHistory === false) { nextConfigMode = "custom"; nextUserOverrides.explicitUseHistoryOff = true; }
        if (patch.includeLegacyBeforeEnable === false) { nextConfigMode = "custom"; nextUserOverrides.explicitIncludeLegacyOff = true; }
        if (patch.autoExtract === false) { nextConfigMode = "custom"; nextUserOverrides.explicitAutoExtractOff = true; }
      }

      let nextExcludedRanges =
        patch.excludedTimeRanges !== undefined
          ? [...patch.excludedTimeRanges]
          : Array.isArray(current.excludedTimeRanges)
            ? [...current.excludedTimeRanges]
            : [];
      if (patch.excludedTimeRanges === undefined) {
        if (current.enabled && !nextEnabled) {
          const hasOpen = nextExcludedRanges.some((r) => r && r.to === null);
          if (!hasOpen) {
            nextExcludedRanges.push({ from: now, to: null });
          }
        } else if (!current.enabled && nextEnabled) {
          nextExcludedRanges = nextExcludedRanges.map((r) =>
            r && r.to === null ? { from: r.from, to: now } : r,
          );
        }
      }
      const nextDailyLimit =
        patch.dailyExtractLimit !== undefined
          ? Math.max(0, Number(patch.dailyExtractLimit))
          : current.dailyExtractLimit;
      const nextRemoteBudget =
        patch.remoteBudgetUsd !== undefined
          ? Math.max(0, Number(patch.remoteBudgetUsd))
          : current.remoteBudgetUsd;

      let enabledSince = current.enabledSince;
      if (!current.enabled && nextEnabled && enabledSince === null) {
        enabledSince = now;
      }
      // Pause/disable records excluded time range start and clears derived history index
      let clearBoundaryTs = current.clearBoundaryTs;
      if (patch.clearBoundaryTs !== undefined) {
        clearBoundaryTs = patch.clearBoundaryTs;
      }

      const nextEpoch = current.policyEpoch + 1;
      database
        .prepare(
          `UPDATE profile_policy SET
            enabled = ?, use_saved = ?, use_history = ?, include_legacy = ?, auto_extract = ?,
            semantic_enabled = ?, semantic_provider = ?, semantic_model_id = ?, semantic_base_url = ?, semantic_api_key = ?,
            allowed_recipients_json = ?,
            excluded_ranges_json = ?, enabled_since = ?, clear_boundary_ts = ?,
            policy_epoch = ?, daily_extract_limit = ?, remote_budget_usd = ?,
            policy_version = 2, config_mode = ?, user_overrides_json = ?, migration_notice = ?
           WHERE profile_id = ?`,
        )
        .run(
          nextEnabled ? 1 : 0,
          nextUseSaved ? 1 : 0,
          nextUseHistory ? 1 : 0,
          nextIncludeLegacy ? 1 : 0,
          nextAutoExtract ? 1 : 0,
          nextSemantic ? 1 : 0,
          nextSemanticProvider,
          nextSemanticModelId,
          nextSemanticBaseUrl,
          nextSemanticApiKey,
          JSON.stringify(nextAllowedRecipients),
          JSON.stringify(nextExcludedRanges),
          enabledSince,
          clearBoundaryTs,
          nextEpoch,
          nextDailyLimit,
          nextRemoteBudget,
          nextConfigMode,
          JSON.stringify(nextUserOverrides),
          nextMigrationNotice,
          profileId,
        );

      // If turning off overall or turning off history, clear derived history index & invalidate exposed sessions
      let affectedSessions = 0;
      if (!nextEnabled || !nextUseHistory) {
        database.exec("DELETE FROM evidence;");
        database.exec("DELETE FROM topic_summary;");
        database.exec(
          "UPDATE scan_state SET byte_offset = 0, published_generation = 0, pending_generation = 0, status = 'idle';",
        );
      } else if (!current.includeLegacyBeforeEnable && nextIncludeLegacy) {
        database.exec(
          "UPDATE scan_state SET file_identity = '', byte_offset = 0, pending_generation = 0, status = 'idle';",
        );
      } else if (current.includeLegacyBeforeEnable && !nextIncludeLegacy) {
        if (enabledSince !== null) {
          database
            .prepare("DELETE FROM evidence WHERE is_legacy = 1 OR ts < ?")
            .run(enabledSince);
        } else {
          database.exec("DELETE FROM evidence WHERE is_legacy = 1;");
        }
      }
      if (!nextEnabled || !nextUseSaved || !nextUseHistory || patch.allowedRecipients !== undefined) {
        const res = database
          .prepare("UPDATE session_exposure SET state = 'needs_rebuild', updated_at = ? WHERE state != 'needs_rebuild'")
          .run(now);
        affectedSessions = Number(res.changes ?? 0);
      }

      database.exec("COMMIT;");
      secureDbFiles();
      const updated = database
        .prepare("SELECT * FROM profile_policy WHERE profile_id = ?")
        .get(profileId);
      return { policy: rowToPolicy(updated), affectedSessions };
    } catch (err) {
      try {
        database.exec("ROLLBACK;");
      } catch {
        // ignore
      }
      throw err;
    }
  },

  ensureScope({ kind, locator, displayName }) {
    const database = requireDb();
    const existing = database
      .prepare("SELECT * FROM scope WHERE profile_id = ? AND kind = ? AND locator = ?")
      .get(profileId, kind, locator);
    if (existing) {
      if (displayName && existing.display_name !== displayName) {
        database
          .prepare("UPDATE scope SET display_name = ? WHERE id = ?")
          .run(displayName, existing.id);
      }
      return {
        id: existing.id,
        profileId: existing.profile_id,
        kind: existing.kind,
        locator: existing.locator,
        displayName: displayName || existing.display_name || (kind === "personal" ? "个人" : locator),
      };
    }
    const id = `scope_${kind === "personal" ? "p" : "proj"}_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const label = displayName || (kind === "personal" ? "个人" : locator);
    database
      .prepare(
        "INSERT INTO scope (id, profile_id, kind, locator, display_name) VALUES (?, ?, ?, ?, ?)",
      )
      .run(id, profileId, kind, locator, label);
    return { id, profileId, kind, locator, displayName: label };
  },

  listScopes() {
    const database = requireDb();
    const rows = database
      .prepare(
        `SELECT s.id, s.profile_id, s.kind, s.locator, s.display_name,
          (SELECT COUNT(*) FROM saved sv WHERE sv.scope_id = s.id AND sv.state = 'active') AS saved_count,
          (SELECT COUNT(*) FROM evidence ev WHERE ev.scope_id = s.id) AS evidence_count
         FROM scope s WHERE s.profile_id = ? ORDER BY s.kind ASC, s.display_name ASC`,
      )
      .all(profileId);
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      locator: r.locator,
      displayName: r.display_name || (r.kind === "personal" ? "个人" : r.locator),
      savedCount: Number(r.saved_count ?? 0),
      evidenceCount: Number(r.evidence_count ?? 0),
    }));
  },

  getTaskPolicy({ taskId }) {
    const database = requireDb();
    const row = database.prepare("SELECT * FROM task_policy WHERE task_id = ?").get(taskId);
    return rowToTaskPolicy(row);
  },

  upsertTaskPolicy({ taskId, patch }) {
    const database = requireDb();
    const now = Date.now();
    database.exec("BEGIN IMMEDIATE;");
    try {
      const existing = database.prepare("SELECT * FROM task_policy WHERE task_id = ?").get(taskId);
      const prevDisabled = Boolean(existing && (existing.is_excluded || existing.is_temporary));
      let prevRanges = [];
      try {
        const parsed = JSON.parse(existing?.excluded_ranges_json || "[]");
        if (Array.isArray(parsed)) prevRanges = parsed;
      } catch {
        prevRanges = [];
      }
      const next = {
        scopeId: patch.scopeId !== undefined ? patch.scopeId : (existing?.scope_id ?? null),
        historyIncluded:
          patch.historyIncluded !== undefined
            ? patch.historyIncluded
            : existing
              ? Boolean(existing.history_included)
              : true,
        isPrivate:
          patch.isPrivate !== undefined
            ? patch.isPrivate
            : existing
              ? Boolean(existing.is_private)
              : false,
        isTemporary:
          patch.isTemporary !== undefined
            ? patch.isTemporary
            : existing
              ? Boolean(existing.is_temporary)
              : false,
        isExcluded:
          patch.isExcluded !== undefined
            ? patch.isExcluded
            : existing
              ? Boolean(existing.is_excluded)
              : false,
        excludeReason:
          patch.excludeReason !== undefined
            ? patch.excludeReason
            : (existing?.exclude_reason ?? null),
        sourceEpoch:
          patch.bumpSourceEpoch
            ? Number(existing?.source_epoch ?? 1) + 1
            : Number(existing?.source_epoch ?? 1),
        firstPrivateDeliveryTs:
          patch.firstPrivateDeliveryTs !== undefined
            ? patch.firstPrivateDeliveryTs
            : (existing?.first_private_delivery_ts ?? null),
        scopeConfirmed:
          patch.scopeConfirmed !== undefined
            ? patch.scopeConfirmed
            : existing
              ? Boolean(existing.scope_confirmed)
              : true,
        excludeNext:
          patch.excludeNext !== undefined
            ? Boolean(patch.excludeNext)
            : existing
              ? Boolean(existing.exclude_next)
              : false,
      };
      const nextDisabled = next.isExcluded || next.isTemporary;
      let nextRanges = Array.isArray(patch.excludedRanges) ? [...patch.excludedRanges] : [...prevRanges];
      if (!Array.isArray(patch.excludedRanges)) {
        if (!prevDisabled && nextDisabled) {
          const hasOpen = nextRanges.some((r) => r && r.to === null);
          if (!hasOpen) {
            nextRanges.push({ from: now, to: null });
          }
        } else if (prevDisabled && !nextDisabled) {
          nextRanges = nextRanges.map((r) => (r && r.to === null ? { from: r.from, to: now } : r));
        }
      }
      database
        .prepare(
          `INSERT INTO task_policy (
            task_id, scope_id, history_included, is_private, is_temporary, is_excluded,
            exclude_reason, excluded_ranges_json, source_epoch, first_private_delivery_ts, scope_confirmed, exclude_next
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(task_id) DO UPDATE SET
            scope_id = excluded.scope_id,
            history_included = excluded.history_included,
            is_private = excluded.is_private,
            is_temporary = excluded.is_temporary,
            is_excluded = excluded.is_excluded,
            exclude_reason = excluded.exclude_reason,
            excluded_ranges_json = excluded.excluded_ranges_json,
            source_epoch = excluded.source_epoch,
            first_private_delivery_ts = excluded.first_private_delivery_ts,
            scope_confirmed = excluded.scope_confirmed,
            exclude_next = excluded.exclude_next`,
        )
        .run(
          taskId,
          next.scopeId,
          next.historyIncluded ? 1 : 0,
          next.isPrivate ? 1 : 0,
          next.isTemporary ? 1 : 0,
          next.isExcluded ? 1 : 0,
          next.excludeReason,
          JSON.stringify(nextRanges),
          next.sourceEpoch,
          next.firstPrivateDeliveryTs,
          next.scopeConfirmed ? 1 : 0,
          next.excludeNext ? 1 : 0,
        );

      if (next.isExcluded || next.isTemporary) {
        database.prepare("DELETE FROM evidence WHERE task_id = ?").run(taskId);
        database.prepare("DELETE FROM topic_summary WHERE task_id = ?").run(taskId);
        database.prepare("DELETE FROM weak_signal WHERE task_id = ?").run(taskId);
        database
          .prepare(
            "UPDATE delivery_ref SET status = 'invalidated' WHERE source_task_id = ?",
          )
          .run(taskId);
        database
          .prepare(
            "UPDATE session_exposure SET state = 'needs_rebuild', updated_at = ? WHERE task_id = ? OR task_id IN (SELECT DISTINCT task_id FROM delivery_ref WHERE source_task_id = ?)",
          )
          .run(Date.now(), taskId, taskId);
      }

      database.exec("COMMIT;");
      const row = database.prepare("SELECT * FROM task_policy WHERE task_id = ?").get(taskId);
      return rowToTaskPolicy(row);
    } catch (err) {
      try {
        database.exec("ROLLBACK;");
      } catch {
        // ignore
      }
      throw err;
    }
  },

  listExcludedTasks() {
    const database = requireDb();
    const rows = database
      .prepare("SELECT * FROM task_policy WHERE is_excluded = 1 OR is_temporary = 1")
      .all();
    return rows.map(rowToTaskPolicy);
  },

  // --- Scan state & Evidence indexing ---

  getScanState({ taskId }) {
    const database = requireDb();
    return database.prepare("SELECT * FROM scan_state WHERE task_id = ?").get(taskId) ?? null;
  },

  listScanStates() {
    const database = requireDb();
    return database.prepare("SELECT * FROM scan_state").all();
  },

  upsertEvidenceBatch({ taskId, scopeId, generation, isLegacy, items, scanState, expectedSourceEpoch }) {
    const database = requireDb();
    database.exec("BEGIN IMMEDIATE;");
    try {
      const tp = database.prepare("SELECT * FROM task_policy WHERE task_id = ?").get(taskId);
      if (tp && (tp.is_excluded || tp.is_temporary)) {
        database.exec("ROLLBACK;");
        return { committed: false, reason: "task_excluded" };
      }
      if (expectedSourceEpoch !== undefined && tp && Number(tp.source_epoch) !== expectedSourceEpoch) {
        database.exec("ROLLBACK;");
        return { committed: false, reason: "source_epoch_changed" };
      }

      // Check task-level suppression
      const taskDigest = keyedDigest("suppression_task", taskId);
      const taskSup = database
        .prepare("SELECT through_ts FROM suppression WHERE profile_id = ? AND kind = 'task' AND key_digest = ?")
        .get(profileId, taskDigest);
      if (taskSup) {
        database.exec("ROLLBACK;");
        return { committed: false, reason: "task_suppressed" };
      }

      const checkEventSup = database.prepare(
        "SELECT through_ts FROM suppression WHERE profile_id = ? AND kind = 'event' AND key_digest = ?",
      );
      const delExisting = database.prepare(
        "DELETE FROM evidence WHERE task_id = ? AND event_id = ? AND part = ? AND generation = ?",
      );
      const insEvidence = database.prepare(
        `INSERT INTO evidence (
          scope_id, task_id, event_id, part, role, ts, byte_start, byte_end, source_digest, generation, is_legacy
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insFts = database.prepare("INSERT INTO evidence_fts (rowid, terms) VALUES (?, ?)");
      const insVec = database.prepare(
        `INSERT INTO evidence_vec (rid, scope_id, model_id, model_revision, dimension, vec, source_digest)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );

      let inserted = 0;
      for (const item of items) {
        const evDigest = keyedDigest("suppression_event", `${taskId}:${item.eventId}`);
        if (checkEventSup.get(profileId, evDigest)) {
          continue;
        }
        const srcDigest = keyedDigest(
          "source",
          `${taskId}:${item.eventId}:${item.part}:${item.role}:${item.sanitizedText}`,
        );
        // Explicit delete old before insert (never rely on REPLACE)
        delExisting.run(taskId, item.eventId, item.part, generation);
        const res = insEvidence.run(
          scopeId,
          taskId,
          item.eventId,
          item.part,
          item.role,
          item.ts,
          item.byteStart,
          item.byteEnd,
          srcDigest,
          generation,
          (item.isLegacy !== undefined ? item.isLegacy : isLegacy) ? 1 : 0,
        );
        const rid = Number(res.lastInsertRowid);
        insFts.run(rid, item.terms);
        if (item.vector && item.vectorModelId) {
          insVec.run(
            rid,
            scopeId,
            item.vectorModelId,
            item.vectorRevision || "1",
            item.vector.length,
            floatArrayToBuffer(item.vector),
            srcDigest,
          );
        }
        inserted++;
      }

      if (scanState) {
        database
          .prepare(
            `INSERT INTO scan_state (
              task_id, file_identity, byte_offset, head_digest, tail_digest, tokenizer_version,
              published_generation, pending_generation, status, error_code, retry_at, pause_assistant_pairing, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(task_id) DO UPDATE SET
              file_identity = excluded.file_identity,
              byte_offset = excluded.byte_offset,
              head_digest = excluded.head_digest,
              tail_digest = excluded.tail_digest,
              tokenizer_version = excluded.tokenizer_version,
              published_generation = excluded.published_generation,
              pending_generation = excluded.pending_generation,
              status = excluded.status,
              error_code = excluded.error_code,
              retry_at = excluded.retry_at,
              pause_assistant_pairing = excluded.pause_assistant_pairing,
              updated_at = excluded.updated_at`,
          )
          .run(
            taskId,
            scanState.fileIdentity ?? "",
            scanState.byteOffset ?? 0,
            scanState.headDigest ?? "",
            scanState.tailDigest ?? "",
            scanState.tokenizerVersion ?? 1,
            scanState.publishedGeneration ?? 0,
            scanState.pendingGeneration ?? 0,
            scanState.status ?? "indexing",
            scanState.errorCode ?? null,
            scanState.retryAt ?? null,
            scanState.pauseAssistantPairing ? 1 : 0,
            Date.now(),
          );
      }

      database.exec("COMMIT;");
      return { committed: true, inserted };
    } catch (err) {
      try {
        database.exec("ROLLBACK;");
      } catch {
        // ignore
      }
      throw err;
    }
  },

  publishTaskGeneration({ taskId, generation, scanState, expectedSourceEpoch }) {
    const database = requireDb();
    database.exec("BEGIN IMMEDIATE;");
    try {
      const tp = database.prepare("SELECT * FROM task_policy WHERE task_id = ?").get(taskId);
      if (tp && (tp.is_excluded || tp.is_temporary)) {
        database.prepare("DELETE FROM evidence WHERE task_id = ?").run(taskId);
        database.exec("COMMIT;");
        return { published: false, reason: "task_excluded" };
      }
      if (expectedSourceEpoch !== undefined && tp && Number(tp.source_epoch) !== expectedSourceEpoch) {
        database.prepare("DELETE FROM evidence WHERE task_id = ? AND generation = ?").run(taskId, generation);
        database.exec("COMMIT;");
        return { published: false, reason: "source_epoch_changed" };
      }
      const taskDigest = keyedDigest("suppression_task", taskId);
      const taskSup = database
        .prepare("SELECT through_ts FROM suppression WHERE profile_id = ? AND kind = 'task' AND key_digest = ?")
        .get(profileId, taskDigest);
      if (taskSup) {
        database.prepare("DELETE FROM evidence WHERE task_id = ?").run(taskId);
        database.exec("COMMIT;");
        return { published: false, reason: "task_suppressed" };
      }
      // Delete older generations for this task (triggers also delete FTS & vectors)
      database
        .prepare("DELETE FROM evidence WHERE task_id = ? AND generation != ?")
        .run(taskId, generation);

      database
        .prepare(
          `INSERT INTO scan_state (
            task_id, file_identity, byte_offset, head_digest, tail_digest, tokenizer_version,
            published_generation, pending_generation, status, error_code, retry_at, pause_assistant_pairing, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'done', NULL, NULL, ?, ?)
          ON CONFLICT(task_id) DO UPDATE SET
            file_identity = excluded.file_identity,
            byte_offset = excluded.byte_offset,
            head_digest = excluded.head_digest,
            tail_digest = excluded.tail_digest,
            tokenizer_version = excluded.tokenizer_version,
            published_generation = excluded.published_generation,
            pending_generation = 0,
            status = 'done',
            error_code = NULL,
            retry_at = NULL,
            pause_assistant_pairing = excluded.pause_assistant_pairing,
            updated_at = excluded.updated_at`,
        )
        .run(
          taskId,
          scanState.fileIdentity ?? "",
          scanState.byteOffset ?? 0,
          scanState.headDigest ?? "",
          scanState.tailDigest ?? "",
          scanState.tokenizerVersion ?? 1,
          generation,
          scanState.pauseAssistantPairing ? 1 : 0,
          Date.now(),
        );
      database.exec("COMMIT;");
      publishCountSinceMerge++;
      if (publishCountSinceMerge >= 200) {
        publishCountSinceMerge = 0;
        try {
          database.exec("INSERT INTO evidence_fts(evidence_fts, rank) VALUES('merge', 64);");
        } catch {
          // ignore merge errors
        }
      }
      return { published: true };
    } catch (err) {
      try {
        database.exec("ROLLBACK;");
      } catch {
        // ignore
      }
      throw err;
    }
  },

  dropTaskGeneration({ taskId, generation, status, errorCode }) {
    const database = requireDb();
    database.exec("BEGIN IMMEDIATE;");
    try {
      if (generation !== undefined) {
        database
          .prepare("DELETE FROM evidence WHERE task_id = ? AND generation = ?")
          .run(taskId, generation);
      }
      if (status) {
        database
          .prepare(
            `INSERT INTO scan_state (task_id, status, error_code, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(task_id) DO UPDATE SET status = excluded.status, error_code = excluded.error_code, pending_generation = 0, updated_at = excluded.updated_at`,
          )
          .run(taskId, status, errorCode ?? null, Date.now());
      }
      database.exec("COMMIT;");
      return { ok: true };
    } catch (err) {
      try {
        database.exec("ROLLBACK;");
      } catch {
        // ignore
      }
      throw err;
    }
  },

  invalidateTaskEvidence({ taskId, reason, removeSavedSources }) {
    const database = requireDb();
    const now = Date.now();
    database.exec("BEGIN IMMEDIATE;");
    try {
      database.prepare("DELETE FROM evidence WHERE task_id = ?").run(taskId);
      database.prepare("DELETE FROM topic_summary WHERE task_id = ?").run(taskId);
      database.prepare("DELETE FROM weak_signal WHERE task_id = ?").run(taskId);
      database
        .prepare(
          "UPDATE scan_state SET byte_offset = 0, published_generation = 0, pending_generation = 0, pause_assistant_pairing = 0, status = 'stale', updated_at = ? WHERE task_id = ?",
        )
        .run(now, taskId);
      database
        .prepare(
          `INSERT INTO task_policy (task_id, source_epoch) VALUES (?, 2)
           ON CONFLICT(task_id) DO UPDATE SET source_epoch = source_epoch + 1`,
        )
        .run(taskId);
      const affectedTaskIds = new Set([taskId]);
      const deliveredByEv = database
        .prepare("SELECT DISTINCT task_id FROM delivery_ref WHERE source_task_id = ?")
        .all(taskId);
      for (const d of deliveredByEv) affectedTaskIds.add(d.task_id);
      database
        .prepare("UPDATE delivery_ref SET status = 'invalidated' WHERE source_task_id = ?")
        .run(taskId);
      if (removeSavedSources) {
        // Remove saved items whose ONLY source was this task, and invalidate sessions that received them
        const linked = database
          .prepare("SELECT DISTINCT saved_id FROM saved_source WHERE task_id = ?")
          .all(taskId);
        database.prepare("DELETE FROM saved_source WHERE task_id = ?").run(taskId);
        for (const row of linked) {
          const remaining = database
            .prepare("SELECT COUNT(*) AS cnt FROM saved_source WHERE saved_id = ?")
            .get(row.saved_id);
          if (Number(remaining?.cnt ?? 0) === 0) {
            const sv = database.prepare("SELECT origin FROM saved WHERE id = ?").get(row.saved_id);
            if (sv && sv.origin !== "manual") {
              const delivered = database
                .prepare("SELECT DISTINCT task_id FROM delivery_ref WHERE saved_id = ?")
                .all(row.saved_id);
              for (const d of delivered) affectedTaskIds.add(d.task_id);
              database
                .prepare("UPDATE delivery_ref SET status = 'invalidated' WHERE saved_id = ?")
                .run(row.saved_id);
              database.prepare("DELETE FROM saved WHERE id = ?").run(row.saved_id);
            }
          }
        }
      }
      const markExp = database.prepare(
        "UPDATE session_exposure SET state = 'needs_rebuild', updated_at = ? WHERE task_id = ?",
      );
      for (const tid of affectedTaskIds) markExp.run(now, tid);
      database.exec("COMMIT;");
      return { ok: true, reason, affectedTaskIds: [...affectedTaskIds] };
    } catch (err) {
      try {
        database.exec("ROLLBACK;");
      } catch {
        // ignore
      }
      throw err;
    }
  },

  invalidateTruncatedEvents({ taskId, truncatedEventIds, reason }) {
    const database = requireDb();
    const now = Date.now();
    const eventIdList = Array.isArray(truncatedEventIds)
      ? [...new Set(truncatedEventIds.filter((id) => typeof id === "string" && id.trim().length > 0))]
      : [];
    database.exec("BEGIN IMMEDIATE;");
    try {
      database.prepare("DELETE FROM evidence WHERE task_id = ?").run(taskId);
      database.prepare("DELETE FROM topic_summary WHERE task_id = ?").run(taskId);
      database
        .prepare(
          "UPDATE scan_state SET byte_offset = 0, published_generation = 0, pending_generation = 0, pause_assistant_pairing = 0, status = 'stale', updated_at = ? WHERE task_id = ?",
        )
        .run(now, taskId);
      database
        .prepare(
          `INSERT INTO task_policy (task_id, source_epoch) VALUES (?, 2)
           ON CONFLICT(task_id) DO UPDATE SET source_epoch = source_epoch + 1`,
        )
        .run(taskId);

      const affectedTaskIds = new Set([taskId]);
      const deliveredByEv = database
        .prepare("SELECT DISTINCT task_id FROM delivery_ref WHERE source_task_id = ?")
        .all(taskId);
      for (const d of deliveredByEv) affectedTaskIds.add(d.task_id);
      database
        .prepare("UPDATE delivery_ref SET status = 'invalidated' WHERE source_task_id = ?")
        .run(taskId);

      let deletedSaved = 0;
      if (eventIdList.length > 0) {
        const selectLinked = database.prepare(
          "SELECT DISTINCT saved_id FROM saved_source WHERE task_id = ? AND event_id = ?",
        );
        const deleteSource = database.prepare(
          "DELETE FROM saved_source WHERE task_id = ? AND event_id = ?",
        );
        const deleteWeakSignal = database.prepare(
          "DELETE FROM weak_signal WHERE task_id = ? AND event_id = ?",
        );
        const countRemaining = database.prepare(
          "SELECT COUNT(*) AS cnt FROM saved_source WHERE saved_id = ?",
        );
        const selectSaved = database.prepare("SELECT id, origin FROM saved WHERE id = ?");
        const selectDeliveredSaved = database.prepare(
          "SELECT DISTINCT task_id FROM delivery_ref WHERE saved_id = ?",
        );
        const invalidateDeliveredSaved = database.prepare(
          "UPDATE delivery_ref SET status = 'invalidated' WHERE saved_id = ?",
        );
        const deleteSaved = database.prepare("DELETE FROM saved WHERE id = ?");

        const touchedSavedIds = new Set();
        for (const evId of eventIdList) {
          const linked = selectLinked.all(taskId, evId);
          for (const row of linked) touchedSavedIds.add(row.saved_id);
          deleteSource.run(taskId, evId);
          deleteWeakSignal.run(taskId, evId);
        }

        for (const savedId of touchedSavedIds) {
          const remaining = countRemaining.get(savedId);
          if (Number(remaining?.cnt ?? 0) === 0) {
            const sv = selectSaved.get(savedId);
            if (sv && sv.origin !== "manual") {
              const delivered = selectDeliveredSaved.all(savedId);
              for (const d of delivered) affectedTaskIds.add(d.task_id);
              invalidateDeliveredSaved.run(savedId);
              const delRes = deleteSaved.run(savedId);
              deletedSaved += Number(delRes.changes ?? 0);
            }
          }
        }
      }

      const markExp = database.prepare(
        "UPDATE session_exposure SET state = 'needs_rebuild', updated_at = ? WHERE task_id = ?",
      );
      for (const tid of affectedTaskIds) markExp.run(now, tid);

      database.exec("COMMIT;");
      return { ok: true, reason, deletedSaved, affectedTaskIds: [...affectedTaskIds] };
    } catch (err) {
      try {
        database.exec("ROLLBACK;");
      } catch {
        // ignore
      }
      throw err;
    }
  },

  searchEvidenceFts({ matchQuery, scopeId, excludeTaskId, afterTs, beforeTs, limit }) {
    const database = requireDb();
    const minTs = afterTs ?? 0;
    const maxTs = beforeTs ?? Number.MAX_SAFE_INTEGER;
    const lim = Math.min(Math.max(1, limit ?? 40), 100);
    const ftsPreLimit = Math.max(lim * 4, 80);

    // 使用 CROSS JOIN 强制以 evidence_fts 为驱动表（避免 100k+ 行时优化器改走 evidence_scope_time 全表扫），
    // 同时在 LIMIT 前按 scope_id / generation / excluded 过滤，既保持 p95 <= 80ms 又防止跨项目结果互相挤出
    const stmt = database.prepare(
      `SELECT e.rid, e.scope_id, e.task_id, e.event_id, e.part, e.role, e.ts,
              e.byte_start, e.byte_end, e.source_digest, e.generation, e.is_legacy,
              evidence_fts.terms AS terms,
              bm25(evidence_fts) AS cost
       FROM evidence_fts
       CROSS JOIN evidence e ON e.rid = evidence_fts.rowid
       CROSS JOIN scan_state ss ON ss.task_id = e.task_id AND ss.published_generation = e.generation
       LEFT JOIN task_policy tp ON tp.task_id = e.task_id
       WHERE evidence_fts MATCH ?
         AND e.scope_id = ?
         AND e.task_id <> ?
         AND e.ts >= ?
         AND e.ts <= ?
         AND COALESCE(tp.is_excluded, 0) = 0
         AND COALESCE(tp.is_temporary, 0) = 0
       LIMIT ?`,
    );

    const runQuery = (q) => {
      const raw = stmt.all(q, scopeId, excludeTaskId || "", minTs, maxTs, ftsPreLimit);
      raw.sort((a, b) => Number(a.cost) - Number(b.cost) || Number(b.ts) - Number(a.ts) || Number(a.rid) - Number(b.rid));
      return raw.slice(0, lim);
    };

    // 两阶段检索优化：多词 OR 查询先取跨词均匀分布的最多 3 词做 AND 交集，不足再回退 OR
    let rows = [];
    const parts = matchQuery.split(" OR ").map((s) => s.trim()).filter(Boolean);
    if (parts.length >= 2) {
      const picked = [];
      const step = parts.length <= 3 ? 1 : (parts.length - 1) / 2;
      for (let i = 0; i < Math.min(3, parts.length); i++) {
        const t = parts[Math.round(i * step)];
        if (t && !picked.includes(t)) picked.push(t);
      }
      const andQuery = picked.join(" AND ");
      try {
        rows = runQuery(andQuery);
      } catch {
        rows = [];
      }
    }
    if (rows.length < Math.min(lim, 5)) {
      const orRows = runQuery(matchQuery);
      if (rows.length === 0) {
        rows = orRows;
      } else {
        const seen = new Set(rows.map((r) => Number(r.rid)));
        for (const r of orRows) {
          if (!seen.has(Number(r.rid))) {
            rows.push(r);
            if (rows.length >= lim) break;
          }
        }
      }
    }

    return rows.map((r) => ({
      rid: Number(r.rid),
      scopeId: r.scope_id,
      taskId: r.task_id,
      eventId: r.event_id,
      part: Number(r.part),
      role: r.role,
      ts: Number(r.ts),
      byteStart: Number(r.byte_start),
      byteEnd: Number(r.byte_end),
      sourceDigest: r.source_digest,
      generation: Number(r.generation),
      isLegacy: Boolean(r.is_legacy),
      terms: typeof r.terms === "string" ? r.terms : undefined,
      cost: Number(r.cost),
    }));
  },

  searchEvidenceVec({ queryVec, modelId, modelRevision, scopeId, excludeTaskId, afterTs, beforeTs, limit }) {
    const database = requireDb();
    const minTs = afterTs ?? 0;
    const maxTs = beforeTs ?? Number.MAX_SAFE_INTEGER;
    const lim = Math.min(Math.max(1, limit ?? 30), 60);
    const q = new Float32Array(queryVec);

    // 向量扫描上限说明（docs/GLOBAL-MEMORY.md §12.1）：
    // 按单 Scope 时间倒序最多扫描最近 2000 个切片以控制内存占用与 p95 延迟；
    // 超长跨月项目超过 2000 切片时，更早记录依赖 FTS5 精确/词项召回与二跳实体追查，后续演进为分块流式扫描。
    const rows = database
      .prepare(
        `SELECT v.rid, v.vec, e.scope_id, e.task_id, e.event_id, e.part, e.role, e.ts,
                e.byte_start, e.byte_end, e.source_digest, e.generation, e.is_legacy
         FROM evidence e
         JOIN evidence_vec v ON v.rid = e.rid
         JOIN scan_state ss ON ss.task_id = e.task_id AND ss.published_generation = e.generation
         LEFT JOIN task_policy tp ON tp.task_id = e.task_id
         WHERE e.scope_id = ?
           AND v.model_id = ?
           AND v.model_revision = ?
           AND v.dimension = ?
           AND e.task_id <> ?
           AND e.ts >= ?
           AND e.ts <= ?
           AND COALESCE(tp.is_excluded, 0) = 0
           AND COALESCE(tp.is_temporary, 0) = 0
         ORDER BY e.ts DESC
         LIMIT 2000`,
      )
      .all(scopeId, modelId, modelRevision, q.length, excludeTaskId || "", minTs, maxTs);

    const scored = [];
    for (const r of rows) {
      const score = dotProductBuffer(r.vec, q);
      if (score > 0.12) {
        scored.push({
          rid: Number(r.rid),
          scopeId: r.scope_id,
          taskId: r.task_id,
          eventId: r.event_id,
          part: Number(r.part),
          role: r.role,
          ts: Number(r.ts),
          byteStart: Number(r.byte_start),
          byteEnd: Number(r.byte_end),
          sourceDigest: r.source_digest,
          generation: Number(r.generation),
          isLegacy: Boolean(r.is_legacy),
          similarity: score,
        });
      }
    }
    scored.sort((a, b) => b.similarity - a.similarity || b.ts - a.ts);
    return scored.slice(0, lim);
  },

  getRecentEvidence({ scopeId, excludeTaskId, afterTs, beforeTs, limit }) {
    const database = requireDb();
    const minTs = afterTs ?? 0;
    const maxTs = beforeTs ?? Number.MAX_SAFE_INTEGER;
    const lim = Math.min(Math.max(1, limit ?? 10), 50);
    const rows = database
      .prepare(
        `SELECT e.rid, e.scope_id, e.task_id, e.event_id, e.part, e.role, e.ts,
                e.byte_start, e.byte_end, e.source_digest, e.generation, e.is_legacy
         FROM evidence e
         JOIN scan_state ss ON ss.task_id = e.task_id AND ss.published_generation = e.generation
         LEFT JOIN task_policy tp ON tp.task_id = e.task_id
         WHERE e.scope_id = ?
           AND e.task_id <> ?
           AND e.ts >= ?
           AND e.ts <= ?
           AND COALESCE(tp.is_excluded, 0) = 0
           AND COALESCE(tp.is_temporary, 0) = 0
         ORDER BY e.ts DESC, e.rid DESC
         LIMIT ?`,
      )
      .all(scopeId, excludeTaskId || "", minTs, maxTs, lim);

    return rows.map((r) => ({
      rid: Number(r.rid),
      scopeId: r.scope_id,
      taskId: r.task_id,
      eventId: r.event_id,
      part: Number(r.part),
      role: r.role,
      ts: Number(r.ts),
      byteStart: Number(r.byte_start),
      byteEnd: Number(r.byte_end),
      sourceDigest: r.source_digest,
      generation: Number(r.generation),
      isLegacy: Boolean(r.is_legacy),
    }));
  },

  getDocumentFrequencies({ scopeId, terms }) {
    const database = requireDb();
    const totalRow = database
      .prepare(
        `SELECT COUNT(*) AS cnt FROM evidence e
         JOIN scan_state ss ON ss.task_id = e.task_id AND ss.published_generation = e.generation
         WHERE e.scope_id = ?`,
      )
      .get(scopeId);
    const totalDocs = Number(totalRow?.cnt ?? 0);
    const df = {};
    const stmt = database.prepare(
      `SELECT COUNT(*) AS cnt FROM evidence_fts
       JOIN evidence e ON e.rid = evidence_fts.rowid
       JOIN scan_state ss ON ss.task_id = e.task_id AND ss.published_generation = e.generation
       WHERE evidence_fts MATCH ? AND e.scope_id = ?`,
    );
    for (const t of terms) {
      const safe = String(t).replace(/["*\0]/g, "").trim();
      if (!safe) continue;
      try {
        const r = stmt.get(`"${safe}"`, scopeId);
        df[t] = Number(r?.cnt ?? 0);
      } catch {
        df[t] = 0;
      }
    }
    return { totalDocs, df };
  },

  // --- Saved memories CRUD ---

  createSaved({ requestId, scopeId, slot, kind, body, state, origin, effectiveAt, sources }) {
    const database = requireDb();
    if (unicodeLength(body) > MAX_SAVED_BODY_CODEPOINTS) {
      const err = new Error(`单条记忆最多 ${MAX_SAVED_BODY_CODEPOINTS} 个字符`);
      err.code = "body_too_long";
      err.status = 400;
      throw err;
    }

    database.exec("BEGIN IMMEDIATE;");
    try {
      const normalizedSlot = slot && slot.trim() ? slot.trim() : null;
      const cached = checkIdempotency(database, requestId, { scopeId, slot: normalizedSlot, body });
      if (cached) {
        database.exec("COMMIT;");
        return cached;
      }

      const now = effectiveAt ?? Date.now();
      const targetState = state ?? "active";

      // Check slot suppression when suggested (auto-extracted candidates cannot revive suppressed slots)
      if (origin === "suggested" && normalizedSlot) {
        const slotDigest = keyedDigest("suppression_slot", `${scopeId}:${normalizedSlot}`);
        const sup = database
          .prepare("SELECT through_ts FROM suppression WHERE profile_id = ? AND kind = 'slot' AND key_digest = ?")
          .get(profileId, slotDigest);
        if (sup && now <= Number(sup.through_ts)) {
          database.exec("ROLLBACK;");
          return { committed: false, reason: "slot_suppressed" };
        }
      }

      // Check event-level suppression for sources
      if (sources && sources.length > 0 && origin === "suggested") {
        for (const s of sources) {
          const evDigest = keyedDigest("suppression_event", `${s.taskId}:${s.eventId}`);
          if (
            database
              .prepare("SELECT 1 FROM suppression WHERE profile_id = ? AND kind = 'event' AND key_digest = ?")
              .get(profileId, evDigest)
          ) {
            database.exec("ROLLBACK;");
            return { committed: false, reason: "source_suppressed" };
          }
        }
      }

      // Check text suppression for auto-inferred items (forgotten values cannot be revived by weak/old inference)
      if (origin === "suggested") {
        const textDigest = keyedDigest("suppression_text", body.trim());
        const textSup = database
          .prepare("SELECT through_ts FROM suppression WHERE profile_id = ? AND kind = 'text' AND key_digest = ?")
          .get(profileId, textDigest);
        if (textSup && now <= Number(textSup.through_ts)) {
          database.exec("ROLLBACK;");
          return { committed: false, reason: "text_suppressed" };
        }
      }

      // Idempotent merge & precedence check for same scope + slot
      let supersedesId = null;
      const affectedTaskIds = new Set();
      if (normalizedSlot && targetState === "active") {
        const existingActive = database
          .prepare(
            "SELECT * FROM saved WHERE scope_id = ? AND slot = ? AND state = 'active'",
          )
          .get(scopeId, normalizedSlot);
        if (existingActive) {
          if (existingActive.body.trim() === body.trim()) {
            // Merge sources idempotently without bumping version
            if (sources && sources.length > 0) {
              const insSrc = database.prepare(
                "INSERT OR IGNORE INTO saved_source (saved_id, task_id, event_id, source_digest) VALUES (?, ?, ?, ?)",
              );
              for (const s of sources) {
                insSrc.run(
                  existingActive.id,
                  s.taskId,
                  s.eventId,
                  s.sourceDigest || keyedDigest("source", `${s.taskId}:${s.eventId}`),
                );
              }
            }
            const res = {
              committed: true,
              merged: true,
              item: rowToSaved(existingActive),
            };
            recordIdempotency(database, requestId, "create_saved", { scopeId, slot: normalizedSlot, body }, res);
            database.exec("COMMIT;");
            return res;
          }
          // 优先级与时间顺序保护（V2 §3.2 #4）：
          // 1) 自动推断不能覆盖用户手动修改（manual）或明确表达（explicit）
          // 2) 旧回填/延迟事件（effectiveAt < existing.effective_at）不能覆盖更新的有效值
          if (
            origin === "suggested" &&
            (existingActive.origin === "manual" || existingActive.origin === "explicit")
          ) {
            database.exec("ROLLBACK;");
            return {
              committed: false,
              reason: existingActive.origin === "manual" ? "manual_precedence" : "explicit_precedence",
            };
          }
          if (now < Number(existingActive.effective_at) && origin !== "manual") {
            database.exec("ROLLBACK;");
            return { committed: false, reason: "older_than_active" };
          }
          // Supersede old active value in same transaction
          supersedesId = existingActive.id;
          database
            .prepare("UPDATE saved SET state = 'superseded', valid_until = ?, updated_at = ? WHERE id = ?")
            .run(Math.max(Number(existingActive.effective_at), now), now, existingActive.id);
          const delivTasks = database
            .prepare("SELECT DISTINCT task_id FROM delivery_ref WHERE saved_id = ?")
            .all(existingActive.id);
          for (const d of delivTasks) {
            affectedTaskIds.add(d.task_id);
          }
          database
            .prepare("UPDATE delivery_ref SET status = 'invalidated' WHERE saved_id = ?")
            .run(existingActive.id);
        }
      } else if (!normalizedSlot && targetState === "active") {
        const existingNoSlot = database
          .prepare(
            "SELECT * FROM saved WHERE scope_id = ? AND slot IS NULL AND state = 'active' AND TRIM(body) = ? LIMIT 1",
          )
          .get(scopeId, body.trim());
        if (existingNoSlot) {
          if (sources && sources.length > 0) {
            const insSrc = database.prepare(
              "INSERT OR IGNORE INTO saved_source (saved_id, task_id, event_id, source_digest) VALUES (?, ?, ?, ?)",
            );
            for (const s of sources) {
              insSrc.run(
                existingNoSlot.id,
                s.taskId,
                s.eventId,
                s.sourceDigest || keyedDigest("source", `${s.taskId}:${s.eventId}`),
              );
            }
          }
          const res = {
            committed: true,
            merged: true,
            item: rowToSaved(existingNoSlot),
          };
          recordIdempotency(database, requestId, "create_saved", { scopeId, slot: normalizedSlot, body }, res);
          database.exec("COMMIT;");
          return res;
        }
      }

      const id = `mem_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
      database
        .prepare(
          `INSERT INTO saved (
            id, scope_id, slot, kind, body, state, origin, revision, effective_at, valid_until, supersedes, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, NULL, ?, ?)`,
        )
        .run(id, scopeId, normalizedSlot, kind, body, targetState, origin, now, supersedesId, now);

      if (sources && sources.length > 0) {
        const insSrc = database.prepare(
          "INSERT OR IGNORE INTO saved_source (saved_id, task_id, event_id, source_digest) VALUES (?, ?, ?, ?)",
        );
        for (const s of sources) {
          insSrc.run(
            id,
            s.taskId,
            s.eventId,
            s.sourceDigest || keyedDigest("source", `${s.taskId}:${s.eventId}`),
          );
        }
      }

      if (affectedTaskIds.size > 0) {
        const updExp = database.prepare(
          "UPDATE session_exposure SET state = 'needs_rebuild', updated_at = ? WHERE task_id = ?",
        );
        for (const tid of affectedTaskIds) {
          updExp.run(now, tid);
        }
      }

      const insertedRow = database
        .prepare(
          `SELECT sv.*, s.kind AS scope_kind, s.display_name AS scope_name
           FROM saved sv JOIN scope s ON s.id = sv.scope_id WHERE sv.id = ?`,
        )
        .get(id);
      const srcRows = database
        .prepare("SELECT task_id, event_id, source_digest FROM saved_source WHERE saved_id = ?")
        .all(id);
      const res = {
        committed: true,
        merged: false,
        item: rowToSaved(
          insertedRow,
          srcRows.map((r) => ({
            taskId: r.task_id,
            eventId: r.event_id,
            sourceDigest: r.source_digest,
          })),
        ),
        affectedTaskIds: [...affectedTaskIds],
      };
      recordIdempotency(database, requestId, "create_saved", { scopeId, slot: normalizedSlot, body }, res);
      database.exec("COMMIT;");
      return res;
    } catch (err) {
      try {
        database.exec("ROLLBACK;");
      } catch {
        // ignore
      }
      throw err;
    }
  },

  updateSaved({ id, requestId, expectedRevision, body, kind, slot, scopeId }) {
    const database = requireDb();
    if (body !== undefined && unicodeLength(body) > MAX_SAVED_BODY_CODEPOINTS) {
      const err = new Error(`单条记忆最多 ${MAX_SAVED_BODY_CODEPOINTS} 个字符`);
      err.code = "body_too_long";
      err.status = 400;
      throw err;
    }
    database.exec("BEGIN IMMEDIATE;");
    try {
      const idempotencyPayload = { id, expectedRevision, body, kind, slot, scopeId };
      const cached = checkIdempotency(database, requestId, idempotencyPayload);
      if (cached) {
        database.exec("COMMIT;");
        return cached;
      }
      const existing = database.prepare("SELECT * FROM saved WHERE id = ?").get(id);
      if (!existing) {
        database.exec("ROLLBACK;");
        const err = new Error("记忆条目不存在");
        err.code = "not_found";
        err.status = 404;
        throw err;
      }
      if (expectedRevision !== undefined && Number(existing.revision) !== expectedRevision) {
        database.exec("ROLLBACK;");
        const err = new Error("该条目已被其他窗口修改，请刷新后再提交");
        err.code = "conflict";
        err.status = 409;
        err.latestRevision = Number(existing.revision);
        throw err;
      }

      const now = Date.now();
      const nextBody = body !== undefined ? body : existing.body;
      const nextKind = kind !== undefined ? kind : existing.kind;
      const nextSlot = slot !== undefined ? (slot && slot.trim() ? slot.trim() : null) : existing.slot;
      const nextScopeId = scopeId !== undefined ? scopeId : existing.scope_id;
      const nextRev = Number(existing.revision) + 1;

      const affectedTaskIds = new Set();
      const selfDelivered = database
        .prepare("SELECT DISTINCT task_id FROM delivery_ref WHERE saved_id = ?")
        .all(id);
      for (const d of selfDelivered) affectedTaskIds.add(d.task_id);

      if (nextSlot && existing.state === "active") {
        const supersededRows = database
          .prepare(
            "SELECT id FROM saved WHERE scope_id = ? AND slot = ? AND state = 'active' AND id != ?",
          )
          .all(nextScopeId, nextSlot, id);
        const selDeliv = database.prepare(
          "SELECT DISTINCT task_id FROM delivery_ref WHERE saved_id = ?",
        );
        const invDeliv = database.prepare(
          "UPDATE delivery_ref SET status = 'invalidated' WHERE saved_id = ?",
        );
        for (const row of supersededRows) {
          for (const d of selDeliv.all(row.id)) affectedTaskIds.add(d.task_id);
          invDeliv.run(row.id);
        }
        database
          .prepare(
            "UPDATE saved SET state = 'superseded', valid_until = ?, updated_at = ? WHERE scope_id = ? AND slot = ? AND state = 'active' AND id != ?",
          )
          .run(now, now, nextScopeId, nextSlot, id);
      }

      database
        .prepare(
          "UPDATE saved SET body = ?, kind = ?, slot = ?, scope_id = ?, origin = 'manual', effective_at = ?, revision = ?, updated_at = ? WHERE id = ?",
        )
        .run(nextBody, nextKind, nextSlot, nextScopeId, now, nextRev, now, id);

      // Invalidate sessions that already received this saved item or any superseded same-slot item
      if (affectedTaskIds.size > 0) {
        const markExp = database.prepare(
          "UPDATE session_exposure SET state = 'needs_rebuild', updated_at = ? WHERE task_id = ?",
        );
        for (const tid of affectedTaskIds) markExp.run(now, tid);
      }

      const updated = database
        .prepare(
          `SELECT sv.*, s.kind AS scope_kind, s.display_name AS scope_name
           FROM saved sv JOIN scope s ON s.id = sv.scope_id WHERE sv.id = ?`,
        )
        .get(id);
      const res = { committed: true, item: rowToSaved(updated), affectedTaskIds: [...affectedTaskIds] };
      recordIdempotency(database, requestId, "update_saved", idempotencyPayload, res);
      database.exec("COMMIT;");
      return res;
    } catch (err) {
      try {
        database.exec("ROLLBACK;");
      } catch {
        // ignore
      }
      throw err;
    }
  },

  decideSaved({ id, requestId, expectedRevision, decision, body }) {
    const database = requireDb();
    database.exec("BEGIN IMMEDIATE;");
    try {
      const idempotencyPayload = { id, expectedRevision, decision, body };
      const cached = checkIdempotency(database, requestId, idempotencyPayload);
      if (cached) {
        database.exec("COMMIT;");
        return cached;
      }
      const existing = database.prepare("SELECT * FROM saved WHERE id = ?").get(id);
      if (!existing) {
        database.exec("ROLLBACK;");
        const err = new Error("待确认条目不存在");
        err.code = "not_found";
        err.status = 404;
        throw err;
      }
      if (expectedRevision !== undefined && Number(existing.revision) !== expectedRevision) {
        database.exec("ROLLBACK;");
        const err = new Error("版本冲突，请刷新后重试");
        err.code = "conflict";
        err.status = 409;
        throw err;
      }
      const now = Date.now();
      const nextRev = Number(existing.revision) + 1;
      const affectedTaskIds = new Set();
      if (decision === "dismiss") {
        database
          .prepare("UPDATE saved SET state = 'dismissed', revision = ?, updated_at = ? WHERE id = ?")
          .run(nextRev, now, id);
        // Suppress linked sources from re-suggesting
        const srcs = database
          .prepare("SELECT task_id, event_id FROM saved_source WHERE saved_id = ?")
          .all(id);
        const insSup = database.prepare(
          "INSERT OR REPLACE INTO suppression (profile_id, kind, key_digest, through_ts, created_at) VALUES (?, 'event', ?, ?, ?)",
        );
        for (const s of srcs) {
          insSup.run(profileId, keyedDigest("suppression_event", `${s.task_id}:${s.event_id}`), now, now);
        }
      } else {
        const finalBody = body !== undefined ? body : existing.body;
        if (unicodeLength(finalBody) > MAX_SAVED_BODY_CODEPOINTS) {
          database.exec("ROLLBACK;");
          const err = new Error(`单条记忆最多 ${MAX_SAVED_BODY_CODEPOINTS} 个字符`);
          err.code = "body_too_long";
          err.status = 400;
          throw err;
        }
        if (existing.slot) {
          const oldActives = database
            .prepare(
              "SELECT id FROM saved WHERE scope_id = ? AND slot = ? AND state = 'active' AND id != ?",
            )
            .all(existing.scope_id, existing.slot, id);
          database
            .prepare(
              "UPDATE saved SET state = 'superseded', valid_until = ?, updated_at = ? WHERE scope_id = ? AND slot = ? AND state = 'active' AND id != ?",
            )
            .run(now, now, existing.scope_id, existing.slot, id);
          for (const old of oldActives) {
            const delivTasks = database
              .prepare("SELECT DISTINCT task_id FROM delivery_ref WHERE saved_id = ?")
              .all(old.id);
            for (const d of delivTasks) {
              affectedTaskIds.add(d.task_id);
            }
            database
              .prepare("UPDATE delivery_ref SET status = 'invalidated' WHERE saved_id = ?")
              .run(old.id);
          }
        }
        database
          .prepare(
            "UPDATE saved SET state = 'active', body = ?, revision = ?, effective_at = ?, updated_at = ? WHERE id = ?",
          )
          .run(finalBody, nextRev, now, now, id);
        if (affectedTaskIds.size > 0) {
          const updExp = database.prepare(
            "UPDATE session_exposure SET state = 'needs_rebuild', updated_at = ? WHERE task_id = ?",
          );
          for (const tid of affectedTaskIds) {
            updExp.run(now, tid);
          }
        }
      }
      const updated = database
        .prepare(
          `SELECT sv.*, s.kind AS scope_kind, s.display_name AS scope_name
           FROM saved sv JOIN scope s ON s.id = sv.scope_id WHERE sv.id = ?`,
        )
        .get(id);
      const res = {
        committed: true,
        item: rowToSaved(updated),
        affectedTaskIds: [...affectedTaskIds],
      };
      recordIdempotency(database, requestId, "decide_saved", idempotencyPayload, res);
      database.exec("COMMIT;");
      return res;
    } catch (err) {
      try {
        database.exec("ROLLBACK;");
      } catch {
        // ignore
      }
      throw err;
    }
  },

  getSavedById({ id }) {
    const database = requireDb();
    const row = database
      .prepare(
        `SELECT sv.*, s.kind AS scope_kind, s.display_name AS scope_name
         FROM saved sv JOIN scope s ON s.id = sv.scope_id
         WHERE sv.id = ? AND s.profile_id = ?`,
      )
      .get(id, profileId);
    if (!row) return null;
    const srcs = database
      .prepare("SELECT task_id, event_id, source_digest FROM saved_source WHERE saved_id = ?")
      .all(row.id)
      .map((s) => ({
        taskId: s.task_id,
        eventId: s.event_id,
        sourceDigest: s.source_digest,
      }));
    return rowToSaved(row, srcs);
  },

  listSaved({ scopeId, state, kind, query, limit, offset }) {
    const database = requireDb();
    const lim = Math.min(Math.max(1, limit ?? 20), 200);
    const off = Math.max(0, offset ?? 0);
    const conds = ["s.profile_id = ?"];
    const params = [profileId];
    if (scopeId) {
      conds.push("sv.scope_id = ?");
      params.push(scopeId);
    }
    if (state) {
      conds.push("sv.state = ?");
      params.push(state);
    }
    if (kind) {
      conds.push("sv.kind = ?");
      params.push(kind);
    }
    if (query && query.trim()) {
      const pattern = `%${query.trim().toLowerCase()}%`;
      conds.push(
        "(LOWER(sv.body) LIKE ? OR LOWER(COALESCE(sv.slot, '')) LIKE ? OR LOWER(sv.kind) LIKE ? OR LOWER(COALESCE(s.display_name, '')) LIKE ?)",
      );
      params.push(pattern, pattern, pattern, pattern);
    }
    const whereSql = conds.join(" AND ");
    const rows = database
      .prepare(
        `SELECT sv.*, s.kind AS scope_kind, s.display_name AS scope_name
         FROM saved sv JOIN scope s ON s.id = sv.scope_id
         WHERE ${whereSql}
         ORDER BY sv.updated_at DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, lim, off);
    const totalRow = database
      .prepare(
        `SELECT COUNT(*) AS cnt FROM saved sv JOIN scope s ON s.id = sv.scope_id WHERE ${whereSql}`,
      )
      .get(...params);

    const srcStmt = database.prepare(
      "SELECT task_id, event_id, source_digest FROM saved_source WHERE saved_id = ?",
    );
    const items = rows.map((r) => {
      const srcs = srcStmt.all(r.id).map((s) => ({
        taskId: s.task_id,
        eventId: s.event_id,
        sourceDigest: s.source_digest,
      }));
      return rowToSaved(r, srcs);
    });
    return { items, total: Number(totalRow?.cnt ?? 0) };
  },

  getActiveSavedForScopes({ scopeIds, asOfTs }) {
    const database = requireDb();
    if (!scopeIds || scopeIds.length === 0) return [];
    const placeholders = scopeIds.map(() => "?").join(",");
    let rows;
    if (asOfTs !== undefined && asOfTs !== null) {
      rows = database
        .prepare(
          `SELECT sv.*, s.kind AS scope_kind, s.display_name AS scope_name
           FROM saved sv JOIN scope s ON s.id = sv.scope_id
           WHERE sv.scope_id IN (${placeholders})
             AND sv.state IN ('active', 'superseded')
             AND sv.effective_at <= ?
             AND (sv.valid_until IS NULL OR sv.valid_until >= ?)
           ORDER BY s.kind DESC, sv.updated_at DESC`,
        )
        .all(...scopeIds, asOfTs, asOfTs);
    } else {
      rows = database
        .prepare(
          `SELECT sv.*, s.kind AS scope_kind, s.display_name AS scope_name
           FROM saved sv JOIN scope s ON s.id = sv.scope_id
           WHERE sv.scope_id IN (${placeholders})
             AND sv.state = 'active'
           ORDER BY s.kind DESC, sv.updated_at DESC`,
        )
        .all(...scopeIds);
    }
    const srcStmt = database.prepare(
      "SELECT task_id, event_id, source_digest FROM saved_source WHERE saved_id = ?",
    );
    return rows.map((r) =>
      rowToSaved(
        r,
        srcStmt.all(r.id).map((s) => ({
          taskId: s.task_id,
          eventId: s.event_id,
          sourceDigest: s.source_digest,
        })),
      ),
    );
  },

  // --- Forget / Purge ---

  previewForget({ target }) {
    const database = requireDb();
    const policy = rowToPolicy(
      database.prepare("SELECT * FROM profile_policy WHERE profile_id = ?").get(profileId),
    );
    let savedCount = 0;
    let evidenceCount = 0;
    const affectedTaskSet = new Set();

    if (target.mode === "saved" && target.savedId) {
      const sv = database.prepare("SELECT * FROM saved WHERE id = ?").get(target.savedId);
      if (sv) {
        savedCount = 1;
        const srcs = database
          .prepare("SELECT task_id, event_id FROM saved_source WHERE saved_id = ?")
          .all(target.savedId);
        for (const s of srcs) {
          affectedTaskSet.add(s.task_id);
          const evCnt = database
            .prepare("SELECT COUNT(*) AS cnt FROM evidence WHERE task_id = ? AND event_id = ?")
            .get(s.task_id, s.event_id);
          evidenceCount += Number(evCnt?.cnt ?? 0);
        }
        const delivered = database
          .prepare("SELECT DISTINCT task_id FROM delivery_ref WHERE saved_id = ?")
          .all(target.savedId);
        for (const d of delivered) affectedTaskSet.add(d.task_id);
      }
    } else if (target.mode === "event" && target.taskId && target.eventId) {
      const evCnt = database
        .prepare("SELECT COUNT(*) AS cnt FROM evidence WHERE task_id = ? AND event_id = ?")
        .get(target.taskId, target.eventId);
      evidenceCount = Number(evCnt?.cnt ?? 0);
      const linked = database
        .prepare("SELECT DISTINCT saved_id FROM saved_source WHERE task_id = ? AND event_id = ?")
        .all(target.taskId, target.eventId);
      savedCount = linked.length;
      const delivered = database
        .prepare(
          "SELECT DISTINCT task_id FROM delivery_ref WHERE source_task_id = ? AND source_event_id = ?",
        )
        .all(target.taskId, target.eventId);
      for (const d of delivered) affectedTaskSet.add(d.task_id);
      affectedTaskSet.add(target.taskId);
    } else if (target.mode === "task" && target.taskId) {
      const evCnt = database
        .prepare("SELECT COUNT(*) AS cnt FROM evidence WHERE task_id = ?")
        .get(target.taskId);
      evidenceCount = Number(evCnt?.cnt ?? 0);
      const linked = database
        .prepare("SELECT DISTINCT saved_id FROM saved_source WHERE task_id = ?")
        .all(target.taskId);
      savedCount = linked.length;
      const delivered = database
        .prepare("SELECT DISTINCT task_id FROM delivery_ref WHERE source_task_id = ?")
        .all(target.taskId);
      for (const d of delivered) affectedTaskSet.add(d.task_id);
      affectedTaskSet.add(target.taskId);
    } else if (target.mode === "all") {
      savedCount = Number(database.prepare("SELECT COUNT(*) AS cnt FROM saved").get()?.cnt ?? 0);
      evidenceCount = Number(database.prepare("SELECT COUNT(*) AS cnt FROM evidence").get()?.cnt ?? 0);
      const exposed = database.prepare("SELECT DISTINCT task_id FROM session_exposure").all();
      for (const e of exposed) affectedTaskSet.add(e.task_id);
    }

    const token = `fgt_${randomBytes(16).toString("hex")}`;
    const expiresAt = Date.now() + FORGET_TOKEN_TTL_MS;
    database
      .prepare(
        "INSERT INTO forget_token (token, profile_id, target_json, policy_epoch, expires_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(token, profileId, JSON.stringify(target), policy.policyEpoch, expiresAt);

    const affectedTaskIds = [...affectedTaskSet];
    const summary =
      target.mode === "all"
        ? `将清空全部 ${savedCount} 条已保存记忆与 ${evidenceCount} 段历史索引，并关闭全局记忆功能`
        : `将移除 ${savedCount} 条关联记忆与 ${evidenceCount} 段历史索引，影响 ${affectedTaskIds.length} 个会话`;

    return {
      confirmToken: token,
      expiresAt,
      policyEpoch: policy.policyEpoch,
      target,
      affected: {
        savedCount,
        evidenceCount,
        affectedSessionCount: affectedTaskIds.length,
        affectedTaskIds,
        summary,
      },
    };
  },

  commitForget({ confirmToken, requestId, nowMs }) {
    const database = requireDb();
    const now = nowMs ?? Date.now();
    database.exec("BEGIN IMMEDIATE;");
    try {
      const cached = checkIdempotency(database, requestId, { confirmToken });
      if (cached) {
        database.exec("COMMIT;");
        return cached;
      }

      const tokenRow = database
        .prepare("SELECT * FROM forget_token WHERE token = ? AND profile_id = ?")
        .get(confirmToken, profileId);
      if (!tokenRow) {
        database.exec("ROLLBACK;");
        const err = new Error("遗忘确认凭据无效或已使用，请重新预览确认");
        err.code = "invalid_token";
        err.status = 400;
        throw err;
      }
      if (Number(tokenRow.expires_at) < now) {
        database.prepare("DELETE FROM forget_token WHERE token = ?").run(confirmToken);
        database.exec("COMMIT;");
        const err = new Error("遗忘确认凭据已过期，请重新预览确认");
        err.code = "token_expired";
        err.status = 409;
        throw err;
      }

      const policy = rowToPolicy(
        database.prepare("SELECT * FROM profile_policy WHERE profile_id = ?").get(profileId),
      );
      if (Number(tokenRow.policy_epoch) !== policy.policyEpoch) {
        database.exec("ROLLBACK;");
        const err = new Error("策略范围已变更，请重新预览影响范围");
        err.code = "conflict";
        err.status = 409;
        throw err;
      }

      const target = JSON.parse(tokenRow.target_json);
      database.prepare("DELETE FROM forget_token WHERE token = ?").run(confirmToken);

      const insSup = database.prepare(
        "INSERT OR REPLACE INTO suppression (profile_id, kind, key_digest, through_ts, created_at) VALUES (?, ?, ?, ?, ?)",
      );

      let deletedSaved = 0;
      let deletedEvidence = 0;
      const affectedTaskIds = new Set();

      if (target.mode === "saved" && target.savedId) {
        const sv = database.prepare("SELECT * FROM saved WHERE id = ?").get(target.savedId);
        if (sv) {
          // Suppress text digest & slot
          insSup.run(profileId, "text", keyedDigest("suppression_text", sv.body), now, now);
          if (sv.slot) {
            insSup.run(
              profileId,
              "slot",
              keyedDigest("suppression_slot", `${sv.scope_id}:${sv.slot}`),
              now,
              now,
            );
            // Also physically delete superseded historical versions and pending weak signals of same slot
            database
              .prepare("DELETE FROM saved WHERE scope_id = ? AND slot = ? AND id != ?")
              .run(sv.scope_id, sv.slot, sv.id);
            database
              .prepare("DELETE FROM weak_signal WHERE scope_id = ? AND slot = ?")
              .run(sv.scope_id, sv.slot);
          }
          // Suppress and purge linked source events
          const srcs = database
            .prepare("SELECT task_id, event_id FROM saved_source WHERE saved_id = ?")
            .all(target.savedId);
          for (const s of srcs) {
            insSup.run(
              profileId,
              "event",
              keyedDigest("suppression_event", `${s.task_id}:${s.event_id}`),
              now,
              now,
            );
            const delEv = database
              .prepare("DELETE FROM evidence WHERE task_id = ? AND event_id = ?")
              .run(s.task_id, s.event_id);
            deletedEvidence += Number(delEv.changes ?? 0);
            database
              .prepare("DELETE FROM weak_signal WHERE task_id = ? AND event_id = ?")
              .run(s.task_id, s.event_id);
            database
              .prepare(
                "UPDATE delivery_ref SET status = 'invalidated' WHERE source_task_id = ? AND source_event_id = ?",
              )
              .run(s.task_id, s.event_id);
            if (target.alsoExcludeTask) {
              insSup.run(profileId, "task", keyedDigest("suppression_task", s.task_id), now, now);
              database
                .prepare(
                  `INSERT INTO task_policy (task_id, is_excluded, exclude_reason, source_epoch)
                   VALUES (?, 1, 'forgotten_with_task', 2)
                   ON CONFLICT(task_id) DO UPDATE SET is_excluded = 1, exclude_reason = 'forgotten_with_task', source_epoch = source_epoch + 1`,
                )
                .run(s.task_id);
              database.prepare("DELETE FROM evidence WHERE task_id = ?").run(s.task_id);
              database.prepare("DELETE FROM weak_signal WHERE task_id = ?").run(s.task_id);
            }
          }
          const delivered = database
            .prepare("SELECT DISTINCT task_id FROM delivery_ref WHERE saved_id = ?")
            .all(target.savedId);
          for (const d of delivered) affectedTaskIds.add(d.task_id);

          database
            .prepare("UPDATE delivery_ref SET status = 'invalidated' WHERE saved_id = ?")
            .run(target.savedId);
          const delSv = database.prepare("DELETE FROM saved WHERE id = ?").run(target.savedId);
          deletedSaved = Number(delSv.changes ?? 0);
        }
      } else if (target.mode === "event" && target.taskId && target.eventId) {
        insSup.run(
          profileId,
          "event",
          keyedDigest("suppression_event", `${target.taskId}:${target.eventId}`),
          now,
          now,
        );
        const delEv = database
          .prepare("DELETE FROM evidence WHERE task_id = ? AND event_id = ?")
          .run(target.taskId, target.eventId);
        deletedEvidence = Number(delEv.changes ?? 0);
        database
          .prepare("DELETE FROM weak_signal WHERE task_id = ? AND event_id = ?")
          .run(target.taskId, target.eventId);
        const linked = database
          .prepare("SELECT DISTINCT saved_id FROM saved_source WHERE task_id = ? AND event_id = ?")
          .all(target.taskId, target.eventId);
        database
          .prepare("DELETE FROM saved_source WHERE task_id = ? AND event_id = ?")
          .run(target.taskId, target.eventId);
        for (const l of linked) {
          const remaining = database
            .prepare("SELECT COUNT(*) AS cnt FROM saved_source WHERE saved_id = ?")
            .get(l.saved_id);
          if (Number(remaining?.cnt ?? 0) === 0) {
            const sv = database.prepare("SELECT origin FROM saved WHERE id = ?").get(l.saved_id);
            if (sv && sv.origin !== "manual") {
              const delivSaved = database
                .prepare("SELECT DISTINCT task_id FROM delivery_ref WHERE saved_id = ?")
                .all(l.saved_id);
              for (const ds of delivSaved) affectedTaskIds.add(ds.task_id);
              database
                .prepare("UPDATE delivery_ref SET status = 'invalidated' WHERE saved_id = ?")
                .run(l.saved_id);
              const d = database.prepare("DELETE FROM saved WHERE id = ?").run(l.saved_id);
              deletedSaved += Number(d.changes ?? 0);
            }
          }
        }
        const delivered = database
          .prepare(
            "SELECT DISTINCT task_id FROM delivery_ref WHERE source_task_id = ? AND source_event_id = ?",
          )
          .all(target.taskId, target.eventId);
        for (const d of delivered) affectedTaskIds.add(d.task_id);
        database
          .prepare(
            "UPDATE delivery_ref SET status = 'invalidated' WHERE source_task_id = ? AND source_event_id = ?",
          )
          .run(target.taskId, target.eventId);
      } else if (target.mode === "task" && target.taskId) {
        insSup.run(profileId, "task", keyedDigest("suppression_task", target.taskId), now, now);
        database
          .prepare(
            `INSERT INTO task_policy (task_id, is_excluded, exclude_reason, source_epoch)
             VALUES (?, 1, 'excluded_by_user', 2)
             ON CONFLICT(task_id) DO UPDATE SET is_excluded = 1, exclude_reason = 'excluded_by_user', source_epoch = source_epoch + 1`,
          )
          .run(target.taskId);
        const delEv = database.prepare("DELETE FROM evidence WHERE task_id = ?").run(target.taskId);
        deletedEvidence = Number(delEv.changes ?? 0);
        database.prepare("DELETE FROM topic_summary WHERE task_id = ?").run(target.taskId);
        database.prepare("DELETE FROM weak_signal WHERE task_id = ?").run(target.taskId);
        const linked = database
          .prepare("SELECT DISTINCT saved_id FROM saved_source WHERE task_id = ?")
          .all(target.taskId);
        database.prepare("DELETE FROM saved_source WHERE task_id = ?").run(target.taskId);
        for (const l of linked) {
          const remaining = database
            .prepare("SELECT COUNT(*) AS cnt FROM saved_source WHERE saved_id = ?")
            .get(l.saved_id);
          if (Number(remaining?.cnt ?? 0) === 0) {
            const sv = database.prepare("SELECT origin FROM saved WHERE id = ?").get(l.saved_id);
            if (sv && sv.origin !== "manual") {
              const delivSaved = database
                .prepare("SELECT DISTINCT task_id FROM delivery_ref WHERE saved_id = ?")
                .all(l.saved_id);
              for (const ds of delivSaved) affectedTaskIds.add(ds.task_id);
              database
                .prepare("UPDATE delivery_ref SET status = 'invalidated' WHERE saved_id = ?")
                .run(l.saved_id);
              const d = database.prepare("DELETE FROM saved WHERE id = ?").run(l.saved_id);
              deletedSaved += Number(d.changes ?? 0);
            }
          }
        }
        const delivered = database
          .prepare("SELECT DISTINCT task_id FROM delivery_ref WHERE source_task_id = ?")
          .all(target.taskId);
        for (const d of delivered) affectedTaskIds.add(d.task_id);
        affectedTaskIds.add(target.taskId);
        database
          .prepare("UPDATE delivery_ref SET status = 'invalidated' WHERE source_task_id = ?")
          .run(target.taskId);
      } else if (target.mode === "all") {
        deletedSaved = Number(database.prepare("DELETE FROM saved").run().changes ?? 0);
        deletedEvidence = Number(database.prepare("DELETE FROM evidence").run().changes ?? 0);
        database.exec("DELETE FROM topic_summary;");
        database.exec("UPDATE delivery_ref SET status = 'invalidated';");
        database.exec(
          "UPDATE scan_state SET byte_offset = 0, published_generation = 0, pending_generation = 0, status = 'idle';",
        );
        database.exec("DELETE FROM weak_signal;");
        // Disable memory, set global clear boundary, and open an excluded time range for the pause window
        const curPolRow = database
          .prepare("SELECT excluded_ranges_json FROM profile_policy WHERE profile_id = ?")
          .get(profileId);
        let nextExcludedRanges = [];
        try {
          const parsed = JSON.parse(curPolRow?.excluded_ranges_json || "[]");
          if (Array.isArray(parsed)) nextExcludedRanges = parsed;
        } catch {
          nextExcludedRanges = [];
        }
        if (!nextExcludedRanges.some((r) => r && r.to === null)) {
          nextExcludedRanges.push({ from: now, to: null });
        }
        database
          .prepare(
            "UPDATE profile_policy SET enabled = 0, clear_boundary_ts = ?, excluded_ranges_json = ?, policy_epoch = policy_epoch + 1, config_mode = 'custom', user_overrides_json = '{\"explicitDisabled\":true,\"legacyRestricted\":true}' WHERE profile_id = ?",
          )
          .run(now, JSON.stringify(nextExcludedRanges), profileId);
        const exposed = database.prepare("SELECT DISTINCT task_id FROM session_exposure").all();
        for (const e of exposed) affectedTaskIds.add(e.task_id);
      }

      // Bump policyEpoch on any forget commit and mark affected (or conservatively all) exposed sessions for rebuild
      if (target.mode !== "all") {
        database
          .prepare("UPDATE profile_policy SET policy_epoch = policy_epoch + 1 WHERE profile_id = ?")
          .run(profileId);
      }
      if (affectedTaskIds.size > 0) {
        const stmt = database.prepare(
          "UPDATE session_exposure SET state = 'needs_rebuild', updated_at = ? WHERE task_id = ?",
        );
        for (const tid of affectedTaskIds) {
          stmt.run(now, tid);
        }
      } else if (target.mode === "all") {
        database
          .prepare("UPDATE session_exposure SET state = 'needs_rebuild', updated_at = ?")
          .run(now);
      }

      const nextPolicy = rowToPolicy(
        database.prepare("SELECT * FROM profile_policy WHERE profile_id = ?").get(profileId),
      );
      const res = {
        committed: true,
        deletedSaved,
        deletedEvidence,
        affectedTaskIds: [...affectedTaskIds],
        policyEpoch: nextPolicy.policyEpoch,
        enabled: nextPolicy.enabled,
      };
      recordIdempotency(database, requestId, "commit_forget", { confirmToken }, res);
      database.exec("COMMIT;");
      secureDbFiles();
      return res;
    } catch (err) {
      try {
        database.exec("ROLLBACK;");
      } catch {
        // ignore
      }
      throw err;
    }
  },

  isSuppressed({ kind, rawKey }) {
    const database = requireDb();
    const purpose = `suppression_${kind}`;
    const digest = keyedDigest(purpose, rawKey);
    const row = database
      .prepare("SELECT through_ts FROM suppression WHERE profile_id = ? AND kind = ? AND key_digest = ?")
      .get(profileId, kind, digest);
    return { suppressed: Boolean(row), throughTs: row ? Number(row.through_ts) : null };
  },

  // --- Session Exposure & Delivery Refs ---

  reserveExposure({ taskId, instanceKey, recipientKey, audience, policyEpoch, agentAnchor }) {
    const database = requireDb();
    const now = Date.now();
    const anchorDigest = agentAnchor ? keyedDigest("session_anchor", agentAnchor) : null;
    let anchorNeedsRebuild = false;
    if (anchorDigest) {
      const dirtyAnchor = database
        .prepare(
          "SELECT 1 FROM session_exposure WHERE task_id = ? AND agent_anchor_digest = ? AND state = 'needs_rebuild' LIMIT 1",
        )
        .get(taskId, anchorDigest);
      anchorNeedsRebuild = Boolean(dirtyAnchor);
    }
    const initialState = anchorNeedsRebuild ? "needs_rebuild" : "reserved";
    database
      .prepare(
        `INSERT INTO session_exposure (
          task_id, instance_key, recipient_key, audience, policy_epoch, agent_anchor_digest, state, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(task_id, instance_key) DO UPDATE SET
          recipient_key = excluded.recipient_key,
          audience = excluded.audience,
          policy_epoch = excluded.policy_epoch,
          agent_anchor_digest = COALESCE(excluded.agent_anchor_digest, session_exposure.agent_anchor_digest),
          state = CASE WHEN session_exposure.state = 'needs_rebuild' OR excluded.state = 'needs_rebuild' THEN 'needs_rebuild' ELSE 'reserved' END,
          updated_at = excluded.updated_at`,
      )
      .run(taskId, instanceKey, recipientKey, audience || "private", policyEpoch, anchorDigest, initialState, now);

    // Record first private delivery boundary on task_policy to prevent self-replication of assistant echoes
    // Note: DO NOT set is_private = 1 here; is_private is an explicit local-only flag for Feishu isolation
    database
      .prepare(
        `INSERT INTO task_policy (task_id, is_private, first_private_delivery_ts)
         VALUES (?, 0, ?)
         ON CONFLICT(task_id) DO UPDATE SET
           first_private_delivery_ts = COALESCE(task_policy.first_private_delivery_ts, excluded.first_private_delivery_ts)`,
      )
      .run(taskId, now);

    const row = database
      .prepare("SELECT state FROM session_exposure WHERE task_id = ? AND instance_key = ?")
      .get(taskId, instanceKey);
    return { ok: true, needsRebuild: row?.state === "needs_rebuild" };
  },

  bindExposureAgentId({ taskId, instanceKey, agentId }) {
    const database = requireDb();
    const anchorDigest = keyedDigest("session_anchor", agentId);
    database
      .prepare(
        "UPDATE session_exposure SET agent_anchor_digest = ?, updated_at = ? WHERE task_id = ? AND instance_key = ?",
      )
      .run(anchorDigest, Date.now(), taskId, instanceKey);
    return { ok: true };
  },

  getExposure({ taskId, instanceKey, agentAnchor }) {
    const database = requireDb();
    const anchorDigest = agentAnchor ? keyedDigest("session_anchor", agentAnchor) : null;
    if (instanceKey && anchorDigest) {
      return (
        database
          .prepare(
            `SELECT * FROM session_exposure
             WHERE task_id = ? AND (instance_key = ? OR agent_anchor_digest = ?)
             ORDER BY CASE state WHEN 'needs_rebuild' THEN 0 WHEN 'delivered' THEN 1 ELSE 2 END ASC, updated_at DESC
             LIMIT 1`,
          )
          .get(taskId, instanceKey, anchorDigest) ?? null
      );
    }
    if (instanceKey) {
      return (
        database
          .prepare("SELECT * FROM session_exposure WHERE task_id = ? AND instance_key = ?")
          .get(taskId, instanceKey) ?? null
      );
    }
    if (anchorDigest) {
      return (
        database
          .prepare(
            `SELECT * FROM session_exposure
             WHERE task_id = ? AND agent_anchor_digest = ?
             ORDER BY CASE state WHEN 'needs_rebuild' THEN 0 WHEN 'delivered' THEN 1 ELSE 2 END ASC, updated_at DESC
             LIMIT 1`,
          )
          .get(taskId, anchorDigest) ?? null
      );
    }
    return (
      database
        .prepare("SELECT * FROM session_exposure WHERE task_id = ? ORDER BY updated_at DESC LIMIT 1")
        .get(taskId) ?? null
    );
  },

  markExposureNeedsRebuild({ taskId, instanceKey }) {
    const database = requireDb();
    if (instanceKey) {
      database
        .prepare(
          "UPDATE session_exposure SET state = 'needs_rebuild', updated_at = ? WHERE task_id = ? AND instance_key = ?",
        )
        .run(Date.now(), taskId, instanceKey);
    } else if (taskId) {
      database
        .prepare("UPDATE session_exposure SET state = 'needs_rebuild', updated_at = ? WHERE task_id = ?")
        .run(Date.now(), taskId);
    } else {
      database
        .prepare("UPDATE session_exposure SET state = 'needs_rebuild', updated_at = ?")
        .run(Date.now());
    }
    return { ok: true };
  },

  recordDeliveryRefs({ turnId, taskId, instanceKey, refs }) {
    const database = requireDb();
    const now = Date.now();
    database.exec("BEGIN IMMEDIATE;");
    try {
      const ins = database.prepare(
        `INSERT OR REPLACE INTO delivery_ref (
          turn_id, ref_id, task_id, source_key, source_type, source_task_id, source_event_id,
          saved_id, role, scope_label, at_ts, revision, status, delivered_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'delivered', ?)`,
      );
      for (const r of refs) {
        ins.run(
          turnId,
          r.refId,
          taskId,
          r.sourceKey,
          r.sourceType,
          r.sourceTaskId ?? null,
          r.sourceEventId ?? null,
          r.savedId ?? null,
          r.role,
          r.scopeLabel,
          r.at,
          r.revision,
          now,
        );
      }
      if (instanceKey) {
        database
          .prepare(
            "UPDATE session_exposure SET state = CASE WHEN state = 'needs_rebuild' THEN 'needs_rebuild' ELSE 'delivered' END, updated_at = ? WHERE task_id = ? AND instance_key = ?",
          )
          .run(now, taskId, instanceKey);
      }
      database.exec("COMMIT;");
      return { ok: true };
    } catch (err) {
      try {
        database.exec("ROLLBACK;");
      } catch {
        // ignore
      }
      throw err;
    }
  },

  getDeliveryRefsByTurn({ turnId }) {
    const database = requireDb();
    const rows = database
      .prepare("SELECT * FROM delivery_ref WHERE turn_id = ? ORDER BY ref_id ASC")
      .all(turnId);
    return rows.map((r) => ({
      turnId: r.turn_id,
      refId: r.ref_id,
      taskId: r.task_id,
      sourceKey: r.source_key,
      sourceType: r.source_type,
      sourceTaskId: r.source_task_id ?? undefined,
      sourceEventId: r.source_event_id ?? undefined,
      savedId: r.saved_id ?? undefined,
      role: r.role,
      scopeLabel: r.scope_label,
      at: Number(r.at_ts),
      revision: r.revision,
      status: r.status,
      deliveredAt: Number(r.delivered_at),
    }));
  },

  // --- Cleanup Jobs & Derived Index Rebuild ---

  enqueueCleanupJob({ jobType, cursor }) {
    const database = requireDb();
    const jobId = `job_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    database
      .prepare(
        "INSERT INTO cleanup_job (job_id, job_type, cursor_json, status, attempts, updated_at) VALUES (?, ?, ?, 'pending', 0, ?)",
      )
      .run(jobId, jobType, JSON.stringify(cursor ?? {}), Date.now());
    return { jobId };
  },

  listPendingCleanupJobs() {
    const database = requireDb();
    return database
      .prepare("SELECT * FROM cleanup_job WHERE status IN ('pending', 'failed') ORDER BY updated_at ASC")
      .all()
      .map((r) => ({
        jobId: r.job_id,
        jobType: r.job_type,
        cursor: JSON.parse(r.cursor_json || "{}"),
        status: r.status,
        attempts: Number(r.attempts),
        lastError: r.last_error ?? undefined,
      }));
  },

  completeCleanupJob({ jobId }) {
    const database = requireDb();
    database
      .prepare("UPDATE cleanup_job SET status = 'done', updated_at = ? WHERE job_id = ?")
      .run(Date.now(), jobId);
    return { ok: true };
  },

  failCleanupJob({ jobId, error }) {
    const database = requireDb();
    database
      .prepare(
        "UPDATE cleanup_job SET status = 'failed', attempts = attempts + 1, last_error = ?, updated_at = ? WHERE job_id = ?",
      )
      .run(String(error || "unknown"), Date.now(), jobId);
    return { ok: true };
  },

  rebuildDerivedIndex() {
    const database = requireDb();
    database.exec("BEGIN IMMEDIATE;");
    try {
      // Only wipe derived tables; NEVER touch saved, scope, suppression, profile_policy, task_policy
      database.exec("DELETE FROM evidence;");
      database.exec("DELETE FROM topic_summary;");
      database.exec(
        "UPDATE scan_state SET byte_offset = 0, published_generation = 0, pending_generation = 0, status = 'idle', error_code = NULL, updated_at = 0;",
      );
      database.exec("COMMIT;");
      return { ok: true };
    } catch (err) {
      try {
        database.exec("ROLLBACK;");
      } catch {
        // ignore
      }
      throw err;
    }
  },

  // --- Topic Summary Cache ---

  upsertTopicSummary({ id, scopeId, taskId, topic, summary, sourceRefs }) {
    const database = requireDb();
    database
      .prepare(
        `INSERT INTO topic_summary (id, scope_id, task_id, topic, summary_json, source_refs_json, last_verified_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           topic = excluded.topic,
           summary_json = excluded.summary_json,
           source_refs_json = excluded.source_refs_json,
           last_verified_at = excluded.last_verified_at`,
      )
      .run(
        id,
        scopeId,
        taskId,
        topic,
        JSON.stringify(summary),
        JSON.stringify(sourceRefs),
        Date.now(),
      );
    return { ok: true };
  },

  getTopicSummaries({ scopeId, limit }) {
    const database = requireDb();
    const rows = database
      .prepare(
        "SELECT * FROM topic_summary WHERE scope_id = ? ORDER BY last_verified_at DESC LIMIT ?",
      )
      .all(scopeId, Math.min(20, limit ?? 5));
    return rows.map((r) => ({
      id: r.id,
      scopeId: r.scope_id,
      taskId: r.task_id,
      topic: r.topic,
      summary: JSON.parse(r.summary_json || "{}"),
      sourceRefs: JSON.parse(r.source_refs_json || "[]"),
      lastVerifiedAt: Number(r.last_verified_at),
    }));
  },

  // --- Status & Export/Import ---

  getStatusCounts() {
    const database = requireDb();
    const savedActive = Number(
      database.prepare("SELECT COUNT(*) AS cnt FROM saved WHERE state = 'active'").get()?.cnt ?? 0,
    );
    const savedPending = Number(
      database.prepare("SELECT COUNT(*) AS cnt FROM saved WHERE state = 'pending'").get()?.cnt ?? 0,
    );
    const indexedTasks = Number(
      database
        .prepare("SELECT COUNT(*) AS cnt FROM scan_state WHERE published_generation > 0")
        .get()?.cnt ?? 0,
    );
    const excludedTasks = Number(
      database
        .prepare("SELECT COUNT(*) AS cnt FROM task_policy WHERE is_excluded = 1 OR is_temporary = 1")
        .get()?.cnt ?? 0,
    );
    const evidenceChunks = Number(
      database.prepare("SELECT COUNT(*) AS cnt FROM evidence").get()?.cnt ?? 0,
    );
    const semanticVectors = Number(
      database.prepare("SELECT COUNT(*) AS cnt FROM evidence_vec").get()?.cnt ?? 0,
    );
    return {
      savedActive,
      savedPending,
      indexedTasks,
      excludedTasks,
      evidenceChunks,
      semanticVectors,
    };
  },

  exportLogicalSnapshot({ includeSavedBodies, taskIds }) {
    const database = requireDb();
    const policy = rowToPolicy(
      database.prepare("SELECT * FROM profile_policy WHERE profile_id = ?").get(profileId),
    );
    const scopes = database.prepare("SELECT * FROM scope WHERE profile_id = ?").all(profileId);
    const taskPolicies = database.prepare("SELECT * FROM task_policy").all().map(rowToTaskPolicy);
    const filteredPolicies = taskIds
      ? taskPolicies.filter((tp) => taskIds.includes(tp.taskId))
      : taskPolicies;

    const saved = includeSavedBodies
      ? database
          .prepare("SELECT * FROM saved WHERE state IN ('active', 'pending')")
          .all()
          .map((r) => rowToSaved(r))
      : [];

    return {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      exportedAt: Date.now(),
      clearBoundaryTs: policy.clearBoundaryTs,
      excludedTimeRanges: policy.excludedTimeRanges,
      excludedTaskIds: filteredPolicies
        .filter((tp) => tp.isExcluded || tp.isTemporary)
        .map((tp) => tp.taskId),
      privateTaskIds: filteredPolicies.filter((tp) => tp.isPrivate).map((tp) => tp.taskId),
      scopes: includeSavedBodies ? scopes : [],
      saved,
    };
  },

  importLogicalSnapshot({ snapshot }) {
    const database = requireDb();
    const now = Date.now();
    database.exec("BEGIN IMMEDIATE;");
    try {
      // Always disable memory, open a pause exclusion window, and reset recipient allowlist on import
      const importedRanges = Array.isArray(snapshot.excludedTimeRanges)
        ? [...snapshot.excludedTimeRanges]
        : [];
      if (!importedRanges.some((r) => r && r.to === null)) {
        importedRanges.push({ from: now, to: null });
      }
      database
        .prepare(
          `UPDATE profile_policy SET
            enabled = 0,
            allowed_recipients_json = '[]',
            clear_boundary_ts = COALESCE(?, clear_boundary_ts),
            excluded_ranges_json = ?,
            policy_epoch = policy_epoch + 1,
            policy_version = 2,
            config_mode = 'custom',
            user_overrides_json = '{"importedReset":true,"legacyRestricted":true}',
            migration_notice = '导入数据后已暂停记忆并清空旧授权，确认后可在管理中开启自动设置。'
           WHERE profile_id = ?`,
        )
        .run(
          snapshot.clearBoundaryTs ?? null,
          JSON.stringify(importedRanges),
          profileId,
        );

      const insSup = database.prepare(
        "INSERT OR REPLACE INTO suppression (profile_id, kind, key_digest, through_ts, created_at) VALUES (?, 'task', ?, ?, ?)",
      );
      for (const taskId of snapshot.excludedTaskIds ?? []) {
        insSup.run(profileId, keyedDigest("suppression_task", taskId), now, now);
        database
          .prepare(
            `INSERT INTO task_policy (task_id, is_excluded, exclude_reason, source_epoch)
             VALUES (?, 1, 'imported_exclusion', 2)
             ON CONFLICT(task_id) DO UPDATE SET is_excluded = 1, exclude_reason = 'imported_exclusion', source_epoch = source_epoch + 1`,
          )
          .run(taskId);
        database.prepare("DELETE FROM weak_signal WHERE task_id = ?").run(taskId);
      }
      for (const taskId of snapshot.privateTaskIds ?? []) {
        database
          .prepare(
            `INSERT INTO task_policy (task_id, is_private) VALUES (?, 1)
             ON CONFLICT(task_id) DO UPDATE SET is_private = 1`,
          )
          .run(taskId);
      }

      // Clear any stale exposed sessions
      database.exec("DELETE FROM session_exposure;");
      database.exec("COMMIT;");
      return { ok: true };
    } catch (err) {
      try {
        database.exec("ROLLBACK;");
      } catch {
        // ignore
      }
      throw err;
    }
  },

  recordWeakSignal({ scopeId, slot, valueKey, body, kind, taskId, eventId, nowMs }) {
    const database = requireDb();
    const now = nowMs ?? Date.now();
    const expiresAt = now + CANDIDATE_EXPIRE_MS;
    database.exec("BEGIN IMMEDIATE;");
    try {
      // 检查遗忘屏蔽（task_policy / task / slot / event / text）
      const tp = database.prepare("SELECT is_excluded, is_temporary FROM task_policy WHERE task_id = ?").get(taskId);
      if (tp && (tp.is_excluded || tp.is_temporary)) {
        database.exec("ROLLBACK;");
        return { promoted: false, reason: "task_excluded" };
      }
      const taskDigest = keyedDigest("suppression_task", taskId);
      if (
        database
          .prepare("SELECT 1 FROM suppression WHERE profile_id = ? AND kind = 'task' AND key_digest = ?")
          .get(profileId, taskDigest)
      ) {
        database.exec("ROLLBACK;");
        return { promoted: false, reason: "task_suppressed" };
      }
      const slotDigest = keyedDigest("suppression_slot", `${scopeId}:${slot}`);
      const slotSup = database
        .prepare("SELECT through_ts FROM suppression WHERE profile_id = ? AND kind = 'slot' AND key_digest = ?")
        .get(profileId, slotDigest);
      if (slotSup && now <= Number(slotSup.through_ts)) {
        database.exec("ROLLBACK;");
        return { promoted: false, reason: "slot_suppressed" };
      }
      const evDigest = keyedDigest("suppression_event", `${taskId}:${eventId}`);
      if (
        database
          .prepare("SELECT 1 FROM suppression WHERE profile_id = ? AND kind = 'event' AND key_digest = ?")
          .get(profileId, evDigest)
      ) {
        database.exec("ROLLBACK;");
        return { promoted: false, reason: "source_suppressed" };
      }
      const textDigest = keyedDigest("suppression_text", body.trim());
      const textSup = database
        .prepare("SELECT through_ts FROM suppression WHERE profile_id = ? AND kind = 'text' AND key_digest = ?")
        .get(profileId, textDigest);
      if (textSup && now <= Number(textSup.through_ts)) {
        database.exec("ROLLBACK;");
        return { promoted: false, reason: "text_suppressed" };
      }

      const affectedTaskIds = new Set();
      const invalidateSupersededSaved = (savedId) => {
        if (!savedId) return;
        const delivered = database
          .prepare("SELECT DISTINCT task_id FROM delivery_ref WHERE saved_id = ?")
          .all(savedId);
        for (const d of delivered) affectedTaskIds.add(d.task_id);
        database
          .prepare("UPDATE delivery_ref SET status = 'invalidated' WHERE saved_id = ?")
          .run(savedId);
        if (delivered.length > 0) {
          const markExp = database.prepare(
            "UPDATE session_exposure SET state = 'needs_rebuild', updated_at = ? WHERE task_id = ?",
          );
          for (const d of delivered) markExp.run(now, d.task_id);
        }
      };

      // 清理过期弱信号
      database.prepare("DELETE FROM weak_signal WHERE expires_at < ?").run(now);

      // 若同槽位已有用户手动修改（manual）或明确表达（explicit）的 active 记录，自动弱信号不覆盖
      const existingActive = database
        .prepare("SELECT * FROM saved WHERE scope_id = ? AND slot = ? AND state = 'active'")
        .get(scopeId, slot);
      if (
        existingActive &&
        (existingActive.origin === "manual" || existingActive.origin === "explicit")
      ) {
        database.exec("ROLLBACK;");
        return {
          promoted: false,
          reason: existingActive.origin === "manual" ? "manual_precedence" : "explicit_precedence",
        };
      }

      // 纵深防御：读取历史弱信号时过滤已被排除/临时窗口或 suppression 屏蔽的残留来源并顺手清理
      const checkTaskPolicy = database.prepare(
        "SELECT is_excluded, is_temporary FROM task_policy WHERE task_id = ?",
      );
      const checkSup = database.prepare(
        "SELECT 1 FROM suppression WHERE profile_id = ? AND kind = ? AND key_digest = ?",
      );
      const deleteWeakById = database.prepare("DELETE FROM weak_signal WHERE id = ?");
      const filterActiveWeakRows = (rows) => {
        const valid = [];
        for (const r of rows) {
          const tp = checkTaskPolicy.get(r.task_id);
          const blocked =
            Boolean(tp && (tp.is_excluded || tp.is_temporary)) ||
            Boolean(checkSup.get(profileId, "task", keyedDigest("suppression_task", r.task_id))) ||
            Boolean(
              checkSup.get(
                profileId,
                "event",
                keyedDigest("suppression_event", `${r.task_id}:${r.event_id}`),
              ),
            );
          if (blocked) {
            deleteWeakById.run(r.id);
          } else {
            valid.push(r);
          }
        }
        return valid;
      };

      // 检查 30 天内是否存在相反弱信号（不同 valueKey）
      const conflictRows = filterActiveWeakRows(
        database
          .prepare(
            "SELECT id, task_id, event_id FROM weak_signal WHERE scope_id = ? AND slot = ? AND value_key != ? AND expires_at >= ?",
          )
          .all(scopeId, slot, valueKey, now),
      );
      if (conflictRows.length > 0) {
        // 推断相互矛盾：清理冲突弱信号；若当前有效值是自动推断则停用，等待自然出现的新证据
        database.prepare("DELETE FROM weak_signal WHERE scope_id = ? AND slot = ?").run(scopeId, slot);
        if (existingActive && existingActive.origin === "suggested") {
          database
            .prepare("UPDATE saved SET state = 'superseded', valid_until = ?, updated_at = ? WHERE id = ?")
            .run(Math.max(Number(existingActive.effective_at), now), now, existingActive.id);
          invalidateSupersededSaved(existingActive.id);
        }
        database.exec("COMMIT;");
        return {
          promoted: false,
          conflicted: true,
          reason: "conflicting_weak_signals",
          affectedTaskIds: [...affectedTaskIds],
        };
      }

      // 同窗口重复/重试只计一次（UNIQUE(scope_id, slot, value_key, task_id)）
      const sigId = `ws_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
      const srcDigest = keyedDigest("source", `${taskId}:${eventId}`);
      database
        .prepare(
          `INSERT OR IGNORE INTO weak_signal (
            id, scope_id, slot, value_key, body, kind, task_id, event_id, source_digest, created_at, expires_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(sigId, scopeId, slot, valueKey, body, kind, taskId, eventId, srcDigest, now, expiresAt);

      const matches = filterActiveWeakRows(
        database
          .prepare(
            "SELECT * FROM weak_signal WHERE scope_id = ? AND slot = ? AND value_key = ? AND expires_at >= ? ORDER BY created_at ASC",
          )
          .all(scopeId, slot, valueKey, now),
      );

      if (matches.length < 2) {
        database.exec("COMMIT;");
        return { promoted: false, count: matches.length };
      }

      // 达到 2 次不同对话独立表达：静默升级为 active
      let supersedesId = null;
      if (existingActive) {
        if (existingActive.body.trim() === body.trim()) {
          const insSrc = database.prepare(
            "INSERT OR IGNORE INTO saved_source (saved_id, task_id, event_id, source_digest) VALUES (?, ?, ?, ?)",
          );
          for (const m of matches) {
            insSrc.run(existingActive.id, m.task_id, m.event_id, m.source_digest);
          }
          database
            .prepare("DELETE FROM weak_signal WHERE scope_id = ? AND slot = ? AND value_key = ?")
            .run(scopeId, slot, valueKey);
          database.exec("COMMIT;");
          return { promoted: true, merged: true, item: rowToSaved(existingActive) };
        }
        // 乱序/延迟弱信号保护：禁止旧时间戳弱信号覆盖更新的 active 记录
        if (now < Number(existingActive.effective_at)) {
          database.exec("ROLLBACK;");
          return { promoted: false, reason: "older_than_active" };
        }
        supersedesId = existingActive.id;
        database
          .prepare("UPDATE saved SET state = 'superseded', valid_until = ?, updated_at = ? WHERE id = ?")
          .run(Math.max(Number(existingActive.effective_at), now), now, existingActive.id);
        invalidateSupersededSaved(existingActive.id);
      }

      const id = `mem_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
      database
        .prepare(
          `INSERT INTO saved (
            id, scope_id, slot, kind, body, state, origin, revision, effective_at, valid_until, supersedes, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'active', 'suggested', 1, ?, NULL, ?, ?)`,
        )
        .run(id, scopeId, slot, kind, body, now, supersedesId, now);

      const insSrc = database.prepare(
        "INSERT OR IGNORE INTO saved_source (saved_id, task_id, event_id, source_digest) VALUES (?, ?, ?, ?)",
      );
      for (const m of matches) {
        insSrc.run(id, m.task_id, m.event_id, m.source_digest);
      }
      database
        .prepare("DELETE FROM weak_signal WHERE scope_id = ? AND slot = ? AND value_key = ?")
        .run(scopeId, slot, valueKey);

      const insertedRow = database
        .prepare(
          `SELECT sv.*, s.kind AS scope_kind, s.display_name AS scope_name
           FROM saved sv JOIN scope s ON s.id = sv.scope_id WHERE sv.id = ?`,
        )
        .get(id);
      const srcRows = database
        .prepare("SELECT task_id, event_id, source_digest FROM saved_source WHERE saved_id = ?")
        .all(id);
      database.exec("COMMIT;");
      return {
        promoted: true,
        merged: false,
        affectedTaskIds: [...affectedTaskIds],
        item: rowToSaved(
          insertedRow,
          srcRows.map((r) => ({
            taskId: r.task_id,
            eventId: r.event_id,
            sourceDigest: r.source_digest,
          })),
        ),
      };
    } catch (err) {
      try { database.exec("ROLLBACK;"); } catch { /* ignore */ }
      throw err;
    }
  },

  getRecentDeliveryRefsForTask({ taskId, limit }) {
    const database = requireDb();
    const lim = Math.min(Math.max(1, limit ?? 10), 50);
    const latestTurn = database
      .prepare(
        `SELECT turn_id FROM delivery_ref
         WHERE task_id = ? AND status = 'delivered'
         ORDER BY delivered_at DESC
         LIMIT 1`,
      )
      .get(taskId);
    if (!latestTurn?.turn_id) return [];
    const rows = database
      .prepare(
        `SELECT * FROM delivery_ref
         WHERE task_id = ? AND turn_id = ? AND status = 'delivered'
         ORDER BY ref_id ASC
         LIMIT ?`,
      )
      .all(taskId, latestTurn.turn_id, lim);
    return rows.map((r) => ({
      turnId: r.turn_id,
      refId: r.ref_id,
      taskId: r.task_id,
      sourceKey: r.source_key,
      sourceType: r.source_type,
      sourceTaskId: r.source_task_id ?? undefined,
      sourceEventId: r.source_event_id ?? undefined,
      savedId: r.saved_id ?? undefined,
      role: r.role,
      scopeLabel: r.scope_label,
      at: Number(r.at_ts),
      revision: r.revision,
      status: r.status,
      deliveredAt: Number(r.delivered_at),
    }));
  },

  close() {
    try {
      db?.close();
    } catch {
      // ignore
    }
    db = null;
    releaseLock();
    return { ok: true };
  },
};

// ===========================================
// Worker Boot & Message Loop
// ===========================================

const initPromise = initialize(workerData.dataRoot);

let msgQueue = Promise.resolve();

if (parentPort) {
  parentPort.on("message", (msg) => {
    msgQueue = msgQueue.then(async () => {
      const { id, method, params } = msg || {};
      try {
        await initPromise;
        const fn = typeof method === "string" && Object.hasOwn(handlers, method) ? handlers[method] : undefined;
        if (!fn) {
          parentPort.postMessage({
            id,
            ok: false,
            error: { code: "unknown_method", message: `Unknown method: ${method}` },
          });
          return;
        }
        const data = await fn(params ?? {});
        parentPort.postMessage({ id, ok: true, data });
      } catch (err) {
        parentPort.postMessage({
          id,
          ok: false,
          error: {
            code: err?.code || "worker_error",
            status: err?.status || 500,
            message: err?.message || String(err),
            latestRevision: err?.latestRevision,
          },
        });
      }
    });
  });
}

process.on("exit", () => {
  releaseLock();
});
